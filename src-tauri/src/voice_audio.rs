//! Termic Audio, the Mac's end of a phone talking to Claude Code's own voice
//! (docs/remote.md, "Voice"). A CoreAudio device (macos-audio/, a HAL
//! plug-in) whose microphone plays what the phone hears. Claude Code records
//! the DEFAULT input, so while a phone talks the default input points here,
//! and is put back when it stops. What Claude says on a call is taken from
//! Claude Code's own process (a process tap, macOS 14.2 and later), muted
//! on the Mac meanwhile: the Mac's speakers and every other app's sound
//! stay as they were.
//!
//! Why a device of our own and not a loopback (BlackHole): a call runs
//! through macOS voice processing, which cancels anything some app is
//! playing. Speech played into a loopback arrives at -70 dB and below; the
//! same speech handed to this device's microphone arrives at full level.

#[cfg(target_os = "macos")]
mod mac {
    use core_foundation::base::TCFType;
    use core_foundation::data::{CFData, CFDataRef};
    use core_foundation::string::{CFString, CFStringRef};
    use std::ffi::c_void;
    use std::sync::Mutex;

    #[repr(C)]
    struct Addr {
        selector: u32,
        scope: u32,
        element: u32,
    }
    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyData(obj: u32, a: *const Addr, qs: u32, q: *const c_void, size: *mut u32, data: *mut c_void) -> i32;
        fn AudioObjectSetPropertyData(obj: u32, a: *const Addr, qs: u32, q: *const c_void, size: u32, data: *const c_void) -> i32;
    }
    const fn cc(s: &[u8; 4]) -> u32 {
        u32::from_be_bytes(*s)
    }
    const SYSTEM: u32 = 1;
    const GLOBAL: u32 = cc(b"glob");
    const fn addr(selector: u32) -> Addr {
        Addr { selector, scope: GLOBAL, element: 0 }
    }
    const UID: &str = "TermicAudio_UID";
    /// The plug-in's custom properties: mic samples in, speaker samples out.
    const FEED: u32 = cc(b"tfed");
    const DEFAULT_IN: u32 = cc(b"dIn ");
    const DEFAULT_OUT: u32 = cc(b"dOut");

    const PLIST: &str = include_str!("../macos-audio/Info.plist");
    const BINARY: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/TermicAudio"));
    const INSTALLED: &str = "/Library/Audio/Plug-Ins/HAL/TermicAudio.driver";

    /// The device, when coreaudiod has it.
    pub fn device() -> Option<u32> {
        by_uid(UID)
    }

    /// A device by its UID (stable across restarts, unlike its id).
    fn by_uid(uid: &str) -> Option<u32> {
        let uid = CFString::new(uid);
        let r: CFStringRef = uid.as_concrete_TypeRef();
        let mut id = 0u32;
        let mut size = 4u32;
        let a = addr(cc(b"uidd"));
        let e = unsafe {
            AudioObjectGetPropertyData(SYSTEM, &a, std::mem::size_of::<CFStringRef>() as u32, &r as *const _ as *const c_void, &mut size, &mut id as *mut _ as *mut c_void)
        };
        (e == 0 && id != 0).then_some(id)
    }

    /// The installed plug-in is this build's (its Info.plist is ours).
    pub fn installed_current() -> bool {
        device().is_some() && std::fs::read_to_string(format!("{INSTALLED}/Contents/Info.plist")).is_ok_and(|p| p == PLIST)
    }

    fn get_default(sel: u32) -> Option<u32> {
        let mut id = 0u32;
        let mut size = 4u32;
        let e = unsafe { AudioObjectGetPropertyData(SYSTEM, &addr(sel), 0, std::ptr::null(), &mut size, &mut id as *mut _ as *mut c_void) };
        (e == 0).then_some(id)
    }
    fn set_default(sel: u32, id: u32) -> bool {
        unsafe { AudioObjectSetPropertyData(SYSTEM, &addr(sel), 0, std::ptr::null(), 4, &id as *const _ as *const c_void) == 0 }
    }

    /// The Mac's default input pointed at Termic Audio, put back on drop. Only what this changed is put back, and only if the
    /// user has not picked another device meanwhile.
    /// A device's UID.
    fn uid_of(id: u32) -> Option<String> {
        let mut r: CFStringRef = std::ptr::null();
        let mut size = std::mem::size_of::<CFStringRef>() as u32;
        let e = unsafe { AudioObjectGetPropertyData(id, &addr(cc(b"uid ")), 0, std::ptr::null(), &mut size, &mut r as *mut _ as *mut c_void) };
        (e == 0 && !r.is_null()).then(|| unsafe { CFString::wrap_under_create_rule(r) }.to_string())
    }

    /// The input a session replaced, by UID, kept on disk while it runs: a
    /// Termic that dies mid-session (quit, crash, update) never runs the
    /// Drop, and the Mac's microphone stayed Termic Remote Voice for good,
    /// since every later session found it already the default and so had
    /// nothing to put back. The next session (or launch) restores it.
    fn left_behind() -> Option<std::path::PathBuf> {
        dirs::home_dir().map(|h| h.join("Library/Caches/termic-voice-input"))
    }

    /// The Mac's input left on Termic Remote Voice by a session that never
    /// ended: put back what it replaced. At launch and before a session.
    pub fn restore_left_behind() {
        let Some(f) = left_behind() else { return };
        let Ok(uid) = std::fs::read_to_string(&f) else { return };
        if let (Some(dev), Some(was)) = (device(), by_uid(uid.trim())) {
            if get_default(DEFAULT_IN) == Some(dev) && was != dev {
                set_default(DEFAULT_IN, was);
            }
        }
        let _ = std::fs::remove_file(f);
    }

    /// The default input's id, for a test.
    #[cfg(test)]
    pub fn mac_test_default_in() -> fn() -> Option<u32> {
        || get_default(DEFAULT_IN)
    }

    /// Exact timers while a voice session runs. With the Mac locked, or no
    /// Termic window in view, macOS naps the app and stretches its timers: the
    /// 40 ms repeat of the held key came every 235 ms, Claude Code took it for
    /// typed spaces and never opened the microphone. A phone talks to a Mac
    /// nobody is at, so that is the usual case.
    pub struct Awake(objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>);
    impl Awake {
        pub fn hold() -> Awake {
            use objc2_foundation::{ns_string, NSActivityOptions, NSProcessInfo};
            Awake(NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                NSActivityOptions::UserInitiated | NSActivityOptions::LatencyCritical,
                ns_string!("A phone is talking to an agent"),
            ))
        }
    }
    impl Drop for Awake {
        fn drop(&mut self) {
            unsafe { objc2_foundation::NSProcessInfo::processInfo().endActivity(&self.0) };
        }
    }

    pub struct Defaults {
        dev: u32,
        was: Vec<(u32, u32)>,
    }
    impl Defaults {
        pub fn take() -> Result<Defaults, String> {
            let dev = device().ok_or("Termic Remote Voice is not installed")?;
            restore_left_behind();
            let mut d = Defaults { dev, was: Vec::new() };
            for sel in [DEFAULT_IN] {
                let was = get_default(sel).ok_or("could not read the Mac's sound settings")?;
                if was != dev {
                    if let (Some(f), Some(uid)) = (left_behind(), uid_of(was)) {
                        let _ = std::fs::write(f, uid);
                    }
                    if !set_default(sel, dev) {
                        return Err("could not switch the Mac's microphone to Termic Remote Voice".into());
                    }
                    d.was.push((sel, was));
                }
            }
            Ok(d)
        }
    }
    impl Drop for Defaults {
        fn drop(&mut self) {
            for &(sel, was) in &self.was {
                if get_default(sel) == Some(self.dev) {
                    set_default(sel, was);
                }
            }
            if !self.was.is_empty() {
                if let Some(f) = left_behind() {
                    let _ = std::fs::remove_file(f);
                }
            }
        }
    }

    /// The last 16 kHz sample fed, for the next chunk's interpolation, and
    /// the drained 48 kHz samples not yet a whole group of three.
    static FEED_LAST: Mutex<f32> = Mutex::new(0.0);

    /// The phone's microphone into Termic Audio's: 16 kHz i16 to the
    /// device's 48 kHz float, linearly.
    pub fn feed(pcm: &[i16]) {
        let Some(dev) = device() else { return };
        let mut last = FEED_LAST.lock().unwrap();
        let up = super::upsample(pcm, &mut last);
        let data = CFData::from_buffer(bytemuck_f32(&up));
        let r: CFDataRef = data.as_concrete_TypeRef();
        unsafe {
            AudioObjectSetPropertyData(dev, &addr(FEED), 0, std::ptr::null(), std::mem::size_of::<CFDataRef>() as u32, &r as *const _ as *const c_void);
        }
    }

    /// Process taps exist (macOS 14.2 and later): a phone can call.
    pub fn calls_supported() -> bool {
        objc2::runtime::AnyClass::get(c"CATapDescription").is_some()
    }

    /// The audio objects of these processes, for those that have one (a
    /// process gets one once it opens audio).
    pub fn audio_processes(pids: &[u32]) -> Vec<u32> {
        let a = addr(cc(b"id2p"));
        let mut out: Vec<u32> = pids
            .iter()
            .filter_map(|&pid| {
                let pid = pid as i32;
                let (mut id, mut size) = (0u32, 4u32);
                let e = unsafe { AudioObjectGetPropertyData(SYSTEM, &a, 4, &pid as *const _ as *const c_void, &mut size, &mut id as *mut _ as *mut c_void) };
                (e == 0 && id != 0).then_some(id)
            })
            .collect();
        out.sort_unstable();
        out
    }

    #[repr(C)]
    struct Buffer {
        channels: u32,
        size: u32,
        data: *const f32,
    }
    #[repr(C)]
    struct BufferList {
        count: u32,
        first: Buffer,
    }
    #[repr(C)]
    #[derive(Default)]
    struct Asbd {
        rate: f64,
        format: u32,
        flags: u32,
        bytes_per_packet: u32,
        frames_per_packet: u32,
        bytes_per_frame: u32,
        channels: u32,
        bits: u32,
        reserved: u32,
    }
    type IoProc = extern "C" fn(u32, *const c_void, *const BufferList, *const c_void, *mut c_void, *const c_void, *mut c_void) -> i32;
    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioHardwareCreateProcessTap(desc: *mut objc2::runtime::AnyObject, out: *mut u32) -> i32;
        fn AudioHardwareDestroyProcessTap(tap: u32) -> i32;
        fn AudioHardwareCreateAggregateDevice(desc: core_foundation::dictionary::CFDictionaryRef, out: *mut u32) -> i32;
        fn AudioHardwareDestroyAggregateDevice(dev: u32) -> i32;
        fn AudioDeviceCreateIOProcID(dev: u32, p: IoProc, data: *mut c_void, id: *mut *mut c_void) -> i32;
        fn AudioDeviceDestroyIOProcID(dev: u32, id: *mut c_void) -> i32;
        fn AudioDeviceStart(dev: u32, id: *mut c_void) -> i32;
        fn AudioDeviceStop(dev: u32, id: *mut c_void) -> i32;
    }

    /// What the tap heard, mono at the tap's rate. The IO thread never
    /// waits: a held lock drops that buffer.
    struct Heard(Mutex<Vec<f32>>);

    extern "C" fn heard(_: u32, _: *const c_void, input: *const BufferList, _: *const c_void, _: *mut c_void, _: *const c_void, me: *mut c_void) -> i32 {
        let (Some(list), Some(me)) = (unsafe { input.as_ref() }, unsafe { (me as *const Heard).as_ref() }) else { return 0 };

        let bufs = unsafe { std::slice::from_raw_parts(&list.first as *const Buffer, list.count as usize) };
        let Some(first) = bufs.first().filter(|b| !b.data.is_null() && b.channels > 0) else { return 0 };
        let Ok(mut out) = me.0.try_lock() else { return 0 };
        if bufs.len() == 1 {
            // Interleaved: each frame's channels, averaged.
            let ch = first.channels as usize;
            let s = unsafe { std::slice::from_raw_parts(first.data, first.size as usize / 4) };
            out.extend(s.chunks_exact(ch).map(|f| f.iter().sum::<f32>() / ch as f32));
        } else {
            // One buffer a channel.
            let n = first.size as usize / 4;
            let chans: Vec<&[f32]> = bufs.iter().filter(|b| !b.data.is_null()).map(|b| unsafe { std::slice::from_raw_parts(b.data, (b.size as usize / 4).min(n)) }).collect();
            out.extend((0..n).map(|i| chans.iter().map(|c| c.get(i).copied().unwrap_or(0.0)).sum::<f32>() / chans.len() as f32));
        }
        0
    }

    /// Claude Code's voice, taken from its processes and muted on the Mac
    /// while this lives (a private tap through a private aggregate device).
    pub struct ClaudeVoice {
        tap: u32,
        agg: u32,
        io: *mut c_void,
        heard: *const Heard,
        rate: f64,
        rest: Vec<f32>,
        pos: f64,
    }
    // The raw pointers are CoreAudio handles and our own Arc, used from one thread.
    unsafe impl Send for ClaudeVoice {}

    impl ClaudeVoice {
        pub fn open(procs: Vec<u32>) -> Result<ClaudeVoice, String> {
            use core_foundation::array::CFArray;
            use core_foundation::base::CFType;
            use core_foundation::boolean::CFBoolean;
            use core_foundation::dictionary::CFDictionary;
            use objc2::msg_send;
            use objc2::runtime::{AnyClass, AnyObject, Bool};
            use objc2_foundation::{NSArray, NSNumber, NSString};

            let cls = AnyClass::get(c"CATapDescription").ok_or("calls from the phone need macOS 14.2 or later")?;
            // The HAL's notifications on its own thread, not a run loop
            // this thread may never spin (kAudioHardwarePropertyRunLoop).
            let none: *const c_void = std::ptr::null();
            unsafe { AudioObjectSetPropertyData(SYSTEM, &addr(cc(b"rnlp")), 0, std::ptr::null(), std::mem::size_of::<*const c_void>() as u32, &none as *const _ as *const c_void) };
            let nums: Vec<_> = procs.iter().map(|&p| NSNumber::new_u32(p)).collect();
            let list = NSArray::from_retained_slice(&nums);
            let (tap, uuid) = unsafe {
                let desc: *mut AnyObject = msg_send![cls, alloc];
                let desc: *mut AnyObject = msg_send![desc, initStereoMixdownOfProcesses: &*list];
                if desc.is_null() {
                    return Err("could not describe the tap".into());
                }
                // CATapMutedWhenTapped: silent on the Mac while we read it.
                let () = msg_send![desc, setMuteBehavior: 2isize];
                let () = msg_send![desc, setPrivate: Bool::YES];
                let id: *mut AnyObject = msg_send![desc, UUID];
                let s: *mut NSString = msg_send![id, UUIDString];
                let uuid = (*s).to_string();
                let mut tap = 0u32;
                let e = AudioHardwareCreateProcessTap(desc, &mut tap);
                let () = msg_send![desc, release];
                if e != 0 {
                    return Err(format!("could not tap the agent's sound ({e}): allow Termic to record system audio in System Settings > Privacy & Security"));
                }
                (tap, uuid)
            };
            let mut me = ClaudeVoice { tap, agg: 0, io: std::ptr::null_mut(), heard: std::ptr::null(), rate: 48000.0, rest: Vec::new(), pos: 0.0 };
            let mut f = Asbd::default();
            let mut size = std::mem::size_of::<Asbd>() as u32;
            if unsafe { AudioObjectGetPropertyData(tap, &addr(cc(b"tfmt")), 0, std::ptr::null(), &mut size, &mut f as *mut _ as *mut c_void) } == 0 && f.rate > 0.0 {
                me.rate = f.rate;
            }
            // The aggregate is clocked by the Mac's speakers, the tap's
            // sound's own destination.
            let out_uid = get_default(DEFAULT_OUT).and_then(device_uid).ok_or("could not read the Mac's speakers")?;
            let s = |v: &str| CFString::new(v).as_CFType();
            let sub = CFDictionary::from_CFType_pairs(&[(CFString::new("uid"), s(&out_uid))]);
            let tapd = CFDictionary::from_CFType_pairs(&[(CFString::new("uid"), s(&uuid)), (CFString::new("drift"), CFBoolean::true_value().as_CFType())]);
            let pairs: Vec<(CFString, CFType)> = vec![
                (CFString::new("name"), s("Termic call")),
                (CFString::new("uid"), s(&format!("dev.termic.call.{uuid}"))),
                (CFString::new("master"), s(&out_uid)),
                (CFString::new("private"), CFBoolean::true_value().as_CFType()),
                (CFString::new("stacked"), CFBoolean::false_value().as_CFType()),
                (CFString::new("tapautostart"), CFBoolean::true_value().as_CFType()),
                (CFString::new("subdevices"), CFArray::from_CFTypes(&[sub]).as_CFType()),
                (CFString::new("taps"), CFArray::from_CFTypes(&[tapd]).as_CFType()),
            ];
            let desc = CFDictionary::from_CFType_pairs(&pairs);
            if unsafe { AudioHardwareCreateAggregateDevice(desc.as_concrete_TypeRef(), &mut me.agg) } != 0 {
                return Err("could not set up the call's sound".into());
            }
            let heard = std::sync::Arc::into_raw(std::sync::Arc::new(Heard(Mutex::new(Vec::new()))));
            me.heard = heard;
            unsafe {
                let a = AudioDeviceCreateIOProcID(me.agg, heard_proc(), heard as *mut c_void, &mut me.io);
                let b = if a == 0 { AudioDeviceStart(me.agg, me.io) } else { 0 };
                if a != 0 || b != 0 {
                    return Err(format!("could not start the call's sound ({a}, {b})"));
                }
            }
            Ok(me)
        }

        /// What Claude said since the last call, at 16 kHz.
        pub fn take(&mut self) -> Vec<i16> {
            let Some(h) = (unsafe { self.heard.as_ref() }) else { return Vec::new() };
            let got = std::mem::take(&mut *h.0.lock().unwrap());
            if self.rate == 48000.0 {
                return super::downsample(&got, &mut self.rest);
            }
            // Another rate: linear, with the position carried over.
            self.rest.extend(got);
            let step = self.rate / 16000.0;
            let mut out = Vec::new();
            while self.pos + 1.0 < self.rest.len() as f64 {
                let i = self.pos as usize;
                let t = (self.pos - i as f64) as f32;
                let v = self.rest[i] + (self.rest[i + 1] - self.rest[i]) * t;
                out.push((v.clamp(-1.0, 1.0) * 32767.0) as i16);
                self.pos += step;
            }
            let used = (self.pos as usize).min(self.rest.len());
            self.rest.drain(..used);
            self.pos -= used as f64;
            out
        }
    }

    fn heard_proc() -> IoProc {
        heard
    }

    /// This binary, run as the capture process: `--termic-voice-tap <pid>...`.
    const TAP_ARG: &str = "--termic-voice-tap";

    /// The capture process's whole life: "ok" (or why not) on a line, then
    /// the voice as 16 kHz i16 until stdin or stdout closes. It never tears
    /// CoreAudio down: dying does that, and cannot deadlock.
    pub fn run_tap_if_requested() -> bool {
        use std::io::{Read, Write};
        let mut args = std::env::args().skip(1);
        if args.next().as_deref() != Some(TAP_ARG) {
            return false;
        }
        let pids: Vec<u32> = args.filter_map(|a| a.parse().ok()).collect();
        // Termic went (or crashed): so does this.
        std::thread::spawn(|| {
            let _ = std::io::stdin().read(&mut [0u8; 1]);
            unsafe { libc::_exit(0) }
        });
        let mut out = std::io::stdout();
        let mut voice = match ClaudeVoice::open(audio_processes(&pids)) {
            Ok(v) => v,
            Err(e) => {
                let _ = writeln!(out, "{e}").and_then(|_| out.flush());
                unsafe { libc::_exit(1) }
            }
        };
        let mut sent = writeln!(out, "ok").and_then(|_| out.flush());
        while sent.is_ok() {
            std::thread::sleep(std::time::Duration::from_millis(20));
            let pcm = voice.take();
            if !pcm.is_empty() {
                let bytes: Vec<u8> = pcm.iter().flat_map(|v| v.to_le_bytes()).collect();
                sent = out.write_all(&bytes).and_then(|_| out.flush());
            }
        }
        unsafe { libc::_exit(0) }
    }

    /// The agent's voice, captured by a process of its own. While macOS asks
    /// whether Termic may record system audio, every CoreAudio call about the
    /// tap waits for the answer, closing it included, and whoever is on the
    /// phone is not at the Mac to give it. In this process that hung the
    /// call's thread for good: a silent call, then every later one refused.
    /// A child is killed.
    pub struct Tap {
        pub procs: Vec<u32>,
        child: std::process::Child,
        heard: std::sync::Arc<Mutex<Vec<i16>>>,
    }

    impl Tap {
        /// `pids`: the agent's processes; `procs`: their audio objects.
        pub fn open(pids: &[u32], procs: Vec<u32>) -> Result<Tap, String> {
            use std::io::{BufRead, Read};
            use std::process::Stdio;
            let mut child = std::process::Command::new(tap_binary()?)
                .arg(TAP_ARG)
                .args(pids.iter().map(u32::to_string))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("could not start the call's sound: {e}"))?;
            let mut out = std::io::BufReader::new(child.stdout.take().expect("piped"));
            let heard = std::sync::Arc::new(Mutex::new(Vec::new()));
            // Owned from here: an early return kills it.
            let tap = Tap { procs, child, heard: heard.clone() };
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut first = String::new();
                let _ = out.read_line(&mut first);
                let ok = first.trim() == "ok";
                let _ = tx.send(first.trim().to_string());
                let mut buf = [0u8; 4096];
                let mut odd: Option<u8> = None;
                while ok {
                    let n = match out.read(&mut buf) {
                        Ok(n) if n > 0 => n,
                        _ => break,
                    };
                    let bytes: Vec<u8> = odd.take().into_iter().chain(buf[..n].iter().copied()).collect();
                    if bytes.len() % 2 == 1 {
                        odd = bytes.last().copied();
                    }
                    heard.lock().unwrap().extend(bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])));
                }
            });
            match rx.recv_timeout(std::time::Duration::from_secs(6)) {
                Ok(m) if m == "ok" => Ok(tap),
                Ok(m) if !m.is_empty() => Err(m),
                _ => Err(ASKING.into()),
            }
        }

        /// What the agent said since the last call, at 16 kHz.
        pub fn take(&mut self) -> Vec<i16> {
            std::mem::take(&mut *self.heard.lock().unwrap())
        }

        /// Still capturing: false once its process has died.
        pub fn alive(&mut self) -> bool {
            matches!(self.child.try_wait(), Ok(None))
        }

        #[cfg(test)]
        pub fn pid(&self) -> u32 {
            self.child.id()
        }
    }

    impl Drop for Tap {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    /// No answer in time (it takes about a second) is macOS asking. The phone
    /// knows "record system audio" and says what to do at the Mac.
    pub const ASKING: &str = "your Mac is asking to let Termic record system audio: allow it there, then call again";

    fn tap_binary() -> Result<std::path::PathBuf, String> {
        // The test binary has no such mode: the app's own, built beside it.
        if cfg!(test) {
            let me = std::env::current_exe().map_err(|e| e.to_string())?;
            return me.ancestors().nth(2).map(|d| d.join("termic")).ok_or_else(|| "no target directory".into());
        }
        std::env::current_exe().map_err(|e| e.to_string())
    }

    impl Drop for ClaudeVoice {
        fn drop(&mut self) {
            unsafe {
                if !self.io.is_null() {
                    AudioDeviceStop(self.agg, self.io);
                    AudioDeviceDestroyIOProcID(self.agg, self.io);
                }
                if self.agg != 0 {
                    AudioHardwareDestroyAggregateDevice(self.agg);
                }
                AudioHardwareDestroyProcessTap(self.tap);
                if !self.heard.is_null() {
                    drop(std::sync::Arc::from_raw(self.heard));
                }
            }
        }
    }

    fn device_uid(dev: u32) -> Option<String> {
        let mut r: CFStringRef = std::ptr::null();
        let mut size = std::mem::size_of::<CFStringRef>() as u32;
        let e = unsafe { AudioObjectGetPropertyData(dev, &addr(cc(b"uid ")), 0, std::ptr::null(), &mut size, &mut r as *mut _ as *mut c_void) };
        (e == 0 && !r.is_null()).then(|| unsafe { CFString::wrap_under_create_rule(r) }.to_string())
    }

    fn bytemuck_f32(v: &[f32]) -> &[u8] {
        unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, std::mem::size_of_val(v)) }
    }

    /// Install (or update) the plug-in. macOS asks the user for an
    /// administrator's password in its own dialog; restarting coreaudiod
    /// interrupts every sound on the Mac for a moment. Blocks until the
    /// device is there (or it failed).
    pub fn install() -> Result<(), String> {
        let tmp = std::env::temp_dir().join(format!("termic-audio-{}", std::process::id()));
        let bundle = tmp.join("TermicAudio.driver");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(bundle.join("Contents/MacOS")).map_err(|e| e.to_string())?;
        std::fs::write(bundle.join("Contents/Info.plist"), PLIST).map_err(|e| e.to_string())?;
        std::fs::write(bundle.join("Contents/MacOS/TermicAudio"), BINARY).map_err(|e| e.to_string())?;
        let src = bundle.to_string_lossy().replace('\'', "");
        let script = format!(
            "set -e; d='{INSTALLED}'; rm -rf \"$d\"; /usr/bin/ditto '{src}' \"$d\"; /usr/bin/codesign -f -s - \"$d\"; /usr/sbin/chown -R root:wheel \"$d\"; /usr/bin/killall coreaudiod"
        );
        let r = admin(&script, "Termic wants to install Termic Remote Voice, so your phone can talk to your agents on this Mac.");
        let _ = std::fs::remove_dir_all(&tmp);
        r?;
        // coreaudiod comes back by itself; the device appears with it.
        for _ in 0..40 {
            if device().is_some() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        Err("Termic Remote Voice did not appear after installing it".into())
    }

    /// Takes the device off this Mac (Settings > Mobile turns phone voice
    /// off). macOS asks for an administrator's password, as to install it.
    pub fn uninstall() -> Result<(), String> {
        admin(&format!("rm -rf '{INSTALLED}'; /usr/bin/killall coreaudiod"), "Termic wants to remove Termic Remote Voice from this Mac.")
    }

    /// A shell script run as root, behind macOS's own password dialog.
    fn admin(script: &str, prompt: &str) -> Result<(), String> {
        let apple = format!(
            "do shell script \"{}\" with prompt \"{prompt}\" with administrator privileges",
            script.replace('\\', "\\\\").replace('"', "\\\"")
        );
        let out = std::process::Command::new("/usr/bin/osascript").args(["-e", &apple]).output().map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr);
        Err(if err.contains("-128") { "cancelled on the Mac".into() } else { format!("failed: {}", err.trim()) })
    }
}

