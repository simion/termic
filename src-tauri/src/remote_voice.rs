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
//! Antigravity CLI (`agy`) has a voice of its own too, driven the same way
//! with its own commands ([`Agent`]): dictation types `/voice dictate` and
//! ends it with Enter (keep, which inserts the words) or Esc (discard); a
//! call types `/voice live` and hangs up with F7. Codex has a call only (its
//! `/voice` conversation, which F8 starts and ends), no dictation.
//!
//! An agent on a SERVER (docs/remote.md, "Servers") runs on a box with no
//! sound: termic-server gives its Claude Code a microphone and a speaker of
//! its own (termic-server voice.rs) and types the held key there. The same
//! session drives it from here, with the microphone sent to the box
//! ([`ServerVoice`]) in place of Termic Audio. Claude Code only.
//!
//! One at a time on a computer: there is one default input.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use termic_remote::voice::{self, claim, command, empty_box, spoken, Agent, Io as _, Live, Slot, Talk, F8};
pub(super) use termic_remote::voice::Stop;
use termic_remote::wire::ServerMsg;

use super::{resolve_pty, send, Session};
use crate::remote_client::{self, ServerVoice, VoiceLink};
use crate::dlog;

/// The one voice session on this computer.
static ACTIVE: LazyLock<Slot> = LazyLock::new(Slot::default);

/// Where the session's microphone goes when its agent is on a server; None
/// is this Mac's Termic Audio.
static SERVER_MIC: Mutex<Option<VoiceLink>> = Mutex::new(None);

/// A voice session on a server, with the microphone routed to it.
struct OnServer(Option<ServerVoice>);
impl OnServer {
    fn open(pty: &str, mode: &str) -> Result<OnServer, String> {
        let v = remote_client::voice_open(pty, mode)?;
        *SERVER_MIC.lock().unwrap() = Some(v.mic());
        Ok(OnServer(Some(v)))
    }
    /// End a dictation once its last words were heard.
    fn finish(mut self) {
        if let Some(v) = self.0.take() {
            v.finish();
        }
    }
}
impl Drop for OnServer {
    fn drop(&mut self) {
        *SERVER_MIC.lock().unwrap() = None;
    }
}

/// Microphone samples the session got, and their peak: in the debug log
/// at its end, the first thing to look at when Claude heard nothing.
static HEARD: AtomicU64 = AtomicU64::new(0);
static PEAK: AtomicU64 = AtomicU64::new(0);
/// What a call sent back to the phone, the same way.
static SAID: AtomicU64 = AtomicU64::new(0);
static SAID_PEAK: AtomicU64 = AtomicU64::new(0);

