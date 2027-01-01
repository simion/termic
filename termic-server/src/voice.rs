//! A microphone and a speaker for Claude Code on a box that has neither
//! (docs/remote.md, "Voice"). Claude Code opens the default ALSA device;
//! its PTY is started with `ALSA_CONFIG_PATH` naming a config whose default
//! is our plugin (voice/termic_pcm.c), which is two FIFOs in
//! `~/.termic-server/voice`. Nothing outside that folder, no root.
//!
//! The desktop drives Claude's keys over the PTY, as it does for an agent
//! of its own, with one exception: the held push-to-talk key is typed HERE.
//! It is a space every 40 ms, and a network that stalls for a moment would
//! read as letting go of it.

use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::pty::Pty;
use crate::util;

#[cfg(voice_plugin)]
const PLUGIN: &[u8] = include_bytes!(env!("TERMIC_VOICE_PLUGIN"));
#[cfg(not(voice_plugin))]
const PLUGIN: &[u8] = &[];

/// The held key's repeat (remote_voice.rs HOLD_EVERY on the desktop).
const HOLD_EVERY: Duration = Duration::from_millis(40);
/// Claude's voice goes out in pieces this long.
const PIECE: Duration = Duration::from_millis(40);

/// 48 kHz mono s16: bytes in a second.
const SECOND: usize = 96_000;
/// On a call, a microphone this far behind skips ahead, or everything after a
/// network hiccup would be answered late for the rest of the call.
const LATE: usize = SECOND * 2 / 5;
const CAUGHT_UP: usize = SECOND / 10;
/// How long a dictation's last words get to reach Claude Code after the
/// phone let go, before the key is released.
const LAST_WORDS: Duration = Duration::from_secs(3);

/// The voice folder, once `install` wrote it.
static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Write the plugin, its config and the FIFOs. Called once, at the daemon's
/// start. A build without the plugin does nothing, and offers no voice.
pub fn install(dir: &Path) {
    if PLUGIN.is_empty() {
        return;
    }
    let dir = dir.join("voice");
    match write_files(&dir, PLUGIN) {
        Ok(()) => {
            let _ = DIR.set(dir);
        }
        Err(e) => util::log(&format!("[voice] {}: {e}", dir.display())),
    }
}

/// This server can give an agent a microphone.
pub fn available() -> bool {
    DIR.get().is_some()
}

fn write_files(dir: &Path, plugin: &[u8]) -> std::io::Result<()> {
    util::ensure_private_dir(dir)?;
    util::write_private(&dir.join("termic_pcm.so"), plugin)?;
    util::write_private(&dir.join("asound.conf"), config(dir).as_bytes())?;
    for name in ["in.fifo", "out.fifo"] {
        fifo(&dir.join(name))?;
    }
    Ok(())
}

