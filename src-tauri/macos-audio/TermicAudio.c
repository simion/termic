// Termic Audio: a CoreAudio HAL plug-in with one device, "Termic Audio".
// Its microphone plays samples Termic hands it through a custom property
// ('tfed', CFData of mono float32 at 48 kHz); what apps play into its
// speaker is buffered for Termic to take ('tdrn', CFData of the same).
// Nothing is ever played to an output device on the way in, so a voice
// processing unit (Claude Code's /voice call) has no echo reference for it:
// the same speech played into a loopback device (BlackHole) is cancelled
// to -70 dB and below, this way it arrives at full level.
//
// Built by build.rs, embedded and installed by src/voice_audio.rs.
#include <CoreAudio/AudioServerPlugIn.h>
#include <mach/mach_time.h>
#include <os/lock.h>
#include <string.h>

enum { kPlugIn = kAudioObjectPlugInObject, kDevice = 2, kStreamIn = 3, kStreamOut = 4 };
#define kRate 48000.0
#define kChans 2
#define kPeriod 16384
#define kRingCap (48000 * 4)
#define kInMax 14400 /* at most 0.3 s queued for the mic: a call stays that close behind */
#define kSelFeed 'tfed'
#define kSelDrain 'tdrn'
#define kUID CFSTR("TermicAudio_UID")

typedef struct { float d[kRingCap]; UInt32 r, w, n; } Ring;
static Ring gIn, gOut;
static os_unfair_lock gLock = OS_UNFAIR_LOCK_INIT;
static AudioServerPlugInHostRef gHost;
static UInt32 gRefs;
static UInt32 gRunning;
static Float64 gTicksPerFrame;
static UInt64 gAnchor, gStamps;

static void push(Ring *q, const float *s, UInt32 c, UInt32 max) {
  for (UInt32 i = 0; i < c; i++) {
    if (q->n >= max) { q->r = (q->r + 1) % kRingCap; q->n--; }
    q->d[q->w] = s[i]; q->w = (q->w + 1) % kRingCap; q->n++;
  }
}
static UInt32 pop(Ring *q, float *s, UInt32 c) {
  UInt32 k = c < q->n ? c : q->n;
  for (UInt32 i = 0; i < k; i++) { s[i] = q->d[q->r]; q->r = (q->r + 1) % kRingCap; }
  q->n -= k;
  return k;
}

static AudioStreamBasicDescription fmt(void) {
  AudioStreamBasicDescription f = {0};
  f.mSampleRate = kRate; f.mFormatID = kAudioFormatLinearPCM;
  f.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagsNativeEndian | kAudioFormatFlagIsPacked;
  f.mBytesPerPacket = f.mBytesPerFrame = 4 * kChans; f.mFramesPerPacket = 1;
  f.mChannelsPerFrame = kChans; f.mBitsPerChannel = 32;
  return f;
}