#[cfg(target_os = "macos")]
pub use mac::*;

/// Whether Termic may record system audio, which a phone's call needs to hear
/// the agent. macOS has no public way to read or ask it (only a tap that then
/// waits for the answer), so these are TCC's own two calls, looked up at run
/// time: gone in some later macOS, the answer is "unsupported" and calls work
/// as if this were not here.
#[cfg(target_os = "macos")]
mod system_audio {
    use block2::RcBlock;
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};
    use objc2::runtime::Bool;
    use std::ffi::{c_void, CStr};

    type Preflight = extern "C" fn(CFStringRef, *const c_void) -> i32;
    type Request = extern "C" fn(CFStringRef, *const c_void, *const c_void);

    fn symbol(name: &CStr) -> Option<*mut c_void> {
        let lib = unsafe { libc::dlopen(c"/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC".as_ptr(), libc::RTLD_LAZY) };
        if lib.is_null() {
            return None;
        }
        let f = unsafe { libc::dlsym(lib, name.as_ptr()) };
        (!f.is_null()).then_some(f)
    }

    fn service() -> CFString {
        CFString::new("kTCCServiceAudioCapture")
    }

    /// "granted", "denied", "ask" (never answered) or "unsupported".
    pub fn status() -> &'static str {
        if !super::mac::calls_supported() {
            return "unsupported";
        }
        let Some(f) = symbol(c"TCCAccessPreflight") else { return "unsupported" };
        let f: Preflight = unsafe { std::mem::transmute(f) };
        match f(service().as_concrete_TypeRef(), std::ptr::null()) {
            0 => "granted",
            1 => "denied",
            _ => "ask",
        }
    }

    /// Puts up macOS's prompt when it was never answered; the answer, or the
    /// standing one.
    pub fn request() -> &'static str {
        if status() != "ask" {
            return status();
        }
        let Some(f) = symbol(c"TCCAccessRequest") else { return "unsupported" };
        let f: Request = unsafe { std::mem::transmute(f) };
        let (tx, rx) = std::sync::mpsc::channel();
        let done = RcBlock::new(move |ok: Bool| {
            let _ = tx.send(ok.as_bool());
        });
        f(service().as_concrete_TypeRef(), std::ptr::null(), &*done as *const _ as *const c_void);
        // The prompt waits for a person; past this, report what stands.
        let _ = rx.recv_timeout(std::time::Duration::from_secs(300));
        status()
    }
}

