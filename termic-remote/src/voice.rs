//! Talking to an agent through its OWN voice (docs/remote.md, "Voice"): the
//! keys that start and end it, and its screen, which is where the words come
//! back. The desktop drives an agent of its own or one on a server with it,
//! termic-server the ones a phone reaches straight. What the microphone and
//! the speaker are is the host's business.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::screen::{voice_of, AgentVoice, Screen};
use crate::wire::ServerMsg;

/// A voice session's stop, from the phone (`voice_stop`) or its going.
pub enum Stop {
    Keep,
    Cancel,
}

/// A voice session, as another one that wants its place sees it.
pub struct Talk {
    /// The phone's id and name.
    pub client: String,
    pub name: String,
    pub stop: mpsc::Sender<Stop>,
    /// The same phone started another: this one ends without a word, or its
    /// "ended" would end the new one on the phone.
    pub replaced: AtomicBool,
}
/// The one voice session a machine has.
#[derive(Default)]
pub struct Slot(Mutex<Option<Arc<Talk>>>, Condvar);
/// Holds the slot, and frees it however the session ends.
pub struct Claim<'a>(&'a Slot);
impl Drop for Claim<'_> {
    fn drop(&mut self) {
        *self.0 .0.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.0 .1.notify_all();
    }
}

/// Take the slot. A phone takes over from itself: it was closed or lost its
/// network mid-call, and is back before this computer noticed. From another
/// phone it is refused.
pub fn claim<'a>(slot: &'a Slot, talk: Arc<Talk>, wait: Duration, here: &str) -> Result<Claim<'a>, String> {
    let mut held = slot.0.lock().unwrap_or_else(|e| e.into_inner());
    let until = Instant::now() + wait;
    while let Some(old) = held.clone() {
        if old.client != talk.client {
            return Err(format!("{} is already talking to an agent on {here}", old.name));
        }
        if !old.replaced.swap(true, Ordering::SeqCst) {
            let _ = old.stop.send(Stop::Cancel);
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(format!("the last call on {here} is still ending, try again in a moment"));
        }
        held = slot.1.wait_timeout(held, left).unwrap_or_else(|e| e.into_inner()).0;
    }
    *held = Some(talk);
    drop(held);
    Ok(Claim(slot))
}

/// The agent whose own voice a session drives: what differs between them.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Agent {
    Claude,
    Agy,
    Codex,
}

impl Agent {
    pub fn of(cli: &str) -> Option<Agent> {
        match cli {
            "claude" => Some(Agent::Claude),
            "agy" | "antigravity" => Some(Agent::Agy),
            "codex" => Some(Agent::Codex),
            _ => None,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Agent::Claude => "Claude Code",
            Agent::Agy => "Antigravity",
            Agent::Codex => "Codex",
        }
    }
    pub fn read(self) -> fn(&[String]) -> AgentVoice {
        voice_of(match self {
            Agent::Claude => "claude",
            Agent::Agy => "agy",
            Agent::Codex => "codex",
        })
        .expect("both agents have a reader")
    }
    /// Hang up: Claude Code's ctrl+x h chord, Antigravity's F7, Codex's F8
    /// (which toggles, so it is only sent while a call is up).
    pub fn hang_up(self) -> &'static [u8] {
        match self {
            Agent::Claude => b"\x18h",
            Agent::Agy => b"\x1b[18~",
            Agent::Codex => F8,
        }
    }
}

/// F8: Codex starts and ends its voice conversation with it.
pub const F8: &[u8] = b"\x1b[19~";

/// What a held key sends, and how often: macOS's fastest key repeat is
/// about 30 ms, Claude Code takes a gap well over that as a release.
pub const HOLD_EVERY: Duration = Duration::from_millis(40);

/// The agent's terminal and the phone, for whoever runs the session.
pub trait Io {
    /// Type into the agent.
    fn input(&self, data: &[u8]) -> Result<(), String>;
    /// Its terminal's rows and columns.
    fn size(&self) -> Option<(u16, u16)>;
    /// What it drew since the last call.
    fn drawn(&self) -> Vec<Vec<u8>>;
    /// To the phone.
    fn send(&self, msg: ServerMsg);
}

/// The agent's screen, from every byte it draws while the session runs: it
/// repaints only the cells that change, so the retained tail of its output
/// loses the box within minutes of a meter moving.
pub struct Live {
    screen: Screen,
    pub agent: Agent,
}

