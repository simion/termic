//! The host side of the remote-control stream (docs/remote.md): a phone or
//! another Termic connected to THIS desktop over the peer listener's
//! `/termic-peer/v1/stream` (a WebSocket, frames sealed with the pair key).
//!
//! What a connection gets, and the three rules that keep it cheap:
//!
//! - **State**: a full task snapshot on connect and on change (the agent
//!   state cache's own change signal, never a timer that runs when nothing
//!   is connected). Not deltas: a client that misses one gets the next.
//! - **Verbs**: `call` runs a termic-proto Request through the same
//!   `dispatch_authenticated` the CLI, MCP and pairing use, under the
//!   client's grant.
//! - **Terminal**: only the one a client has open streams (the PTY feed's
//!   atomic backlog-and-tap, as `termic attach`). A client that falls
//!   behind is resynced from the ring, never replayed. The host owns the
//!   size; a client never resizes the PTY.
//! - **Transcript**: on request, read from the agent's session file.
//!
//! Threads per connection: this one reads, one writes (it owns the socket's
//! write half and every byte goes through its queue), one watches state,
//! and one forwards the open terminal. Every wait is a blocking read, a
//! channel or the cache's condvar (CLAUDE.md: no sleep-polls).

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use termic_proto::{ErrorCode, Reply, Request};
use termic_remote::conn::{self, MsgReader, MsgWriter};
use termic_remote::outbox::Outbox;
use termic_remote::wire::{self, caps, ClientKind, ClientMsg, Diff, HostKind, ServerMsg, RowGroup, RowPr, RowProfile, RowProp, TabRow, TaskRow};
use termic_remote::ws;
use termic_remote::{FrameRead, FrameWrite};

#[path = "remote_voice.rs"]
mod voice;

use crate::cli_server::CliHost;
use crate::dlog;
use crate::peers::{Grant, Node};

/// Silence from a client longer than this ends its connection. Clients
/// ping every 20 s; a phone that was backgrounded and frozen by iOS is
/// noticed here and its terminal tap released.
pub(crate) const IDLE_TIMEOUT: Duration = Duration::from_secs(75);
/// The retained output a resync replays (the whole PTY ring).
const BACKLOG_BYTES: usize = 256 * 1024;
/// How long the state watcher waits for the agent cache to change before
/// rebuilding anyway (task list edits, renames, a new task, do not touch
/// the cache).
const STATE_REFRESH: Duration = Duration::from_secs(4);
/// Diff stats cost two git subprocesses per task, so they are refreshed on
/// this cadence (and for a task whose state just changed), not per snapshot.
const DIFF_REFRESH: Duration = Duration::from_secs(60);
/// The private reason the session posts into its own terminal tap to stop
/// the forwarder; never shown to anyone.
const CLOSE_TAP: &str = "\u{0}remote-close";

/// Where a connection came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Via {
    /// A WebSocket to this machine's listener, from this address.
    Lan(IpAddr),
    /// Spliced by the relay (relay.rs).
    Relay,
    /// A phone's direct path, set up over its relayed connection (direct.rs).
    Direct,
}

/// What cuts a live connection (unpairing, sharing off).
pub(crate) enum Kill {
    /// The TCP under a WebSocket.
    Tcp(TcpStream),
    /// A direct path's data channel.
    Direct(crate::direct::Writer),
}

impl Kill {
    pub(crate) fn cut(&self) {
        match self {
            Kill::Tcp(t) => {
                let _ = t.shutdown(std::net::Shutdown::Both);
            }
            Kill::Direct(w) => w.kill(),
        }
    }
}

/// Who is on the other end, as the node authorised it.
#[derive(Debug, Clone)]
pub(crate) struct StreamClient {
    pub id: String,
    pub name: String,
    pub kind: ClientKind,
    /// What this client may do here. A phone is the user's own remote
    /// control: Drive. A computer: whatever its pair record says.
    pub grant: Grant,
    /// Asked for task snapshots in its hello (`caps: ["tasks"]`). A one-off
    /// `--peer` call does not, and costs the host no task list or diffs.
    pub wants_tasks: bool,
    /// Shows `ServerMsg::Notice` (its hello said so).
    pub wants_notices: bool,
    /// A computer's app version from its hello (None from a phone, or a
    /// Termic too old to send one): peers::peer_compatible reads it.
    pub version: Option<String>,
    /// How it got here: only a phone on the relay may open a direct path.
    pub via: Via,
}

impl StreamClient {
    fn drives(&self) -> bool {
        self.grant == Grant::Drive
    }
}

/// The open terminal of a connection.
#[derive(Clone)]
struct TermState {
    task_id: String,
    tab: Option<String>,
    pty_id: String,
    /// Posts `CLOSE_TAP` into the tap so the forwarder ends.
    tx: mpsc::SyncSender<crate::PtyTapMsg>,
    /// The size the desktop had before a phone sized it for its screen,
    /// put back when the phone closes the terminal or goes.
    restore: Option<(u16, u16)>,
}

struct Session {
    host: Arc<dyn CliHost>,
    node: Arc<Node>,
    client: StreamClient,
    out: Outbox,
    term: Arc<Mutex<Option<TermState>>>,
    done: Arc<AtomicBool>,
    /// Bumped by each `chat_open` / `chat_close`: the chat loop pushing an
    /// older one sees it and ends.
    chat: AtomicU64,
    /// This connection in peers' live list (`Node::set_away`).
    live: u64,
    /// Its notices registration while the app is in front (`away` drops it).
    notices: Mutex<Option<u64>>,
    /// Its voice session's stop (remote_voice.rs), while it talks.
    voice: Mutex<Option<mpsc::Sender<voice::Stop>>>,
}

/// Testing only: with TERMIC_REFUSE_CABLE=1, a phone plugged into this Mac
/// is refused on the link a USB cable makes (169.254.x.x), so it goes
/// through the relay while staying plugged in for devicectl and its log
/// (docs/remote-testing.md, "The direct path, on 4G").
fn refuses_cable(src: IpAddr) -> bool {
    matches!(src, IpAddr::V4(a) if a.is_link_local()) && std::env::var_os("TERMIC_REFUSE_CABLE").is_some()
}

