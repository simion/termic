//! Socket discovery, connect-or-launch, and the request/reply exchange.
//!
//! Rules from docs/plans/cli.md this module enforces:
//! - The CLI NEVER touches termic's data files (no offline mode); the
//!   only file it reads is the per-boot token, which is the credential.
//! - No socket means "launch the app and poll with a deadline", never a
//!   hang; `--no-launch` swaps the launch for an immediate error.
//! - After a connection exists, any IO failure is "connection lost"
//!   (exit 8), distinct from "app not running" (exit 4).

use crate::CliError;
use std::io::{BufReader, Read};
use termic_proto::local::Stream as UnixStream;
use std::path::PathBuf;
use std::time::Duration;
use termic_proto as proto;
use termic_proto::exit_code;

/// Where the socket and token live. `custom` is set when TERMIC_SOCKET
/// overrode discovery; auto-launch is disabled then (the override points
/// at a specific instance, launching the installed app would be wrong).
pub struct SocketPaths {
    pub socket: PathBuf,
    pub token_file: PathBuf,
    pub custom: bool,
}

/// Mirror of the app's data-dir choice (src-tauri/src/lib.rs `APP_DIR`):
/// debug builds use `termic_dev` and honor TERMIC_DATA_DIR, release uses
/// `termic`. Used only to locate the socket + token, never to read data.
fn default_data_dir() -> Option<PathBuf> {
    const APP_DIR: &str = if cfg!(debug_assertions) { "termic_dev" } else { "termic" };
    if cfg!(debug_assertions) {
        if let Ok(d) = std::env::var("TERMIC_DATA_DIR") {
            if !d.trim().is_empty() {
                return Some(PathBuf::from(d));
            }
        }
    }
    dirs::data_local_dir().map(|p| p.join(APP_DIR))
}

pub fn socket_paths() -> SocketPaths {
    socket_paths_from(std::env::var("TERMIC_SOCKET").ok(), default_data_dir())
}

/// Pure resolution, split out for tests.
pub fn socket_paths_from(socket_env: Option<String>, data_dir: Option<PathBuf>) -> SocketPaths {
    if let Some(s) = socket_env.filter(|s| !s.trim().is_empty()) {
        let socket = PathBuf::from(s);
        let token_file =
            socket.parent().map(|p| p.join(proto::TOKEN_FILE)).unwrap_or_else(|| {
                PathBuf::from(proto::TOKEN_FILE)
            });
        return SocketPaths { socket, token_file, custom: true };
    }
    // No data dir at all is a broken environment; point at a path that
    // will fail to connect with a clear error rather than panicking.
    let dir = data_dir.unwrap_or_else(|| PathBuf::from("/nonexistent/termic"));
    SocketPaths {
        socket: dir.join(proto::SOCKET_FILE),
        token_file: dir.join(proto::TOKEN_FILE),
        custom: false,
    }
}

pub struct Conn {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
}

/// Read-timeout ceiling for verbs whose single reply legitimately takes
/// minutes (archive scripts, project removal archiving N tasks). The
/// server allows itself 300s for those webview RPCs; this adds margin.
pub const SLOW_VERB_READ_TIMEOUT: Duration = Duration::from_secs(330);
/// project add: server budget 60s + margin.
pub const PROJECT_ADD_READ_TIMEOUT: Duration = Duration::from_secs(90);

impl Conn {
    /// Raise (or lower) the reply read timeout for the next requests on
    /// this connection. The default 30s fits quick reads and streamed
    /// verbs (heartbeats); slow single-reply verbs must widen it.
    pub fn set_read_timeout(&self, dur: Duration) {
        let _ = self.reader.get_ref().set_read_timeout(Some(dur));
    }

    /// Remove the read timeout entirely. Attach sessions: both
    /// directions can be silent for minutes, EOF is the liveness signal.
    pub fn clear_read_timeout(&self) {
        let _ = self.reader.get_ref().set_read_timeout(None);
    }