pub(super) fn start(s: &Arc<Session>, task: &str, tab: Option<&str>, mode: &str) {
    let state = |st: &str, m: Option<String>| send(s, ServerMsg::VoiceState { state: st.into(), message: m });
    if !cfg!(target_os = "macos") {
        return state("error", Some("talking to an agent needs a Mac for now".into()));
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
    let agent = match tasks.iter().find(|t| t.id == task_id).map(|t| Agent::of(&t.cli)) {
        Some(Some(a)) => a,
        Some(None) => return state("error", Some("only Claude Code, Antigravity and Codex have a voice mode".into())),
        None => Agent::Claude,
    };
    if agent == Agent::Codex && mode == "dictate" {
        return state("error", Some("Codex has no dictation, only calls".into()));
    }
    let on_server = tasks.iter().find(|t| t.id == task_id).is_some_and(|t| server_of(s, &t.project_id));
    if on_server && agent != Agent::Claude {
        return state("error", Some(format!("{} cannot hear you on a server yet, only Claude Code can", agent.name())));
    }
    // Off until turned on in Settings > Mobile, which installs Termic Remote
    // Voice; an older copy already there is brought up to date here.
    // A server has its own, so nothing is needed here for an agent there.
    #[cfg(target_os = "macos")]
    match if on_server { "on" } else { crate::voice_audio::voice_device_status() } {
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
    let (tx, rx) = mpsc::channel();
    let talk = Arc::new(Talk { client: s.client.id.clone(), name: s.client.name.clone(), stop: tx.clone(), replaced: AtomicBool::new(false) });
    *s.voice.lock().unwrap() = Some(tx);
    let s = s.clone();
    let call = mode == "call";
    let (task, tab) = (task.to_string(), tab.map(str::to_string));
    std::thread::spawn(move || {
        #[cfg(target_os = "macos")]
        let _awake = crate::voice_audio::Awake::hold();
        // Hanging up the call before it takes up to four seconds.
        let held = match claim(&ACTIVE, talk.clone(), Duration::from_secs(10), "this Mac") {
            Ok(c) => c,
            Err(e) => {
                dlog(&format!("[voice] {}: {e}", s.client.name));
                if !talk.replaced.load(Ordering::SeqCst) {
                    *s.voice.lock().unwrap() = None;
                }
                return send(&s, ServerMsg::VoiceState { state: "error".into(), message: Some(e) });
            }
        };
        // Hung up, or gone, while waiting for the one before.
        if !matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            return;
        }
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
                let att = s.host.pty_subscribe(&pty)?;
                let io = Io { s: &s, pty: &pty, rx: Mutex::new(att.rx) };
                Live::open(&io, &att.backlog, woke, agent).and_then(|mut live| match (call, agent) {
                    (true, _) if on_server => run_server_call(&io, &mut live, rx),
                    (true, _) => run_call(&io, &mut live, rx),
                    (false, Agent::Claude) => run_dictation(&io, &mut live, on_server, rx),
                    (false, Agent::Agy) => run_agy_dictation(&io, &mut live, rx),
                    (false, Agent::Codex) => Err("Codex has no dictation, only calls".into()),
                })
            });
        dlog(&format!(
            "[voice] ended: {:.1} s of microphone, peak {}; {:.1} s of the agent, peak {}",
            HEARD.load(Ordering::Relaxed) as f64 / 16000.0,
            PEAK.load(Ordering::Relaxed),
            SAID.load(Ordering::Relaxed) as f64 / 16000.0,
            SAID_PEAK.load(Ordering::Relaxed)
        ));
        let replaced = talk.replaced.load(Ordering::SeqCst);
        if !replaced {
            *s.voice.lock().unwrap() = None;
        }
        drop(held);
        if replaced {
            return dlog("[voice] the same phone started another");
        }
        match r {
            Ok(()) => send(&s, ServerMsg::VoiceState { state: "ended".into(), message: None }),
            Err(e) => {
                dlog(&format!("[voice] {e}"));
                send(&s, ServerMsg::VoiceState { state: "error".into(), message: Some(e) })
            }
        }
    });
}

/// The agent's terminal here, as the shared driver works it.
struct Io<'a> {
    s: &'a Session,
    pty: &'a str,
    rx: Mutex<mpsc::Receiver<crate::PtyTapMsg>>,
}

impl voice::Io for Io<'_> {
    fn input(&self, data: &[u8]) -> Result<(), String> {
        self.s.host.pty_input(self.pty, data)
    }
    fn size(&self) -> Option<(u16, u16)> {
        self.s.host.pty_size(self.pty)
    }
    fn drawn(&self) -> Vec<Vec<u8>> {
        self.rx.lock().unwrap().try_iter().filter_map(|m| if let crate::PtyTapMsg::Data(b) = m { Some(b) } else { None }).collect()
    }
    fn send(&self, msg: ServerMsg) {
        send(self.s, msg);
    }
}

fn run_dictation(io: &Io, live: &mut Live, on_server: bool, rx: mpsc::Receiver<Stop>) -> Result<(), String> {
    let before = voice::before_dictating(io, live)?;
    // On a server the key is held over there, with its own settings read.
    let server = if on_server { Some(OnServer::open(io.pty, "dictate")?) } else { None };
    if server.is_none() && !crate::voice_audio::hold_mode_on() {
        // Idempotent: turns voice on in hold mode, or says it already is.
        io.input(b"/voice hold\r")?;
        std::thread::sleep(Duration::from_millis(1200));
    }
    #[cfg(target_os = "macos")]
    let _defaults = if server.is_none() { Some(crate::voice_audio::Defaults::take()?) } else { None };
    let press = || if on_server { Ok(()) } else { io.input(b" ") };
    // The server lets go of its key, after the last words.
    let release = |keep: bool| {
        if let Some(v) = server.filter(|_| keep) {
            v.finish();
        }
    };
    voice::dictate(io, live, &before, press, release, rx)
}