/// Can a call from the phone hear the agent? Err says what to do at the Mac,
/// and has macOS ask there when it never has.
#[cfg(target_os = "macos")]
pub fn may_record_system_audio() -> Result<(), String> {
    match system_audio::status() {
        "ask" => {
            std::thread::spawn(system_audio::request);
            Err(ASKING.into())
        }
        "denied" => Err("Termic may not record system audio on your Mac: turn it on in System Settings > Privacy & Security".into()),
        _ => Ok(()),
    }
}

/// The same for system audio, asked beside the microphone while someone is at
/// the Mac: left to the first call, the prompt waited on a screen nobody saw.
#[tauri::command]
pub async fn voice_system_audio_permission(ask: bool) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || if ask { system_audio::request() } else { system_audio::status() }.to_string())
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = ask;
        Ok("unsupported".into())
    }
}

/// This app's own microphone permission: Claude Code runs under Termic, so a
/// voice session records through Termic's grant. Unasked, macOS puts up its
/// prompt on the first recording, which is usually a phone's dictation with
/// nobody at the Mac to answer it, and Claude Code records silence.
#[cfg(target_os = "macos")]
mod mic {
    use block2::RcBlock;
    use objc2::runtime::{AnyClass, Bool};
    use objc2::msg_send;
    use objc2_foundation::NSString;

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {}

