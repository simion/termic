//! A phone talking to a task's Claude through Claude Code's OWN voice
//! (docs/remote.md, "Voice"): the phone never recognises speech itself.
//! Its microphone plays into Termic Audio (voice_audio.rs), which is the
//! Mac's default input while it talks, and Termic works Claude Code's keys:
//!
//! - **Dictation** holds Claude Code's push-to-talk key (`/voice hold`) by
//!   typing the space a held key repeats, every 40 ms. Its input box fills as
//!   it hears, and that text goes to the phone as it changes. On `keep` the
//!   final words go to the phone and the box is emptied: the phone sends or
//!   edits them like anything typed there.
//! - **A call** types `/voice call`, with the default output on Termic Audio
//!   too, and streams what Claude says back to the phone.
//!
//! One at a time on a computer: there is one default input.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use termic_remote::screen::{claude_voice, ClaudeVoice, Screen};
use termic_remote::wire::ServerMsg;

use super::{resolve_pty, send, Session};
use crate::dlog;

/// A voice session's stop, from the phone (`voice_stop`) or its going.
pub(super) enum Stop {
    Keep,
    Cancel,
}

/// The one voice session on this computer.
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// Microphone samples the session got, and their peak: in the debug log
/// at its end, the first thing to look at when Claude heard nothing.
static HEARD: AtomicU64 = AtomicU64::new(0);
static PEAK: AtomicU64 = AtomicU64::new(0);
/// What a call sent back to the phone, the same way.
static SAID: AtomicU64 = AtomicU64::new(0);
static SAID_PEAK: AtomicU64 = AtomicU64::new(0);

/// What a held key sends, and how often: macOS's fastest key repeat is
/// about 30 ms, Claude Code takes a gap well over that as a release.
const HOLD_EVERY: Duration = Duration::from_millis(40);

pub(super) fn start(s: &Arc<Session>, task: &str, tab: Option<&str>, mode: &str) {
    let state = |st: &str, m: Option<String>| send(s, ServerMsg::VoiceState { state: st.into(), message: m });
    if !cfg!(target_os = "macos") {
        return state("error", Some("talking to Claude needs a Mac for now".into()));
    }
    if mode != "dictate" && mode != "call" {
        return state("error", Some(format!("unknown voice mode {mode}")));
    }
    // An agent that is not running is started first (what opening its
    // terminal does), so a call or dictation on an idle task just works: the
    // phone says Starting until this goes live.
    let (task_id, pty) = match resolve_pty(s, task, tab) {
        Ok((id, pty)) => (id, Some(pty)),
        Err(e) => {
            let (projects, tasks) = s.host.projects_tasks();
            match crate::cli_server::resolve_by_name(&projects, &tasks, task, None) {
                Ok(t) => (t.id.clone(), None),
                Err(_) => return state("error", Some(e)),
            }
        }
    };
    let (_, tasks) = s.host.projects_tasks();
    if tasks.iter().find(|t| t.id == task_id).is_some_and(|t| t.cli != "claude") {
        return state("error", Some("only Claude Code has a voice mode".into()));
    }
    // Off until turned on in Settings > Mobile, which installs Termic Remote
    // Voice; an older copy already there is brought up to date here.
    #[cfg(target_os = "macos")]
    match crate::voice_audio::voice_device_status() {
        "off" => return state("error", Some("Voice is off on this Mac: turn it on in Termic, Settings > Mobile".into())),
        "update" => {
            // macOS asks for the password on the Mac, in its own dialog.
            std::thread::spawn(|| {
                if let Err(e) = crate::voice_audio::install() {
                    dlog(&format!("[voice] update: {e}"));
                }
            });
            return state("error", Some("Termic Remote Voice needs updating on this Mac: approve it there, then try again".into()));
        }
        _ => {}
    }
    if ACTIVE.swap(true, Ordering::SeqCst) {
        return state("error", Some("someone is already talking to Claude on this Mac".into()));
    }
    let (tx, rx) = mpsc::channel();
    *s.voice.lock().unwrap() = Some(tx);
    let s = s.clone();
    let call = mode == "call";
    let (task, tab) = (task.to_string(), tab.map(str::to_string));
    std::thread::spawn(move || {
        dlog(&format!("[voice] {} {} in {task_id}", s.client.name, if call { "calls" } else { "dictates" }));
        HEARD.store(0, Ordering::Relaxed);
        PEAK.store(0, Ordering::Relaxed);
        SAID.store(0, Ordering::Relaxed);
        SAID_PEAK.store(0, Ordering::Relaxed);
        let woke = pty.is_none();
        let r = pty
            .map_or_else(|| wake(&s, &task_id, &task, tab.as_deref()), Ok)
            .and_then(|pty| {
                // Hung up or cancelled while the agent started: stop there.
                if woke && rx.try_recv().is_ok() {
                    return Ok(());
                }
                Live::open(&s, &pty, woke).and_then(|mut live| if call { run_call(&s, &pty, &mut live, rx) } else { run_dictation(&s, &pty, &mut live, rx) })
            });
        dlog(&format!(
            "[voice] ended: {:.1} s of microphone, peak {}; {:.1} s of Claude, peak {}",
            HEARD.load(Ordering::Relaxed) as f64 / 16000.0,
            PEAK.load(Ordering::Relaxed),
            SAID.load(Ordering::Relaxed) as f64 / 16000.0,
            SAID_PEAK.load(Ordering::Relaxed)
        ));
        *s.voice.lock().unwrap() = None;
        ACTIVE.store(false, Ordering::SeqCst);
        match r {
            Ok(()) => send(&s, ServerMsg::VoiceState { state: "ended".into(), message: None }),
            Err(e) => {
                dlog(&format!("[voice] {e}"));
                send(&s, ServerMsg::VoiceState { state: "error".into(), message: Some(e) })
            }
        }
    });
}