fn fifo(path: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::FileTypeExt;
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_fifo() => return Ok(()),
        Ok(_) => std::fs::remove_file(path)?,
        Err(_) => {}
    }
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| std::io::Error::from(ErrorKind::InvalidInput))?;
    // SAFETY: a valid, NUL-terminated path.
    if unsafe { libc::mkfifo(c.as_ptr(), 0o600) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// The system's own config first (it defines what "plug" and the mixers
/// read), then our device as the default one.
fn config(dir: &Path) -> String {
    let d = dir.display().to_string().replace('\\', "\\\\").replace('"', "\\\"");
    let base = "/usr/share/alsa/alsa.conf";
    let base = if Path::new(base).exists() { format!("<{base}>\n") } else { String::new() };
    format!(
        "{base}pcm_type.termic {{ lib \"{d}/termic_pcm.so\" }}\n\
         pcm.termic {{ type termic dir \"{d}\" }}\n\
         pcm.!default {{ type plug slave.pcm \"termic\" }}\n"
    )
}

/// What an agent's PTY is started with. Claude Code only: a shell or a
/// script keeps the box's real sound.
pub fn env_for(argv: &[String]) -> Option<(String, String)> {
    let dir = DIR.get()?;
    is_claude(argv).then(|| ("ALSA_CONFIG_PATH".into(), dir.join("asound.conf").display().to_string()))
}

fn is_claude(argv: &[String]) -> bool {
    argv.first().and_then(|a| Path::new(a).file_name()).is_some_and(|n| n == "claude")
}

/// Why this agent cannot hear, or None. Said before Claude Code is asked,
/// whose own words ("connect a microphone") help nobody here.
fn cannot(pty: &Pty, dictate: bool) -> Option<String> {
    let Some(dir) = DIR.get() else { return Some("this server has no voice support".into()) };
    if !has_alsa() {
        return Some("The server needs the ALSA sound library: on Ubuntu or Debian run sudo apt install libasound2t64 (libasound2 on older ones), then try again".into());
    }
    let env = pty.pid.and_then(|p| std::fs::read(format!("/proc/{p}/environ")).ok()).unwrap_or_default();
    let want = format!("ALSA_CONFIG_PATH={}", dir.join("asound.conf").display());
    if !env.split(|b| *b == 0).any(|v| v == want.as_bytes()) {
        return Some("This agent was started before the server could do voice: stop it and start it again, then try again".into());
    }
    let cards = std::fs::read_to_string("/proc/asound/cards").unwrap_or_default();
    let path = env.split(|b| *b == 0).find_map(|v| v.strip_prefix(b"PATH=")).map(|p| String::from_utf8_lossy(p).into_owned()).unwrap_or_default();
    if dictate && !records(&cards, &path) {
        return Some("Dictating on a server with no sound card needs one more package: on Ubuntu or Debian run sudo apt install alsa-utils, then try again. Calls work without it".into());
    }
    None
}

/// Whether Claude Code can record a dictation. With no sound card listed
/// (a VPS, a container) it never opens the default device itself but runs
/// `arecord`, which does, and so finds ours. Calls always open it.
fn records(cards: &str, path: &str) -> bool {
    let has_card = cards.lines().any(|l| l.trim_start().starts_with(|c: char| c.is_ascii_digit()));
    has_card || std::env::split_paths(path).any(|d| d.join("arecord").is_file())
}

fn has_alsa() -> bool {
    let lib = "libasound.so.2";
    ["/usr/lib64", "/lib64", "/usr/lib", "/lib"].iter().any(|d| {
        Path::new(d).join(lib).exists()
            || std::fs::read_dir(d).is_ok_and(|r| r.flatten().any(|e| e.file_name().to_string_lossy().ends_with("-linux-gnu") && e.path().join(lib).exists()))
    })
}

/// Claude Code's own setting: dictation on a held key. Read where this
/// agent keeps its settings (another account has its own folder).
fn hold_mode_on(pty: &Pty) -> bool {
    let env = pty.pid.and_then(|p| std::fs::read(format!("/proc/{p}/environ")).ok()).unwrap_or_default();
    let dir = env
        .split(|b| *b == 0)
        .find_map(|v| v.strip_prefix(b"CLAUDE_CONFIG_DIR=").map(|d| PathBuf::from(String::from_utf8_lossy(d).into_owned())))
        .unwrap_or_else(|| util::home().join(".claude"));
    std::fs::read_to_string(dir.join("settings.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .is_some_and(|v| v["voice"]["enabled"] == true && v["voice"]["mode"] == "hold")
}

/// One voice session on the box: there is one microphone.
static BUSY: AtomicBool = AtomicBool::new(false);
struct Busy;
impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

/// A running session. Dropping it (the desktop's stop, or its going) ends it.
pub struct Voice {
    stop: Arc<AtomicBool>,
    /// Ended with "keep": what the microphone still holds is heard first.
    keep: Arc<AtomicBool>,
    mic: Mutex<(File, i16)>,
    call: bool,
}

impl Drop for Voice {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Voice {
    /// `say` gets Claude's voice (16 kHz) on a call; `state` is told "live"
    /// once the agent can be spoken to, and "ended" when it is let go.
    pub fn start(pty: Arc<Pty>, dictate: bool, say: impl Fn(Vec<i16>) + Send + 'static, state: impl Fn(&str) + Send + 'static) -> Result<Voice, String> {
        if let Some(why) = cannot(&pty, dictate) {
            return Err(why);
        }
        // The one it replaces takes a moment to notice it was stopped.
        let until = Instant::now() + Duration::from_millis(300);
        while BUSY.swap(true, Ordering::SeqCst) {
            if Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
            return Err("someone is already talking to an agent on this server".into());
        }
        let busy = Busy;
        let dir = DIR.get().expect("checked by cannot()");
        let open = |n: &str| open_fifo(&dir.join(n)).map_err(|e| format!("the server's microphone: {e}"));
        let (mut mic, mut speaker) = (open("in.fifo")?, open("out.fifo")?);
        // What the last session left.
        drain(&mut mic);
        drain(&mut speaker);
        // Ten seconds: a dictation loses nothing to a slow network. A kernel
        // that refuses keeps its 64 KB.
        // SAFETY: a plain fcntl on a descriptor we own.
        #[cfg(target_os = "linux")]
        unsafe { libc::fcntl(std::os::fd::AsRawFd::as_raw_fd(&mic), libc::F_SETPIPE_SZ, 1 << 20) };
        let stop = Arc::new(AtomicBool::new(false));
        let keep = Arc::new(AtomicBool::new(false));
        let (on, kept) = (stop.clone(), keep.clone());
        let left = mic.try_clone().map_err(|e| e.to_string())?;
        std::thread::spawn(move || {
            let _busy = busy;
            if dictate {
                hold_key(&pty, &on, || state("live"), || kept.load(Ordering::SeqCst) && queued(&left) > 0);
            } else {
                state("live");
                listen(speaker, &on, say);
            }
            state("ended");
        });
        Ok(Voice { stop, keep, mic: Mutex::new((mic, 0)), call: !dictate })
    }

    /// End it, after the words still on their way in.
    pub fn finish(self) {
        self.keep.store(true, Ordering::SeqCst);
    }

    /// The phone's microphone, 16 kHz. Never blocks: a pipe that is full
    /// (nobody listening yet) drops it.
    pub fn hear(&self, pcm: &[i16]) {
        let mut m = self.mic.lock().unwrap();
        let (file, last) = &mut *m;
        if self.call {
            skip_ahead(file);
        }
        let bytes: Vec<u8> = upsample(pcm, last).iter().flat_map(|v| v.to_le_bytes()).collect();
        let _ = file.write(&bytes);
    }
}

fn open_fifo(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    // Both ends, so neither an open nor a read ever waits for the other side.
    std::fs::OpenOptions::new().read(true).write(true).custom_flags(libc::O_NONBLOCK).open(path)
}

/// Bytes waiting in the FIFO.
fn queued(f: &File) -> usize {
    let mut n: libc::c_int = 0;
    // SAFETY: FIONREAD writes one int.
    let ok = unsafe { libc::ioctl(std::os::fd::AsRawFd::as_raw_fd(f), libc::FIONREAD, &mut n) } == 0;
    if ok { n.max(0) as usize } else { 0 }
}

/// Drop the oldest of a microphone that fell behind (or that nobody listened
/// to yet, while the call connected).
fn skip_ahead(f: &mut File) {
    let n = queued(f);
    if n > LATE {
        let mut old = vec![0u8; (n - CAUGHT_UP) / 2 * 2];
        let _ = f.read(&mut old);
    }
}

fn drain(f: &mut File) {
    let mut b = [0u8; 8192];
    while f.read(&mut b).is_ok_and(|n| n > 0) {}
}

/// Types the key until told to stop, and then for as long as `more` words
/// are on their way, up to LAST_WORDS.
fn hold_key(pty: &Pty, stop: &AtomicBool, live: impl FnOnce(), more: impl Fn() -> bool) {
    if !hold_mode_on(pty) {
        let _ = pty.input(b"/voice hold\r");
        let until = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < until && !stop.load(Ordering::SeqCst) {
            std::thread::sleep(HOLD_EVERY);
        }
    }
    live();
    let mut let_go: Option<Instant> = None;
    loop {
        if stop.load(Ordering::SeqCst) && (!more() || let_go.get_or_insert_with(Instant::now).elapsed() > LAST_WORDS) {
            return;
        }
        if pty.input(b" ").is_err() {
            return;
        }
        std::thread::sleep(HOLD_EVERY);
    }
}

fn listen(mut speaker: File, stop: &AtomicBool, say: impl Fn(Vec<i16>)) {
    let mut buf = vec![0u8; 48000];
    let mut rest: Vec<u8> = Vec::new();
    let mut next = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        if let Ok(n) = speaker.read(&mut buf) {
            rest.extend_from_slice(&buf[..n]);
        }
        // Whole groups of three samples; what is left waits for the next.
        let whole = rest.len() / 6 * 6;
        if whole > 0 {
            say(downsample(&rest[..whole]));
            rest.drain(..whole);
        }
        next = (next + PIECE).max(Instant::now());
        std::thread::sleep(next - Instant::now());
    }
}

/// 16 kHz to 48 kHz, linearly, going on from the last chunk's last sample.
fn upsample(pcm: &[i16], last: &mut i16) -> Vec<i16> {
    let mut out = Vec::with_capacity(pcm.len() * 3);
    for &v in pcm {
        let (a, b) = (*last as i32, v as i32);
        out.extend([(a + (b - a) / 3) as i16, (a + (b - a) * 2 / 3) as i16, v]);
        *last = v;
    }
    out
}

/// 48 kHz s16le bytes to 16 kHz, each sample the mean of three.
fn downsample(bytes: &[u8]) -> Vec<i16> {
    bytes
        .chunks_exact(6)
        .map(|c| (c.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as i32).sum::<i32>() / 3) as i16)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_box_with_no_sound_card_dictates_through_arecord() {
        let card = " 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n                      HDA Intel PCH at 0x0 irq 1\n";
        assert!(records(card, ""));
        assert!(!records("--- no soundcards ---\n", ""));
        assert!(!records("", "/nowhere"));
        let dir = std::env::temp_dir().join(format!("termic-arecord-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("arecord"), "").unwrap();
        assert!(records("", &format!("/nowhere:{}", dir.display())));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn samples_keep_their_shape_up_and_down() {
        let mut last = 0;
        assert_eq!(upsample(&[300, 0], &mut last), [100, 200, 300, 200, 100, 0]);
        // The next chunk goes on from where this one ended.
        last = 300;
        assert_eq!(upsample(&[600], &mut last), [400, 500, 600]);
        let b: Vec<u8> = [90i16, 100, 110, -30, -30, -30].iter().flat_map(|v| v.to_le_bytes()).collect();
        assert_eq!(downsample(&b), [100, -30]);
        let loud: Vec<u8> = [i16::MIN; 3].iter().flat_map(|v| v.to_le_bytes()).collect();
        assert_eq!(downsample(&loud), [i16::MIN]);
    }

    #[test]
    fn only_claude_gets_the_microphone() {
        let argv = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        assert!(is_claude(&argv("claude --resume x")));
        assert!(is_claude(&argv("/home/u/.local/bin/claude")));
        assert!(!is_claude(&argv("codex")));
        assert!(!is_claude(&argv("/bin/sh -c claude")));
        assert!(!is_claude(&[]));
    }

    #[test]
    fn the_folder_is_written_again_over_itself() {
        use std::os::unix::fs::FileTypeExt;
        let dir = std::env::temp_dir().join(format!("termic-voice-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        write_files(&dir, b"one").unwrap();
        // A newer build's plugin replaces the old one; the FIFOs stay.
        write_files(&dir, b"two").unwrap();
        assert_eq!(std::fs::read(dir.join("termic_pcm.so")).unwrap(), b"two");
        assert!(std::fs::metadata(dir.join("in.fifo")).unwrap().file_type().is_fifo());
        let conf = std::fs::read_to_string(dir.join("asound.conf")).unwrap();
        assert!(conf.contains(&format!("lib \"{}/termic_pcm.so\"", dir.display())), "{conf}");

        // Nobody on the other end: nothing blocks, and a full pipe drops.
        let (mut a, mut b) = (open_fifo(&dir.join("in.fifo")).unwrap(), open_fifo(&dir.join("in.fifo")).unwrap());
        let chunk = [7u8; 4096];
        while a.write(&chunk).is_ok() {}
        let mut got = [0u8; 4096];
        assert_eq!(b.read(&mut got).unwrap(), 4096);
        drain(&mut b);
        assert_eq!(b.read(&mut got).unwrap_err().kind(), ErrorKind::WouldBlock);

        // A call that fell half a second behind is brought back to the
        // newest tenth; one that is on time loses nothing. (A pipe on macOS,
        // where no agent uses this, holds less than half a second.)
        #[cfg(target_os = "linux")]
        {
            for _ in 0..12 {
                a.write_all(&chunk).unwrap();
            }
            assert_eq!(queued(&b), 12 * 4096);
            skip_ahead(&mut b);
            assert_eq!(queued(&b), CAUGHT_UP);
            skip_ahead(&mut b);
            assert_eq!(queued(&b), CAUGHT_UP);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