/// Serve one upgraded connection until it ends. Called on the listener's
/// connection thread after it read a `GET .../stream` with an upgrade.
pub(crate) fn serve(mut stream: TcpStream, ws_key: &str, node: Arc<Node>, src: IpAddr) {
    if refuses_cable(src) {
        return;
    }
    if ws::write_upgrade_response(&mut stream, ws_key).is_err() {
        return;
    }
    let _ = stream.set_read_timeout(Some(IDLE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    let kill = match stream.try_clone() {
        Ok(k) => k,
        Err(_) => return,
    };
    let Ok((r, w)) = ws::split_tcp(stream, ws::End::Server) else { return };
    serve_conn(Box::new(r), Box::new(w), Kill::Tcp(kill), node, Via::Lan(src));
}

/// The handshake and the session over any connection: a LAN WebSocket
/// (`serve`), one the relay spliced to a phone (relay.rs), or a phone's
/// direct path (direct.rs). `kill` cuts it (unpairing, sharing off). Its
/// reads time out after `IDLE_TIMEOUT`.
pub(crate) fn serve_conn(r: Box<dyn FrameRead>, w: Box<dyn FrameWrite>, kill: Kill, node: Arc<Node>, via: Via) {
    let from = match via {
        Via::Lan(a) => a.to_string(),
        Via::Relay => "the relay".to_string(),
        Via::Direct => "a direct path".to_string(),
    };
    let host_id = node.self_id();
    let accepted = match conn::host_handshake(r, w, &host_id, |cid| node.stream_keys(cid)) {
        Ok(a) => a,
        Err(e) => {
            dlog(&format!("[remote] {from}: refused ({e})"));
            node.stream_refused();
            return;
        }
    };
    let Some(client) = node.stream_authorized(&accepted.client_id, accepted.key_index, &accepted.hello, via) else {
        let mut w = accepted.writer;
        w.close(conn::CLOSE_UNAUTHENTICATED, "unauthenticated");
        return;
    };
    let live = node.register_live(&client.id, kill);
    dlog(&format!("[remote] {} ({:?}) connected from {from}{}", client.name, client.kind, if accepted.noise { ", Noise" } else { "" }));
    run(node.clone(), client.clone(), accepted.reader, accepted.writer, live);
    node.unregister_live(live);
    dlog(&format!("[remote] {} disconnected", client.name));
}

fn run(node: Arc<Node>, client: StreamClient, mut reader: MsgReader, mut writer: MsgWriter, live: u64) {
    let host = node.host();
    let mut caps_list = vec![caps::CALL.to_string(), caps::NOISE.to_string()];
    if client.drives() {
        caps_list.extend([caps::TASKS, caps::TERMINAL, caps::KEYS, caps::TRANSCRIPT, caps::CHAT, caps::CHAT_TAB].map(String::from));
        // The last window to be worked in owns the size: a viewer claims it
        // with `term_size` when its terminal is focused, clicked or typed in,
        // and this computer's pane scales its drawing meanwhile
        // (`termic://pty-resized`) until it is worked in here again.
        caps_list.push(caps::RESIZE.to_string());
    }
    if client.kind == ClientKind::Phone {
        // A phone that came through the relay may move to a direct path.
        if client.via == Via::Relay {
            caps_list.push(caps::P2P.to_string());
        }
        caps_list.push(caps::AWAY.to_string());
        caps_list.push(caps::RTT.to_string());
        caps_list.push(caps::PLAN.to_string());
        caps_list.push(caps::ACCOUNTS.to_string());
        caps_list.push(caps::USAGE.to_string());
        if cfg!(target_os = "macos") && client.drives() {
            caps_list.push(caps::VOICE.to_string());
            caps_list.push(caps::VOICE_AGY.to_string());
            caps_list.push(caps::VOICE_CODEX.to_string());
            #[cfg(target_os = "macos")]
            if !crate::voice_audio::calls_supported() {
                caps_list.push(caps::VOICE_NO_CALL.to_string());
            }
        }
    }
    let welcome = ServerMsg::Welcome {
        v: wire::VERSION,
        id: node.self_id(),
        name: node.self_name(),
        version: host.app_version(),
        kind: HostKind::Desktop,
        caps: caps_list,
        grant: Some(client.grant.as_str().to_string()),
        needs: Some(termic_remote::compat::REQUIRES_DESKTOP.into()),
        // A phone saves where this computer is now, so the router moving it
        // to another address does not strand the pairing (docs/remote.md).
        hosts: if client.kind == ClientKind::Phone { node.phone_addresses().unwrap_or_default() } else { Vec::new() },
    };
    if writer.send(&welcome).is_err() {
        return;
    }
    if client.kind == ClientKind::Phone {
        let (attention_s, done_s) = node.notify_prefs_for(&client.id);
        if writer.send(&ServerMsg::NotifyPrefs { attention_s, done_s }).is_err() {
            return;
        }
        if let Some(m) = relay_msg(&node) {
            if writer.send(&m).is_err() {
                return;
            }
        }
    }
    let (out, rx) = Outbox::new();
    let s = Arc::new(Session {
        host: host.clone(),
        node: node.clone(),
        client: client.clone(),
        out,
        term: Arc::new(Mutex::new(None)),
        done: Arc::new(AtomicBool::new(false)),
        chat: AtomicU64::new(0),
        live,
        notices: Mutex::new(None),
        voice: Mutex::new(None),
    });

    let writer_thread = {
        let s = s.clone();
        let mut writer = writer;
        std::thread::spawn(move || {
            s.out.write_loop(rx, &mut writer, || term_reset(&s));
            writer.close(1000, "");
        })
    };
    let state_thread = (client.drives() && client.wants_tasks).then(|| {
        let s = s.clone();
        std::thread::spawn(move || state_loop(&s))
    });

    register_notices(&s);

    loop {
        match reader.recv::<ClientMsg>() {
            Ok(Some(msg)) => handle(&s, msg),
            Ok(None) => break,
            Err(e) => {
                if e.kind() != std::io::ErrorKind::WouldBlock && e.kind() != std::io::ErrorKind::TimedOut {
                    dlog(&format!("[remote] {}: {e}", client.name));
                }
                break;
            }
        }
    }
    if let Some(seq) = s.notices.lock().unwrap().take() {
        node.unregister_notices(seq);
    }
    s.done.store(true, Ordering::SeqCst);
    // Its going ends a voice session: dropping the stop's sender does.
    s.voice.lock().unwrap().take();
    close_term(&s);
    s.out.stop();
    drop(s);
    let _ = writer_thread.join();
    if let Some(t) = state_thread {
        let _ = t.join();
    }
}

/// An agent's `notify` reaches a phone that has the app open this way;
/// not while it is in the background (`away`), when it is pushed to.
fn register_notices(s: &Arc<Session>) {
    let mut n = s.notices.lock().unwrap();
    if !s.client.wants_notices || n.is_some() {
        return;
    }
    let weak = Arc::downgrade(s);
    *n = Some(s.node.register_notices(&s.client.id, Box::new(move |m| weak.upgrade().is_some_and(|s| { s.out.send(m); true }))));
}

/// What tells a phone this computer is on the relay, while it is.
fn relay_msg(node: &Node) -> Option<ServerMsg> {
    node.relay_message()
}

/// A task of a server project (docs/remote.md, Servers): the server
/// it runs on and its id. Its terminals are this desktop's (PtyManager
/// slots that forward to the box), so only its transcript, a file on the
/// box, is asked there.
fn server_task(s: &Session, task: &str) -> Option<(String, String)> {
    let (projects, tasks) = s.host.projects_tasks();
    let t = tasks.iter().find(|t| !t.archived && (t.id == task || t.name == task))?;
    let server = projects.iter().find(|p| p.id == t.project_id)?.server.clone()?;
    Some((server, t.id.clone()))
}

/// A phone or a paired computer opened a task's chat or terminal: its
/// windows read what its agents finished, as a desktop visit does (App.tsx
/// `remote://seen`). Phones only, before: a task opened from a paired
/// computer stayed "done" here, and so in that computer's REMOTE list too.
/// A paired computer opens a terminal only when its person views the task
/// (it fetches no transcripts in the background), so this is a real visit.
/// A server task open here too: its "done" is this desktop's then, and the
/// box's (which termic-server marks seen) only while it is not.
fn seen_by_remote(s: &Session, task: &str) {
    let (projects, tasks) = s.host.projects_tasks();
    if let Ok(t) = crate::cli_server::resolve_by_name(&projects, &tasks, task, None) {
        crate::server_projects::emit_all("remote://seen", t.id.clone());
    }
}

/// A task's turns as a phone shows them: from the box for a server task,
/// else read here. The task's id (when it resolves) and its turns.
fn chat_turns(s: &Session, task: &str, tab: Option<&str>) -> (String, Result<Vec<wire::Turn>, String>) {
    if let Some((server, task_id)) = server_task(s, task) {
        let rid = crate::remote_client::fresh_id();
        let r = match crate::remote_client::ask(&server, &rid, ClientMsg::Transcript { id: rid.clone(), task: task_id.clone(), tab: None }, Duration::from_secs(20)) {
            Ok(ServerMsg::Transcript { turns, error: None, .. }) => Ok(turns),
            Ok(ServerMsg::Transcript { error: Some(e), .. }) => Err(e),
            Ok(_) => Err("unexpected answer from the server".into()),
            Err(e) => Err(e),
        };
        return (task_id, r);
    }
    match crate::cli_server::transcript_turns(s.host.as_ref(), task, tab) {
        Ok((task_id, mut turns)) => {
            let caged = s.host.projects_tasks().1.iter().find(|t| t.id == task_id)
                .is_none_or(|t| t.docker_sandbox_enabled || t.effective_sandbox_mode() != crate::SandboxMode::Off);
            crate::shown::merge(&task_id, &mut turns, caged);
            (task_id, Ok(turns))
        }
        Err(e) => (task.to_string(), Err(e)),
    }
}

/// Push `task`'s turns while it is the open chat (`chat_open`): all of them,
/// then what changed. Read here every second (a server task's every 3, over
/// its connection), so the phone's link carries only changes.
fn chat_loop(s: &Session, gen: u64, task: &str, tab: Option<&str>) {
    let mut sent: Vec<wire::Turn> = Vec::new();
    let mut first = true;
    let mut last_err: Option<String> = None;
    let every = if server_task(s, task).is_some() { Duration::from_secs(3) } else { Duration::from_secs(1) };
    // Before the chat is read, which takes a while when it is long (and fails
    // when the agent keeps none): opening it is the visit.
    seen_by_remote(s, task);
    while !s.done.load(Ordering::SeqCst) && s.chat.load(Ordering::SeqCst) == gen {
        let (task_id, turns) = chat_turns(s, task, tab);
        if s.chat.load(Ordering::SeqCst) != gen {
            return;
        }
        match turns {
            Ok(turns) if first || turns != sent || last_err.is_some() => {
                let (drop, keep, rest) = wire::chat_delta(&sent, &turns);
                if !first {
                    seen_by_remote(s, &task_id);
                }
                if cfg!(debug_assertions) {
                    dlog(&format!("[remote] chat push: {} new of {} turns", rest.len(), turns.len()));
                }
                send(s, ServerMsg::Chat { task: task_id.clone(), drop, keep, turns: rest, error: None });
                sent = turns;
                first = false;
                last_err = None;
            }
            Ok(_) => {}
            Err(e) if last_err.as_ref() != Some(&e) => {
                send(s, ServerMsg::Chat { task: task_id.clone(), drop: 0, keep: sent.len(), turns: Vec::new(), error: Some(e.clone()) });
                last_err = Some(e);
            }
            Err(_) => {}
        }
        // It finished while on screen there. Its last words usually land
        // before the hook that says done, so the push above came too early
        // to clear it, and the task the phone had just watched finish
        // stayed "done". Notices are registered only while the app is in
        // front: a chat left open in a pocket reads nothing.
        if s.notices.lock().unwrap().is_some() && has_done_tab(&s.host.agent_cache().snapshot(), &task_id) {
            seen_by_remote(s, &task_id);
        }
        std::thread::sleep(every);
    }
}

/// Whether a tab of this task shows a finished turn nobody has read.
fn has_done_tab(snap: &crate::cli_server::AgentSnapshot, task_id: &str) -> bool {
    snap.states.get(task_id).is_some_and(|st| {
        st.tab_states.iter().chain(st.pane_tab_states.iter()).any(|t| t.state.as_deref() == Some("done"))
    })
}

fn send(s: &Session, msg: ServerMsg) {
    s.out.send(msg);
}

fn error(s: &Session, message: impl Into<String>) {
    send(s, ServerMsg::Error { message: message.into() });
}

// ───────────────────────────── reading ───────────────────────────────

fn handle(s: &Arc<Session>, msg: ClientMsg) {
    match msg {
        ClientMsg::Ping {} => send(s, ServerMsg::Pong {}),
        ClientMsg::Rtt { ms } => s.node.set_rtt(s.live, ms.min(60_000)),
        ClientMsg::Away {} => {
            dlog(&format!("[remote] {} went to the background (kept, push on)", s.client.name));
            s.node.set_away(s.live, true);
            if let Some(seq) = s.notices.lock().unwrap().take() {
                s.node.unregister_notices(seq);
            }
        }
        ClientMsg::Back {} => {
            dlog(&format!("[remote] {} is back", s.client.name));
            s.node.set_away(s.live, false);
            register_notices(s);
        }
        ClientMsg::P2pOffer { id, sdp } => {
            if s.client.kind != ClientKind::Phone || s.client.via != Via::Relay {
                return send(s, ServerMsg::P2pAnswer { id, sdp: None, error: Some("a direct path is set up over the relay".into()) });
            }
            let node = s.node.clone();
            let name = s.client.name.clone();
            let reply = crate::direct::answer(&sdp, dlog, move |r, w| {
                dlog(&format!("[direct] {name}: path open"));
                serve_conn(Box::new(r), Box::new(w.clone()), Kill::Direct(w), node, Via::Direct);
            });
            match reply {
                Ok(sdp) => send(s, ServerMsg::P2pAnswer { id, sdp: Some(sdp), error: None }),
                Err(e) => {
                    dlog(&format!("[direct] {}: {e}", s.client.name));
                    send(s, ServerMsg::P2pAnswer { id, sdp: None, error: Some(e) });
                }
            }
        }
        ClientMsg::Call { id, req, proto } => {
            // Calls can block for minutes (wait, archive scripts): each
            // runs on its own thread and answers through the queue.
            let s = s.clone();
            std::thread::spawn(move || {
                let reply = call(&s, &id, req, proto);
                send(&s, ServerMsg::Reply { id, reply: serde_json::to_value(reply).unwrap_or_default() });
            });
        }
        ClientMsg::TermOpen { task, tab } => {
            if !s.client.drives() {
                return error(s, "this computer only lets yours reply to its tasks");
            }
            seen_by_remote(s, &task);
            open_term(s, &task, tab.as_deref());
        }
        ClientMsg::TermClose {} => close_term(s),
        // Not offered (no `resize` in welcome): this PTY is sized by its own
        // window here, and a phone or another computer only follows it.
        // A phone sizes the terminal for its own screen while it has it
        // open (readable text, no zoom); close_term gives the desktop its
        // size back. Only a client that drives, and only within sane bounds.
        ClientMsg::TermSize { cols, rows } => {
            if !s.client.drives() {
                return;
            }
            let (cols, rows) = (cols.clamp(20, 400), rows.clamp(5, 200));
            let mut term = s.term.lock().unwrap();
            if let Some(t) = term.as_mut() {
                if t.restore.is_none() {
                    t.restore = s.host.pty_size(&t.pty_id);
                }
                let kind = if s.client.kind == ClientKind::Phone { "phone" } else { "computer" };
                if s.host.pty_set_size(&t.pty_id, rows, cols, Some((kind, &s.client.name))).is_ok() {
                    // Say so now: the forwarder notices a new size only on the
                    // next output, and an idle agent prints none.
                    send(s, ServerMsg::TermResize { cols, rows });
                }
            }
        }
        ClientMsg::TermInput { data } => {
            let term = s.term.lock().unwrap().clone();
            if let (Some(t), Some(bytes)) = (term, termic_remote::unb64(&data)) {
                let _ = s.host.pty_input(&t.pty_id, &bytes);
            }
        }
        ClientMsg::Keys { task, tab, data, id, question } => {
            if !s.client.drives() {
                return error(s, "this computer only lets yours reply to its tasks");
            }
            let ack = |ok: bool, message: Option<String>| {
                if let Some(id) = id.clone() {
                    send(s, ServerMsg::Ack { id, ok, message });
                } else if let Some(m) = message.filter(|_| !ok) {
                    error(s, m);
                }
            };
            let Some(bytes) = termic_remote::unb64(&data) else { return ack(false, Some("bad keys".into())) };
            match resolve_pty(s, &task, tab.as_deref()) {
                Ok((task_id, pty)) => {
                    let answers = question.is_some();
                    // An answer is bound to the question it answers: if the
                    // screen moved on (answered at the desk, a new prompt),
                    // typing it now would answer something else.
                    if let Some(qid) = question {
                        let live = screen_of(s, &pty).and_then(|l| termic_remote::screen::question(&l)).map(|q| q.id);
                        if live.as_deref() != Some(qid.as_str()) {
                            return ack(false, Some("stale".into()));
                        }
                    }
                    match s.host.pty_input(&pty, &bytes) {
                        Ok(()) => {
                            if answers {
                                s.host.note_remote_answer(&task_id, &pty);
                            }
                            ack(true, None)
                        }
                        Err(e) => ack(false, Some(e)),
                    }
                }
                Err(e) => ack(false, Some(e)),
            }
        }
        ClientMsg::Interrupt { task, tab, id } => {
            if !s.client.drives() {
                return error(s, "this computer only lets yours reply to its tasks");
            }
            let r = resolve_pty(s, &task, tab.as_deref()).and_then(|(task_id, pty)| {
                let (_, tasks) = s.host.projects_tasks();
                let agent = tasks.iter().find(|t| t.id == task_id).map(|t| t.cli.clone()).unwrap_or_default();
                s.host.pty_input(&pty, interrupt_key(&agent))?;
                s.host.note_remote_interrupt(&task_id, &pty);
                Ok(())
            });
            match (id, r) {
                (Some(id), Ok(())) => send(s, ServerMsg::Ack { id, ok: true, message: None }),
                (Some(id), Err(e)) => send(s, ServerMsg::Ack { id, ok: false, message: Some(e) }),
                (None, Err(e)) => error(s, e),
                (None, Ok(())) => {}
            }
        }
        ClientMsg::Resync {} => {
            s.out.resync();
        }
        // Extra PTYs run on a termic-server; the desktop does not offer
        // `pty` (a phone or a paired machine opens no shell here).
        ClientMsg::PtyOpen { pid, .. } => send(s, ServerMsg::PtyExit { pid, reason: "terminals open on a termic-server, not on the desktop".into() }),
        ClientMsg::PtyInput { .. } | ClientMsg::PtyResize { .. } | ClientMsg::PtyKill { .. } => {}
        ClientMsg::Transcript { id, task, tab } => {
            if !s.client.drives() {
                return error(s, "this computer only lets yours reply to its tasks");
            }
            let s = s.clone();
            std::thread::spawn(move || {
                seen_by_remote(&s, &task);
                let (task, turns) = chat_turns(&s, &task, tab.as_deref());
                let (turns, error) = match turns { Ok(t) => (t, None), Err(e) => (Vec::new(), Some(e)) };
                send(&s, ServerMsg::Transcript { id, task, turns, error });
            });
        }
        ClientMsg::ChatOpen { task, tab } => {
            if !s.client.drives() {
                return error(s, "this computer only lets yours reply to its tasks");
            }
            let gen = s.chat.fetch_add(1, Ordering::SeqCst) + 1;
            dlog(&format!("[remote] {} opened a chat (pushed)", s.client.name));
            let s = s.clone();
            std::thread::spawn(move || chat_loop(&s, gen, &task, tab.as_deref()));
        }
        ClientMsg::ChatClose {} => {
            s.chat.fetch_add(1, Ordering::SeqCst);
        }
        ClientMsg::FileGet { id, task, file, at } => {
            if !s.client.drives() {
                return error(s, "this computer only lets yours reply to its tasks");
            }
            let s = s.clone();
            std::thread::spawn(move || {
                let msg = match crate::shown::read(&task, &file, at) {
                    Ok((data, size)) => ServerMsg::FileData { id, data: termic_remote::b64(&data), size, error: None },
                    Err(e) => ServerMsg::FileData { id, data: String::new(), size: 0, error: Some(e) },
                };
                send(&s, msg);
            });
        }
        ClientMsg::PushReg { handle, key, ent, state } => {
            if s.client.kind == ClientKind::Phone {
                // An empty handle with a token is a Pro phone with notifications
                // off: no push, but it still turns the relay on.
                let reg = (!handle.is_empty() || !ent.is_empty()).then_some(crate::peers::PushReg { handle, key, ent });
                let was_on = relay_msg(&s.node).is_some();
                s.node.set_phone_push(&s.client.id, reg);
                s.node.set_phone_notify_state(&s.client.id, &state);
                // This registration may be what turned the relay on: say so
                // now rather than on the phone's next connect.
                if !was_on {
                    if let Some(m) = relay_msg(&s.node) {
                        send(s, m);
                    }
                }
            }
        }
        ClientMsg::NotifyPrefs { attention_s, done_s } => {
            if s.client.kind == ClientKind::Phone {
                s.node.set_notify_prefs_for(&s.client.id, attention_s, done_s);
                let (attention_s, done_s) = s.node.notify_prefs_for(&s.client.id);
                send(s, ServerMsg::NotifyPrefs { attention_s, done_s });
            }
        }
        // A raw device token from an older phone: useless without the push
        // service's keys, so it is no push (docs/remote.md, Push).
        ClientMsg::VoiceStart { task, tab, mode } => {
            if !s.client.drives() {
                return error(s, "this computer only lets yours reply to its tasks");
            }
            voice::start(s, &task, tab.as_deref(), &mode);
        }
        ClientMsg::VoiceAudio { data } => voice::audio(s, &data),
        ClientMsg::VoiceStop { action } => voice::stop(s, &action),
        ClientMsg::PushToken { .. } | ClientMsg::Hello { .. } | ClientMsg::Unknown => {}
    }
}

/// Run one verb for the client, under its grant. The same checks a call
/// from a paired computer always had (peers.rs `permitted`), plus a phone,
/// which is the user's own remote control and drives.
fn call(s: &Session, id: &str, req: serde_json::Value, proto: Option<u32>) -> Reply {
    // A phone resumes a stopped task's agent to send it a message. With no
    // earlier session there is nothing to resume and nothing to lose: start
    // it fresh rather than hand a person the CLI's "use --fresh".
    let phone_resume = s.client.kind == ClientKind::Phone
        && req.get("cmd").and_then(|c| c.as_str()) == Some("send")
        && req.get("resume").and_then(|r| r.as_bool()) == Some(true);
    let fresh_req = phone_resume.then(|| {
        let mut r = req.clone();
        r["resume"] = serde_json::Value::Bool(false);
        r["fresh"] = serde_json::Value::Bool(true);
        r
    });
    // Before the prompt, so the agent's hook finds it with it.
    if s.client.kind == ClientKind::Phone && req.get("cmd").and_then(|c| c.as_str()) == Some("send") {
        let (projects, tasks) = s.host.projects_tasks();
        let named = req.get("task").and_then(|t| t.as_str());
        if let Some(t) = named.and_then(|n| crate::cli_server::resolve_by_name(&projects, &tasks, n, req.get("project").and_then(|p| p.as_str())).ok()) {
            crate::shown::hint(&t.id);
        }
    }
    let req: Request = match serde_json::from_value(req) {
        Ok(r) => r,
        Err(e) => return Reply::err(id, ErrorCode::BadRequest, format!("malformed request: {e}")),
    };
    let mut sink = CallSink { s, id };
    let mut reply = s.node.run_stream_call(&s.client, req, proto, &mut sink);
    if let Some(fresh) = fresh_req {
        let no_session = reply.error.as_ref().is_some_and(|e| e.message.contains("no prior agent session") || e.message.contains("no agent session to resume"));
        if no_session {
            if let Ok(r) = serde_json::from_value::<Request>(fresh) {
                reply = s.node.run_stream_call(&s.client, r, proto, &mut sink);
            }
        }
    }
    reply.id = id.to_string();
    reply
}

/// A call's progress, to the phone that made it: the creation log of a
/// `new`. Computers are not sent it (their decoder predates the type).
struct CallSink<'a> {
    s: &'a Session,
    id: &'a str,
}

impl crate::cli_server::EventSink for CallSink<'_> {
    fn emit(&mut self, ev: &termic_proto::StreamEvent) -> std::io::Result<()> {
        if self.s.client.kind == ClientKind::Phone && ev.event == "setup_output" {
            if let Some(data) = &ev.data {
                send(self.s, ServerMsg::CallProgress { id: self.id.to_string(), data: data.clone() });
            }
        }
        Ok(())
    }
}