/// Start a task's agent in its last session (the webview's `wake_agent`) and
/// wait for its PTY.
fn wake(s: &Session, task_id: &str, task: &str, tab: Option<&str>) -> Result<String, String> {
    dlog(&format!("[voice] starting the agent in {task_id}"));
    s.host.rpc("wake_agent", serde_json::json!({ "taskId": task_id }), Duration::from_secs(30))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match resolve_pty(s, task, tab) {
            Ok((_, pty)) => return Ok(pty),
            Err(e) if Instant::now() >= deadline => return Err(e),
            Err(_) => std::thread::sleep(Duration::from_millis(200)),
        }
    }
}

/// The phone's microphone, while a session is up.
pub(super) fn audio(s: &Session, data: &str) {
    if s.voice.lock().unwrap().is_none() {
        return;
    }
    let Some(bytes) = termic_remote::unb64(data) else { return };
    let pcm: Vec<i16> = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
    HEARD.fetch_add(pcm.len() as u64, Ordering::Relaxed);
    PEAK.fetch_max(pcm.iter().map(|v| v.unsigned_abs() as u64).max().unwrap_or(0), Ordering::Relaxed);
    #[cfg(target_os = "macos")]
    crate::voice_audio::feed(&pcm);
    #[cfg(not(target_os = "macos"))]
    let _ = pcm;
}

pub(super) fn stop(s: &Session, action: &str) {
    if let Some(tx) = s.voice.lock().unwrap().as_ref() {
        let _ = tx.send(if action == "keep" { Stop::Keep } else { Stop::Cancel });
    }
}

/// Claude Code's screen, from every byte it draws while the session runs:
/// it repaints only the cells that change, so the retained tail of its
/// output (screen_of) loses the box within minutes of a meter moving.
struct Live {
    pty: String,
    rx: mpsc::Receiver<crate::PtyTapMsg>,
    screen: Screen,
}