    fn device() -> Option<&'static AnyClass> {
        AnyClass::get(c"AVCaptureDevice")
    }

    /// "granted", "denied" (or restricted) or "ask" (never asked).
    pub fn status() -> &'static str {
        let Some(cls) = device() else { return "ask" };
        // AVMediaTypeAudio.
        let audio = NSString::from_str("soun");
        let s: isize = unsafe { msg_send![cls, authorizationStatusForMediaType: &*audio] };
        match s {
            3 => "granted",
            0 => "ask",
            _ => "denied",
        }
    }

    /// Puts up macOS's prompt when it was never answered; the answer, or the
    /// standing one.
    pub fn request() -> &'static str {
        let Some(cls) = device() else { return "ask" };
        if status() != "ask" {
            return status();
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let done = RcBlock::new(move |ok: Bool| {
            let _ = tx.send(ok.as_bool());
        });
        let audio = NSString::from_str("soun");
        let () = unsafe { msg_send![cls, requestAccessForMediaType: &*audio, completionHandler: &*done] };
        // The prompt waits for a person; past this, report what stands.
        match rx.recv_timeout(std::time::Duration::from_secs(300)) {
            Ok(true) => "granted",
            Ok(false) => "denied",
            Err(_) => status(),
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn the_mic_status_is_one_of_three_answers() {
    // Status only: `request` would put up a prompt.
    assert!(["granted", "denied", "ask"].contains(&mic::status()));
}

/// Claude Code's voice is on in hold mode (its settings.json): pressing
/// its push-to-talk key dictates. `/voice hold` sets it, and it stays.
pub(crate) fn hold_mode_on() -> bool {
    let Some(home) = dirs::home_dir() else { return false };
    let dir = std::env::var_os("CLAUDE_CONFIG_DIR").map(std::path::PathBuf::from).unwrap_or_else(|| home.join(".claude"));
    std::fs::read_to_string(dir.join("settings.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .is_some_and(|v| v["voice"]["enabled"] == true && v["voice"]["mode"] == "hold")
}

/// Whether Claude Code dictates on its held key yet (the desktop's voice
/// buttons type `/voice hold` first when not).
#[tauri::command]
pub fn claude_voice_hold_on() -> bool {
    hold_mode_on()
}

/// Phone voice on this Mac (Settings > Mobile): "on" (Termic Remote Voice
/// installed and current), "update" (an older one installed), "off", or
/// "unsupported" off macOS. The device being there IS the setting.
#[tauri::command]
pub fn voice_device_status() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        return if installed_current() { "on" } else if device().is_some() { "update" } else { "off" };
    }
    #[allow(unreachable_code)]
    "unsupported"
}

/// Turns phone voice on (installs or updates the device) or off (removes
/// it). Blocks on macOS's password dialog, so off the main thread.
#[tauri::command]
pub async fn voice_device_set(on: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        return tauri::async_runtime::spawn_blocking(move || if on { install() } else { uninstall() }).await.map_err(|e| e.to_string())?;
    }
    #[allow(unreachable_code)]
    { let _ = on; Err("phone voice needs a Mac".into()) }
}

/// The microphone permission a phone's voice needs on this Mac (docs/remote.md,
/// "Voice"): "granted", "denied", "ask", or "unsupported" off macOS. `ask`
/// puts up macOS's prompt if it was never answered.
#[tauri::command]
pub async fn voice_mic_permission(ask: bool) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        return tauri::async_runtime::spawn_blocking(move || if ask { mic::request() } else { mic::status() }.to_string())
            .await
            .map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = ask;
        Ok("unsupported".into())
    }
}

