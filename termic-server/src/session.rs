//! One client connection on the daemon's socket, plain framed messages
//! (SSH is the secure channel; the bridge only copies bytes).
//!
//! Mirrors the desktop's remote_server.rs: a full task snapshot on connect
//! and on every change, `call` on its own thread, one open terminal with
//! backlog-then-live and behind-means-resync. Threads: this one reads, a
//! writer owns the socket's write half (every message goes through its
//! queue), a state thread waits on the daemon's change condvar, and a
//! forwarder per open terminal reads its tap.

use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use termic_proto::{Command, ErrorCode, PhoneOp, Reply, ReplyData, Request};
use termic_remote::conn::{MsgReader, MsgWriter};
use termic_remote::framed::{FramedReader, FramedWriter};
use termic_remote::outbox::Outbox;
use termic_remote::wire::{self, caps, ClientMsg, HostKind, ServerMsg, TaskRow};

use crate::daemon::Daemon;
use crate::phones::{self, Desk};
use crate::pty::{self, Pty, TapMsg};
use crate::util;
use crate::verbs;
use crate::voice::{self, Voice};

/// Clients ping every 20 s; this much silence means the other end is gone.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(75);
/// Calls in flight per connection.
const MAX_CALLS: usize = 32;
/// Keystrokes per message.
const MAX_KEYS: usize = 64 * 1024;

#[path = "talk.rs"]
mod talk;

#[derive(Clone)]
struct Term {
    gen: u64,
    task_id: String,
    tab: Option<String>,
    pty: Arc<Pty>,
    tap: u64,
}

struct Session {
    d: Arc<Daemon>,
    out: Arc<Outbox>,
    term: Mutex<Option<Term>>,
    gen: AtomicU64,
    calls: AtomicUsize,
    done: AtomicBool,
    /// The daemon's `pty_open` PTYs this connection watches: id -> (PTY,
    /// tap). Dropped with the connection; the PTYs keep running.
    taps: Arc<Mutex<std::collections::HashMap<String, (Arc<pty::Pty>, u64)>>>,
    /// A desktop, as pushes see it (phones.rs). None for a phone.
    desk: Option<Arc<Desk>>,
    /// The phone this is, and its connection.
    phone: Option<(String, u64)>,
    /// Which `chat_open` is current; 0 for none.
    chat: AtomicU64,
    /// A phone whose app is in the background.
    away: AtomicBool,
    /// It came through the relay.
    relayed: bool,
    /// Its voice session (voice.rs), ended with the connection.
    voice: Mutex<Option<Voice>>,
    /// Ends the one a phone runs (talk.rs).
    talk: Mutex<Option<mpsc::Sender<termic_remote::voice::Stop>>>,
}

