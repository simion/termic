//! Termic Audio, the Mac's end of a phone talking to Claude Code's own voice
//! (docs/remote.md, "Voice"). A CoreAudio device (macos-audio/, a HAL
//! plug-in) whose microphone plays what the phone hears and whose speaker
//! keeps what Claude says. Claude Code records the DEFAULT input (and a call
//! plays to the default output), so while a phone talks the defaults point
//! here, and are put back when it stops.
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
    const DRAIN: u32 = cc(b"tdrn");
    const DEFAULT_IN: u32 = cc(b"dIn ");
    const DEFAULT_OUT: u32 = cc(b"dOut");

    const PLIST: &str = include_str!("../macos-audio/Info.plist");
    const BINARY: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/TermicAudio"));
    const INSTALLED: &str = "/Library/Audio/Plug-Ins/HAL/TermicAudio.driver";

    /// The device, when coreaudiod has it.
    pub fn device() -> Option<u32> {
        let uid = CFString::new(UID);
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

    /// The Mac's default input (and output) pointed at Termic Audio, put
    /// back on drop. Only what this changed is put back, and only if the
    /// user has not picked another device meanwhile.
    pub struct Defaults {
        dev: u32,
        was: Vec<(u32, u32)>,
    }
    impl Defaults {
        pub fn take(output: bool) -> Result<Defaults, String> {
            let dev = device().ok_or("Termic Audio is not installed")?;
            let mut d = Defaults { dev, was: Vec::new() };
            for sel in [DEFAULT_IN].into_iter().chain(output.then_some(DEFAULT_OUT)) {
                let was = get_default(sel).ok_or("could not read the Mac's sound settings")?;
                if was != dev {
                    if !set_default(sel, dev) {
                        return Err("could not switch the Mac's sound to Termic Audio".into());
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
        }
    }

    /// The last 16 kHz sample fed, for the next chunk's interpolation, and
    /// the drained 48 kHz samples not yet a whole group of three.
    static FEED_LAST: Mutex<f32> = Mutex::new(0.0);
    static DRAIN_REST: Mutex<Vec<f32>> = Mutex::new(Vec::new());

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

    /// What was played into Termic Audio since the last call, at 16 kHz.
    pub fn drain() -> Vec<i16> {
        let Some(dev) = device() else { return Vec::new() };
        let mut r: CFDataRef = std::ptr::null();
        let mut size = std::mem::size_of::<CFDataRef>() as u32;
        let e = unsafe { AudioObjectGetPropertyData(dev, &addr(DRAIN), 0, std::ptr::null(), &mut size, &mut r as *mut _ as *mut c_void) };
        if e != 0 || r.is_null() {
            return Vec::new();
        }
        let data = unsafe { CFData::wrap_under_create_rule(r) };
        let samples: Vec<f32> = data.bytes().chunks_exact(4).map(|b| f32::from_ne_bytes([b[0], b[1], b[2], b[3]])).collect();
        super::downsample(&samples, &mut DRAIN_REST.lock().unwrap())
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
        let apple = format!(
            "do shell script \"{}\" with prompt \"Termic wants to install Termic Audio, so your phone can talk to Claude Code on this Mac.\" with administrator privileges",
            script.replace('\\', "\\\\").replace('"', "\\\"")
        );
        let out = std::process::Command::new("/usr/bin/osascript").args(["-e", &apple]).output().map_err(|e| e.to_string())?;
        let _ = std::fs::remove_dir_all(&tmp);
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(if err.contains("-128") { "the install was cancelled on the Mac".into() } else { format!("the install failed: {}", err.trim()) });
        }
        // coreaudiod comes back by itself; the device appears with it.
        for _ in 0..40 {
            if device().is_some() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        Err("Termic Audio did not appear after installing it".into())
    }
}

#[cfg(target_os = "macos")]
pub use mac::*;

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