    /// Send a request WITHOUT reading a reply. Attach's opening move:
    /// the reply arrives later, interleaved with session frames.
    pub fn send_request(&mut self, cmd: proto::Command, token: &str) -> Result<(), CliError> {
        let req = authed(token, cmd);
        proto::write_msg(&mut self.writer, &req).map_err(lost)
    }

    /// Split into the raw halves for the attach session's two loops
    /// (socket-to-stdout on one thread, stdin-to-socket on another).
    pub fn into_split(self) -> (BufReader<UnixStream>, UnixStream) {
        (self.reader, self.writer)
    }

    /// Direct line-level read access (attach's pre-session handshake).
    pub fn reader_mut(&mut self) -> &mut BufReader<UnixStream> {
        &mut self.reader
    }
}

fn try_connect(paths: &SocketPaths) -> std::io::Result<Conn> {
    let stream = proto::local::connect(&paths.socket)?;
    // Replies for these read verbs are quick; the generous ceiling only
    // exists so a wedged app can never hang a script forever.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let reader = BufReader::new(stream.try_clone()?);
    Ok(Conn { reader, writer: stream })
}

pub fn connect_or_launch(paths: &SocketPaths, no_launch: bool) -> Result<Conn, CliError> {
    match try_connect(paths) {
        Ok(c) => return Ok(c),
        // An EXPLICIT socket path outranks the no-launch message: the user
        // pointed us somewhere, and "Termic must be open" would hide the fact
        // that we were looking at their path and did not find it. `quit`
        // passes no_launch internally, so without this ordering its
        // misconfiguration error would blame a flag the user never typed.
        Err(_) if paths.custom => {
            return Err(CliError::new(
                exit_code::APP_NOT_RUNNING,
                format!("Termic is not listening on TERMIC_SOCKET ({})", paths.socket.display()),
            ));
        }
        Err(_) if no_launch => {
            return Err(CliError::new(
                exit_code::APP_NOT_RUNNING,
                "Termic must be open (--no-launch given)",
            ));
        }
        Err(_) => {}
    }

    // Auto-launch is a RELEASE-build convenience only. `open -ga Termic`
    // can start just the INSTALLED release app, which serves the release
    // data dir (<data>/termic). A DEBUG cli targets <data>/termic_dev, so
    // launching the release app would poll a socket it never binds and
    // time out with a misleading "Termic did not start" - and worse, pop
    // open the prod app while you are testing a `make dev` instance. In
    // debug (and on non-macOS) fail fast and point at the fix instead.
    #[cfg(all(target_os = "macos", not(debug_assertions)))]
    {
        // Background launch without focus steal, then poll with a
        // deadline. Concurrent invocations racing `open -ga` are deduped
        // by LaunchServices (docs/plans/cli.md).
        // `--headless` boots the app straight into background mode: no
        // window, no dock icon. A shell command must not yank a window onto
        // the user's screen. `open --args` only reaches an app it actually
        // LAUNCHES, which is exactly the case we want it to apply to - an
        // already-running Termic keeps whatever state it is in.
        let app = std::env::current_exe()
            .ok()
            .and_then(|p| p.canonicalize().ok())
            .and_then(|p| app_bundle(&p))
            .unwrap_or_else(|| "Termic".into());
        let launched = std::process::Command::new("open")
            .arg("-ga")
            .arg(app)
            .args(["--args", "--headless"])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !launched {
            return Err(CliError::new(
                exit_code::APP_NOT_RUNNING,
                "Termic is not running and could not be launched (is Termic.app installed?)",
            ));
        }
        // `Instant` is only used on this release-only path; qualify it
        // inline so a debug build has no unused import.
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while std::time::Instant::now() < deadline {
            if let Ok(c) = try_connect(paths) {
                return Ok(c);
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Err(CliError::new(exit_code::APP_NOT_RUNNING, "Termic did not start"))
    }
    #[cfg(not(all(target_os = "macos", not(debug_assertions))))]
    {
        Err(CliError::new(
            exit_code::APP_NOT_RUNNING,
            format!(
                "Termic is not running at {}. Start Termic, or point TERMIC_SOCKET at its termic.sock.",
                paths.socket.display()
            ),
        ))
    }
}

fn lost(e: impl std::fmt::Display) -> CliError {
    CliError::new(exit_code::CONNECTION_LOST, format!("connection to Termic lost ({e})"))
}

fn exchange(conn: &mut Conn, req: &proto::Request) -> Result<proto::Reply, CliError> {
    proto::write_msg(&mut conn.writer, req).map_err(lost)?;
    match proto::read_msg::<_, proto::Reply>(&mut conn.reader) {
        Ok(Some(reply)) => Ok(reply),
        Ok(None) => Err(lost("server closed the connection")),
        Err(e) => Err(lost(e)),
    }
}

/// Unauthenticated hello: proves the app is up and gates on the protocol
/// version before anything else is attempted.
pub fn hello(conn: &mut Conn) -> Result<proto::HelloData, CliError> {
    let h = hello_any(conn)?;
    proto::check_protocol(h.protocol).map_err(|msg| CliError::new(exit_code::ERROR, msg))?;
    Ok(h)
}

/// The hello alone, whatever protocol answers: after a restart into an
/// update, this process is still the old CLI.
pub fn hello_any(conn: &mut Conn) -> Result<proto::HelloData, CliError> {
    let reply = exchange(
        conn,
        &proto::Request {
            id: "hello".into(),
            token: None,
            profile: None,
            peer: None,
            from_task: None,
            cmd: proto::Command::Hello,
        },
    )?;
    match reply.data {
        Some(proto::ReplyData::Hello(h)) => Ok(h),
        _ => Err(CliError::new(exit_code::ERROR, "unexpected reply to hello")),
    }
}

/// Read the per-boot token. Running uncaged in the user's shell this
/// always works while the app is up; failure means an old app version
/// (no server) or deliberate lockdown.
pub fn read_token(paths: &SocketPaths) -> Result<String, CliError> {
    let mut buf = String::new();
    std::fs::File::open(&paths.token_file)
        .and_then(|mut f| f.read_to_string(&mut buf))
        .map_err(|e| {
            CliError::new(
                exit_code::REFUSED,
                format!("cannot read the CLI token at {} ({e})", paths.token_file.display()),
            )
        })?;
    let token = buf.trim().to_string();
    if token.is_empty() {
        return Err(CliError::new(
            exit_code::REFUSED,
            format!("the CLI token at {} is empty", paths.token_file.display()),
        ));
    }
    Ok(token)
}


/// The `--profile` value for this process (GH #280).
///
/// A process-global rather than a threaded parameter, and legitimately so: the
/// CLI is a single-shot process that parses one `--profile` and sends one
/// command with it. Threading it through every `Request` constructor would
/// buy nothing over a value that genuinely cannot vary within a run.
static PROFILE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

/// Called once from `run()`, before any request is built.
pub fn set_profile(p: Option<String>) {
    let _ = PROFILE.set(p);
}

fn profile() -> Option<String> {
    PROFILE.get().cloned().flatten()
}

/// `--peer <name>` (v22): every request of this invocation runs on that paired
/// machine. Set once from `run()`, like the profile.
static PEER: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

pub fn set_peer(p: Option<String>) {
    let _ = PEER.set(p);
}

pub fn peer() -> Option<String> {
    PEER.get().cloned().flatten()
}

/// An authenticated request carrying this invocation's profile and peer. The
/// caller's task rides along only when the verb goes to a peer: that is the
/// one place it is used (the forwarding app records it so the peer may reply
/// into this task), and sending it everywhere would be noise on every verb.
fn authed(token: &str, cmd: proto::Command) -> proto::Request {
    let peer = peer();
    let from_task = peer
        .as_ref()
        .and_then(|_| std::env::var("TERMIC_TASK_ID").ok())
        .filter(|t| !t.trim().is_empty());
    proto::Request { id: "1".into(), token: Some(token.to_string()), profile: profile(), peer, from_task, cmd }
}

/// Send one authenticated verb and unwrap the reply.
pub fn request(
    conn: &mut Conn,
    cmd: proto::Command,
    token: &str,
) -> Result<proto::ReplyData, CliError> {
    let reply = exchange(conn, &authed(token, cmd))?;
    reply_to_result(reply)
}

/// Send one STREAMING verb (`new`, `wait`) and read events until the
/// final Reply, forwarding each event to `on_event` (heartbeats
/// included; the caller filters). The server heartbeats every ~10s, so
/// the socket's 30s read timeout only fires when the app is truly
/// wedged or gone; either way that is "connection lost" (exit 8), never
/// a hang.
pub fn exchange_streamed(
    conn: &mut Conn,
    cmd: proto::Command,
    token: &str,
    on_event: &mut dyn FnMut(&proto::StreamEvent),
) -> Result<proto::Reply, CliError> {
    let req = authed(token, cmd);
    proto::write_msg(&mut conn.writer, &req).map_err(lost)?;
    loop {
        let line = match proto::read_line(&mut conn.reader) {
            Ok(Some(l)) => l,
            Ok(None) => return Err(lost("server closed the connection")),
            Err(e) => return Err(lost(e)),
        };
        match proto::parse_stream_line(&line).map_err(lost)? {
            proto::StreamLine::Event(ev) => on_event(&ev),
            proto::StreamLine::Done(reply) => return Ok(reply),
        }
    }
}

/// Map a reply envelope onto the exit-code contract. Pure, unit-tested.
pub fn reply_to_result(reply: proto::Reply) -> Result<proto::ReplyData, CliError> {
    if let Some(err) = reply.error {
        return Err(CliError::new(err.code.exit_code(), err.message));
    }
    reply
        .data
        .ok_or_else(|| CliError::new(exit_code::ERROR, "empty reply from Termic"))
}

/// The app bundle this CLI ships in. It launches THAT app: Termic Beta's CLI
/// asking for "Termic" started the other install, usually an older one, on the
/// same data folder beside a Beta that was still opening its socket.
#[cfg(any(test, all(target_os = "macos", not(debug_assertions))))]
fn app_bundle(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")).map(Into::into)
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_cli_launches_the_app_it_ships_in() {
        let of = |p: &str| app_bundle(std::path::Path::new(p));
        assert_eq!(of("/Applications/Termic Beta.app/Contents/MacOS/termic-cli"), Some("/Applications/Termic Beta.app".into()));
        assert_eq!(of("/Applications/Termic.app/Contents/MacOS/termic-cli"), Some("/Applications/Termic.app".into()));
        assert_eq!(of("/usr/local/bin/termic-cli"), None);
    }

    use super::*;

    // `quit` passes no_launch internally and swallows APP_NOT_RUNNING into a
    // success, but ONLY on the default socket. These two pin the arm ordering
    // that makes that safe: an EXPLICIT TERMIC_SOCKET must produce the
    // path-naming error, not the no-launch one, so the swallow (which keys on
    // `custom`) cannot report "nothing to quit" for a socket the user pointed
    // us at while agents are still running elsewhere.
    #[test]
    fn an_explicit_socket_that_is_missing_names_the_path() {
        let paths = SocketPaths {
            socket: PathBuf::from("/nonexistent/termic-explicit.sock"),
            token_file: PathBuf::from("/nonexistent/termic-explicit.token"),
            custom: true,
        };
        let err = match connect_or_launch(&paths, true) {
            Ok(_) => panic!("nothing should be listening on this path"),
            Err(e) => e,
        };
        assert_eq!(err.code, exit_code::APP_NOT_RUNNING);
        assert!(
            err.message.contains("TERMIC_SOCKET"),
            "an explicit socket must name itself, got: {}",
            err.message,
        );
        assert!(
            !err.message.contains("--no-launch"),
            "must not blame a flag the user never typed: {}",
            err.message,
        );
    }

    #[test]
    fn the_default_socket_falls_back_to_the_no_launch_message() {
        let paths = SocketPaths {
            socket: PathBuf::from("/nonexistent/termic-default.sock"),
            token_file: PathBuf::from("/nonexistent/termic-default.token"),
            custom: false,
        };
        let err = match connect_or_launch(&paths, true) {
            Ok(_) => panic!("nothing should be listening on this path"),
            Err(e) => e,
        };
        assert_eq!(err.code, exit_code::APP_NOT_RUNNING);
        assert!(!err.message.contains("TERMIC_SOCKET"), "got: {}", err.message);
    }

    use termic_proto::{ErrorCode, Reply, ReplyData};

    #[test]
    fn socket_env_overrides_and_disables_launch() {
        let p = socket_paths_from(Some("/x/y/termic.sock".into()), Some(PathBuf::from("/data")));
        assert!(p.custom);
        assert_eq!(p.socket, PathBuf::from("/x/y/termic.sock"));
        assert_eq!(p.token_file, PathBuf::from("/x/y/cli-token"));
    }

    #[test]
    fn default_paths_come_from_the_data_dir() {
        let p = socket_paths_from(None, Some(PathBuf::from("/data/termic")));
        assert!(!p.custom);
        assert_eq!(p.socket, PathBuf::from("/data/termic/termic.sock"));
        assert_eq!(p.token_file, PathBuf::from("/data/termic/cli-token"));
    }

    #[test]
    fn empty_socket_env_is_ignored() {
        let p = socket_paths_from(Some("  ".into()), Some(PathBuf::from("/data/termic")));
        assert!(!p.custom);
    }

    #[test]
    fn disabled_cli_maps_to_exit_5_with_the_exact_message() {
        let err = reply_to_result(Reply::err(
            "1",
            ErrorCode::CliDisabled,
            proto::CLI_DISABLED_MESSAGE,
        ))
        .unwrap_err();
        assert_eq!(err.code, 5);
        assert_eq!(err.message, proto::CLI_DISABLED_MESSAGE);
    }

    #[test]
    fn auth_failure_maps_to_exit_6() {
        let err =
            reply_to_result(Reply::err("1", ErrorCode::Auth, "invalid or missing CLI token"))
                .unwrap_err();
        assert_eq!(err.code, 6);
    }

    #[test]
    fn not_found_and_ambiguous_map_to_exit_1() {
        for code in [ErrorCode::NotFound, ErrorCode::Ambiguous, ErrorCode::Internal] {
            let err = reply_to_result(Reply::err("1", code, "x")).unwrap_err();
            assert_eq!(err.code, 1);
        }
    }

    #[test]
    #[cfg(debug_assertions)]
    fn debug_build_fails_fast_without_launching() {
        // A debug CLI must NEVER shell out to `open -ga Termic` (that
        // launches the RELEASE app, a different data dir): a missing
        // socket returns APP_NOT_RUNNING immediately, not after a
        // 15s launch+poll. cargo test runs in debug, so this branch is
        // the one compiled here.
        let paths = SocketPaths {
            socket: PathBuf::from("/nonexistent/termic_dev/termic.sock"),
            token_file: PathBuf::from("/nonexistent/termic_dev/cli-token"),
            custom: false,
        };
        let start = std::time::Instant::now();
        let err = match connect_or_launch(&paths, false) {
            Err(e) => e,
            Ok(_) => panic!("expected APP_NOT_RUNNING, not a connection"),
        };
        assert_eq!(err.code, exit_code::APP_NOT_RUNNING);
        assert!(err.message.contains("TERMIC_SOCKET"));
        assert!(start.elapsed() < Duration::from_secs(2), "debug must not launch+poll");
    }

    #[test]
    fn ok_reply_yields_data() {
        let data = reply_to_result(Reply::ok(
            "1",
            ReplyData::Open(proto::OpenData { task: None, raised: true }),
        ))
        .unwrap();
        assert!(matches!(data, ReplyData::Open(_)));
    }
}