/// A call with Claude Code on a server: its voice comes back over the
/// server's link instead of from a tap of its process.
fn run_server_call(io: &Io, live: &mut Live, rx: mpsc::Receiver<Stop>) -> Result<(), String> {
    let take = |v: &OnServer| {
        let said = v.0.as_ref().map(|v| v.take()).unwrap_or_default();
        for b in said.iter().filter_map(|d| termic_remote::unb64(d)) {
            SAID.fetch_add(b.len() as u64 / 2, Ordering::Relaxed);
            SAID_PEAK.fetch_max(b.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]).unsigned_abs() as u64).max().unwrap_or(0), Ordering::Relaxed);
        }
        said
    };
    voice::call(io, live, || OnServer::open(io.pty, "call"), take, rx)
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

/// Whether a project lives on a server.
fn server_of(s: &Session, project: &str) -> bool {
    s.host.projects_tasks().0.iter().any(|p| p.id == project && p.server.is_some())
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
    if let Some(mic) = SERVER_MIC.lock().unwrap().as_ref() {
        return ServerVoice::hear(mic, data);
    }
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

/// Antigravity's dictation: `/voice dictate` records and streams the words
/// into its box; Enter inserts them (after "Finishing up..."), Esc discards.
fn run_agy_dictation(io: &Io, live: &mut Live, rx: mpsc::Receiver<Stop>) -> Result<(), String> {
    let first = live.look(io);
    if first.input.is_none() {
        return Err("Antigravity is not at its prompt".into());
    }
    if first.in_call {
        return Err("Antigravity is on a call".into());
    }
    // The command needs an empty box; what is left reads as the placeholder.
    empty_box(io, live)?;
    let before = live.look(io).input.unwrap_or_default();
    // Before recording starts: it opens the default input then.
    #[cfg(target_os = "macos")]
    let _defaults = crate::voice_audio::Defaults::take()?;
    command(io, live, "/voice dictate")?;
    let deadline = Instant::now() + Duration::from_secs(8);
    while !live.look(io).busy {
        if Instant::now() > deadline {
            return Err("Antigravity did not start dictating".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    io.send(ServerMsg::VoiceState { state: "live".into(), message: None });
    let mut shown = String::new();
    let stop = loop {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(st) => break st,
            Err(RecvTimeoutError::Disconnected) => break Stop::Cancel,
            Err(RecvTimeoutError::Timeout) => {}
        }
        let v = live.look(io);
        if !v.busy {
            // Ended at the computer (Enter or Esc there).
            break Stop::Keep;
        }
        if let Some(now) = v.input {
            let text = spoken(&now, &before);
            if text != shown {
                io.send(ServerMsg::VoiceText { text: text.clone(), done: false });
                shown = text;
            }
        }
    };
    if live.look(io).busy {
        io.input(if matches!(stop, Stop::Keep) { b"\r" } else { b"\x1b" })?;
    }
    // Enter: "Finishing up..." while the last words come, then the box holds them.
    let deadline = Instant::now() + Duration::from_secs(10);
    let (mut text, mut stable) = (shown, Instant::now());
    loop {
        let v = live.look(io);
        let now = v.input.as_deref().map(|i| spoken(i, &before)).unwrap_or_default();
        if now != text {
            io.send(ServerMsg::VoiceText { text: now.clone(), done: false });
            text = now;
            stable = Instant::now();
        }
        if (!v.busy && stable.elapsed() >= Duration::from_millis(500)) || Instant::now() > deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    empty_box(io, live)?;
    if matches!(stop, Stop::Keep) {
        io.send(ServerMsg::VoiceText { text, done: true });
    }
    Ok(())
}

fn run_call(io: &Io, live: &mut Live, rx: mpsc::Receiver<Stop>) -> Result<(), String> {
    let agent = live.agent;
    let first = live.look(io);
    if first.input.is_none() {
        return Err(format!("{} is not at its prompt", agent.name()));
    }
    #[cfg(target_os = "macos")]
    if !crate::voice_audio::calls_supported() {
        return Err("calls from the phone need macOS 14.2 or later on the computer".into());
    }
    // Before the agent is called: without it the call would be silent.
    #[cfg(target_os = "macos")]
    crate::voice_audio::may_record_system_audio()?;
    #[cfg(target_os = "macos")]
    let _defaults = crate::voice_audio::Defaults::take()?;
    // Claude's voice, from Claude Code's processes: opened once one of them
    // has audio, and again when that set changes (a helper that plays).
    #[cfg(target_os = "macos")]
    let mut claude: Option<crate::voice_audio::Tap> = None;
    #[cfg(target_os = "macos")]
    let mut last_procs = Instant::now() - Duration::from_secs(1);
    // A call already running at the desk opened the Mac's own microphone and
    // speakers when it started, and Claude Code does not follow a change of
    // default device: taken over as is, it kept the Mac's mic, played its
    // voice out of the Mac and heard itself. Hang it up and start it again,
    // now that Termic Audio is the default both ways.
    if first.in_call {
        io.input(agent.hang_up())?;
        let deadline = Instant::now() + Duration::from_secs(4);
        while live.look(io).in_call {
            if Instant::now() > deadline {
                return Err(format!("{} did not hang up the call at the computer", agent.name()));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    {
        empty_box(io, live)?;
        match agent {
            Agent::Claude => io.input(b"/voice call\r")?,
            Agent::Agy => command(io, live, "/voice live")?,
            Agent::Codex => io.input(F8)?,
        }
        let deadline = Instant::now() + Duration::from_secs(12);
        while !live.look(io).in_call {
            if Instant::now() > deadline {
                return Err(format!("{} did not start the call", agent.name()));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    io.send(ServerMsg::VoiceState { state: "live".into(), message: None });
    let mut last_look = Instant::now();
    // Why the call ends before anyone hung up; the agent's is hung up too.
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut failed: Option<String> = None;
    loop {
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(_) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
        #[cfg(target_os = "macos")]
        {
            if last_procs.elapsed() >= Duration::from_millis(250) {
                last_procs = Instant::now();
                let pids = tree(io.s.host.pty_pid(io.pty));
                let procs = crate::voice_audio::audio_processes(&pids);
                // Again for a process it does not hear yet; one that left
                // needs nothing, and reopening costs a gap in the voice.
                let hears = claude.as_mut().is_some_and(|c| c.alive() && procs.iter().all(|p| c.procs.contains(p)));
                if !procs.is_empty() && !hears {
                    // The old tap goes first: one tap of a process at a time.
                    drop(claude.take());
                    match crate::voice_audio::Tap::open(&pids, procs) {
                        Ok(c) => claude = Some(c),
                        Err(e) => {
                            dlog(&format!("[voice] tap: {e}"));
                            failed = Some(e);
                            break;
                        }
                    }
                }
            }
            let pcm = claude.as_mut().map(|c| c.take()).unwrap_or_default();
            if !pcm.is_empty() {
                SAID.fetch_add(pcm.len() as u64, Ordering::Relaxed);
                SAID_PEAK.fetch_max(pcm.iter().map(|v| v.unsigned_abs() as u64).max().unwrap_or(0), Ordering::Relaxed);
                let bytes: Vec<u8> = pcm.iter().flat_map(|v| v.to_le_bytes()).collect();
                io.send(ServerMsg::VoiceAudio { data: termic_remote::b64(&bytes) });
            }
        }
        // Hung up at the desk, or Claude ended it.
        if last_look.elapsed() >= Duration::from_secs(1) {
            last_look = Instant::now();
            if !live.look(io).in_call {
                return Ok(());
            }
        }
    }
    // Only while it is up: Codex's F8 would start a new one.
    if live.look(io).in_call {
        io.input(agent.hang_up())?;
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while live.look(io).in_call && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
    }
    failed.map_or(Ok(()), Err)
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


/// The phone's voice against a REAL Antigravity CLI, end to end on this Mac:
/// the same `start` / `audio` / `stop` a phone's messages reach, speech made
/// by `say` fed in as the phone's microphone (through Termic Remote Voice),
/// agy's own transcript read back, and on a call its spoken answer tapped
/// from its process. Ignored: it needs agy signed in, Termic Remote Voice
/// installed, system-audio recording allowed for the test binary, and it
/// switches the Mac's default input while it runs. Route the default OUTPUT
/// to a silent device first (BlackHole) unless the answer may be heard.
///
/// TERMIC_AGY_DIR=<a folder agy already trusts> cargo test --lib agy_voice_end_to_end -- --ignored --nocapture
#[cfg(all(test, target_os = "macos"))]
mod agy_live {
    use super::*;
    use crate::cli_server::test_support::{project, task, StubHost};
    use crate::peers::Grant;
    use crate::remote_server::{StreamClient, Via};
    use termic_remote::wire::ClientKind;
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::io::{Read, Write};
    use std::sync::Mutex;

    struct NoUi;
    impl crate::peers::PeerUi for NoUi {
        fn changed(&self) {}
        fn pairing(&self, _: &crate::peers::PairingView) {}
    }

    /// 16 kHz mono PCM of `text`, as the phone records it.
    fn speech(text: &str) -> Vec<i16> {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("s.wav");
        let ok = std::process::Command::new("/usr/bin/say").args(["-o"]).arg(&f).args(["--data-format=LEI16@16000", text]).status().unwrap();
        assert!(ok.success());
        let b = std::fs::read(&f).unwrap();
        // The samples follow the "data" chunk header.
        let at = b.windows(4).position(|w| w == b"data").unwrap() + 8;
        b[at..].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect()
    }

    /// The phone's microphone: 100 ms chunks in real time, then a second of quiet.
    fn talk(s: &Session, pcm: &[i16]) {
        let quiet = vec![0i16; 16000];
        for chunk in pcm.chunks(1600).chain(quiet.chunks(1600)) {
            let bytes: Vec<u8> = chunk.iter().flat_map(|v| v.to_le_bytes()).collect();
            audio(s, &termic_remote::b64(&bytes));
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    struct Rig {
        s: Arc<Session>,
        drain: termic_remote::outbox::Drain,
        host: Arc<StubHost>,
        child: Box<dyn portable_pty::Child + Send + Sync>,
        _node_dir: tempfile::TempDir,
    }

    impl Rig {
        fn state(&self, want: &str) {
            loop {
                match self.drain.next_msg(Duration::from_secs(40)) {
                    Some(ServerMsg::VoiceState { state, message }) => {
                        assert_ne!(state, "error", "{message:?}");
                        if state == want {
                            return;
                        }
                    }
                    Some(_) => {}
                    None => panic!("no voice_state {want}"),
                }
            }
        }

        /// Seconds of the agent's voice (not silence) that came back within `secs`.
        fn heard(&self, secs: u64) -> f64 {
            let until = Instant::now() + Duration::from_secs(secs);
            let mut said = 0usize;
            while Instant::now() < until && said <= 8000 {
                if let Some(ServerMsg::VoiceAudio { data }) = self.drain.next_msg(Duration::from_millis(500)) {
                    let b = termic_remote::unb64(&data).unwrap_or_default();
                    said += b.chunks_exact(2).filter(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs() > 300).count();
                }
            }
            said as f64 / 16000.0
        }

        fn screen(&self) -> Vec<String> {
            termic_remote::screen::render(&self.host.pty_rings.lock().unwrap()["pty1"].0, 24, 80)
        }
    }

    /// `cli` running in a real PTY in a task of the stub host, and a phone's session.
    fn rig(cli: &str) -> Rig {
        assert_eq!(crate::voice_audio::voice_device_status(), "on", "Termic Remote Voice installed");
        let dir = std::env::var("TERMIC_AGY_DIR").expect("TERMIC_AGY_DIR: a folder the agent trusts");
        // The agent in a real PTY, bridged into the stub host's PTY table.
        let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut cmd = CommandBuilder::new(cli);
        // As Termic spawns it (agents.ts ALWAYS_SPAWN_ARGS): attached to the
        // shared daemon, Codex's voice plays from the daemon, outside the tab.
        if cli == "codex" {
            cmd.arg("--no-daemon");
        }
        cmd.cwd(&dir);
        cmd.env("TERM", "xterm-256color");
        let child = pair.slave.spawn_command(cmd).unwrap();
        let mut t = task("t1", "voice", "p1", &dir);
        t.cli = cli.into();
        let host = Arc::new(StubHost { projects: vec![project("p1", "proj", &dir)], tasks: vec![t], ..Default::default() });
        host.role_ptys.lock().unwrap().insert(("t1".into(), "agent".into()), "pty1".into());
        host.pty_rings.lock().unwrap().insert("pty1".into(), (Vec::new(), false));
        host.pty_pids.lock().unwrap().insert("pty1".into(), child.process_id().unwrap());
        let (h, mut reader) = (host.clone(), pair.master.try_clone_reader().unwrap());
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                h.pty_rings.lock().unwrap().get_mut("pty1").unwrap().0.extend_from_slice(&buf[..n]);
                for tap in h.taps.lock().unwrap().get("pty1").into_iter().flatten() {
                    let _ = tap.try_send(crate::PtyTapMsg::Data(buf[..n].to_vec()));
                }
            }
        });
        let writer = Arc::new(Mutex::new(pair.master.take_writer().unwrap()));
        let (h, w) = (host.clone(), writer.clone());
        std::thread::spawn(move || loop {
            let ins: Vec<_> = std::mem::take(&mut *h.pty_inputs.lock().unwrap());
            for (_, b) in ins {
                let _ = w.lock().unwrap().write_all(&b);
            }
            std::thread::sleep(Duration::from_millis(10));
        });
        // Boot, and the opening banner (agy) or recap (codex) dismissed.
        std::thread::sleep(Duration::from_secs(8));
        writer.lock().unwrap().write_all(b"\x1b").unwrap();
        std::thread::sleep(Duration::from_secs(1));

        let node_dir = tempfile::tempdir().unwrap();
        let node = crate::peers::Node::new(node_dir.path().into(), host.clone(), Arc::new(NoUi), Box::new(Default::default), "1".into());
        let (out, drain) = termic_remote::outbox::Outbox::new();
        let client = StreamClient { id: "phone".into(), name: "Test phone".into(), kind: ClientKind::Phone, grant: Grant::Drive, wants_tasks: false, wants_notices: false, version: None, via: Via::Relay };
        let s = Arc::new(Session {
            host: host.clone(),
            node,
            client,
            out,
            term: Arc::new(Mutex::new(None)),
            done: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            chat: AtomicU64::new(0),
            live: 0,
            notices: Mutex::new(None),
            voice: Mutex::new(None),
        });
        Rig { s, drain, host, child, _node_dir: node_dir }
    }

    #[test]
    #[ignore]
    fn agy_voice_end_to_end() {
        let mut rig = rig("agy");
        let (s, drain, state) = (rig.s.clone(), &rig.drain, |w: &str| rig.state(w));
        // Dictation: the words stream back, Keep inserts them, the box is emptied.
        start(&s, "t1", None, "dictate");
        state("live");
        talk(&s, &speech("What is the capital of France"));
        stop(&s, "keep");
        let mut partial = 0;
        let words = loop {
            match drain.next_msg(Duration::from_secs(20)) {
                Some(ServerMsg::VoiceText { text, done: true }) => break text,
                Some(ServerMsg::VoiceText { .. }) => partial += 1,
                Some(ServerMsg::VoiceState { state, message }) => assert_ne!(state, "error", "{message:?}"),
                Some(_) => {}
                None => panic!("no final words"),
            }
        };
        eprintln!("dictated: {words:?} after {partial} partial updates");
        assert!(words.to_lowercase().contains("capital of france"), "{words:?}");
        state("ended");

        // Cancel: nothing comes back as words.
        start(&s, "t1", None, "dictate");
        state("live");
        talk(&s, &speech("Never mind"));
        stop(&s, "cancel");
        loop {
            match drain.next_msg(Duration::from_secs(20)) {
                Some(ServerMsg::VoiceText { done: true, text }) => panic!("a cancel sent words: {text:?}"),
                Some(ServerMsg::VoiceState { state, .. }) if state == "ended" => break,
                Some(ServerMsg::VoiceState { state, message }) => assert_ne!(state, "error", "{message:?}"),
                Some(_) => {}
                None => panic!("cancel never ended"),
            }
        }

        // A call: agy hears the question and its spoken answer comes back.
        start(&s, "t1", None, "call");
        state("live");
        talk(&s, &speech("Hi. In one short sentence, what is two plus two?"));
        let said = rig.heard(25);
        eprintln!("agy said {said:.1} s");
        assert!(said >= 0.5, "agy's voice came back, not silence");
        stop(&s, "cancel");
        state("ended");
        let lines = rig.screen();
        assert!(!termic_remote::screen::agy_voice(&lines).in_call, "hung up: {lines:?}");
        let _ = rig.child.kill();
    }

    #[test]
    #[ignore]
    fn codex_call_end_to_end() {
        let mut rig = rig("codex");
        let s = rig.s.clone();
        // No dictation: refused before anything is typed.
        start(&s, "t1", None, "dictate");
        match rig.drain.next_msg(Duration::from_secs(5)) {
            Some(ServerMsg::VoiceState { state, message }) => assert_eq!((state.as_str(), message.as_deref()), ("error", Some("Codex has no dictation, only calls"))),
            m => panic!("{m:?}"),
        }
        start(&s, "t1", None, "call");
        rig.state("live");
        talk(&s, &speech("Hi. In one short sentence, what is two plus two?"));
        let said = rig.heard(30);
        eprintln!("codex said {said:.1} s");
        assert!(said >= 0.5, "Codex's voice came back, not silence");
        stop(&s, "cancel");
        rig.state("ended");
        let lines = rig.screen();
        assert!(!termic_remote::screen::codex_voice(&lines).in_call, "hung up: {lines:?}");
        let _ = rig.child.kill();
    }
}
