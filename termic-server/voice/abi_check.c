/* Compares ioplug_abi.h with alsa-lib's own headers. By hand, on a Linux with
 * libasound2-dev, after changing either: cc -c termic-server/voice/abi_check.c
 * Compiling is passing. */
#include <alsa/asoundlib.h>
#include <alsa/pcm_external.h>
#include <stddef.h>
#define snd_pcm_ioplug_t T_ioplug_t
#define snd_pcm_ioplug T_ioplug
#define snd_pcm_ioplug_callback_t T_cb_t
#define snd_pcm_channel_area_t T_area_t
#define snd_pcm_uframes_t T_uf
#define snd_pcm_sframes_t T_sf
#define snd_pcm_t T_pcm
#define _snd_pcm T__pcm
#define snd_config_t T_conf
#define _snd_config T__conf
#define snd_pcm_ioplug_create T_1
#define snd_pcm_ioplug_delete T_2
#define snd_pcm_ioplug_set_param_list T_3
#define snd_pcm_ioplug_set_param_minmax T_4
#define snd_pcm_avail_update T_5
#define snd_config_search T_6
#define snd_config_get_string T_7
#include "ioplug_abi.h"
#undef snd_pcm_ioplug_t
#undef snd_pcm_ioplug
#undef snd_pcm_ioplug_callback_t
#undef snd_pcm_channel_area_t
#define SAME(a, b) _Static_assert((a) == (b), #a)
#define IO(f) SAME(offsetof(T_ioplug_t, f), offsetof(snd_pcm_ioplug_t, f))
#define CB(f) SAME(offsetof(T_cb_t, f), offsetof(snd_pcm_ioplug_callback_t, f))
IO(version); IO(name); IO(flags); IO(poll_fd); IO(poll_events); IO(mmap_rw); IO(callback); IO(private_data); IO(pcm);
IO(stream); IO(state); IO(appl_ptr); IO(hw_ptr); IO(nonblock); IO(access); IO(format); IO(channels); IO(rate);
IO(period_size); IO(buffer_size);
SAME(sizeof(T_ioplug_t), sizeof(snd_pcm_ioplug_t));
CB(start); CB(stop); CB(pointer); CB(transfer); CB(close); CB(hw_params); CB(hw_free); CB(sw_params); CB(prepare);
CB(drain); CB(pause); CB(resume); CB(poll_descriptors_count); CB(poll_descriptors); CB(poll_revents);
_Static_assert(sizeof(T_cb_t) >= sizeof(snd_pcm_ioplug_callback_t), "callbacks");
SAME(offsetof(T_area_t, first), offsetof(snd_pcm_channel_area_t, first)); SAME(offsetof(T_area_t, step), offsetof(snd_pcm_channel_area_t, step));
SAME(PLAYBACK, SND_PCM_STREAM_PLAYBACK); SAME(CAPTURE, SND_PCM_STREAM_CAPTURE); SAME(STATE_DRAINING, SND_PCM_STATE_DRAINING);
SAME(ACCESS_MMAP_INTERLEAVED, SND_PCM_ACCESS_MMAP_INTERLEAVED); SAME(ACCESS_RW_INTERLEAVED, SND_PCM_ACCESS_RW_INTERLEAVED);
SAME(FORMAT_S16_LE, SND_PCM_FORMAT_S16_LE);
SAME(HW_ACCESS, SND_PCM_IOPLUG_HW_ACCESS); SAME(HW_FORMAT, SND_PCM_IOPLUG_HW_FORMAT); SAME(HW_CHANNELS, SND_PCM_IOPLUG_HW_CHANNELS);
SAME(HW_RATE, SND_PCM_IOPLUG_HW_RATE); SAME(HW_PERIOD_BYTES, SND_PCM_IOPLUG_HW_PERIOD_BYTES); SAME(HW_PERIODS, SND_PCM_IOPLUG_HW_PERIODS);
SAME(IOPLUG_VERSION, SND_PCM_IOPLUG_VERSION);