// One routine answers both "how big" (out == NULL) and "what".
#define RET(T, v) do { *size = sizeof(T); if (out) { if (cap < sizeof(T)) return kAudioHardwareBadPropertySizeError; *(T *)out = (v); } return 0; } while (0)
static OSStatus prop(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 qsz, const void *q,
                     UInt32 cap, UInt32 *size, void *out) {
  AudioObjectPropertySelector s = a->mSelector;
  if (obj == kPlugIn) switch (s) {
    case kAudioObjectPropertyBaseClass: RET(AudioClassID, kAudioObjectClassID);
    case kAudioObjectPropertyClass: RET(AudioClassID, kAudioPlugInClassID);
    case kAudioObjectPropertyOwner: RET(AudioObjectID, kAudioObjectUnknown);
    case kAudioObjectPropertyManufacturer: RET(CFStringRef, CFSTR("Termic"));
    case kAudioObjectPropertyOwnedObjects:
    case kAudioPlugInPropertyDeviceList: RET(AudioObjectID, kDevice);
    case kAudioPlugInPropertyResourceBundle: RET(CFStringRef, CFSTR(""));
    case kAudioPlugInPropertyTranslateUIDToDevice:
      RET(AudioObjectID, (qsz == sizeof(CFStringRef) && q && CFEqual(*(CFStringRef *)q, kUID)) ? kDevice : kAudioObjectUnknown);
  }
  if (obj == kDevice) {
    Boolean in = a->mScope == kAudioObjectPropertyScopeInput, outS = a->mScope == kAudioObjectPropertyScopeOutput;
    switch (s) {
    case kAudioObjectPropertyBaseClass: RET(AudioClassID, kAudioObjectClassID);
    case kAudioObjectPropertyClass: RET(AudioClassID, kAudioDeviceClassID);
    case kAudioObjectPropertyOwner: RET(AudioObjectID, kPlugIn);
    case kAudioObjectPropertyName: RET(CFStringRef, CFSTR("Termic Audio"));
    case kAudioObjectPropertyManufacturer: RET(CFStringRef, CFSTR("Termic"));
    case kAudioDevicePropertyDeviceUID: RET(CFStringRef, kUID);
    case kAudioDevicePropertyModelUID: RET(CFStringRef, CFSTR("TermicAudio_ModelUID"));
    case kAudioDevicePropertyTransportType: RET(UInt32, kAudioDeviceTransportTypeVirtual);
    case kAudioDevicePropertyRelatedDevices: RET(AudioObjectID, kDevice);
    case kAudioDevicePropertyClockDomain: RET(UInt32, 0);
    case kAudioDevicePropertyDeviceIsAlive: RET(UInt32, 1);
    case kAudioDevicePropertyDeviceIsRunning: RET(UInt32, gRunning > 0);
    case kAudioDevicePropertyDeviceCanBeDefaultDevice: RET(UInt32, 1);
    case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice: RET(UInt32, 0);
    case kAudioDevicePropertyLatency: RET(UInt32, 0);
    case kAudioDevicePropertySafetyOffset: RET(UInt32, 0);
    case kAudioDevicePropertyNominalSampleRate: RET(Float64, kRate);
    case kAudioDevicePropertyAvailableNominalSampleRates: RET(AudioValueRange, ((AudioValueRange){kRate, kRate}));
    case kAudioDevicePropertyIsHidden: RET(UInt32, 0);
    case kAudioDevicePropertyZeroTimeStampPeriod: RET(UInt32, kPeriod);
    case kAudioDevicePropertyClockIsStable: RET(UInt32, 1);
    case kAudioDevicePropertyClockAlgorithm: RET(UInt32, kAudioDeviceClockAlgorithmSimpleIIR);
    case kAudioObjectPropertyControlList: *size = 0; return 0;
    case kAudioDevicePropertyPreferredChannelsForStereo:
      *size = 2 * sizeof(UInt32);
      if (out) { if (cap < *size) return kAudioHardwareBadPropertySizeError; ((UInt32 *)out)[0] = 1; ((UInt32 *)out)[1] = 2; }
      return 0;
    case kAudioObjectPropertyOwnedObjects:
    case kAudioDevicePropertyStreams: {
      AudioObjectID ids[2]; UInt32 n = 0;
      if (!outS) ids[n++] = kStreamIn;
      if (!in) ids[n++] = kStreamOut;
      *size = n * sizeof(AudioObjectID);
      if (out) { if (cap < *size) return kAudioHardwareBadPropertySizeError; memcpy(out, ids, *size); }
      return 0;
    }
    case kAudioObjectPropertyCustomPropertyInfoList: {
      AudioServerPlugInCustomPropertyInfo info[2] = {
        {kSelFeed, kAudioServerPlugInCustomPropertyDataTypeCFPropertyList, kAudioServerPlugInCustomPropertyDataTypeNone},
        {kSelDrain, kAudioServerPlugInCustomPropertyDataTypeCFPropertyList, kAudioServerPlugInCustomPropertyDataTypeNone}};
      *size = sizeof info;
      if (out) { if (cap < *size) return kAudioHardwareBadPropertySizeError; memcpy(out, info, *size); }
      return 0;
    }
    case kSelFeed: RET(CFPropertyListRef, NULL);
    case kSelDrain: {
      if (!out) { *size = sizeof(CFPropertyListRef); return 0; }
      static float tmp[kRingCap];
      os_unfair_lock_lock(&gLock);
      UInt32 k = pop(&gOut, tmp, kRingCap);
      os_unfair_lock_unlock(&gLock);
      RET(CFPropertyListRef, CFDataCreate(NULL, (const UInt8 *)tmp, k * sizeof(float)));
    }
    }
  }
  if (obj == kStreamIn || obj == kStreamOut) {
    Boolean input = obj == kStreamIn;
    switch (s) {
    case kAudioObjectPropertyBaseClass: RET(AudioClassID, kAudioObjectClassID);
    case kAudioObjectPropertyClass: RET(AudioClassID, kAudioStreamClassID);
    case kAudioObjectPropertyOwner: RET(AudioObjectID, kDevice);
    case kAudioObjectPropertyOwnedObjects: *size = 0; return 0;
    case kAudioStreamPropertyIsActive: RET(UInt32, 1);
    case kAudioStreamPropertyDirection: RET(UInt32, input ? 1 : 0);
    case kAudioStreamPropertyTerminalType: RET(UInt32, input ? kAudioStreamTerminalTypeMicrophone : kAudioStreamTerminalTypeSpeaker);
    case kAudioStreamPropertyStartingChannel: RET(UInt32, 1);
    case kAudioStreamPropertyLatency: RET(UInt32, 0);
    case kAudioStreamPropertyVirtualFormat:
    case kAudioStreamPropertyPhysicalFormat: RET(AudioStreamBasicDescription, fmt());
    case kAudioStreamPropertyAvailableVirtualFormats:
    case kAudioStreamPropertyAvailablePhysicalFormats:
      RET(AudioStreamRangedDescription, ((AudioStreamRangedDescription){fmt(), {kRate, kRate}}));
    }
  }
  return kAudioHardwareUnknownPropertyError;
}