impl Live {
    /// `woke`: the agent was just started, so give Claude Code time to boot
    /// and draw its input box, not the two seconds a repaint takes.
    fn open(s: &Session, pty: &str, woke: bool) -> Result<Live, String> {
        let att = s.host.pty_subscribe(pty)?;
        let (rows, cols) = s.host.pty_size(pty).unwrap_or((24, 80));
        let mut screen = Screen::new(rows, cols);
        screen.feed(&att.backlog);
        let mut live = Live { pty: pty.to_string(), rx: att.rx, screen };
        if live.look(s).input.is_none() {
            // Ctrl-L: Claude Code draws its whole screen again.
            s.host.pty_input(pty, b"\x0c")?;
            let deadline = Instant::now() + Duration::from_secs(if woke { 30 } else { 2 });
            while live.look(s).input.is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        Ok(live)
    }

    fn look(&mut self, s: &Session) -> ClaudeVoice {
        if let Some((rows, cols)) = s.host.pty_size(&self.pty) {
            self.screen.resize(rows, cols);
        }
        while let Ok(m) = self.rx.try_recv() {
            if let crate::PtyTapMsg::Data(b) = m {
                self.screen.feed(&b);
            }
        }
        let lines = self.screen.lines();
        let v = claude_voice(&lines);
        if v.input.is_none() && cfg!(debug_assertions) {
            dlog(&format!("[voice] no input box in: {:?}", &lines[lines.len().saturating_sub(6)..]));
        }
        v
    }
}

/// The box's text before the phone spoke: the placeholder Claude Code
/// draws in an empty box reads as text, so what was there is not the
/// phone's.
fn spoken(now: &str, before: &str) -> String {
    now.strip_prefix(before).unwrap_or(now).trim().to_string()
}

/// Clear one row of Claude Code's input box (end of line, then delete to
/// its start). One row only: a wrapped transcript keeps its earlier rows.
const CLEAR: &[u8] = b"\x05\x15";

/// Empty Claude Code's input box, every row of it. One CLEAR left the first
/// rows of a long transcript behind, and the phone's send then landed
/// after them: the message arrived with its start twice. Stops when the
/// box is empty or a CLEAR changes nothing (only the placeholder is left).
fn empty_box(s: &Session, pty: &str, live: &mut Live) -> Result<(), String> {
    let mut seen = live.look(s).input;
    for _ in 0..40 {
        if seen.as_deref().is_none_or(str::is_empty) {
            break;
        }
        s.host.pty_input(pty, CLEAR)?;
        // Up to 400 ms for the redraw to show the row gone.
        let until = Instant::now() + Duration::from_millis(400);
        let mut now = live.look(s).input;
        while now == seen && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(40));
            now = live.look(s).input;
        }
        if now == seen {
            break;
        }
        seen = now;
    }
    Ok(())
}