/// 16 kHz to 48 kHz, linear between samples; `last` carries the previous
/// chunk's final sample so chunk edges do not click.
pub fn upsample(pcm: &[i16], last: &mut f32) -> Vec<f32> {
    let mut out = Vec::with_capacity(pcm.len() * 3);
    for &s in pcm {
        let v = s as f32 / 32768.0;
        for k in 1..=3 {
            out.push(*last + (v - *last) * k as f32 / 3.0);
        }
        *last = v;
    }
    out
}

/// 48 kHz to 16 kHz, the mean of each three (a crude low-pass, enough for a
/// voice); a partial group waits in `rest` for the next call.
pub fn downsample(samples: &[f32], rest: &mut Vec<f32>) -> Vec<i16> {
    rest.extend_from_slice(samples);
    let whole = rest.len() / 3 * 3;
    let out = rest[..whole].chunks_exact(3).map(|g| (((g[0] + g[1] + g[2]) / 3.0).clamp(-1.0, 1.0) * 32767.0) as i16).collect();
    rest.drain(..whole);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampling_round_trips() {
        let pcm: Vec<i16> = (0..160).map(|i| ((i as f32 / 10.0).sin() * 10000.0) as i16).collect();
        let mut last = 0.0;
        let up = upsample(&pcm, &mut last);
        assert_eq!(up.len(), 480);
        let mut rest = Vec::new();
        // Split oddly: the remainder carries over.
        let mut back = downsample(&up[..100], &mut rest);
        back.extend(downsample(&up[100..], &mut rest));
        assert_eq!(back.len(), 160);
        assert!(rest.is_empty());
        // Linear interpolation lags a third of a sample: close, not equal.
        for (a, b) in pcm.iter().zip(&back).skip(1) {
            assert!((*a as i32 - *b as i32).abs() < 1200, "{a} vs {b}");
        }
    }
}