impl Live {
    /// `backlog`: its retained output. `woke`: the agent was just started, so
    /// give it time to boot and draw its input box, not the two seconds a
    /// repaint takes.
    pub fn open(io: &dyn Io, backlog: &[u8], woke: bool, agent: Agent) -> Result<Live, String> {
        let (rows, cols) = io.size().unwrap_or((24, 80));
        let mut screen = Screen::new(rows, cols);
        screen.feed(backlog);
        let mut live = Live { screen, agent };
        if live.look(io).input.is_none() {
            // Ctrl-L: Claude Code draws its whole screen again.
            io.input(b"\x0c")?;
            let deadline = Instant::now() + Duration::from_secs(if woke { 30 } else { 2 });
            while live.look(io).input.is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        Ok(live)
    }

    pub fn look(&mut self, io: &dyn Io) -> AgentVoice {
        if let Some((rows, cols)) = io.size() {
            self.screen.resize(rows, cols);
        }
        for b in io.drawn() {
            self.screen.feed(&b);
        }
        (self.agent.read())(&self.screen.lines())
    }
}

/// The box's text before the phone spoke: the placeholder Claude Code
/// draws in an empty box reads as text, so what was there is not the
/// phone's.
pub fn spoken(now: &str, before: &str) -> String {
    now.strip_prefix(before).unwrap_or(now).trim().to_string()
}

/// Clear one row of Claude Code's input box (end of line, then delete to
/// its start). One row only: a wrapped transcript keeps its earlier rows.
pub const CLEAR: &[u8] = b"\x05\x15";

/// Empty Claude Code's input box, every row of it. One CLEAR left the first
/// rows of a long transcript behind, and the phone's send then landed
/// after them: the message arrived with its start twice. Stops when the
/// box is empty or a CLEAR changes nothing (only the placeholder is left).
pub fn empty_box(io: &dyn Io, live: &mut Live) -> Result<(), String> {
    let mut seen = live.look(io).input;
    for _ in 0..40 {
        if seen.as_deref().is_none_or(str::is_empty) {
            break;
        }
        io.input(CLEAR)?;
        // Up to 400 ms for the redraw to show the row gone.
        let until = Instant::now() + Duration::from_millis(400);
        let mut now = live.look(io).input;
        while now == seen && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(40));
            now = live.look(io).input;
        }
        if now == seen {
            break;
        }
        seen = now;
    }
    Ok(())
}

/// What is in Claude Code's box as a dictation starts, or why it cannot.
pub fn before_dictating(io: &dyn Io, live: &mut Live) -> Result<String, String> {
    let v = live.look(io);
    if v.in_call {
        return Err("Claude Code is on a call".into());
    }
    v.input.ok_or_else(|| "Claude Code is not at its prompt".into())
}