fn run_dictation(s: &Session, pty: &str, live: &mut Live, rx: mpsc::Receiver<Stop>) -> Result<(), String> {
    let first = live.look(s);
    let Some(before) = first.input else { return Err("Claude Code is not at its prompt".into()) };
    if first.in_call {
        return Err("Claude Code is on a call".into());
    }
    if !crate::voice_audio::hold_mode_on() {
        // Idempotent: turns voice on in hold mode, or says it already is.
        s.host.pty_input(pty, b"/voice hold\r")?;
        std::thread::sleep(Duration::from_millis(1200));
    }
    #[cfg(target_os = "macos")]
    let _defaults = crate::voice_audio::Defaults::take()?;
    send(s, ServerMsg::VoiceState { state: "live".into(), message: None });
    let mut shown = String::new();
    let mut last_look = Instant::now();
    let stop = loop {
        match rx.recv_timeout(HOLD_EVERY) {
            Ok(st) => break st,
            Err(RecvTimeoutError::Disconnected) => break Stop::Cancel,
            Err(RecvTimeoutError::Timeout) => {}
        }
        s.host.pty_input(pty, b" ")?;
        if last_look.elapsed() >= Duration::from_millis(200) {
            last_look = Instant::now();
            if let Some(now) = live.look(s).input {
                let text = spoken(&now, &before);
                if text != shown {
                    send(s, ServerMsg::VoiceText { text: text.clone(), done: false });
                    shown = text;
                }
            }
        }
    };
    // Released: Claude Code finishes transcribing (a second or two), then
    // the box holds the words.
    let deadline = Instant::now() + Duration::from_secs(8);
    let (mut text, mut stable) = (shown, Instant::now());
    loop {
        let v = live.look(s);
        let now = v.input.as_deref().map(|i| spoken(i, &before)).unwrap_or_default();
        if now != text {
            if !v.busy {
                send(s, ServerMsg::VoiceText { text: now.clone(), done: false });
            }
            text = now;
            stable = Instant::now();
        }
        if (!v.busy && stable.elapsed() >= Duration::from_millis(500)) || Instant::now() > deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    empty_box(s, pty, live)?;
    if matches!(stop, Stop::Keep) {
        send(s, ServerMsg::VoiceText { text, done: true });
    }
    Ok(())
}

fn run_call(s: &Session, pty: &str, live: &mut Live, rx: mpsc::Receiver<Stop>) -> Result<(), String> {
    let first = live.look(s);
    if first.input.is_none() {
        return Err("Claude Code is not at its prompt".into());
    }
    #[cfg(target_os = "macos")]
    if !crate::voice_audio::calls_supported() {
        return Err("calls from the phone need macOS 14.2 or later on the computer".into());
    }
    #[cfg(target_os = "macos")]
    let _defaults = crate::voice_audio::Defaults::take()?;
    // Claude's voice, from Claude Code's processes: opened once one of them
    // has audio, and again when that set changes (a helper that plays).
    #[cfg(target_os = "macos")]
    let mut claude: Option<crate::voice_audio::ClaudeVoice> = None;
    #[cfg(target_os = "macos")]
    let mut last_procs = Instant::now() - Duration::from_secs(1);
    // A call already running at the desk opened the Mac's own microphone and
    // speakers when it started, and Claude Code does not follow a change of
    // default device: taken over as is, it kept the Mac's mic, played its
    // voice out of the Mac and heard itself. Hang it up and start it again,
    // now that Termic Audio is the default both ways.
    if first.in_call {
        s.host.pty_input(pty, b"\x18h")?;
        let deadline = Instant::now() + Duration::from_secs(4);
        while live.look(s).in_call {
            if Instant::now() > deadline {
                return Err("Claude Code did not hang up the call at the computer".into());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    {
        empty_box(s, pty, live)?;
        s.host.pty_input(pty, b"/voice call\r")?;
        let deadline = Instant::now() + Duration::from_secs(12);
        while !live.look(s).in_call {
            if Instant::now() > deadline {
                return Err("Claude Code did not start the call".into());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    send(s, ServerMsg::VoiceState { state: "live".into(), message: None });
    let mut last_look = Instant::now();
    loop {
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(_) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
        #[cfg(target_os = "macos")]
        {
            if last_procs.elapsed() >= Duration::from_millis(250) {
                last_procs = Instant::now();
                let procs = crate::voice_audio::audio_processes(&tree(s.host.pty_pid(pty)));
                if !procs.is_empty() && claude.as_ref().map(|c| &c.procs) != Some(&procs) {
                    // The old tap goes first: one tap of a process at a time.
                    drop(claude.take());
                    match crate::voice_audio::ClaudeVoice::open(procs) {
                        Ok(c) => claude = Some(c),
                        Err(e) => {
                            dlog(&format!("[voice] tap: {e}"));
                            return Err(e);
                        }
                    }
                }
            }
            let pcm = claude.as_mut().map(|c| c.take()).unwrap_or_default();
            if !pcm.is_empty() {
                SAID.fetch_add(pcm.len() as u64, Ordering::Relaxed);
                SAID_PEAK.fetch_max(pcm.iter().map(|v| v.unsigned_abs() as u64).max().unwrap_or(0), Ordering::Relaxed);
                let bytes: Vec<u8> = pcm.iter().flat_map(|v| v.to_le_bytes()).collect();
                send(s, ServerMsg::VoiceAudio { data: termic_remote::b64(&bytes) });
            }
        }
        // Hung up at the desk, or Claude ended it.
        if last_look.elapsed() >= Duration::from_secs(1) {
            last_look = Instant::now();
            if !live.look(s).in_call {
                return Ok(());
            }
        }
    }
    // ctrl+x h: Claude Code's hang-up chord.
    s.host.pty_input(pty, b"\x18h")?;
    let deadline = Instant::now() + Duration::from_secs(4);
    while live.look(s).in_call && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// A PTY's root and everything under it: where Claude Code's sound plays.
#[cfg(target_os = "macos")]
fn tree(root: Option<u32>) -> Vec<u32> {
    let Some(root) = root else { return Vec::new() };
    let (mut out, mut queue) = (vec![root], crate::procmon::child_pids(root));
    while let Some(pid) = queue.pop() {
        if out.len() >= 64 {
            break;
        }
        out.push(pid);
        queue.extend(crate::procmon::child_pids(pid));
    }
    out
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spoken_drops_what_was_there() {
        assert_eq!(spoken("Try \"fix lint\" What is it", "Try \"fix lint\""), "What is it");
        assert_eq!(spoken("What is it", ""), "What is it");
        // The placeholder went when the first word came.
        assert_eq!(spoken("What", "Try \"fix lint\""), "What");
    }
}