// ───────────────────────────── terminal ──────────────────────────────

/// How much of a PTY's ring the screen reader replays: several full frames
/// of any TUI, and cheap (a few ms) to run through the emulator.
const SCREEN_BYTES: usize = 128 * 1024;

/// A PTY's visible screen, rebuilt from its ring at its current size.
fn screen_of(s: &Session, pty: &str) -> Option<Vec<String>> {
    let (rows, cols) = s.host.pty_size(pty)?;
    let (bytes, _) = s.host.pty_logs(pty, SCREEN_BYTES).ok()?;
    Some(termic_remote::screen::render(&bytes, rows, cols))
}

/// The key that stops an agent's turn without quitting it. Claude, Codex
/// and opencode take Esc; others (gemini, a shell) take Ctrl-C.
use termic_proto::interrupt_key;

/// A task (id or name) and its terminal PTY: `tab` names a strip tab by
/// id, otherwise the default agent tab.
fn resolve_pty(s: &Session, task: &str, tab: Option<&str>) -> Result<(String, String), String> {
    let (projects, tasks) = s.host.projects_tasks();
    let t = crate::cli_server::resolve_by_name(&projects, &tasks, task, None).map_err(|e| e.message)?;
    // The box's own name for its one agent tab, from a row it spoke for: here
    // that is the default agent tab, under an id of this desktop's.
    let on_server = projects.iter().any(|p| p.id == t.project_id && p.server.is_some());
    let pty = match tab.filter(|tab| !(on_server && *tab == "agent")) {
        Some(tab) => s.host.find_tab_pty(&t.id, tab)?,
        None => s.host.find_role_pty(&t.id, "agent")?,
    };
    Ok((t.id.clone(), pty))
}

