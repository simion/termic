/* ALSA device "termic": a microphone and a speaker that are two FIFOs, for a
 * server with no sound hardware (docs/remote.md, "Voice"). Claude Code opens
 * the default ALSA device; termic-server points that at this one through
 * ALSA_CONFIG_PATH, plays the phone's microphone into in.fifo and reads
 * Claude's voice from out.fifo.
 *
 * Paced by the clock, as hardware would be, and it never blocks: with nobody
 * writing, the microphone is silence; with nobody reading, the voice is
 * dropped. 48 kHz mono s16 only, ALSA's "plug" converts the rest.
 *
 * The parts of alsa-lib's external-plugin ABI it uses (pcm_ioplug.h, stable
 * since 1.1) are declared here, so building it needs no ALSA headers.
 * voice/abi_check.c compares them with the real ones. */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>

#include "ioplug_abi.h"

struct dev {
    snd_pcm_ioplug_t io;
    int fifo, timer;
    int64_t t0; /* when it started, 0 while stopped */
};

static int64_t now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000000000LL + t.tv_nsec;
}

/* Wakes whoever polls, twice a period. `soon`: and once right away. */
static void tick(snd_pcm_ioplug_t *io, int soon) {
    struct dev *d = io->private_data;
    long ns = (long)(io->period_size * 1000000000LL / io->rate / 2);
    struct itimerspec i = {{0, ns}, {0, soon ? 1 : ns}};
    timerfd_settime(d->timer, 0, &i, 0);
}

static snd_pcm_sframes_t pointer(snd_pcm_ioplug_t *io) {
    struct dev *d = io->private_data;
    uint64_t at = d->t0 ? (uint64_t)((now() - d->t0) / 1000 * io->rate / 1000000) : 0;
    if (io->stream == PLAYBACK && at > io->appl_ptr) {
        if (io->state != STATE_DRAINING) return -EPIPE;
        at = io->appl_ptr;
    }
    if (io->stream == CAPTURE && at > io->appl_ptr + io->buffer_size) return -EPIPE;
    return (snd_pcm_sframes_t)(at % io->buffer_size);
}

static int start(snd_pcm_ioplug_t *io) {
    struct dev *d = io->private_data;
    d->t0 = now();
    tick(io, 0);
    return 0;
}

static int stop(snd_pcm_ioplug_t *io) {
    struct dev *d = io->private_data;
    struct itimerspec off = {{0, 0}, {0, 0}};
    d->t0 = 0;
    timerfd_settime(d->timer, 0, &off, 0);
    return 0;
}

/* The timer runs from here: a player polls for room before its first write,
 * and nothing would ever tell it there is some. */
static int prepare(snd_pcm_ioplug_t *io) {
    stop(io);
    tick(io, 1);
    return 0;
}

static snd_pcm_sframes_t transfer(snd_pcm_ioplug_t *io, const snd_pcm_channel_area_t *a, snd_pcm_uframes_t off, snd_pcm_uframes_t n) {
    struct dev *d = io->private_data;
    char *b = (char *)a->addr + (a->first + a->step * off) / 8;
    size_t len = n * 2;
    if (io->stream == PLAYBACK) {
        if (write(d->fifo, b, len) < 0) { /* full: dropped */ }
    } else {
        ssize_t got = read(d->fifo, b, len);
        if (got < 0) got = 0;
        memset(b + got, 0, len - (size_t)got);
    }
    return (snd_pcm_sframes_t)n;
}

static int poll_revents(snd_pcm_ioplug_t *io, struct pollfd *fds, unsigned n, unsigned short *re) {
    struct dev *d = io->private_data;
    uint64_t ticks;
    (void)fds, (void)n;
    if (read(d->timer, &ticks, sizeof ticks) < 0) { /* no tick */ }
    snd_pcm_sframes_t avail = snd_pcm_avail_update(io->pcm);
    /* An error (an xrun) is reported as ready, so the next call finds it. */
    int ready = avail < 0 || (snd_pcm_uframes_t)avail >= io->period_size;
    *re = ready ? (io->stream == PLAYBACK ? POLLOUT : POLLIN) : 0;
    return 0;
}

static int closed(snd_pcm_ioplug_t *io) {
    struct dev *d = io->private_data;
    close(d->fifo);
    close(d->timer);
    free(d);
    return 0;
}

static const snd_pcm_ioplug_callback_t CALLBACKS = {
    .start = start, .stop = stop, .pointer = pointer, .transfer = transfer,
    .close = closed, .prepare = prepare, .poll_revents = poll_revents,
};

__attribute__((visibility("default")))
int _snd_pcm_termic_open(snd_pcm_t **pcmp, const char *name, snd_config_t *root, snd_config_t *conf, int stream, int mode) {
    const char *dir = 0;
    char path[1024];
    snd_config_t *c;
    (void)root;
    if (snd_config_search(conf, "dir", &c) < 0 || snd_config_get_string(c, &dir) < 0 || !dir) return -EINVAL;
    struct dev *d = calloc(1, sizeof *d);
    if (!d) return -ENOMEM;
    snprintf(path, sizeof path, "%s/%s", dir, stream == PLAYBACK ? "out.fifo" : "in.fifo");
    d->fifo = open(path, O_RDWR | O_NONBLOCK | O_CLOEXEC);
    if (d->fifo < 0) {
        int e = -errno;
        free(d);
        return e;
    }
    d->timer = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
    d->io.version = IOPLUG_VERSION;
    d->io.name = "Termic";
    d->io.callback = &CALLBACKS;
    d->io.private_data = d;
    d->io.poll_fd = d->timer;
    d->io.poll_events = POLLIN;
    int e = d->timer < 0 ? -errno : snd_pcm_ioplug_create(&d->io, name, stream, mode);
    if (e < 0) {
        close(d->fifo);
        if (d->timer >= 0) close(d->timer);
        free(d);
        return e;
    }
    /* Both ways in: "plug" converts through mmap access. */
    static const unsigned access[] = {ACCESS_RW_INTERLEAVED, ACCESS_MMAP_INTERLEAVED}, format[] = {FORMAT_S16_LE};
    if ((e = snd_pcm_ioplug_set_param_list(&d->io, HW_ACCESS, 2, access)) < 0 ||
        (e = snd_pcm_ioplug_set_param_list(&d->io, HW_FORMAT, 1, format)) < 0 ||
        (e = snd_pcm_ioplug_set_param_minmax(&d->io, HW_CHANNELS, 1, 1)) < 0 ||
        (e = snd_pcm_ioplug_set_param_minmax(&d->io, HW_RATE, 48000, 48000)) < 0 ||
        (e = snd_pcm_ioplug_set_param_minmax(&d->io, HW_PERIOD_BYTES, 480, 9600)) < 0 ||
        (e = snd_pcm_ioplug_set_param_minmax(&d->io, HW_PERIODS, 2, 16)) < 0) {
        snd_pcm_ioplug_delete(&d->io); /* calls closed() */
        return e;
    }
    *pcmp = d->io.pcm;
    return 0;
}

/* What alsa-lib looks for to know a plugin was built for its loader. */
__attribute__((visibility("default"))) char __snd_pcm_termic_open_dlsym_pcm_001;
