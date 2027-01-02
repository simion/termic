//! A phone connected straight to this box talking to a task's Claude: the
//! desktop's own driver (termic_remote::voice) works its keys and reads its
//! screen, over the box's microphone and speaker (voice.rs).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use termic_remote::voice::{self as driver, claim, Agent, Live, Slot, Talk};
pub use termic_remote::voice::Stop;
use termic_remote::wire::ServerMsg;

use super::{send, Session};
use crate::pty::{Pty, TapMsg};
use crate::voice::Voice;
use crate::{util, verbs};

/// The one voice session on this box that a phone runs itself.
static ACTIVE: LazyLock<Slot> = LazyLock::new(Slot::default);
const HERE: &str = "this server";

struct Io<'a> {
    s: &'a Session,
    pty: Arc<Pty>,
    tap: u64,
    rx: Mutex<mpsc::Receiver<TapMsg>>,
}

impl driver::Io for Io<'_> {
    fn input(&self, data: &[u8]) -> Result<(), String> {
        self.pty.input(data)
    }
    fn size(&self) -> Option<(u16, u16)> {
        Some(self.pty.size())
    }
    fn drawn(&self) -> Vec<Vec<u8>> {
        self.rx.lock().unwrap().try_iter().filter_map(|m| if let TapMsg::Data(b) = m { Some(b) } else { None }).collect()
    }
    fn send(&self, msg: ServerMsg) {
        send(self.s, msg);
    }
}

impl Drop for Io<'_> {
    fn drop(&mut self) {
        self.pty.unsubscribe(self.tap);
    }
}

/// `voice_start` from a phone. Answered with `voice_state`.
pub fn start(s: &Arc<Session>, task: String, mode: &str) {
    let state = |s: &Session, st: &str, message: Option<String>| send(s, ServerMsg::VoiceState { state: st.into(), message });
    let call = match mode {
        "call" => true,
        "dictate" => false,
        _ => return state(s, "error", Some(format!("unknown voice mode {mode}"))),
    };
    let (tx, rx) = mpsc::channel();
    *s.talk.lock().unwrap() = Some(tx.clone());
    let id = s.phone.as_ref().map(|p| p.0.clone()).unwrap_or_default();
    let talk = Arc::new(Talk { client: id, name: "another phone".into(), stop: tx, replaced: AtomicBool::new(false) });
    let s = s.clone();
    std::thread::spawn(move || {
        let r = claim(&ACTIVE, talk.clone(), Duration::from_secs(10), HERE).and_then(|_held| {
            let r = run(&s, &task, call, rx);
            s.voice.lock().unwrap().take();
            r
        });
        // The same phone started another: a word about this one would end it.
        if talk.replaced.load(Ordering::SeqCst) {
            return;
        }
        *s.talk.lock().unwrap() = None;
        match r {
            Ok(()) => state(&s, "ended", None),
            Err(e) => {
                util::log(&format!("[voice] {e}"));
                state(&s, "error", Some(e));
            }
        }
    });
}

fn run(s: &Arc<Session>, task: &str, call: bool, rx: mpsc::Receiver<Stop>) -> Result<(), String> {
    let t = verbs::resolve(&s.d, Some(task), None, None).map_err(|e| e.1)?;
    if t.agent != "claude" {
        return Err("only Claude Code can hear you on a server".into());
    }
    // One that is not running is started in its last conversation, so a call
    // on an idle task just works.
    let (pty, woke) = match s.d.agent_pty(&t.id) {
        Some(p) => (p, false),
        None => (s.d.start_agent(&t, false)?, true),
    };
    let (tap, backlog, out) = pty.subscribe()?;
    let io = Io { s, pty: pty.clone(), tap, rx: Mutex::new(out) };
    let mut live = Live::open(&io, &backlog, woke, Agent::Claude)?;
    // Hung up while the agent started.
    if !matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)) {
        return Ok(());
    }
    // The microphone goes to `s.voice`, which `voice_audio` feeds.
    let (up, states) = mpsc::channel();
    let open = |dictate: bool| -> Result<(), String> {
        let (say, up) = (s.clone(), up.clone());
        let v = Voice::start(
            pty.clone(),
            dictate,
            move |pcm| {
                let bytes: Vec<u8> = pcm.iter().flat_map(|v| v.to_le_bytes()).collect();
                send(&say, ServerMsg::VoiceAudio { data: termic_remote::b64(&bytes) });
            },
            move |st| {
                let _ = up.send(st == "ended");
            },
        )?;
        *s.voice.lock().unwrap() = Some(v);
        match states.recv_timeout(Duration::from_secs(8)) {
            Ok(false) => Ok(()),
            _ => Err("the server could not start voice".into()),
        }
    };
    if call {
        // What Claude says goes to the phone as it is heard (`say`).
        return driver::call(&io, &mut live, || open(false), |_| Vec::new(), rx);
    }
    let before = driver::before_dictating(&io, &mut live)?;
    open(true)?;
    // The key is held by the microphone (voice.rs); kept, it is let go after
    // the last words.
    let release = |keep: bool| {
        if let Some(v) = s.voice.lock().unwrap().take().filter(|_| keep) {
            v.finish();
        }
        let _ = states.recv_timeout(Duration::from_secs(5));
    };
    driver::dictate(&io, &mut live, &before, || Ok(()), release, rx)
}