fn open_term(s: &Arc<Session>, task: &str, tab: Option<&str>) {
    open_term_or_wake(s, task, tab, true);
}

/// `wake`: when the task's agent is not running, start it in its last
/// session (the webview's `wake_agent`, what a click on the task does here)
/// and open its terminal then, once. Without it a paired computer saw
/// "not running" and its Reopen asked the same question again. Off a
/// thread: the start can take seconds and this connection's other
/// messages must keep flowing meanwhile.
fn open_term_or_wake(s: &Arc<Session>, task: &str, tab: Option<&str>, wake: bool) {
    let (task_id, pty_id) = match resolve_pty(s, task, tab) {
        Ok(x) => x,
        Err(e) => {
            close_term(s);
            let (projects, tasks) = s.host.projects_tasks();
            let found = crate::cli_server::resolve_by_name(&projects, &tasks, task, None).ok().map(|t| t.id.clone());
            match found {
                // A tab named too: a phone that started the task asks for its
                // agent tab by id before the desktop has spawned it (the
                // view mounts first), and answering "not running" left the
                // phone on that message for good. Start it, then open that
                // same tab once; a tab that is still not there says so.
                Some(id) if wake => {
                    let (s2, task, id, tab) = (s.clone(), task.to_string(), id, tab.map(str::to_string));
                    std::thread::spawn(move || {
                        let woke = s2.host.rpc("wake_agent", serde_json::json!({ "taskId": id }), std::time::Duration::from_secs(30));
                        match woke {
                            Ok(_) => open_term_or_wake(&s2, &task, tab.as_deref(), false),
                            Err(err) => send(&s2, ServerMsg::TermClosed { reason: err }),
                        }
                    });
                }
                _ => send(s, ServerMsg::TermClosed { reason: e }),
            }
            return;
        }
    };
    // Reopening the same terminal (the phone does after a resize to redraw)
    // keeps the phone's size: only leaving it gives the desktop its own back.
    let keep = {
        let mut term = s.term.lock().unwrap();
        match term.as_mut() {
            Some(t) if t.pty_id == pty_id => t.restore.take(),
            _ => None,
        }
    };
    close_term(s);
    let att = match s.host.pty_subscribe(&pty_id) {
        Ok(a) => a,
        Err(e) => {
            if let Some((rows, cols)) = keep {
                let _ = s.host.pty_set_size(&pty_id, rows, cols, None);
            }
            send(s, ServerMsg::TermClosed { reason: e });
            return;
        }
    };
    let (rows, cols) = s.host.pty_size(&pty_id).unwrap_or((24, 80));
    *s.term.lock().unwrap() = Some(TermState { task_id: task_id.clone(), tab: tab.map(str::to_string), pty_id: pty_id.clone(), tx: att.tx.clone(), restore: keep });
    s.out.caught_up();
    send(s, ServerMsg::TermReset { task: task_id, tab: tab.map(str::to_string), cols, rows, data: termic_remote::b64(&att.backlog) });
    let s2 = s.clone();
    std::thread::spawn(move || forward_term(&s2, att.rx, pty_id, (rows, cols)));
}

