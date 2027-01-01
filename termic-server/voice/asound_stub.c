/* Only linked against: the plugin then asks for the system's libasound.so.2. */
#define S(n) void n(void) {}
S(snd_pcm_ioplug_create) S(snd_pcm_ioplug_delete) S(snd_pcm_ioplug_set_param_list) S(snd_pcm_ioplug_set_param_minmax)
S(snd_pcm_avail_update) S(snd_config_search) S(snd_config_get_string)