/// The tap end to end against a real player: `say` speaking, only that
/// process tapped. Ignored: it plays a sound, and macOS
/// asks the test binary for system-audio recording the first time.
#[cfg(all(test, target_os = "macos"))]
#[test]
#[ignore]
fn a_tap_hears_one_process_and_only_it() {
    assert!(calls_supported(), "macOS 14.2 or later");
    let mut player = std::process::Command::new("/usr/bin/say").arg("Testing the call tap. One, two, three, four, five, six, seven, eight.").spawn().unwrap();
    let mut procs = Vec::new();
    for _ in 0..40 {
        procs = audio_processes(&[player.id()]);
        if !procs.is_empty() { break; }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(!procs.is_empty(), "say never got an audio object");
    let mut voice = Tap::open(&[player.id()], procs).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1500));
    let pcm = voice.take();
    let peak = pcm.iter().map(|v| v.unsigned_abs()).max().unwrap_or(0);
    let _ = player.kill();
    eprintln!("tap: {} samples at 16 kHz, peak {peak}", pcm.len());
    // The tap takes about a second to start: on a call it opens when Claude
    // Code starts listening, well before Claude first speaks.
    assert!(pcm.len() > 4000, "some speech, past the tap's start");
    assert!(peak > 1000, "the sound, not silence");
}