fn close_term(s: &Session) {
    if let Some(t) = s.term.lock().unwrap().take() {
        let _ = t.tx.try_send(crate::PtyTapMsg::Detach(CLOSE_TAP.into()));
        if let Some((rows, cols)) = t.restore {
            let _ = s.host.pty_set_size(&t.pty_id, rows, cols, None);
        }
    }
}

/// Tap -> queue, for as long as the terminal is open. Drops output while
/// the client is behind; the writer resyncs it once it catches up.
fn forward_term(s: &Session, rx: mpsc::Receiver<crate::PtyTapMsg>, pty_id: String, mut size: (u16, u16)) {
    loop {
        match rx.recv() {
            Ok(crate::PtyTapMsg::Data(bytes)) => {
                if s.done.load(Ordering::SeqCst) {
                    return;
                }
                // The desktop owns the size; follow it when it changes. One
                // ioctl per chunk, only while a client watches.
                if let Some(now) = s.host.pty_size(&pty_id) {
                    if now != size {
                        size = now;
                        send(s, ServerMsg::TermResize { cols: now.1, rows: now.0 });
                    }
                }
                // Empty: a resize nudge (PtyFeed::nudge), not output.
                if !bytes.is_empty() {
                    s.out.term(bytes);
                }
            }
            Ok(crate::PtyTapMsg::Detach(reason)) => {
                if reason != CLOSE_TAP {
                    s.term.lock().unwrap().take();
                    send(s, ServerMsg::TermClosed { reason });
                }
                return;
            }
            Err(_) => {
                if s.term.lock().unwrap().as_ref().is_some_and(|t| t.pty_id == pty_id) {
                    s.term.lock().unwrap().take();
                    send(s, ServerMsg::TermClosed { reason: "exited".into() });
                }
                return;
            }
        }
    }
}