static HRESULT QueryInterface(void *, REFIID, LPVOID *);
static ULONG AddRef(void *d) { return ++gRefs; }
static ULONG Release(void *d) { return gRefs ? --gRefs : 0; }
static OSStatus Initialize(AudioServerPlugInDriverRef d, AudioServerPlugInHostRef h) {
  gHost = h;
  mach_timebase_info_data_t tb; mach_timebase_info(&tb);
  gTicksPerFrame = (1e9 * tb.denom / tb.numer) / kRate;
  return 0;
}
static OSStatus CreateDevice(AudioServerPlugInDriverRef d, CFDictionaryRef desc, const AudioServerPlugInClientInfo *c, AudioObjectID *o) { return kAudioHardwareUnsupportedOperationError; }
static OSStatus DestroyDevice(AudioServerPlugInDriverRef d, AudioObjectID o) { return kAudioHardwareUnsupportedOperationError; }
static OSStatus AddClient(AudioServerPlugInDriverRef d, AudioObjectID o, const AudioServerPlugInClientInfo *c) { return 0; }
static OSStatus RemoveClient(AudioServerPlugInDriverRef d, AudioObjectID o, const AudioServerPlugInClientInfo *c) { return 0; }
static OSStatus PerformChange(AudioServerPlugInDriverRef d, AudioObjectID o, UInt64 a, void *i) { return 0; }
static OSStatus AbortChange(AudioServerPlugInDriverRef d, AudioObjectID o, UInt64 a, void *i) { return 0; }

static Boolean HasProperty(AudioServerPlugInDriverRef d, AudioObjectID obj, pid_t pid, const AudioObjectPropertyAddress *a) {
  UInt32 sz; return prop(obj, a, 0, NULL, 0, &sz, NULL) == 0;
}
static OSStatus IsSettable(AudioServerPlugInDriverRef d, AudioObjectID obj, pid_t pid, const AudioObjectPropertyAddress *a, Boolean *o) {
  UInt32 sz; OSStatus e = prop(obj, a, 0, NULL, 0, &sz, NULL);
  if (e) return e;
  *o = obj == kDevice && a->mSelector == kSelFeed;
  return 0;
}
static OSStatus GetSize(AudioServerPlugInDriverRef d, AudioObjectID obj, pid_t pid, const AudioObjectPropertyAddress *a, UInt32 qs, const void *q, UInt32 *o) {
  return prop(obj, a, qs, q, 0, o, NULL);
}
static OSStatus GetData(AudioServerPlugInDriverRef d, AudioObjectID obj, pid_t pid, const AudioObjectPropertyAddress *a, UInt32 qs, const void *q, UInt32 cap, UInt32 *sz, void *o) {
  return prop(obj, a, qs, q, cap, sz, o);
}
static OSStatus SetData(AudioServerPlugInDriverRef d, AudioObjectID obj, pid_t pid, const AudioObjectPropertyAddress *a, UInt32 qs, const void *q, UInt32 sz, const void *data) {
  if (obj != kDevice || a->mSelector != kSelFeed) return kAudioHardwareUnsupportedOperationError;
  if (sz < sizeof(CFPropertyListRef) || !data) return kAudioHardwareBadPropertySizeError;
  CFTypeRef v = *(CFPropertyListRef *)data;
  if (!v || CFGetTypeID(v) != CFDataGetTypeID()) return kAudioHardwareIllegalOperationError;
  os_unfair_lock_lock(&gLock);
  push(&gIn, (const float *)CFDataGetBytePtr(v), (UInt32)(CFDataGetLength(v) / sizeof(float)), kInMax);
  os_unfair_lock_unlock(&gLock);
  return 0;
}

