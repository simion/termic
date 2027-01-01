/* alsa-lib's ioplug ABI, as far as termic_pcm.c needs it. Checked against
 * the real headers by abi_check.c. */
#ifndef TERMIC_IOPLUG_ABI_H
#define TERMIC_IOPLUG_ABI_H
#include <poll.h>
#include <stddef.h>

typedef unsigned long snd_pcm_uframes_t;
typedef long snd_pcm_sframes_t;
typedef struct _snd_pcm snd_pcm_t;
typedef struct _snd_config snd_config_t;
typedef struct { void *addr; unsigned first, step; } snd_pcm_channel_area_t;

enum { PLAYBACK = 0, CAPTURE = 1 };
enum { STATE_DRAINING = 5 };
enum { ACCESS_MMAP_INTERLEAVED = 0, ACCESS_RW_INTERLEAVED = 3, FORMAT_S16_LE = 2 };
enum { HW_ACCESS = 0, HW_FORMAT, HW_CHANNELS, HW_RATE, HW_PERIOD_BYTES, HW_BUFFER_BYTES, HW_PERIODS };
#define IOPLUG_VERSION ((1 << 16) | (0 << 8) | 2)

typedef struct snd_pcm_ioplug snd_pcm_ioplug_t;
typedef struct {
    int (*start)(snd_pcm_ioplug_t *);
    int (*stop)(snd_pcm_ioplug_t *);
    snd_pcm_sframes_t (*pointer)(snd_pcm_ioplug_t *);
    snd_pcm_sframes_t (*transfer)(snd_pcm_ioplug_t *, const snd_pcm_channel_area_t *, snd_pcm_uframes_t, snd_pcm_uframes_t);
    int (*close)(snd_pcm_ioplug_t *);
    int (*hw_params)(snd_pcm_ioplug_t *, void *);
    int (*hw_free)(snd_pcm_ioplug_t *);
    int (*sw_params)(snd_pcm_ioplug_t *, void *);
    int (*prepare)(snd_pcm_ioplug_t *);
    int (*drain)(snd_pcm_ioplug_t *);
    int (*pause)(snd_pcm_ioplug_t *, int);
    int (*resume)(snd_pcm_ioplug_t *);
    int (*poll_descriptors_count)(snd_pcm_ioplug_t *);
    int (*poll_descriptors)(snd_pcm_ioplug_t *, struct pollfd *, unsigned);
    int (*poll_revents)(snd_pcm_ioplug_t *, struct pollfd *, unsigned, unsigned short *);
    void (*rest[8])(void); /* dump, delay and the channel maps: unused, null */
} snd_pcm_ioplug_callback_t;

struct snd_pcm_ioplug {
    unsigned version;
    const char *name;
    unsigned flags;
    int poll_fd;
    unsigned poll_events, mmap_rw;
    const snd_pcm_ioplug_callback_t *callback;
    void *private_data;
    snd_pcm_t *pcm;
    int stream, state;
    volatile snd_pcm_uframes_t appl_ptr, hw_ptr;
    int nonblock, access, format;
    unsigned channels, rate;
    snd_pcm_uframes_t period_size, buffer_size;
};

int snd_pcm_ioplug_create(snd_pcm_ioplug_t *, const char *, int, int);
int snd_pcm_ioplug_delete(snd_pcm_ioplug_t *);
int snd_pcm_ioplug_set_param_list(snd_pcm_ioplug_t *, int, unsigned, const unsigned *);
int snd_pcm_ioplug_set_param_minmax(snd_pcm_ioplug_t *, int, unsigned, unsigned);
snd_pcm_sframes_t snd_pcm_avail_update(snd_pcm_t *);
int snd_config_search(snd_config_t *, const char *, snd_config_t **);
int snd_config_get_string(const snd_config_t *, const char **);
#endif