// ───────────────────────────── writing ───────────────────────────────

/// The open terminal's current screen, for a client that fell behind.
fn term_reset(s: &Session) -> Option<ServerMsg> {
    let t = s.term.lock().unwrap().clone()?;
    let (rows, cols) = s.host.pty_size(&t.pty_id).unwrap_or((24, 80));
    let data = s.host.pty_logs(&t.pty_id, BACKLOG_BYTES).map(|(b, _)| b).unwrap_or_default();
    Some(ServerMsg::TermReset { task: t.task_id, tab: t.tab, cols, rows, data: termic_remote::b64(&data) })
}

// ───────────────────────────── state ─────────────────────────────────

/// Project folder colours: the webview keeps them (localStorage
/// `groupColors`, folder name -> accent key) and pushes the map here on
/// every change, so rows can carry them. Empty until it has.
static FOLDER_COLORS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, String>>> = std::sync::LazyLock::new(Default::default);

pub(crate) fn set_project_folder_colors(colors: HashMap<String, String>) {
    *FOLDER_COLORS.lock().unwrap() = colors;
}

/// What each window's sidebar has folded shut (its localStorage maps),
/// pushed on every change and keyed by window, since each profile's window
/// keeps its own. Rows carry it so a phone opens in the same shape.
#[derive(Clone, Default, Debug, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Folds {
    pub projects: Vec<String>,
    pub folders: Vec<String>,
    pub task_groups: Vec<String>,
    /// Which tasks its rows mark with where they run: the taskLocationIcon
    /// pref ("both", "main", "worktree", "none").
    pub location_icon: Option<String>,
}

static FOLDS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, Folds>>> = std::sync::LazyLock::new(Default::default);

pub(crate) fn set_sidebar_folds(window: &str, folds: Folds) {
    FOLDS.lock().unwrap().insert(window.to_string(), folds);
}

/// Every window's folds as one set (ids are unique across profiles).
fn sidebar_folds() -> Folds {
    let mut all = Folds::default();
    for f in FOLDS.lock().unwrap().values() {
        all.projects.extend(f.projects.iter().cloned());
        all.folders.extend(f.folders.iter().cloned());
        all.task_groups.extend(f.task_groups.iter().cloned());
        if f.location_icon.is_some() {
            all.location_icon = f.location_icon.clone();
        }
    }
    all
}

fn project_folder_colors() -> HashMap<String, String> {
    FOLDER_COLORS.lock().unwrap().clone()
}

/// How the host's sidebar files and marks a task: its group (named, or
/// after its lead task as the sidebar does), its project's folder, pin,
/// display order and pull request.
fn sidebar_fields(t: &crate::Task, projects: &[crate::Project], tasks: &[crate::Task], folder_colors: &HashMap<String, String>, registry: &crate::profiles::Registry, folds: &Folds, server_names: &HashMap<String, String>) -> TaskRow {
    let group = t.group.as_ref().map(|g| RowGroup {
        id: g.id.clone(),
        name: g
            .name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .or_else(|| tasks.iter().find(|x| x.id == g.id).map(|x| x.name.clone()))
            .unwrap_or_else(|| "Task group".into()),
        color: g.color.clone(),
        collapsed: folds.task_groups.contains(&g.id),
    });
    let project_pos = projects.iter().position(|p| p.id == t.project_id);
    // The folder's name as the sidebar shows and keys it: trimmed, ALL-CAPS
    // (src/lib/projectGroups.ts `groupOf`), so "Backend" and "backend" are
    // one folder and its colour is found under that key.
    let project_group = project_pos
        .and_then(|i| projects[i].group.as_deref())
        .map(|g| g.trim().to_uppercase())
        .filter(|g| !g.is_empty())
        .map(|g| RowGroup { color: folder_colors.get(&g).cloned(), collapsed: folds.folders.contains(&g), id: g.clone(), name: g });
    // Position among the project's live tasks in store order, which is the
    // sidebar's order.
    let order = tasks.iter().filter(|x| !x.archived && x.project_id == t.project_id).position(|x| x.id == t.id);
    let pr = t.pr_number.map(|number| RowPr {
        number,
        state: t.pr_state.clone(),
        title: t.pr_title.clone(),
        url: t.pr_url.clone(),
        provider: t.pr_provider.clone(),
    });
    let profile = project_pos
        .and_then(|i| registry.profile_of(&projects[i].profile))
        .map(|p| RowProfile { id: p.slug.clone(), name: p.name.clone(), accent: p.accent.clone() });
    let server = project_pos.and_then(|i| projects[i].server.as_ref()).map(|id| server_names.get(id).cloned().unwrap_or_else(|| id.clone()));
    TaskRow {
        group,
        project_group,
        profile,
        project_id: t.project_id.clone(),
        server,
        project_collapsed: folds.projects.contains(&t.project_id),
        location_icon: folds.location_icon.as_deref().map(|m| m == "both" || m == if t.is_main_checkout { "main" } else { "worktree" }),
        pinned: t.pinned,
        project_order: project_pos.map(|i| i as u32),
        order: order.map(|i| i as u32),
        pr,
        plan: crate::plans::get(&t.id).into_iter().map(|i| termic_remote::wire::PlanRow { text: i.text, status: i.status }).collect(),
        ..Default::default()
    }
}

/// Whether another machine can open a tab of this kind: agent and run tabs
/// keep a retained output ring and are addressable by id (TerminalPane's
/// `role`); a plain shell or a custom terminal is neither, by design.
fn tab_viewable(kind: &str) -> bool {
    matches!(kind, "agent" | "run")
}