/// A dictation into Claude Code, its push-to-talk key already down: `press`
/// repeats it (or does nothing, where something else holds it) and `release`
/// lets go, with whether the words are kept.
pub fn dictate(
    io: &dyn Io,
    live: &mut Live,
    before: &str,
    press: impl Fn() -> Result<(), String>,
    release: impl FnOnce(bool),
    rx: mpsc::Receiver<Stop>,
) -> Result<(), String> {
    io.send(ServerMsg::VoiceState { state: "live".into(), message: None });
    let mut shown = String::new();
    let mut last_look = Instant::now();
    let stop = loop {
        match rx.recv_timeout(HOLD_EVERY) {
            Ok(st) => break st,
            Err(RecvTimeoutError::Disconnected) => break Stop::Cancel,
            Err(RecvTimeoutError::Timeout) => {}
        }
        press()?;
        if last_look.elapsed() >= Duration::from_millis(200) {
            last_look = Instant::now();
            if let Some(now) = live.look(io).input {
                let text = spoken(&now, before);
                if text != shown {
                    io.send(ServerMsg::VoiceText { text: text.clone(), done: false });
                    shown = text;
                }
            }
        }
    };
    release(matches!(stop, Stop::Keep));
    // Released: Claude Code finishes transcribing (a second or two), then
    // the box holds the words.
    let deadline = Instant::now() + Duration::from_secs(8);
    let (mut text, mut stable) = (shown, Instant::now());
    loop {
        let v = live.look(io);
        let now = v.input.as_deref().map(|i| spoken(i, before)).unwrap_or_default();
        if now != text {
            if !v.busy {
                io.send(ServerMsg::VoiceText { text: now.clone(), done: false });
            }
            text = now;
            stable = Instant::now();
        }
        if (!v.busy && stable.elapsed() >= Duration::from_millis(500)) || Instant::now() > deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if text.is_empty() {
        // Spaces Claude Code took as typed read as an empty box.
        io.input(CLEAR)?;
    }
    empty_box(io, live)?;
    if matches!(stop, Stop::Keep) {
        io.send(ServerMsg::VoiceText { text, done: true });
    }
    Ok(())
}

/// Type a slash command into Antigravity's empty box and run it. Typed and
/// entered in one write, its command menu was still on the first match
/// when Enter came: `/voice dictate` ran as `/voice`, a call. So Enter
/// waits until the box shows the whole command.
pub fn command(io: &dyn Io, live: &mut Live, cmd: &str) -> Result<(), String> {
    io.input(cmd.as_bytes())?;
    let deadline = Instant::now() + Duration::from_secs(3);
    while live.look(io).input.as_deref() != Some(cmd) {
        if Instant::now() > deadline {
            return Err(format!("{} did not take `{cmd}`", live.agent.name()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    // The menu filters on the last key: a beat for it to settle.
    std::thread::sleep(Duration::from_millis(300));
    io.input(b"\r")?;
    Ok(())
}

/// A call with Claude Code on a server, which has its own microphone and
/// speaker for it: `open` readies them, `take` is what Claude said since (none
/// where it goes to the phone by itself).
pub fn call<V>(
    io: &dyn Io,
    live: &mut Live,
    open: impl FnOnce() -> Result<V, String>,
    take: impl Fn(&V) -> Vec<String>,
    rx: mpsc::Receiver<Stop>,
) -> Result<(), String> {
    let first = live.look(io);
    if first.input.is_none() {
        return Err("Claude Code is not at its prompt".into());
    }
    // Before the command: Claude Code opens the microphone as it starts.
    let voice = open()?;
    if !first.in_call {
        empty_box(io, live)?;
        io.input(b"/voice call\r")?;
        let deadline = Instant::now() + Duration::from_secs(15);
        while !live.look(io).in_call {
            if rx.try_recv().is_ok() {
                // Hung up while it connected: it may still come up.
                return hang_up(io, live);
            }
            if Instant::now() > deadline {
                return Err("Claude Code did not start the call".into());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    io.send(ServerMsg::VoiceState { state: "live".into(), message: None });
    let mut last_look = Instant::now();
    loop {
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(_) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
        for data in take(&voice) {
            io.send(ServerMsg::VoiceAudio { data });
        }
        if last_look.elapsed() >= Duration::from_secs(1) {
            last_look = Instant::now();
            if !live.look(io).in_call {
                return Ok(());
            }
        }
    }
    hang_up(io, live)
}

/// End Claude Code's call and wait until it is over.
pub fn hang_up(io: &dyn Io, live: &mut Live) -> Result<(), String> {
    io.input(live.agent.hang_up())?;
    let deadline = Instant::now() + Duration::from_secs(4);
    while live.look(io).in_call && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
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

#[cfg(test)]
mod slot {
    use super::*;

    fn talk(client: &str) -> (Arc<Talk>, mpsc::Receiver<Stop>) {
        let (stop, rx) = mpsc::channel();
        (Arc::new(Talk { client: client.into(), name: format!("{client}'s phone"), stop, replaced: AtomicBool::new(false) }), rx)
    }

    /// Closed mid-call and opened again: the phone was refused by its own
    /// call, which this computer had not given up on yet.
    #[test]
    fn a_phone_takes_over_from_itself_and_another_is_refused() {
        let slot = Slot::default();
        let (first, rx) = talk("alice");
        let held = claim(&slot, first.clone(), Duration::ZERO, "this Mac").ok().unwrap();
        let e = claim(&slot, talk("bob").0, Duration::ZERO, "this Mac").err().unwrap();
        assert!(e.starts_with("alice's phone is already talking"), "{e}");
        assert!(!first.replaced.load(Ordering::SeqCst), "bob ended nothing");
        std::thread::scope(|t| {
            t.spawn(move || {
                assert!(matches!(rx.recv_timeout(Duration::from_secs(5)), Ok(Stop::Cancel)), "told to hang up");
                drop(held);
            });
            assert!(claim(&slot, talk("alice").0, Duration::from_secs(5), "this Mac").is_ok());
        });
        assert!(first.replaced.load(Ordering::SeqCst), "and says nothing more to the phone");
        assert!(claim(&slot, talk("bob").0, Duration::ZERO, "this Mac").is_ok(), "free once it ends");
    }

    /// One that will not end does not keep the phone waiting for ever.
    #[test]
    fn a_session_that_never_ends_is_an_answer_not_a_hang() {
        let slot = Slot::default();
        let _held = claim(&slot, talk("alice").0, Duration::ZERO, "this Mac").ok().unwrap();
        let e = claim(&slot, talk("alice").0, Duration::from_millis(50), "this Mac").err().unwrap();
        assert!(e.contains("still ending"), "{e}");
    }
}