static OSStatus StartIO(AudioServerPlugInDriverRef d, AudioObjectID o, UInt32 c) {
  if (gRunning++ == 0) { gAnchor = mach_absolute_time(); gStamps = 0; }
  return 0;
}
static OSStatus StopIO(AudioServerPlugInDriverRef d, AudioObjectID o, UInt32 c) {
  if (gRunning) gRunning--;
  return 0;
}
static OSStatus ZeroTimeStamp(AudioServerPlugInDriverRef d, AudioObjectID o, UInt32 c, Float64 *st, UInt64 *ht, UInt64 *seed) {
  Float64 ticks = gTicksPerFrame * kPeriod;
  if (gAnchor + (UInt64)((gStamps + 1) * ticks) <= mach_absolute_time()) gStamps++;
  *st = gStamps * kPeriod;
  *ht = gAnchor + (UInt64)(gStamps * ticks);
  *seed = 1;
  return 0;
}
static OSStatus WillDo(AudioServerPlugInDriverRef d, AudioObjectID o, UInt32 c, UInt32 op, Boolean *will, Boolean *inPlace) {
  *will = op == kAudioServerPlugInIOOperationReadInput || op == kAudioServerPlugInIOOperationWriteMix;
  *inPlace = true;
  return 0;
}
static OSStatus BeginIO(AudioServerPlugInDriverRef d, AudioObjectID o, UInt32 c, UInt32 op, UInt32 n, const AudioServerPlugInIOCycleInfo *i) { return 0; }
static OSStatus EndIO(AudioServerPlugInDriverRef d, AudioObjectID o, UInt32 c, UInt32 op, UInt32 n, const AudioServerPlugInIOCycleInfo *i) { return 0; }
static OSStatus DoIO(AudioServerPlugInDriverRef d, AudioObjectID dev, AudioObjectID stream, UInt32 c, UInt32 op, UInt32 n,
                     const AudioServerPlugInIOCycleInfo *i, void *buf, void *sec) {
  float *f = buf; float mono[4096];
  if (n > 4096) n = 4096;
  if (op == kAudioServerPlugInIOOperationReadInput && stream == kStreamIn) {
    os_unfair_lock_lock(&gLock);
    UInt32 k = pop(&gIn, mono, n);
    os_unfair_lock_unlock(&gLock);
    for (UInt32 j = 0; j < n; j++) { float v = j < k ? mono[j] : 0; f[2 * j] = f[2 * j + 1] = v; }
  } else if (op == kAudioServerPlugInIOOperationWriteMix && stream == kStreamOut) {
    for (UInt32 j = 0; j < n; j++) mono[j] = 0.5f * (f[2 * j] + f[2 * j + 1]);
    os_unfair_lock_lock(&gLock);
    push(&gOut, mono, n, kRingCap);
    os_unfair_lock_unlock(&gLock);
  }
  return 0;
}

static AudioServerPlugInDriverInterface gInterface = {
  NULL, QueryInterface, AddRef, Release, Initialize, CreateDevice, DestroyDevice, AddClient, RemoveClient,
  PerformChange, AbortChange, HasProperty, IsSettable, GetSize, GetData, SetData, StartIO, StopIO,
  ZeroTimeStamp, WillDo, BeginIO, DoIO, EndIO};
static AudioServerPlugInDriverInterface *gInterfacePtr = &gInterface;
static AudioServerPlugInDriverRef gDriver = &gInterfacePtr;

static HRESULT QueryInterface(void *d, REFIID iid, LPVOID *o) {
  CFUUIDRef u = CFUUIDCreateFromUUIDBytes(NULL, iid);
  Boolean ok = CFEqual(u, IUnknownUUID) || CFEqual(u, kAudioServerPlugInDriverInterfaceUUID);
  CFRelease(u);
  if (!ok) return E_NOINTERFACE;
  gRefs++; *o = gDriver;
  return S_OK;
}

void *TermicAudio_Create(CFAllocatorRef a, CFUUIDRef type) {
  return CFEqual(type, kAudioServerPlugInTypeUUID) ? gDriver : NULL;
}