fn state_loop(s: &Session) {
    let cache = s.host.agent_cache();
    let mut seq = 0u64;
    let mut last: Option<Vec<TaskRow>> = None;
    let mut last_machines: Option<Vec<serde_json::Value>> = None;
    let mut diffs: HashMap<String, Diff> = HashMap::new();
    let mut diffs_at: Option<Instant> = None;
    let mut last_states: HashMap<String, String> = HashMap::new();
    // When each task's state last changed (epoch ms), for "2m" on a phone.
    let mut since: HashMap<String, (String, i64)> = HashMap::new();
    // An AskUserQuestion's questions by the question id on screen: read
    // from the transcript once per question, not every tick.
    let mut quizzes: HashMap<String, Vec<termic_remote::wire::QuizItem>> = HashMap::new();
    while !s.done.load(Ordering::SeqCst) {
        let (projects, tasks) = s.host.projects_tasks();
        let live: Vec<&crate::Task> = tasks.iter().filter(|t| !t.archived).collect();
        let folder_colors = project_folder_colors();
        let registry = crate::profile_registry();
        let folds = sidebar_folds();
        // Once per tick, not per row: servers.json is a file read.
        let server_names: HashMap<String, String> = crate::remote_client::load_servers().into_iter().map(|r| (r.id, r.name)).collect();
        // Every connected server's own rows, by task id: what a server
        // project's task looks like comes from the box.
        let box_rows: HashMap<String, TaskRow> = crate::remote_client::machines()
            .into_iter()
            .filter(|m| m.ssh.is_some())
            .flat_map(|m| m.tasks)
            .map(|r| (r.id.clone(), r))
            .collect();
        let snap = cache.snapshot();
        let ids: Vec<String> = live.iter().map(|t| t.id.clone()).collect();
        let states = crate::cli_server::cached_work_states(&snap, &ids);
        let state_of = |id: &str| -> String {
            states.as_ref().and_then(|m| m.get(id)).map(|i| i.state.clone()).unwrap_or_else(|| "unknown".into())
        };
        // Tasks running a claude clone, whose chat is claude's. The other
        // readers still match the agent id exactly, and a server task's
        // reader only knows the box's default dir. Settings are read only
        // when a task runs a non-built-in agent, once per profile.
        let mut profile_agents: HashMap<crate::profiles::ProfileId, Vec<crate::Agent>> = HashMap::new();
        let claude_clones: HashSet<&str> = live
            .iter()
            .filter(|t| !crate::docker::BASE_BUILTINS.contains(&t.cli.as_str()))
            .filter(|t| !projects.iter().any(|p| p.id == t.project_id && p.server.is_some()))
            .filter(|t| {
                let agents = profile_agents.entry(t.profile.clone()).or_insert_with(|| crate::load_settings_in(&t.profile).agents);
                crate::docker::base_agent_id(agents, &t.cli) == "claude"
            })
            .map(|t| t.id.as_str())
            .collect();
        let mut rows: Vec<TaskRow> = live
            .iter()
            .map(|t| {
                let project = projects.iter().find(|p| p.id == t.project_id).map(|p| p.name.clone()).unwrap_or_default();
                let tabs = crate::cli_server::cached_tab_states(&snap, &t.id)
                    .unwrap_or_default()
                    .into_iter()
                    // Every tab, not only agents: a client switches to a
                    // second agent, a shell or the run output like the strip.
                    .map(|tab| TabRow {
                        delegated: snap.states.get(&t.id)
                            .and_then(|st| st.tab_states.iter().find(|x| x.id == tab.id))
                            .and_then(|x| x.delegated.clone()),
                        // Only agent and run tabs keep a retained output
                        // ring and are addressable by id; a shell or custom
                        // terminal opens on this computer only.
                        viewable: (!tab_viewable(&tab.kind)).then_some(false),
                        kind: tab.kind,
                        live: Some(tab.live),
                        base_agent: (claude_clones.contains(t.id.as_str()) && tab.agent == t.cli).then(|| "claude".to_string()),
                        id: tab.id,
                        title: tab.title,
                        agent: tab.agent,
                        state: tab.state.unwrap_or_else(|| "unknown".into()),
                        is_default: tab.is_default,
                        props: tab.props.into_iter().map(|p| RowProp { key: p.key, value: p.value }).collect(),
                    })
                    .collect();
                let mut state = state_of(&t.id);
                // A menu on the agent's screen is the stronger signal: an
                // agent at its folder-trust prompt reads "idle" to the state
                // detector, and a phone must still show it as needing you.
                let screen = (state != "inactive" && state != "unknown")
                    .then(|| s.host.find_role_pty(&t.id, "agent").ok().and_then(|p| screen_of(s, &p)))
                    .flatten();
                // agy's hooks keep a turn "working" through its ask_question
                // (no hook says it is waiting), so its question screen counts
                // whatever the state.
                let mut question = screen.as_deref()
                    .filter(|l| state != "working" || termic_remote::screen::agy_quiz_progress(l).is_some())
                    .and_then(termic_remote::screen::question);
                if question.is_some() {
                    state = "waiting".into();
                }
                let now = chrono::Utc::now().timestamp_millis();
                // First sighting of a task at rest: when it was last opened
                // (or made), not now; after a restart every row said "now".
                // Done counts as at rest: this map is per connection, so a
                // phone reconnecting stamped every finished task "now".
                // When its current turn started, as the webview stamped it: a
                // client that connects mid-turn counts "Working" from there,
                // not from when it joined.
                let started = snap.states.get(&t.id)
                    .and_then(|st| st.tab_states.iter().filter_map(|x| x.working_since).min())
                    .filter(|&ms| ms > 0)
                    .map(|ms| ms.min(now));
                let first = || {
                    let at_rest = matches!(state.as_str(), "inactive" | "idle" | "unknown" | "done");
                    let when = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis());
                    let rested = t.last_active_at.as_deref().and_then(when).into_iter().chain(when(&t.created)).max();
                    if at_rest { rested.unwrap_or(now).min(now) } else if state == "working" { started.unwrap_or(now) } else { now }
                };
                let entry = since.entry(t.id.clone()).or_insert_with(|| (state.clone(), first()));
                if entry.0 != state {
                    *entry = (state.clone(), if state == "working" { started.unwrap_or(now) } else { now });
                }
                // The agent's own counter, when it shows one: the same time the
                // terminal does. Moved only when off by more than the polling
                // wobble, so the row does not change on every poll.
                if let Some(ms) = screen.as_deref().filter(|_| state == "working").and_then(termic_remote::screen::elapsed_ms) {
                    if (entry.1 - (now - ms)).abs() > 2_500 {
                        entry.1 = now - ms;
                    }
                }
                let activity = screen.as_deref().filter(|_| state == "working").and_then(termic_remote::screen::activity);
                if state != "waiting" {
                    question = None;
                }
                // Claude asking several questions, or a multi-select one:
                // all of them, so a phone answers them at once.
                if let (Some(q), Some(lines)) = (question.as_mut(), screen.as_deref()) {
                    if termic_remote::screen::quiz_tabs(lines).is_some() {
                        if !quizzes.contains_key(&q.id) {
                            if quizzes.len() > 64 {
                                quizzes.clear();
                            }
                            // Not cached when missing: the transcript may
                            // not have the tool call yet on first sight.
                            if let Some(items) = crate::cli_server::claude_quiz(s.host.as_ref(), t) {
                                quizzes.insert(q.id.clone(), items);
                            }
                        }
                        if let Some(items) = quizzes.get(&q.id) {
                            termic_remote::screen::attach_quiz(q, lines, items.clone());
                        }
                    } else if matches!(t.cli.as_str(), "agy" | "antigravity") && termic_remote::screen::agy_quiz_progress(lines).is_some() {
                        // agy's ask_question: the same, from its conversation.
                        if !quizzes.contains_key(&q.id) {
                            if quizzes.len() > 64 {
                                quizzes.clear();
                            }
                            if let Some(items) = crate::cli_server::agy_quiz(s.host.as_ref(), t) {
                                quizzes.insert(q.id.clone(), items);
                            }
                        }
                        if let Some(items) = quizzes.get(&q.id) {
                            termic_remote::screen::attach_agy_quiz(q, lines, items.clone());
                        }
                    } else if t.cli == "codex" && termic_remote::screen::codex_quiz_progress(lines).is_some() {
                        // Codex's request_user_input: the same, from its rollout.
                        if !quizzes.contains_key(&q.id) {
                            if quizzes.len() > 64 {
                                quizzes.clear();
                            }
                            if let Some(items) = crate::cli_server::codex_quiz(s.host.as_ref(), t) {
                                quizzes.insert(q.id.clone(), items);
                            }
                        }
                        if let Some(items) = quizzes.get(&q.id) {
                            termic_remote::screen::attach_codex_quiz(q, lines, items.clone());
                        }
                    }
                }
                // A server task this desktop has open is this desktop's to
                // report: it has the agent's hooks and its tab ids. The box
                // reads output only, and speaks for tasks not open here.
                let open_here = state != "inactive" && state != "unknown" && s.host.find_role_pty(&t.id, "agent").is_ok();
                let (state, activity, question, tabs, since) = match box_rows.get(&t.id).filter(|_| !open_here) {
                    Some(b) => (b.state.clone(), b.activity.clone(), b.question.clone(), b.tabs.clone(), b.since_ms.or(Some(entry.1))),
                    None => (state, activity, question, tabs, Some(entry.1)),
                };
                let on_server = projects.iter().any(|p| p.id == t.project_id && p.server.is_some());
                TaskRow {
                    id: t.id.clone(),
                    name: t.name.clone(),
                    project,
                    agent: t.cli.clone(),
                    chat: Some(crate::cli_server::chat_supported(if claude_clones.contains(t.id.as_str()) { "claude" } else { &t.cli }, on_server)),
                    branch: (!t.branch.is_empty()).then(|| t.branch.clone()),
                    since_ms: since,
                    activity,
                    question,
                    state,
                    tabs,
                    diff: diffs.get(&t.id).cloned(),
                    created: (!t.created.is_empty()).then(|| t.created.clone()),
                    is_main_checkout: t.is_main_checkout,
                    usage: snap.states.get(&t.id).and_then(|e| e.usage.clone()),
                    ..sidebar_fields(t, &projects, &tasks, &folder_colors, &registry, &folds, &server_names)
                }
            })
            .collect();
        // The host's own display order, so a client draws it the same way.
        rows.sort_by(|a, b| (a.project_order, a.order, &a.name).cmp(&(b.project_order, b.order, &b.name)));
        // The list first, so a client draws at once; diffs follow.
        if last.as_ref() != Some(&rows) {
            last = Some(rows.clone());
            send(s, ServerMsg::Tasks { tasks: rows });
        }
        // The machines, pushed as they change: the phone shows them live.
        if s.client.kind == termic_remote::wire::ClientKind::Phone {
            let m: Vec<serde_json::Value> = crate::remote_client::machine_infos().into_iter().filter_map(|m| serde_json::to_value(m).ok()).collect();
            if last_machines.as_ref() != Some(&m) {
                last_machines = Some(m.clone());
                send(s, ServerMsg::Machines { machines: m });
            }
        }
        // Diffs: all of them on the cadence, and any task whose state moved
        // (an agent that just finished has new changes to show) or that has
        // none yet. Then rebuild at once to send them.
        let refresh_all = diffs_at.is_none_or(|t| t.elapsed() >= DIFF_REFRESH);
        let mut refreshed = false;
        // The state the row reports (a question on screen makes it
        // "waiting" whatever the detector says): that is what moved.
        let row_state: HashMap<String, String> = last.iter().flatten().map(|r| (r.id.clone(), r.state.clone())).collect();
        for t in &live {
            if s.done.load(Ordering::SeqCst) {
                return;
            }
            let st = row_state.get(&t.id).cloned().unwrap_or_else(|| state_of(&t.id));
            let moved = last_states.insert(t.id.clone(), st.clone()).is_some_and(|p| p != st);
            if refresh_all || moved || !diffs.contains_key(&t.id) {
                if let Some(d) = s.host.diff_stat(t) {
                    let d = Diff { files_changed: d.files_changed + d.untracked, insertions: d.insertions, deletions: d.deletions };
                    if diffs.get(&t.id) != Some(&d) {
                        diffs.insert(t.id.clone(), d);
                        refreshed = true;
                    }
                }
            }
        }
        if refresh_all {
            diffs_at = Some(Instant::now());
        }
        if refreshed {
            continue;
        }
        seq = cache.wait_change(seq, STATE_REFRESH);
    }
}