/// One connection on the daemon's unix socket (what `bridge` copies an ssh
/// session to): plain frames, since ssh is the secure channel.
pub fn serve(d: Arc<Daemon>, stream: UnixStream) {
    let _ = stream.set_read_timeout(Some(IDLE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let Ok(wstream) = stream.try_clone() else { return };
    let Ok(kill) = stream.try_clone() else { return };
    let mut reader = MsgReader::plain(Box::new(FramedReader(stream)));
    let writer = MsgWriter::plain(Box::new(FramedWriter(wstream)));
    let Ok(Some(hello @ ClientMsg::Hello { .. })) = reader.recv::<ClientMsg>() else { return };
    serve_conn(d, reader, writer, hello, None, false, Arc::new(move || {
        let _ = kill.shutdown(std::net::Shutdown::Both);
    }));
}

/// Serve one client whose hello has been read, over any transport: the unix
/// socket above, or the sealed stream a phone comes in on (phones.rs), which
/// names the `phone` (id, name) it proved to be. `kill` cuts the transport
/// when the session ends, so a blocked writer never outlives it.
pub fn serve_conn(d: Arc<Daemon>, mut reader: MsgReader, mut writer: MsgWriter, hello: ClientMsg, phone: Option<(String, String)>, relayed: bool, kill: Arc<dyn Fn() + Send + Sync>) {
    let ClientMsg::Hello { name, caps, .. } = hello else { return };
    let name = phone.as_ref().map(|p| p.1.clone()).unwrap_or(name);
    let wants_tasks = caps.iter().any(|c| c == caps::TASKS);
    let mut offers = vec![caps::CALL, caps::TASKS, caps::TERMINAL, caps::KEYS, caps::TRANSCRIPT, caps::RESIZE, caps::ACCOUNTS, caps::CREDENTIALS];
    if phone.is_some() {
        offers.extend([caps::NOISE, caps::CHAT, caps::AWAY, caps::RTT, caps::NEW_TASK]);
        offers.extend(voice::available().then_some(caps::VOICE));
        // One that came through the relay may move to a direct path.
        offers.extend(relayed.then_some(caps::P2P));
    } else {
        offers.extend([caps::PTY, caps::PTY_KEEP]);
        offers.extend(voice::available().then_some(caps::PTY_VOICE));
    }
    let welcome = ServerMsg::Welcome {
        v: wire::VERSION,
        id: d.id.clone(),
        name: d.name.clone(),
        version: crate::util::version(),
        kind: HostKind::Server,
        caps: offers.into_iter().map(String::from).collect(),
        grant: Some("drive".into()),
        needs: Some(termic_remote::compat::REQUIRES_DESKTOP.into()),
        // A phone saves where this box is now, so a new address from the
        // router does not strand it. A desktop has ssh's.
        hosts: if phone.is_some() { d.phones.addresses() } else { Vec::new() },
    };
    if writer.send(&welcome).is_err() {
        return;
    }
    if let Some((id, _)) = &phone {
        let (attention_s, done_s) = d.phones.prefs(id);
        if writer.send(&ServerMsg::NotifyPrefs { attention_s, done_s }).is_err() {
            return;
        }
        if phones::relay_message(&d).is_some_and(|m| writer.send(&m).is_err()) {
            return;
        }
    }
    util::log(&format!("{} connected: {name}", if phone.is_some() { "phone" } else { "client" }));
    let (out, rx) = Outbox::new();
    let out = Arc::new(out);
    let phone = phone.map(|(id, _)| {
        let (kill, out) = (kill.clone(), out.clone());
        let seq = d.phones.online(&id, Box::new(move || kill()), Box::new(move |m| out.send(m)));
        (id, seq)
    });
    let taps = Arc::new(Mutex::new(Default::default()));
    let desk = phone.is_none().then(|| Arc::new(Desk { taps: Arc::clone(&taps), ..Default::default() }));
    if let Some(k) = &desk {
        d.phones.desk(k.clone());
    }
    let s = Arc::new(Session {
        d: d.clone(),
        out,
        term: Mutex::new(None),
        gen: AtomicU64::new(0),
        calls: AtomicUsize::new(0),
        done: AtomicBool::new(false),
        taps,
        desk: desk.clone(),
        phone,
        chat: AtomicU64::new(0),
        away: AtomicBool::new(false),
        relayed,
        voice: Mutex::new(None),
        talk: Mutex::new(None),
    });
    let writer_thread = {
        let s = s.clone();
        let mut writer = writer;
        std::thread::spawn(move || s.out.write_loop(rx, &mut writer, || term_reset(&s)))
    };
    let state_thread = wants_tasks.then(|| {
        let s = s.clone();
        std::thread::spawn(move || state_loop(&s))
    });
    while let Ok(Some(msg)) = reader.recv::<ClientMsg>() {
        if let Some(k) = &desk {
            *k.heard.lock().unwrap() = Some(std::time::Instant::now());
        }
        handle(&s, msg);
    }
    if let Some(k) = &desk {
        d.phones.desk_gone(k);
    }
    if let Some((_, seq)) = &s.phone {
        d.phones.offline(*seq);
    }
    s.done.store(true, Ordering::SeqCst);
    close_term(&s);
    s.talk.lock().unwrap().take();
    s.voice.lock().unwrap().take();
    // Stop watching; the PTYs are the daemon's and keep running.
    for (_, (p, tap)) in s.taps.lock().unwrap().drain() {
        p.unsubscribe(tap);
    }
    d.nudge();
    if let Some(t) = state_thread {
        let _ = t.join();
    }
    s.out.stop();
    let _ = writer_thread.join();
    kill();
    util::log(&format!("client disconnected: {name}"));
}

fn send(s: &Session, msg: ServerMsg) {
    s.out.send(msg);
}

fn error(s: &Session, message: impl Into<String>) {
    send(s, ServerMsg::Error { message: message.into() });
}

fn ack(s: &Session, id: Option<String>, r: Result<(), String>) {
    if let Some(id) = id {
        let (ok, message) = match r {
            Ok(()) => (true, None),
            Err(e) => (false, Some(e)),
        };
        send(s, ServerMsg::Ack { id, ok, message });
    } else if let Err(e) = r {
        error(s, e);
    }
}

/// A task's running agent, by id or name: (task id, agent id, its PTY).
fn running(s: &Session, task: &str, tab: Option<&str>) -> Result<(String, String, Arc<Pty>), String> {
    if !matches!(tab, None | Some("agent") | Some("1") | Some("")) {
        return Err(format!("no tab \"{}\": termic-server tasks have one tab, \"agent\"", tab.unwrap_or_default()));
    }
    let t = verbs::resolve(&s.d, Some(task), None, None).map_err(|e| e.1)?;
    let pty = s.d.agent_pty(&t.id).ok_or_else(|| format!("{}'s agent is not running; start it first", t.name))?;
    Ok((t.id, t.agent, pty))
}

/// What a phone may ask of this box. It drives the tasks that are here and
/// starts new ones; it does not run programs, register folders or replace the
/// server.
///
/// Every command is named, with no `_`: a new one does not compile until
/// somebody decides here whether a phone connected straight to a server gets
/// it too, so the two ways in cannot drift apart unnoticed. Keep the table in
/// docs/remote.md ("A phone straight to a server") in step.
fn phone_may(cmd: &Command) -> bool {
    use Command as C;
    match cmd {
        C::List { .. } | C::Status { .. } | C::Send { .. } | C::Wait { .. } | C::Archive { .. } | C::Stop { .. } | C::Open { .. }
        | C::New { .. } | C::Agents | C::Prompts { .. } | C::Group { .. } | C::Rename { .. } | C::Pin { .. }
        | C::Logs { .. } | C::Diff { .. } | C::ProjectList | C::ClipboardImage { .. } | C::Account { .. } | C::Credentials { .. } => true,

        // The owner's, at a computer.
        C::Exec { .. } | C::Quit { .. } | C::Kit { .. } | C::TaskPut { .. } | C::ProjectAdd { .. } | C::ProjectRemove { .. } | C::Phone { .. } => false,

        // Not on a server, or the desktop app's own.
        C::Hello | C::Raise | C::OpenUrl { .. } | C::PeerList | C::PeerPair { .. } | C::PeerUnpair { .. } | C::PeerRename { .. }
        | C::PeerConnect { .. } | C::Update { .. } | C::Restart { .. } | C::Caffeinate { .. } | C::ServerPhone { .. } | C::Attach { .. } => false,

        // A phone has these through a desktop, and not here yet.
        C::Tab { .. } | C::TabRename { .. } | C::TabClose { .. } | C::Prop { .. } | C::Notify { .. } | C::Show { .. } | C::Plan { .. }
        | C::Mark { .. } | C::Move { .. } | C::Run { .. } | C::Apply { .. } | C::LastResult { .. }
        | C::PadList { .. } | C::PadNew { .. } | C::PadWrite { .. } | C::PadRead { .. } | C::PadRemove { .. } | C::PadClear { .. }
        | C::ScheduleList { .. } | C::ScheduleShow { .. } | C::ScheduleSet { .. } | C::ScheduleRun { .. } | C::ScheduleDelete { .. } => false,
    }
}

fn run_call(s: &Session, r: Request) -> Reply {
    let id = r.id.clone();
    if s.phone.is_some() && !phone_may(&r.cmd) {
        return Reply::err(&r.id, ErrorCode::Unsupported, format!("{} cannot do that from a phone yet; use Termic on a computer", s.d.name));
    }
    // About this connection, not the box.
    if let (Command::Phone { op: PhoneOp::Covers { ids } }, Some(k)) = (&r.cmd, &s.desk) {
        *k.covers.lock().unwrap() = ids.clone();
        return Reply::ok(&r.id, ReplyData::Phones(Default::default()));
    }
    verbs::call(&s.d, r, &mut |line| {
        // A computer's decoder may predate the type, and it asks for no `new`.
        if s.phone.is_some() {
            send(s, ServerMsg::CallProgress { id: id.clone(), data: format!("{line}\r\n") });
        }
    })
}

fn handle(s: &Arc<Session>, msg: ClientMsg) {
    match msg {
        // A phone has the tasks' agents, not terminals of its own.
        ClientMsg::PtyOpen { .. } | ClientMsg::PtyInput { .. } | ClientMsg::PtyResize { .. } | ClientMsg::PtyKill { .. } if s.phone.is_some() => {}
        ClientMsg::Away {} => {
            s.away.store(true, Ordering::SeqCst);
            if let Some((_, seq)) = &s.phone {
                s.d.phones.set_away(*seq, true);
            }
        }
        ClientMsg::Back {} => {
            s.away.store(false, Ordering::SeqCst);
            if let Some((_, seq)) = &s.phone {
                s.d.phones.set_away(*seq, false);
            }
        }
        ClientMsg::ChatOpen { task, .. } if s.phone.is_some() => {
            let gen = s.gen.fetch_add(1, Ordering::SeqCst) + 1;
            s.chat.store(gen, Ordering::SeqCst);
            let s = s.clone();
            std::thread::spawn(move || chat_loop(&s, gen, &task));
        }
        ClientMsg::ChatClose {} => s.chat.store(0, Ordering::SeqCst),
        ClientMsg::PushReg { handle, key, ent, .. } => {
            if let Some((id, _)) = &s.phone {
                let small = handle.len() <= 4096 && key.len() <= 128 && ent.len() <= 4096;
                let reg = (small && !(handle.is_empty() && ent.is_empty())).then_some(phones::PushReg { handle, key, ent });
                s.d.phones.set_push(id, reg);
            }
        }
        ClientMsg::NotifyPrefs { attention_s, done_s } => {
            if let Some((id, _)) = &s.phone {
                s.d.phones.set_prefs(id, attention_s, done_s);
            }
        }
        ClientMsg::Ping {} => send(s, ServerMsg::Pong {}),
        ClientMsg::Call { id, req, .. } => {
            if s.calls.fetch_add(1, Ordering::SeqCst) >= MAX_CALLS {
                s.calls.fetch_sub(1, Ordering::SeqCst);
                let r = Reply::err(&id, ErrorCode::Internal, "too many calls in flight on this connection");
                return send(s, ServerMsg::Reply { id, reply: serde_json::to_value(r).unwrap_or_default() });
            }
            // Calls can block for minutes (wait); each gets its own thread.
            let s = s.clone();
            std::thread::spawn(move || {
                let reply = match serde_json::from_value::<Request>(req) {
                    Ok(r) => run_call(&s, r),
                    Err(e) => Reply::err(&id, ErrorCode::BadRequest, format!("malformed request: {e}")),
                };
                let mut reply = reply;
                reply.id = id.clone();
                send(&s, ServerMsg::Reply { id, reply: serde_json::to_value(reply).unwrap_or_default() });
                s.calls.fetch_sub(1, Ordering::SeqCst);
            });
        }
        ClientMsg::TermOpen { task, tab } => open_term(s, &task, tab),
        ClientMsg::TermClose {} => close_term(s),
        ClientMsg::TermSize { cols, rows } => {
            if let Some(t) = s.term.lock().unwrap().clone() {
                if let Err(e) = t.pty.resize(rows, cols) {
                    error(s, e);
                }
            }
        }
        ClientMsg::TermInput { data } => {
            let term = s.term.lock().unwrap().clone();
            if let (Some(t), Some(bytes)) = (term, termic_remote::unb64(&data)) {
                if bytes.len() <= MAX_KEYS {
                    let _ = t.pty.input(&bytes);
                }
            }
        }
        ClientMsg::Keys { task, tab, data, id, question } => {
            let r = (|| {
                let bytes = termic_remote::unb64(&data).filter(|b| b.len() <= MAX_KEYS).ok_or("bad keys")?;
                let (task_id, _, pty) = running(s, &task, tab.as_deref())?;
                // An answer to a question that is no longer on screen would
                // be typed into whatever came next.
                if let Some(q) = question {
                    if s.d.question_now(&task_id).map(|x| x.id) != Some(q) {
                        return Err("stale".to_string());
                    }
                }
                pty.input(&bytes)
            })();
            ack(s, id, r);
        }
        ClientMsg::Interrupt { task, tab, id } => {
            let r = running(s, &task, tab.as_deref()).and_then(|(_, agent, pty)| pty.input(termic_proto::interrupt_key(&agent)));
            ack(s, id, r);
        }
        ClientMsg::PtyOpen { pid, cwd, argv, env, cols, rows, seen } => pty_open(s, pid, &cwd, argv, env, cols, rows, seen),
        ClientMsg::PtyInput { pid, data } => {
            let p = s.d.ptys.lock().unwrap().get(&pid).cloned();
            if let (Some(p), Some(bytes)) = (p, termic_remote::unb64(&data)) {
                if bytes.len() <= MAX_KEYS {
                    let _ = p.input(&bytes);
                    // Enter into an agent starts a turn: the monitor reads
                    // it now, as a `send` does (its output may come inside
                    // the quiet window and wake nothing).
                    if pid.ends_with(":agent") && bytes.contains(&b'\r') {
                        s.d.poke();
                    }
                }
            }
        }
        ClientMsg::PtyResize { pid, cols, rows } => {
            if let Some(p) = s.d.ptys.lock().unwrap().get(&pid).cloned() {
                let _ = p.resize(rows, cols);
            }
        }
        ClientMsg::PtyKill { pid } => {
            // The asker has forgotten it, and may already be starting a new
            // PTY under the same id (a stable `<task>:agent`): no exit goes
            // back to it, or that late exit would end the new one. Another
            // desktop watching it still sees it close.
            if let Some((p, tap)) = s.taps.lock().unwrap().remove(&pid) {
                p.unsubscribe(tap);
            }
            let Some(p) = s.d.ptys.lock().unwrap().remove(&pid) else {
                return send(s, ServerMsg::PtyKilled { pid });
            };
            p.hangup();
            let s2 = s.clone();
            std::thread::spawn(move || {
                let gone = |wait: Duration| {
                    let until = Instant::now() + wait;
                    while !p.exited() && Instant::now() < until {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    p.exited()
                };
                let ended = gone(Duration::from_secs(2));
                // Whatever it left running in its group goes too, as before.
                p.kill();
                if !ended {
                    gone(Duration::from_secs(2));
                }
                send(&s2, ServerMsg::PtyKilled { pid });
            });
        }
        ClientMsg::Resync {} => {
            s.out.resync();
        }
        // One agent per task here: no tabs to choose between.
        ClientMsg::Transcript { id, task, .. } => {
            // Reading the chat is looking at the task: "done" is seen.
            seen(s, &task);
            let s = s.clone();
            std::thread::spawn(move || {
                let msg = match transcript(&s.d, &task) {
                    Ok((task_id, mut turns)) => {
                        // Nothing here keeps or serves a file an agent sent yet.
                        turns.iter_mut().for_each(|t| t.files.clear());
                        ServerMsg::Transcript { id, task: task_id, turns, error: None }
                    }
                    Err(e) => ServerMsg::Transcript { id, task, turns: Vec::new(), error: Some(e) },
                };
                send(&s, msg);
            });
        }
        ClientMsg::P2pOffer { id, sdp } => {
            if !s.relayed {
                return send(s, ServerMsg::P2pAnswer { id, sdp: None, error: Some("a direct path is set up over the relay".into()) });
            }
            let s = s.clone();
            // It asks STUN, which can take a moment.
            std::thread::spawn(move || {
                let (sdp, error) = match phones::direct_path(&s.d, &sdp) {
                    Ok(sdp) => (Some(sdp), None),
                    Err(e) => (None, Some(e)),
                };
                send(&s, ServerMsg::P2pAnswer { id, sdp, error });
            });
        }
        ClientMsg::VoiceStart { task, mode, .. } if s.phone.is_some() => talk::start(s, task, &mode),
        ClientMsg::VoiceStop { action } if s.phone.is_some() => {
            if let Some(tx) = s.talk.lock().unwrap().as_ref() {
                let _ = tx.send(if action == "keep" { talk::Stop::Keep } else { talk::Stop::Cancel });
            }
        }
        ClientMsg::VoiceStart { task, mode, .. } => voice_start(s, &task, &mode),
        ClientMsg::VoiceAudio { data } => {
            if let (Some(v), Some(b)) = (s.voice.lock().unwrap().as_ref(), termic_remote::unb64(&data)) {
                v.hear(&b.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect::<Vec<_>>());
            }
        }
        ClientMsg::VoiceStop { action } => {
            let v = s.voice.lock().unwrap().take();
            if let (Some(v), "keep") = (v, action.as_str()) {
                v.finish();
            }
        }
        _ => {}
    }
}

/// `voice_start` from a desktop: `task` is a `pty_open` pid. "dictate"
/// holds Claude Code's key here; on a "call" the desktop types the command
/// and gets Claude's voice as `voice_audio`.
fn voice_start(s: &Arc<Session>, pid: &str, mode: &str) {
    // Its own last one first: two at once would be refused as busy.
    s.voice.lock().unwrap().take();
    let state = |s: &Session, st: &str, message: Option<String>| send(s, ServerMsg::VoiceState { state: st.into(), message });
    let Some(pty) = s.d.ptys.lock().unwrap().get(pid).cloned() else {
        return state(s, "error", Some("that agent is not running on the server".into()));
    };
    let (say, live) = (s.clone(), s.clone());
    let started = Voice::start(
        pty,
        mode == "dictate",
        move |pcm| {
            let bytes: Vec<u8> = pcm.iter().flat_map(|v| v.to_le_bytes()).collect();
            send(&say, ServerMsg::VoiceAudio { data: termic_remote::b64(&bytes) });
        },
        move |st| state(&live, st, None),
    );
    match started {
        Ok(v) => *s.voice.lock().unwrap() = Some(v),
        Err(e) => state(s, "error", Some(e)),
    }
}

/// Someone is reading the task: what it finished is no longer news.
fn seen(s: &Session, task: &str) {
    if let Ok(t) = verbs::resolve(&s.d, Some(task), None, None) {
        if let Some(pty) = s.d.agent_pty(&t.id) {
            pty.mark_seen();
            s.d.poke();
        }
    }
}

/// Push a task's turns while it is the chat open on a phone: all of them,
/// then what changed, so its link carries only changes.
fn chat_loop(s: &Session, gen: u64, task: &str) {
    let mut sent: Vec<wire::Turn> = Vec::new();
    let mut first = true;
    let mut last_err: Option<String> = None;
    let mut stamp = None;
    seen(s, task);
    while !s.done.load(Ordering::SeqCst) && s.chat.load(Ordering::SeqCst) == gen {
        // Claude's is one file: unchanged, there is nothing to read again.
        let now = verbs::resolve(&s.d, Some(task), None, None).ok().filter(|t| t.agent == "claude").and_then(|t| {
            let f = verbs::claude_transcript(&s.d, &t)?;
            let m = std::fs::metadata(&f).ok()?;
            Some((f, m.len(), m.modified().ok()?))
        });
        if first || now.is_none() || now != stamp {
            stamp = now;
            match transcript(&s.d, task) {
                Ok((task_id, mut turns)) => {
                    turns.iter_mut().for_each(|t| t.files.clear());
                    if first || turns != sent || last_err.is_some() {
                        let (drop, keep, rest) = wire::chat_delta(&sent, &turns);
                        send(s, ServerMsg::Chat { task: task_id, drop, keep, turns: rest, error: None });
                        sent = turns;
                        first = false;
                        last_err = None;
                    }
                }
                Err(e) if last_err.as_ref() != Some(&e) => {
                    send(s, ServerMsg::Chat { task: task.into(), drop: 0, keep: sent.len(), turns: Vec::new(), error: Some(e.clone()) });
                    last_err = Some(e);
                }
                Err(_) => {}
            }
        }
        // It finished while on screen there (not in a pocket): read.
        if !s.away.load(Ordering::SeqCst) && verbs::resolve(&s.d, Some(task), None, None).is_ok_and(|t| s.d.view_of(&t.id).state == "done") {
            seen(s, task);
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

fn transcript(d: &Daemon, task: &str) -> Result<(String, Vec<wire::Turn>), String> {
    let t = verbs::resolve(d, Some(task), None, None).map_err(|e| e.1)?;
    if matches!(t.agent.as_str(), "codex" | "agy" | "antigravity") {
        // No hooks here to record a session id: the task's folder decides,
        // which the project's own checkout shares with every other session.
        if t.is_main_checkout {
            return Err("this task shares the project checkout, so its conversation cannot be told apart from others there".into());
        }
        // A session found by folder must be newer than the task (GH #505).
        let made = util::parse_rfc3339(&t.created).map(|s| std::time::UNIX_EPOCH + std::time::Duration::from_secs(s));
        let turns = termic_remote::transcript::other_agent(&t.agent, &util::home(), &t.path, None, made)?;
        return Ok((t.id, turns));
    }
    if t.agent != "claude" {
        return Err("transcripts are available for Claude, Codex and Antigravity tasks".into());
    }
    let Some(path) = verbs::claude_transcript(d, &t) else { return Ok((t.id, Vec::new())) };
    // From the end: a phone asks every few seconds while the agent works,
    // and a long session's file runs to hundreds of MB.
    Ok((t.id, termic_remote::transcript::parse_claude_file(path.as_ref()).map_err(|e| e.to_string())?))
}

// ─────────────────────────── extra PTYs ──────────────────────────────

/// A shell or a script in a project's folder (`pty_open`): fenced like
/// `exec`, run under the login shell's PATH, output streamed by `pid`.
/// The daemon owns it: an open with the `pid` of one still running
/// attaches instead, sending only the output after `seen`; with `seen`
/// set and nothing running under that `pid`, it never starts a new one.
#[allow(clippy::too_many_arguments)]
fn pty_open(s: &Arc<Session>, pid: String, cwd: &str, argv: Vec<String>, env: Vec<(String, String)>, cols: u16, rows: u16, seen: Option<u64>) {
    let exit = |reason: String| send(s, ServerMsg::PtyExit { pid: pid.clone(), reason });
    let opening = s.d.opening.lock().unwrap();
    let running = {
        let mut map = s.d.ptys.lock().unwrap();
        // Ended PTYs nobody came back for go now.
        // A login's end is read by whoever started it (accounts.rs).
        map.retain(|c, p| !p.exited() || c.starts_with("signin:"));
        map.get(&pid).cloned()
    };
    let p = match running {
        Some(p) => p,
        // `seen` means "attach": a PTY that ended while the client was away
        // (a server restart) is not started again, or a run script would
        // run twice.
        None if seen.is_some() => {
            // Ended by a restart onto a new build: the desktop starts it
            // again (resuming an agent's session). Once.
            let restarted = {
                let mut st = s.d.st.lock().unwrap();
                let hit = st.restarted_claims.iter().position(|c| *c == pid).map(|i| st.restarted_claims.remove(i));
                if hit.is_some() {
                    s.d.save(&st);
                }
                hit.is_some()
            };
            return exit(if restarted { wire::PTY_RESTARTED.into() } else { "ended while this computer was away".into() });
        }
        None => {
            match s.d.spawn_pty(&pid, cwd, argv, env) {
                Ok(p) => p,
                Err(e) => return exit(e),
            }
        }
    };
    drop(opening);
    let _ = p.resize(rows, cols);
    let (tap, backlog, at, rx) = match p.subscribe_from(seen) {
        Ok(x) => x,
        Err(e) => return exit(e),
    };
    // Someone has it open now (and a new agent PTY can be found): the
    // monitor recomputes.
    s.d.poke();
    // A second open of the same PTY on this connection replaces the first tap.
    if let Some((old, old_tap)) = s.taps.lock().unwrap().insert(pid.clone(), (p.clone(), tap)) {
        old.unsubscribe(old_tap);
    }
    if !backlog.is_empty() || seen.is_some() {
        send(s, ServerMsg::PtyData { pid: pid.clone(), data: termic_remote::b64(&backlog), at: Some(at) });
    }
    let s2 = s.clone();
    std::thread::spawn(move || {
        // Flow control: past BEHIND_BYTES queued for this client, output is
        // not queued but remembered by offset; once the queue drains, what
        // was missed goes as one chunk read back from the ring, so a
        // flooding command on a slow link cannot grow the daemon's memory.
        // The tap carries the output right after the backlog, so `pos` is
        // where each chunk ends in it, whether sent or skipped.
        let mut pos = at + backlog.len() as u64;
        let mut sent = pos;
        loop {
            match rx.recv() {
                Ok(TapMsg::Data(bytes)) => {
                    pos += bytes.len() as u64;
                    if s2.out.queued_bytes() > termic_remote::outbox::BEHIND_BYTES {
                        continue;
                    }
                    let data = next_chunk(sent, pos, bytes, |from| p.since(from));
                    sent = pos;
                    let n = data.len();
                    s2.out.send_sized(ServerMsg::PtyData { pid: pid.clone(), data: termic_remote::b64(&data), at: None }, n);
                }
                Ok(TapMsg::Resize(..)) => {}
                Ok(TapMsg::Closed(_)) => break,
                // Unsubscribed: the connection ended or attached again. The
                // PTY runs on; nothing to tell.
                Err(_) => return,
            }
        }
        {
            let mut map = s2.d.ptys.lock().unwrap();
            if map.get(&pid).is_some_and(|x| Arc::ptr_eq(x, &p)) {
                map.remove(&pid);
            }
        }
        s2.taps.lock().unwrap().remove(&pid);
        // Ended by a restart onto a new build: say nothing. An "exited" here
        // could reach the desktop before the connection drops, and it would
        // show the agent exited instead of asking the next daemon, which
        // answers "restarted" (pty_open above) so the desktop starts it again.
        if s2.d.restarting.load(Ordering::SeqCst) {
            return;
        }
        send(&s2, ServerMsg::PtyExit { pid, reason: "exited".into() });
    });
}

/// What to send for a tap chunk ending at `pos` when `sent` bytes have gone:
/// the chunk itself, or, after chunks were skipped (`sent` short of where
/// this one starts), everything from `sent` to `pos` read back from the ring
/// (`since`: bytes from an offset and where they start), as far as it holds.
fn next_chunk(sent: u64, pos: u64, chunk: Vec<u8>, since: impl Fn(u64) -> (Vec<u8>, u64)) -> Vec<u8> {
    if sent + chunk.len() as u64 >= pos {
        return chunk;
    }
    let (ring, start) = since(sent);
    let upto = (pos.saturating_sub(start) as usize).min(ring.len());
    ring[..upto].to_vec()
}

#[cfg(test)]
mod flow_tests {
    use super::next_chunk;

    #[test]
    fn a_skipped_stretch_comes_back_in_order_and_once() {
        let out: Vec<u8> = (0u8..=99).collect(); // the whole output, offsets 0..100
        let ring = |from: u64| (out[from as usize..].to_vec(), from);
        // In step: the chunk as it came.
        assert_eq!(next_chunk(10, 20, out[10..20].to_vec(), ring), out[10..20]);
        // 30 bytes skipped while behind, then a chunk ending at 70: 40..70.
        assert_eq!(next_chunk(40, 70, out[60..70].to_vec(), ring), out[40..70]);
        // Output written after this chunk (70..100) is not sent ahead of it.
        assert_eq!(next_chunk(40, 70, out[60..70].to_vec(), ring).len(), 30);
        // The ring moved past `sent`: what it still holds, up to the chunk's end.
        let short = |from: u64| { let s = from.max(50); (out[s as usize..].to_vec(), s) };
        assert_eq!(next_chunk(40, 70, out[60..70].to_vec(), short), out[50..70]);
    }
}

// ───────────────────────────── terminal ──────────────────────────────

fn open_term(s: &Arc<Session>, task: &str, tab: Option<String>) {
    close_term(s);
    let (task_id, _, pty) = match running(s, task, tab.as_deref()) {
        Ok(x) => x,
        Err(e) => return send(s, ServerMsg::TermClosed { reason: e }),
    };
    let (tap, backlog, rx) = match pty.subscribe() {
        Ok(x) => x,
        Err(e) => return send(s, ServerMsg::TermClosed { reason: e }),
    };
    // Looking at it reads what it finished: the monitor recomputes.
    s.d.poke();
    let gen = s.gen.fetch_add(1, Ordering::SeqCst) + 1;
    *s.term.lock().unwrap() = Some(Term { gen, task_id: task_id.clone(), tab: tab.clone(), pty, tap });
    s.out.caught_up();
    let (rows, cols) = live_size(s);
    send(s, ServerMsg::TermReset { task: task_id, tab, cols, rows, data: termic_remote::b64(&backlog) });
    let s2 = s.clone();
    std::thread::spawn(move || forward(&s2, rx, gen));
}

/// The open terminal's PTY size (rows, cols).
fn live_size(s: &Session) -> (u16, u16) {
    s.term.lock().unwrap().as_ref().map(|t| t.pty.size()).unwrap_or((pty::ROWS, pty::COLS))
}

fn close_term(s: &Session) {
    if let Some(t) = s.term.lock().unwrap().take() {
        // Dropping the tap's sender ends the forwarder.
        t.pty.unsubscribe(t.tap);
    }
}

/// Tap -> queue while the terminal is open. Drops output while the client
/// is behind; the writer resyncs it once the queue drains.
fn forward(s: &Session, rx: mpsc::Receiver<TapMsg>, gen: u64) {
    let current = || s.term.lock().unwrap().as_ref().is_some_and(|t| t.gen == gen);
    loop {
        match rx.recv() {
            Ok(TapMsg::Data(bytes)) => {
                if s.done.load(Ordering::SeqCst) {
                    return;
                }
                s.out.term(bytes);
            }
            // In order with the output around it: the same queue.
            Ok(TapMsg::Resize(rows, cols)) => {
                if current() {
                    send(s, ServerMsg::TermResize { cols, rows });
                }
            }
            Ok(TapMsg::Closed(reason)) => {
                if current() {
                    s.term.lock().unwrap().take();
                    send(s, ServerMsg::TermClosed { reason });
                }
                return;
            }
            // Unsubscribed by close_term (or a newer open).
            Err(_) => return,
        }
    }
}

/// The open terminal's current screen, for a client that fell behind.
fn term_reset(s: &Session) -> Option<ServerMsg> {
    let t = s.term.lock().unwrap().clone()?;
    let (data, _) = t.pty.tail(pty::RING_BYTES);
    let (rows, cols) = t.pty.size();
    Some(ServerMsg::TermReset { task: t.task_id, tab: t.tab, cols, rows, data: termic_remote::b64(&data) })
}

// ───────────────────────────── state ─────────────────────────────────

fn state_loop(s: &Session) {
    let mut last: Option<Vec<TaskRow>> = None;
    let mut seen = s.d.seq();
    while !s.done.load(Ordering::SeqCst) {
        let mut rows = s.d.rows();
        if s.phone.is_some() {
            s.d.for_phone(&mut rows);
        }
        if last.as_ref() != Some(&rows) {
            last = Some(rows.clone());
            send(s, ServerMsg::Tasks { tasks: rows });
        }
        seen = s.d.wait_seq(seen, None, &|| s.done.load(Ordering::SeqCst));
    }
}