/// The reported hang: the agent's players come and go mid-call, and closing
/// the capture then never returned. Every round must, and a capture process
/// that is itself stuck must not hold the call either. Ignored as above.
#[cfg(all(test, target_os = "macos"))]
#[test]
#[ignore]
fn closing_the_capture_always_returns_while_players_come_and_go() {
    use std::time::{Duration, Instant};
    let say = |t: &str| std::process::Command::new("/usr/bin/say").arg(t).spawn().unwrap();
    let mut heard = 0;
    for round in 0..15u64 {
        let mut players = vec![say("One, two, three, four, five."), say("Six, seven, eight.")];
        std::thread::sleep(Duration::from_millis(400));
        let pids: Vec<u32> = players.iter().map(|p| p.id()).collect();
        let mut tap = Tap::open(&pids, audio_processes(&pids)).unwrap();
        std::thread::sleep(Duration::from_millis(900 + round * 40));
        // One leaves as the capture closes, the moment it hung.
        let _ = players[1].kill();
        heard += usize::from(tap.take().iter().any(|v| v.unsigned_abs() > 300));
        if round % 5 == 4 {
            unsafe { libc::kill(tap.pid() as i32, libc::SIGSTOP) };
        }
        let t = Instant::now();
        drop(tap);
        assert!(t.elapsed() < Duration::from_secs(1), "round {round}: closing took {:?}", t.elapsed());
        for mut p in players {
            let _ = p.kill();
            let _ = p.wait();
        }
    }
    eprintln!("heard speech in {heard} of 15 rounds");
    assert!(heard >= 12, "heard only {heard} of 15");
}

/// A session Termic never ended (quit or crash: no Drop) leaves the Mac's
/// input on Termic Remote Voice; the next launch or session puts back what it
/// replaced. Ignored: it switches the Mac's default input while it runs.
#[cfg(all(test, target_os = "macos"))]
#[test]
#[ignore]
fn a_session_that_never_ended_gives_the_microphone_back() {
    let dev = device().expect("Termic Remote Voice installed");
    let addr = mac_test_default_in();
    let before = addr();
    assert_ne!(before, Some(dev), "start from a real microphone");
    std::mem::forget(Defaults::take().unwrap());
    assert_eq!(addr(), Some(dev), "the session took the input");
    restore_left_behind();
    assert_eq!(addr(), before, "and the real one came back");
}