#[cfg(test)]
mod sidebar_tests {
    use super::*;

    fn task(id: &str, name: &str, project: &str) -> crate::Task {
        crate::Task { id: id.into(), name: name.into(), project_id: project.into(), ..Default::default() }
    }

    #[test]
    fn only_agent_and_run_tabs_can_be_opened_from_another_machine() {
        assert!(tab_viewable("agent"));
        assert!(tab_viewable("run"));
        assert!(!tab_viewable("shell"));
        assert!(!tab_viewable("terminal"));
        assert!(!tab_viewable(""));
    }

    /// A row carries what the host's sidebar draws: the group (its name, or
    /// its lead task's), the project's folder and its colour, the pin, the
    /// display order and the PR.
    #[test]
    fn a_row_is_filed_and_marked_as_the_host_sidebar_draws_it() {
        let projects = vec![
            crate::Project { id: "p1".into(), name: "web".into(), ..Default::default() },
            crate::Project { id: "p2".into(), name: "api".into(), group: Some(" Backend ".into()), ..Default::default() },
        ];
        let mut lead = task("lead", "orchestrate", "p2");
        lead.group = Some(crate::TaskGroup { id: "lead".into(), name: None, color: Some("teal".into()) });
        let mut member = task("m", "fix-auth", "p2");
        member.group = Some(crate::TaskGroup { id: "lead".into(), name: None, color: Some("teal".into()) });
        member.pinned = true;
        member.pr_number = Some(42);
        member.pr_state = Some("open".into());
        member.pr_title = Some("Fix auth".into());
        let mut gone = task("old", "archived", "p2");
        gone.archived = true;
        let mut named = task("n", "docs", "p1");
        named.group = Some(crate::TaskGroup { id: "g2".into(), name: Some("  Docs work ".into()), color: None });
        let tasks = vec![gone, lead, member.clone(), named.clone()];
        let colors: HashMap<String, String> = [("BACKEND".to_string(), "purple".to_string())].into();

        let r = sidebar_fields(&member, &projects, &tasks, &colors, &Default::default(), &Default::default(), &Default::default());
        assert_eq!(r.group, Some(RowGroup { id: "lead".into(), name: "orchestrate".into(), color: Some("teal".into()), ..Default::default() }), "unnamed: after its lead");
        assert_eq!(r.project_group, Some(RowGroup { id: "BACKEND".into(), name: "BACKEND".into(), color: Some("purple".into()), ..Default::default() }), "named and keyed as groupOf normalizes it");
        assert!(r.pinned);
        assert_eq!((r.project_order, r.order), (Some(1), Some(1)), "the archived task takes no place");
        assert_eq!(r.pr.as_ref().map(|p| (p.number, p.state.as_deref(), p.title.as_deref())), Some((42, Some("open"), Some("Fix auth"))));

        let n = sidebar_fields(&named, &projects, &tasks, &colors, &Default::default(), &Default::default(), &Default::default());
        assert_eq!(n.group.map(|g| g.name), Some("Docs work".to_string()));
        assert_eq!((n.project_group, n.pinned, n.pr, n.project_order, n.order), (None, false, None, Some(0), Some(0)));
    }

    #[test]
    fn rows_say_what_the_sidebar_has_folded() {
        set_sidebar_folds("w1", Folds { projects: vec!["p1".into()], folders: vec![], task_groups: vec!["g1".into()], location_icon: None });
        set_sidebar_folds("w2", Folds { projects: vec![], folders: vec!["BACKEND".into()], task_groups: vec![], location_icon: None });
        let f = sidebar_folds();
        assert_eq!((f.projects, f.folders, f.task_groups), (vec!["p1".to_string()], vec!["BACKEND".to_string()], vec!["g1".to_string()]), "every window's folds, merged");
        set_sidebar_folds("w2", Folds::default());
        assert!(sidebar_folds().folders.is_empty(), "a window's push replaces its own earlier one");
        set_sidebar_folds("w2", Folds { location_icon: Some("main".into()), ..Folds::default() });
        assert_eq!(sidebar_folds().location_icon.as_deref(), Some("main"), "the sidebar's location-icon pref rides along");
        FOLDS.lock().unwrap().clear();
    }
}
