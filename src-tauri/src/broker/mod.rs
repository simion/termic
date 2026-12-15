//! Credential broker (docs/sandbox.md "Credential broker"). Swaps a per-spawn
//! placeholder for the real secret on the way to a bound host, so a caged
//! agent can USE a credential without ever holding it.
//!
//! Which tools reach it, how, and where each may have its placeholder
//! swapped is per recipe, in `recipe.rs`. Four deliveries, one request
//! path (`serve`):
//!   - gh's `http_unix_socket`: plaintext HTTP on a per-spawn socket, the
//!     broker dials TLS upstream (`socket.rs`).
//!   - git through the task's CONNECT proxy: a CONNECT to a bound host that
//!     carries this spawn's git proxy credentials is terminated with a leaf
//!     from a per-spawn CA git trusts for that URL only (`mitm.rs`, proxy.rs).
//!   - a base-URL env var (`OPENAI_BASE_URL`) at a per-spawn loopback
//!     endpoint, plaintext in, TLS upstream (`baseurl.rs`).
//!   - `HTTPS_PROXY` carrying a second set of proxy credentials, MITM'd like
//!     git, for curl / Python / Node that read the CA env vars.
//!
//! The real value is read from the Keychain (`keychain.rs`) only on the way
//! to a bound host, and only into the one header each recipe allows. It is
//! never logged, stored in an event, or returned by a command.

use crate::secrets::{ApiKeyCfg, Recipe, Role, SecretDef, TaskAllow};
use anyhow::{bail, Result};
use regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(unix)]
pub(crate) mod accept;
#[cfg(unix)]
mod baseurl;
mod http;
mod keychain;
mod mitm;
mod recipe;
mod rules;
#[cfg(unix)]
pub(crate) mod socket;

use http::HttpError;
use keychain::Secret;
use mitm::Connector;
pub(crate) use recipe::Delivery;
pub(crate) use rules::{test_request, TestResult};
use recipe::{Inject, Route, SlotShape};
use rules::{Op, Verdict};

const PROXY_USER: &str = "termic";

/// Idle limits on a client connection (every delivery), so a stuck or
/// non-reading peer cannot pin a broker thread. The read side only waits
/// while the client is sending its request (one per connection; a slow
/// upstream blocks the broker's upstream write, not this read), so it is
/// short: a peer that connects and stalls frees its slot quickly.
pub(crate) const CLIENT_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
pub(crate) const CLIENT_WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Everything one agent spawn needs to use its role. Dropping it stops the
/// gh socket listener, unlinks the socket and forgets the placeholders.
pub struct BrokerHandle {
    pub task_id: String,
    /// Env the caged agent gets (`GH_TOKEN`, `GH_CONFIG_DIR`,
    /// `GIT_CONFIG_COUNT/KEY/VALUE`, ...). Placeholders only.
    pub env: Vec<(String, String)>,
    /// Env vars that must NOT reach the agent (real tokens inherited from
    /// Termic's own environment).
    pub strip_env: Vec<String>,
    /// Read+write paths the cage must allow: gh's config dir only.
    pub rw_paths: Vec<String>,
    /// Read-only paths: the spawn dir (CA pem, bundle). Not writable, so the
    /// agent cannot unlink the gh socket or swap the CA its tools trust.
    pub ro_paths: Vec<String>,
    /// The gh unix socket the cage must be allowed to connect to.
    pub socket_path: Option<PathBuf>,
    /// The loopback port of the base-URL endpoint the cage must reach.
    pub base_url_port: Option<u16>,
    spawn: Arc<Spawn>,
    #[cfg(unix)]
    listener: Option<socket::Listener>,
    #[cfg(unix)]
    base_url: Option<baseurl::Listener>,
    dir: PathBuf,
}

impl BrokerHandle {
    /// What the task's proxy needs to MITM this spawn's git traffic.
    pub(crate) fn mitm_ctx(&self) -> Arc<Spawn> { self.spawn.clone() }
}

impl Drop for BrokerHandle {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            drop(self.listener.take());
            drop(self.base_url.take());
        }
        let _ = std::fs::remove_dir_all(&self.dir);
        live_add(&self.task_id, &self.spawn, false);
    }
}

/// What a spawn's broker is set up with.
pub struct StartArgs<'a> {
    pub task_id: &'a str,
    pub role: &'a Role,
    /// All secrets in settings; the broker picks the role's.
    pub secrets: &'a [SecretDef],
    pub task_allows: &'a [TaskAllow],
    /// The task's network allow-list regexes (Enforce). Non-bound hosts on
    /// the gh socket are only forwarded when they match. Empty + `allow_all`
    /// for EnforceFs.
    pub host_patterns: Vec<String>,
    pub allow_all_hosts: bool,
    /// The task's MITM-capable proxy port, when one runs.
    pub proxy_port: Option<u16>,
    /// Per-spawn scratch dir (gh config, CA pem).
    pub dir: PathBuf,
}

pub fn start(args: StartArgs<'_>, profile: crate::profiles::ProfileId) -> Result<BrokerHandle> {
    start_with(args, Deps::system(profile))
}

/// Whether a role needs a MITM delivery (and so, in EnforceFs, a proxy).
pub(crate) fn role_wants_mitm(role: &Role, secrets: &[SecretDef]) -> bool {
    role_secrets(role, secrets).any(|s| active_routes(&SlotShape::of(s)).any(|r| r.delivery.is_mitm()))
}

/// The recipe routes a slot turns on.
fn active_routes(s: &SlotShape) -> impl Iterator<Item = &'static Route> + '_ {
    recipe::spec(s.recipe).routes.iter().filter(move |r| r.active(s))
}

/// The role's secrets that can be delivered at all.
fn role_secrets<'a>(role: &'a Role, secrets: &'a [SecretDef]) -> impl Iterator<Item = &'a SecretDef> {
    role.secrets.iter().filter_map(|id| secrets.iter().find(|s| &s.id == id))
        .filter(|s| !s.hosts.is_empty() && s.recipe != Recipe::Unknown)
}

fn covers(s: &SecretDef, host: &str) -> bool {
    s.hosts.iter().any(|h| h.eq_ignore_ascii_case(host))
}

/// Where every spawn dir lives, `/private/tmp/termic-<uid>`: the
/// canonical form, because Seatbelt matches resolved paths. Every caged
/// profile denies it and re-opens only its own spawn's dir.
#[cfg(unix)]
pub fn spawn_base_dir() -> Option<PathBuf> {
    // SAFETY: getuid cannot fail.
    let uid = unsafe { libc::getuid() };
    let root = if cfg!(target_os = "macos") { "/private/tmp" } else { "/tmp" };
    // tests get their own base: an agent running them from a Termic task is
    // caged, and every cage denies the real one. It also keeps test spawns
    // out of a running dev app's dir.
    let name = if cfg!(test) { "termic-test" } else { "termic" };
    Some(PathBuf::from(format!("{root}/{name}-{uid}")))
}

#[cfg(not(unix))]
pub fn spawn_base_dir() -> Option<PathBuf> { None }

/// A fresh per-spawn dir, `<spawn_base_dir>/<12 hex>` (mode 0700). Short
/// on purpose: the gh socket lives in it and macOS caps a socket path at
/// 104 bytes.
#[cfg(unix)]
pub fn new_spawn_dir() -> Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    // SAFETY: getuid cannot fail.
    let uid = unsafe { libc::getuid() };
    let Some(base) = spawn_base_dir() else { bail!("no spawn dir on this OS") };
    if let Err(e) = std::fs::DirBuilder::new().mode(0o700).create(&base) {
        if e.kind() != std::io::ErrorKind::AlreadyExists { return Err(e.into()); }
    }
    // /tmp is shared: refuse a dir someone else made or a symlink.
    let m = std::fs::symlink_metadata(&base)?;
    if !m.is_dir() || m.uid() != uid { bail!("{} is not a directory owned by this user", base.display()); }
    std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700))?;
    let dir = base.join(&random_hex()[..12]);
    std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    Ok(dir)
}

#[cfg(not(unix))]
pub fn new_spawn_dir() -> Result<PathBuf> {
    bail!("the credential broker needs macOS")
}

/// The broker key of a user shell running a role: its own identity, so it
/// never passes an agent's peer check and its events never count on the
/// agent's chip. Agents are keyed by their bare task id, which never has
/// this prefix.
pub fn shell_key(task_id: &str, tab_id: &str) -> String {
    format!("{SHELL_KEY_PREFIX}{task_id}:{tab_id}")
}

/// (task id, tab id) of a shell key; None for an agent's key.
pub fn parse_shell_key(key: &str) -> Option<(&str, &str)> {
    key.strip_prefix(SHELL_KEY_PREFIX)?.split_once(':')
}

const SHELL_KEY_PREFIX: &str = "shell:";

fn random_hex() -> String { uuid::Uuid::new_v4().simple().to_string() }

/// `termic_ph_` + 32 hex chars, minted per spawn.
fn placeholder() -> String { format!("termic_ph_{}", random_hex()) }

// ─── spawn state ─────────────────────────────────────────────────────

/// One delivery shape this spawn was started with, and the placeholder that
/// stands for it. Which secret is behind it is decided per request
/// (`Live::secret_for`).
struct Slot {
    shape: SlotShape,
    placeholder: String,
}

/// Seams for tests: dialing upstream, the peer check, the Keychain, and the
/// live rule lookup.
#[derive(Clone)]
pub(crate) struct Deps {
    pub(crate) connector: Connector,
    pub(crate) peer_ok: PeerCheck,
    /// (task, peer address, our listener's address) -> the task's process
    /// on the other end of a loopback TCP connection. None where there is no way to look it
    /// up (off macOS), which leaves the TCP deliveries on their markers.
    pub(crate) tcp_peer: Option<TcpPeer>,
    pub(crate) read_secret: SecretReader,
    pub(crate) live: LiveRules,
}

type PeerCheck = Arc<dyn Fn(&str, u32) -> bool + Send + Sync>;
type TcpPeer = Arc<dyn Fn(&str, std::net::SocketAddr, std::net::SocketAddr) -> Option<u32> + Send + Sync>;
type SecretReader = Arc<dyn Fn(&SecretDef) -> Result<Arc<Secret>, SecretStatus> + Send + Sync>;
/// (broker key, spawn-time role id) -> what judges the next request.
type LiveRules = Arc<dyn Fn(&str, &str) -> Option<Live> + Send + Sync>;

/// What a request is judged under, read when it arrives: the role the task
/// has now, its allows, and every secret in settings.
#[derive(Clone, Debug)]
pub(crate) struct Live {
    pub(crate) role: Role,
    pub(crate) allows: Vec<TaskAllow>,
    pub(crate) secrets: Vec<SecretDef>,
}

/// The role a spawn follows when its task has none that applies.
fn no_secrets() -> Role {
    Role { name: "No secrets".into(), ..Default::default() }
}

impl Live {
    /// The live role's secret behind `slot` for `host`: one that fits the
    /// slot and covers the host (per-role validation allows at most one per
    /// host). The slot itself covers `host`, or the caller would not ask.
    fn secret_for(&self, slot: &SlotShape, host: &str) -> Option<&SecretDef> {
        role_secrets(&self.role, &self.secrets).find(|s| slot.fits(s) && covers(s, host))
    }
}

impl Deps {
    fn system(profile: crate::profiles::ProfileId) -> Self {
        Deps {
            connector: mitm::system_connector(),
            peer_ok: Arc::new(crate::sandbox::pid_in_task),
            #[cfg(target_os = "macos")]
            tcp_peer: Some(Arc::new(crate::sandbox::tcp_peer_in_task)),
            #[cfg(not(target_os = "macos"))]
            tcp_peer: None,
            read_secret: Arc::new(keychain::read),
            live: Arc::new(move |task, role| live_rules(&profile, task, role)),
        }
    }
}

/// The role, allows and secrets as they are NOW, so a role switch or an
/// edit applies to the next request without a restart.
// ponytail: the task's own file plus a settings parse per brokered request,
// the same two reads the rules always took; the role now comes from that
// task read. gh and git make a handful per command; cache with a short TTL
// if that ever shows up in a profile.
/// Never None: `None` from the seam only means "no live source", which
/// tests use.
fn live_rules(profile: &crate::profiles::ProfileId, key: &str, spawn_role: &str) -> Option<Live> {
    let task = if parse_shell_key(key).is_some() { None } else { crate::load_task_in(profile, key) };
    let s = crate::load_settings_in(profile);
    Some(live_view(key, spawn_role, task.as_ref(), &s.roles, s.secrets))
}

/// An agent follows its task's role as saved now (D2 in the plan: every
/// agent of the task, from its next request). A shell keeps the role it was
/// started with, since it has no task role to follow. A task that is gone,
/// a role that is gone or no longer applies (the Keychain block was taken
/// away), and settings that fail to parse (they load as defaults) all read
/// as No secrets: fail closed, never back to what the spawn started with.
fn live_view(key: &str, spawn_role: &str, task: Option<&crate::Task>, roles: &[Role], secrets: Vec<SecretDef>) -> Live {
    let (role, allows) = if parse_shell_key(key).is_some() {
        (roles.iter().find(|r| r.id == spawn_role), Vec::new())
    } else {
        match task {
            Some(t) => (crate::secrets::resolve_role(t.role.as_deref(), t.keychain_blocked(), roles), t.secret_allows.clone()),
            None => (None, Vec::new()),
        }
    };
    Live { role: role.cloned().unwrap_or_else(no_secrets), allows, secrets }
}

/// One agent spawn's broker state, shared by the socket listener and the
/// task's proxy.
pub(crate) struct Spawn {
    pub(crate) task_id: String,
    /// The spawn-time role, allows and role secrets. The role id is what a
    /// shell's live lookup follows; the whole stands in for the live view
    /// only when the seam has no source (tests). Nothing the agent's
    /// process holds is built from these secrets, only from `slots`.
    started: Live,
    slots: Vec<Slot>,
    hosts: Vec<Regex>,
    allow_all: bool,
    /// `Proxy-Authorization` git sends on CONNECT; only a CONNECT carrying
    /// it is ever MITM'd, so other tools through the same proxy never see
    /// Termic's CA.
    proxy_auth: String,
    /// The same for `HTTPS_PROXY` (env-proxy delivery). Separate from git's
    /// so a CONNECT is MITM'd only for the delivery that asked: a Go tool
    /// on `HTTPS_PROXY` would fail TLS against a host only git's route binds.
    env_proxy_auth: String,
    /// First path segment of the base-URL endpoint, checked on top of the
    /// TCP peer check (`admit_tcp`).
    base_marker: String,
    ca: Option<mitm::Ca>,
    pub(crate) deps: Deps,
}

impl Spawn {
    fn slot_for(&self, host: &str) -> Option<&Slot> {
        self.slots.iter().find(|s| s.shape.covers(host))
    }

    /// The slot that turns a delivery on, and its route.
    fn route(&self, d: Delivery) -> Option<(&Slot, &'static Route)> {
        self.slots.iter().find_map(|s| active_routes(&s.shape).find(|r| r.delivery == d).map(|r| (s, r)))
    }

    /// The slot for `host` when it reaches the broker over `d`.
    fn slot_via(&self, host: &str, d: Delivery) -> Option<&Slot> {
        self.slot_for(host).filter(|s| active_routes(&s.shape).any(|r| r.delivery == d))
    }

    /// What judges a request arriving now.
    fn live(&self) -> Live {
        (self.deps.live)(&self.task_id, &self.started.role.id).unwrap_or_else(|| self.started.clone())
    }

    /// Whether every host of `s` has a slot here that `s` fits, i.e. the
    /// secret would be used from the next request with no restart.
    fn serves(&self, s: &SecretDef) -> bool {
        s.hosts.iter().all(|h| self.serves_on(s, h))
    }

    /// Whether some host of `s` has such a slot: the secret is used there
    /// from the next request, the rest of its hosts wait for a restart.
    fn serves_some(&self, s: &SecretDef) -> bool {
        s.hosts.iter().any(|h| self.serves_on(s, h))
    }

    fn serves_on(&self, s: &SecretDef, host: &str) -> bool {
        self.slots.iter().any(|sl| sl.shape.covers(host) && sl.shape.fits(s))
    }

    fn host_allowed(&self, host: &str) -> bool {
        self.allow_all || self.hosts.iter().any(|r| r.is_match(host))
    }

    /// The first spot an own placeholder appears where its slot does not
    /// cover `host`.
    fn stray<'a>(&self, host: &str, target: &str, headers: impl Iterator<Item = (&'a str, &'a [u8])> + Clone) -> Option<String> {
        self.slots.iter().filter(|s| !s.shape.covers(host))
            .find_map(|s| carries(&s.placeholder, target, headers.clone()))
    }

    /// Which MITM delivery a CONNECT is, if any: this spawn's git or
    /// env-proxy credentials, for a host bound over that delivery.
    pub(crate) fn mitm_delivery(&self, host: &str, port: u16, proxy_auth: Option<&str>) -> Option<Delivery> {
        if port != 443 || self.ca.is_none() { return None; }
        let a = proxy_auth?.trim();
        [(Delivery::GitProxy, &self.proxy_auth), (Delivery::EnvProxy, &self.env_proxy_auth)]
            .into_iter()
            .find(|(d, want)| ct_eq(a, want) && self.slot_via(host, *d).is_some())
            .map(|(d, _)| d)
    }

    /// Terminate TLS on an accepted CONNECT and serve the request inside.
    /// The caller has already answered `200 Connection Established`.
    pub(crate) fn serve_mitm(&self, tcp: std::net::TcpStream, host: &str, d: Delivery) -> Result<()> {
        let Some(ca) = &self.ca else { bail!("no CA for this spawn") };
        let _ = tcp.set_read_timeout(Some(CLIENT_READ_TIMEOUT));
        let _ = tcp.set_write_timeout(Some(CLIENT_WRITE_TIMEOUT));
        let tls = mitm::accept(ca, host, tcp)?;
        let mut r = BufReader::new(tls);
        serve(self, &mut r, Via::Mitm(host, d));
        let tls = r.get_mut();
        tls.conn.send_close_notify();
        let _ = tls.flush();
        Ok(())
    }

    /// The peer check for the TCP deliveries (base URL, git's proxy, the env
    /// proxy), the counterpart of the gh socket's `LOCAL_PEERPID`: the
    /// connection's client end must belong to a process of this task. A
    /// refusal is answered 403 and recorded `wrong_peer`, like the socket's.
    pub(crate) fn admit_tcp(&self, conn: &std::net::TcpStream) -> bool {
        let Some(lookup) = &self.deps.tcp_peer else { return true };
        let addrs = conn.peer_addr().and_then(|p| Ok((p, conn.local_addr()?))).ok();
        let pid = addrs.and_then(|(peer, local)| lookup(&self.task_id, peer, local));
        if pid.is_some_and(|p| (self.deps.peer_ok)(&self.task_id, p)) { return true; }
        let who = match (pid, addrs) {
            (Some(p), _) => crate::sandbox::describe_pid(p),
            (None, Some((peer, _))) => format!("the client on {peer} (outside this task's process tree)"),
            (None, None) => "a peer that already closed".into(),
        };
        let _ = conn.set_write_timeout(Some(std::time::Duration::from_millis(200)));
        let mut w = conn;
        refuse_wrong_peer(&self.task_id, &who, &mut w, "Refused by Termic: this endpoint belongs to another task's agent.\n");
        drain_refused(conn, || conn.shutdown(std::net::Shutdown::Write), |d| conn.set_read_timeout(Some(d)));
        false
    }

    /// A plain-HTTP proxy request carrying one of this spawn's placeholders
    /// is refused and recorded: the broker only ever substitutes over TLS
    /// it dialed itself. Returns true when it refused.
    pub(crate) fn refuse_plain_http(&self, host: &str, target: &str, header_block: &str, w: &mut dyn Write) -> bool {
        let lines: Vec<(&str, &[u8])> = header_block.split("\r\n")
            .filter_map(|l| l.split_once(':'))
            .map(|(k, v)| (k.trim(), v.trim().as_bytes()))
            .collect();
        // nothing is bound over plain HTTP, so check against no host.
        let hit = self.slots.iter().any(|s| carries(&s.placeholder, target, lines.iter().copied()).is_some());
        if !hit { return false; }
        record_suspicious(&self.task_id, "placeholder_unbound_host", host, "plain http request");
        let _ = http::respond(w, 403, "Forbidden", &[("X-Termic-Secrets", "placeholder-unbound-host")],
            &format!("Refused by Termic: a Termic secret placeholder was sent to {host} over plain HTTP.\n"));
        true
    }
}

/// A peer that failed a delivery's pid check: recorded, then a short 403
/// into what is still an empty socket buffer. The caller sets a write
/// timeout so a peer that never reads cannot stall its accept thread.
fn refuse_wrong_peer(task_id: &str, who: &str, w: &mut dyn Write, body: &str) {
    record_suspicious(task_id, "wrong_peer", "", &format!("{who} is not this task's agent"));
    let _ = http::respond(w, 403, "Forbidden", &[("X-Termic-Secrets", "wrong-peer")], body);
}

/// after a refusal: half-close, then drain what the peer already sent.
/// Closing with its request still unread makes Linux reset the connection,
/// and the peer's read fails with ECONNRESET instead of reaching the 403.
/// Bounded in time and bytes, since this runs on the accept thread: each
/// read's timeout is what is left of a 50ms budget, so a peer that dribbles
/// bytes cannot hold the thread past it.
fn drain_refused(
    mut r: impl Read,
    shutdown_write: impl FnOnce() -> std::io::Result<()>,
    set_read_timeout: impl Fn(std::time::Duration) -> std::io::Result<()>,
) {
    let _ = shutdown_write();
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);
    let mut buf = [0u8; 4096];
    let mut left = 64 * 1024usize;
    while left > 0 {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        // a zero timeout means "block forever" to set_read_timeout.
        if remaining.is_zero() || set_read_timeout(remaining).is_err() { break; }
        match r.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => left = left.saturating_sub(n),
        }
    }
}

/// Where `placeholder` appears in a request, if anywhere: the target, or any
/// header. Basic credentials are decoded first, so base64 cannot hide one.
fn carries<'a>(placeholder: &str, target: &str, headers: impl Iterator<Item = (&'a str, &'a [u8])>) -> Option<String> {
    if target.contains(placeholder) { return Some("request target".into()); }
    for (k, v) in headers {
        if header_texts(k, v).iter().any(|t| t.contains(placeholder)) { return Some(format!("{k} header")); }
    }
    None
}

/// Equal without an early exit, for credentials compared on every request.
fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A header value as text, plus its decoded Basic credentials.
fn header_texts(name: &str, v: &[u8]) -> Vec<String> {
    let s = String::from_utf8_lossy(v).into_owned();
    let mut out = Vec::new();
    if name.eq_ignore_ascii_case("authorization") || name.eq_ignore_ascii_case("proxy-authorization") {
        if let Some(d) = decode_basic(&s) { out.push(d); }
    }
    out.push(s);
    out
}

fn decode_basic(v: &str) -> Option<String> {
    use base64::Engine;
    let (scheme, rest) = v.trim().split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("basic") { return None; }
    let d = base64::engine::general_purpose::STANDARD.decode(rest.trim()).ok()?;
    String::from_utf8(d).ok()
}

/// Where the placeholder sits in the request, i.e. the one spot its
/// delivery allows it to be swapped (`recipe::Inject`). `Value` is an API
/// key header, with the prefix as the client wrote it.
#[derive(Debug, PartialEq, Eq)]
enum AuthForm { Scheme(String), Basic(String), Value(Option<String>) }

/// The header an inject spot lives in.
fn spot_header(inject: Inject, api: &ApiKeyCfg) -> &str {
    match inject {
        Inject::Scheme(_) | Inject::BasicPassword => "authorization",
        Inject::ApiKeyHeader => &api.header,
    }
}

/// `value` is the spot header's value (`spot_header`), present once.
fn auth_form(value: Option<&str>, placeholder: &str, inject: Inject, api: &ApiKeyCfg) -> Option<AuthForm> {
    let v = value?;
    match inject {
        Inject::ApiKeyHeader => {
            let v = v.trim();
            if api.scheme.is_empty() { return (v == placeholder).then_some(AuthForm::Value(None)); }
            let (scheme, rest) = v.split_once(' ')?;
            (scheme.eq_ignore_ascii_case(&api.scheme) && rest.trim() == placeholder)
                .then(|| AuthForm::Value(Some(scheme.to_string())))
        }
        Inject::Scheme(schemes) => {
            let (scheme, rest) = v.split_once(' ')?;
            (schemes.iter().any(|s| scheme.eq_ignore_ascii_case(s)) && rest.trim() == placeholder)
                .then(|| AuthForm::Scheme(scheme.to_string()))
        }
        Inject::BasicPassword => {
            let (user, pass) = decode_basic(v)?.split_once(':').map(|(u, p)| (u.to_string(), p.to_string()))?;
            (pass == placeholder).then_some(AuthForm::Basic(user))
        }
    }
}

fn render_auth(form: &AuthForm, real: &Secret) -> String {
    use base64::Engine;
    match form {
        AuthForm::Scheme(s) => format!("{s} {}", real.expose()),
        AuthForm::Basic(user) => format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("{user}:{}", real.expose()))),
        AuthForm::Value(None) => real.expose().to_string(),
        AuthForm::Value(Some(s)) => format!("{s} {}", real.expose()),
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Via<'a> { Socket, Mitm(&'a str, Delivery), BaseUrl }

impl Via<'_> {
    fn delivery(&self) -> Delivery {
        match self { Via::Socket => Delivery::GhSocket, Via::Mitm(_, d) => *d, Via::BaseUrl => Delivery::BaseUrl }
    }
}

/// Why a base-URL request was refused before it reached a host.
enum BaseUrlRefusal { Marker, NotBound(String) }

impl Spawn {
    /// `/<marker>/<host>/rest` -> host, with the target cut to `/rest` and
    /// `Host` set to the host. The host must be bound over the base-URL
    /// delivery, so the endpoint is never a general forwarder.
    fn base_url_target(&self, head: &mut http::Head) -> Result<String, BaseUrlRefusal> {
        let t = head.target.strip_prefix('/').unwrap_or("");
        let (marker, rest) = t.split_once('/').unwrap_or((t, ""));
        if !ct_eq(marker, &self.base_marker) { return Err(BaseUrlRefusal::Marker); }
        let cut = rest.find(['/', '?']).unwrap_or(rest.len());
        let host = rest[..cut].to_ascii_lowercase();
        let ok = !host.is_empty() && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
        if !ok || self.slot_via(&host, Delivery::BaseUrl).is_none() { return Err(BaseUrlRefusal::NotBound(host)); }
        let path = &rest[cut..];
        head.target = match path.chars().next() { None => "/".into(), Some('?') => format!("/{path}"), _ => path.to_string() };
        for (k, v) in head.headers.iter_mut() {
            if k.eq_ignore_ascii_case("host") { *v = host.clone().into_bytes(); }
        }
        Ok(host)
    }
}

/// `Host` as (lowercase host, port). Only plain DNS names and IPv4: the
/// broker never needs anything else, and a strict shape keeps odd hosts
/// out of the bound-host check.
fn host_port(v: Option<&str>) -> Option<(String, u16)> {
    let v = v?;
    let (h, p) = match v.rsplit_once(':') {
        Some((h, p)) => (h, p.parse().ok()?),
        None => (v, 443),
    };
    let ok = !h.is_empty() && h.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
    ok.then(|| (h.to_ascii_lowercase(), p))
}

/// One request, start to finish. Never logs a header value.
pub(crate) fn serve<S: Read + Write>(sp: &Spawn, r: &mut BufReader<S>, via: Via) {
    let refuse = |r: &mut BufReader<S>, code: u16, reason: &str, kind: &str, body: String| {
        let _ = http::respond(r.get_mut(), code, reason, &[("X-Termic-Secrets", kind)], &body);
    };
    let mut head = match http::read_head(r) {
        Ok(h) => h,
        Err(HttpError::Reject(c, why)) => return refuse(r, c, why, "bad-request", format!("{why}\n")),
        Err(HttpError::Io(_)) => return,
    };
    let (host, port) = if let Via::BaseUrl = via {
        match sp.base_url_target(&mut head) {
            Ok(h) => (h, 443),
            Err(BaseUrlRefusal::Marker) => {
                record_suspicious(&sp.task_id, "wrong_peer", "", "base-URL request without this agent's endpoint path");
                return refuse(r, 403, "Forbidden", "wrong-peer", "Refused by Termic: this endpoint belongs to another task's agent.\n".into());
            }
            Err(BaseUrlRefusal::NotBound(h)) => return refuse(r, 403, "Forbidden", "not-bound",
                format!("Refused by Termic: no secret of this task is bound to {h} over its base URL.\n")),
        }
    } else {
        let Some(hp) = host_port(head.one("host")) else {
            return refuse(r, 400, "Bad Request", "bad-request", "Bad Host header\n".into());
        };
        hp
    };
    if let Via::Mitm(tunnel, _) = via {
        // the tunnel is always :443 (`mitm_delivery`); a Host naming another
        // port must not move the real token there.
        if !host.eq_ignore_ascii_case(tunnel) || port != 443 {
            return refuse(r, 400, "Bad Request", "bad-request", "Host does not match the CONNECT target\n".into());
        }
    }
    if is_paused(&sp.task_id) {
        return refuse(r, 403, "Forbidden", "paused",
            "Refused by Termic: secrets are paused for this task. Resume them from the task's Secrets popover.\n".into());
    }
    let headers = head.headers.iter().map(|(k, v)| (k.as_str(), v.as_slice()));
    if let Some(spot) = sp.stray(&host, &head.target, headers) {
        record_suspicious(&sp.task_id, "placeholder_unbound_host", &host, &spot);
        return refuse(r, 403, "Forbidden", "placeholder-unbound-host",
            format!("Refused by Termic: a Termic secret placeholder was sent to {host}, which that secret is not bound to.\n"));
    }

    let Some(slot) = sp.slot_for(&host) else { return forward_plain(sp, r, &head, &host, port) };

    // gh sent its own token instead of this spawn's placeholder: something
    // (often an rc file) set GH_TOKEN after Termic did. Recorded before the
    // rules, whatever they decide; the request itself goes on as it always
    // has (a token that is not ours is never swapped). Never the value.
    if matches!(via, Via::Socket) && head.one("authorization").is_some_and(|v| !v.contains(&slot.placeholder)) {
        record_suspicious(&sp.task_id, "foreign_token", &host, "gh sent a token that is not this spawn's placeholder");
    }
    let live = sp.live();
    let Some(secret) = live.secret_for(&slot.shape, &host) else {
        // the task's role as it is now has nothing for this slot here. A
        // request that carries the placeholder asked for a secret and is
        // refused; one that does not is an anonymous request (a public
        // clone) and goes on as it would to any other host. The base-URL
        // endpoint only exists to forward for a secret, so it always refuses.
        let headers = head.headers.iter().map(|(k, v)| (k.as_str(), v.as_slice()));
        if matches!(via, Via::BaseUrl) || carries(&slot.placeholder, &head.target, headers).is_some() {
            let name = &live.role.name;
            let why = if live.role.id.is_empty() {
                "the task has No secrets now".to_string()
            } else if role_secrets(&live.role, &live.secrets).any(|s| covers(s, &host)) {
                format!("role \"{name}\" has a secret for {host} that applies when the agent restarts")
            } else {
                format!("role \"{name}\" has no secret for {host}")
            };
            return refuse(r, 403, "Forbidden", "not-in-role", format!("Refused by Termic: {why}.\n"));
        }
        return forward_plain(sp, r, &head, &host, port);
    };
    let (role, allows) = (&live.role, &live.allows);
    let sid = secret.id.as_str();
    let spec = recipe::spec(slot.shape.recipe);
    let mut buffered = None;
    // TRACE / TRACK echo the request, swapped header included; CONNECT has no
    // business on an origin. A method spelled like a pseudo-verb (`QUERY`,
    // `push`) would be judged as that verb, so it is refused too.
    let m = head.method.as_str();
    if ["TRACE", "TRACK", "CONNECT"].iter().chain(rules::PSEUDO.iter()).any(|x| m.eq_ignore_ascii_case(x)) {
        return refuse(r, 405, "Method Not Allowed", "bad-request", format!("Termic refuses {m} on brokered hosts\n"));
    }
    // method overrides would have upstream run a different verb than the
    // one the rules judged.
    let overridden = head.headers.iter().any(|(k, _)| {
        ["x-http-method-override", "x-http-method", "x-method-override"].iter().any(|h| k.eq_ignore_ascii_case(h))
    }) || head.query().split('&').any(|kv| kv.starts_with("_method="));
    if overridden {
        return refuse(r, 400, "Bad Request", "bad-request", "Termic refuses HTTP method overrides on brokered hosts\n".into());
    }
    let path = rules::rule_path(head.path());
    let git = spec.classify.git.then(|| rules::classify_git(path, head.query())).flatten();
    let graphql = spec.classify.graphql && rules::is_graphql(path);
    let op = if let Some(g) = git {
        g
    } else if graphql && !head.method.eq_ignore_ascii_case("POST") {
        // only POST bodies are classified; anything else is an unknown op.
        rules::Op::Graphql { mutations: vec!["<non-post graphql>".into()] }
    } else if graphql && has_rules(role, allows, sid, &host) {
        match buffer_body(r, &head.body) {
            Ok((raw, data)) => { buffered = Some(raw); rules::classify_graphql(&data) }
            Err(HttpError::Reject(c, why)) => return refuse(r, c, why, "bad-request",
                format!("{why}: Termic reads GraphQL bodies up to 1 MiB to apply the task's role\n")),
            Err(HttpError::Io(_)) => return,
        }
    } else {
        Op::Http
    };
    if let Verdict::Deny { rule, verb, target } = rules::evaluate(sid, &host, &head.method, path, &op, role, allows) {
        record_blocked(&sp.task_id, &role.id, sid, &host, &verb, &target, &rule);
        return refuse(r, 403, "Forbidden", "blocked-by-role",
            format!("blocked by Termic role \"{}\" ({verb} {target})\n", role.name));
    }

    let inject = spec.route(via.delivery()).map(|r| r.inject);
    let spot = inject.map(|i| spot_header(i, &secret.api));
    // the spot header exactly once, or nothing is swapped.
    let value = spot.filter(|h| head.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(h)).count() == 1)
        .and_then(|h| head.one(h));
    let auth = match inject.and_then(|i| auth_form(value, &slot.placeholder, i, &secret.api)) {
        Some(form) => match (sp.deps.read_secret)(secret) {
            Ok(real) => Some((spot.unwrap_or("authorization"), render_auth(&form, &real))),
            Err(st) => {
                let what = match &st {
                    SecretStatus::Locked => "the Keychain is locked".to_string(),
                    SecretStatus::Missing => "the Keychain item is missing".to_string(),
                    SecretStatus::Denied => "Keychain access was denied".to_string(),
                    SecretStatus::Error(e) => e.clone(),
                    SecretStatus::Readable => "unknown".to_string(),
                };
                crate::dlog(&format!("[broker/{}] secret {} unreadable: {what}", sp.task_id, secret.name));
                return refuse(r, 503, "Service Unavailable", "keychain-unreadable",
                    format!("Termic could not read secret \"{}\": {what}.\n", secret.name));
            }
        },
        None => None,
    };
    let verb = match &op { Op::Git { push: true, .. } => "push".to_string(), Op::Git { .. } => "fetch".to_string(), _ => head.method.clone() };
    let used = auth.is_some();
    forward(sp, r, &head, &host, port, auth.as_ref().map(|(h, v)| (*h, v.as_str())), buffered);
    if used { record_used(&sp.task_id, &role.id, sid, &host, &verb); }
}

/// A request no secret stands behind: a plain forward under the task's
/// allow-list, a 401 recorded as "no secret".
fn forward_plain<S: Read + Write>(sp: &Spawn, r: &mut BufReader<S>, head: &http::Head, host: &str, port: u16) {
    if !sp.host_allowed(host) {
        crate::proxy::incr_network_deny(&sp.task_id, host);
        let _ = http::respond(r.get_mut(), 403, "Blocked by Termic sandbox", &[("X-Termic-Sandbox", "blocked-by-allowlist")],
            &format!("Blocked by Termic sandbox.\n\nHost: {host}\nThis task's allowed-hosts list does NOT permit traffic to this host.\n"));
        return;
    }
    if forward(sp, r, head, host, port, None, None) == Some(401) {
        record_no_secret(&sp.task_id, host);
    }
}

fn has_rules(role: &Role, allows: &[TaskAllow], secret: &str, host: &str) -> bool {
    role.rule_sets.iter().any(|s| s.secret == secret && s.host.eq_ignore_ascii_case(host))
        || allows.iter().any(|a| a.secret == secret && a.host.eq_ignore_ascii_case(host))
}

/// Read a body to classify it, keeping the raw framing to send on.
fn buffer_body<R: std::io::BufRead>(r: &mut R, body: &http::Body) -> Result<(Vec<u8>, Vec<u8>), HttpError> {
    let too_big = HttpError::Reject(413, "Payload Too Large");
    if let http::Body::Length(n) = body {
        if *n as usize > rules::MAX_GRAPHQL_BODY { return Err(too_big); }
    }
    let (mut raw, mut data) = (Vec::new(), Vec::new());
    let cap = rules::MAX_GRAPHQL_BODY;
    http::walk_body(r, body,
        &mut |b| { if raw.len() + b.len() > cap + 64 * 1024 { return Err(HttpError::Reject(413, "Payload Too Large")); } raw.extend_from_slice(b); Ok(()) },
        &mut |b| { if data.len() + b.len() > cap { return Err(HttpError::Reject(413, "Payload Too Large")); } data.extend_from_slice(b); Ok(()) })?;
    Ok((raw, data))
}

/// Dial upstream, send the head (+ body), stream the response back.
/// Returns the upstream status.
/// `auth` is (header, value) replacing that header's value.
fn forward<S: Read + Write>(sp: &Spawn, r: &mut BufReader<S>, head: &http::Head, host: &str, port: u16, auth: Option<(&str, &str)>, buffered: Option<Vec<u8>>) -> Option<u16> {
    let mut up = match (sp.deps.connector)(host, port) {
        Ok(u) => u,
        Err(e) => {
            crate::dlog(&format!("[broker/{}] upstream {host}:{port} failed: {e}", sp.task_id));
            let _ = http::respond(r.get_mut(), 502, "Bad Gateway", &[("X-Termic-Secrets", "upstream-failed")],
                &format!("Termic could not reach {host}: {e}\n"));
            return None;
        }
    };
    let sent = (|| -> Result<(), HttpError> {
        up.write_all(&http::serialize(head, auth))?;
        match &buffered {
            Some(b) => up.write_all(b)?,
            None => http::walk_body(r, &head.body, &mut |b| up.write_all(b).map_err(HttpError::from), &mut |_| Ok(()))?,
        }
        up.flush()?;
        Ok(())
    })();
    match sent {
        Ok(()) => {}
        Err(HttpError::Reject(c, why)) => {
            let _ = http::respond(r.get_mut(), c, why, &[("X-Termic-Secrets", "bad-request")], &format!("{why}\n"));
            return None;
        }
        // upstream may have answered early (a 401 before a push body); relay it.
        Err(HttpError::Io(_)) => {}
    }
    http::relay_response(&mut up, r.get_mut())
}

// ─── env for the caged agent ─────────────────────────────────────────

struct GitEnv<'a> { host: &'a str, placeholder: &'a str, ca_pem: &'a Path, proxy_url: &'a str }

/// The agent's env: placeholders and pointers only. `git_base` is how many
/// `GIT_CONFIG_*` entries the inherited env already has; ours append.
fn render_env(gh: Option<(&str, &Path)>, git: Option<GitEnv>, git_base: usize) -> Vec<(String, String)> {
    let mut env = Vec::new();
    if let Some((ph, dir)) = gh {
        env.push(("GH_TOKEN".into(), ph.to_string()));
        env.push(("GH_CONFIG_DIR".into(), dir.to_string_lossy().into_owned()));
        env.push(("GH_NO_UPDATE_NOTIFIER".into(), "1".into()));
    }
    if let Some(g) = git {
        let url = format!("https://{}/", g.host);
        let kv = [
            // reset every inherited helper, so the osxkeychain one (which the
            // cage cannot reach anyway) is never asked.
            ("credential.helper".to_string(), String::new()),
            (format!("credential.https://{}.helper", g.host),
                format!("!f() {{ test \"$1\" = get && printf 'username=x-access-token\\npassword=%s\\n' {}; }}; f", g.placeholder)),
            (format!("http.{url}.sslCAInfo"), g.ca_pem.to_string_lossy().into_owned()),
            (format!("http.{url}.proxy"), g.proxy_url.to_string()),
            // send the proxy credentials up front instead of waiting for a 407.
            (format!("http.{url}.proxyAuthMethod"), "basic".into()),
            // this leg only has to trust the spawn CA in sslCAInfo, and the
            // broker verifies the real upstream with the platform verifier,
            // so the host keeps Apple's trust either way. Scoped to this URL,
            // so every other host keeps the user's backend.
            (format!("http.{url}.sslBackend"), "openssl".into()),
        ];
        for (i, (k, v)) in kv.iter().enumerate() {
            env.push((format!("GIT_CONFIG_KEY_{}", git_base + i), k.clone()));
            env.push((format!("GIT_CONFIG_VALUE_{}", git_base + i), v.clone()));
        }
        env.push(("GIT_CONFIG_COUNT".into(), (git_base + kv.len()).to_string()));
    }
    env
}

/// An API key's env: the placeholder, and its base-URL var aimed at this
/// spawn's endpoint (`base` is (port, marker)) when that route is on.
fn api_key_env(shape: &SlotShape, placeholder: &str, base: Option<(u16, &str)>) -> Vec<(String, String)> {
    let mut env = vec![(shape.env.clone(), placeholder.to_string())];
    let on = recipe::spec(shape.recipe).route(Delivery::BaseUrl).is_some_and(|r| r.active(shape));
    if let (true, Some((port, marker))) = (on, base) {
        // https://api.openai.com/v1 -> http://127.0.0.1:<port>/<marker>/api.openai.com/v1
        let rest = shape.base_url.strip_prefix("https://").unwrap_or(&shape.base_url);
        env.push((shape.base_url_env.clone(), format!("http://127.0.0.1:{port}/{marker}/{rest}")));
    }
    env
}

/// `HTTPS_PROXY` with the env-proxy credentials, and the CA where curl,
/// Python and Node look for one. `SSL_CERT_FILE` and friends REPLACE the
/// trust store, so they get `bundle` (the trust they had + this spawn's CA);
/// Node's var adds, so it gets `node_ca` (any extra certs it had + the CA).
fn env_proxy_env(proxy_url: &str, bundle: &Path, node_ca: &Path) -> Vec<(String, String)> {
    let p = |k: &str, v: &str| (k.to_string(), v.to_string());
    let bundle = bundle.to_string_lossy();
    vec![
        p("HTTPS_PROXY", proxy_url), p("https_proxy", proxy_url),
        // the base-URL endpoint is loopback; never send it through the proxy.
        p("NO_PROXY", "localhost,127.0.0.1,::1"), p("no_proxy", "localhost,127.0.0.1,::1"),
        p("SSL_CERT_FILE", &bundle), p("REQUESTS_CA_BUNDLE", &bundle), p("CURL_CA_BUNDLE", &bundle),
        p("NODE_EXTRA_CA_CERTS", &node_ca.to_string_lossy()),
    ]
}

/// What `SSL_CERT_FILE` would have meant without us: macOS's roots bundle.
const SYSTEM_ROOTS: &str = "/etc/ssl/cert.pem";

/// A CA file the agent would have used, from Termic's env or the login
/// shell's (a GUI launch has no rc exports). A corporate CA lives here, and
/// overriding it with system roots alone would break every proxied host.
fn inherited_pem(vars: &[&str]) -> Option<Vec<u8>> {
    let (_, inject) = crate::shell_env::spawn_env();
    vars.iter().find_map(|k| {
        let v = std::env::var(k).ok().or_else(|| inject.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()))?;
        std::fs::read(v.trim()).ok().filter(|b| !b.is_empty())
    })
}

/// `base` followed by `pem`, with a newline between.
fn concat_pem(mut base: Vec<u8>, pem: &str) -> Vec<u8> {
    if !base.is_empty() && !base.ends_with(b"\n") { base.push(b'\n'); }
    base.extend_from_slice(pem.as_bytes());
    base
}

fn proxy_basic(marker: &str) -> String {
    use base64::Engine;
    format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("{PROXY_USER}:{marker}")))
}

pub(crate) fn start_with(args: StartArgs<'_>, deps: Deps) -> Result<BrokerHandle> {
    // the caller made the dir; a failed start must not leave it behind.
    let dir = args.dir.clone();
    start_inner(args, deps).inspect_err(|_| { let _ = std::fs::remove_dir_all(&dir); })
}

fn start_inner(args: StartArgs<'_>, deps: Deps) -> Result<BrokerHandle> {
    let slots: Vec<Slot> = role_secrets(args.role, args.secrets)
        .map(|s| Slot { shape: SlotShape::of(s), placeholder: placeholder() })
        .collect();
    if slots.is_empty() { bail!("role {} has no usable secrets", args.role.name); }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&args.dir)?;
        std::fs::set_permissions(&args.dir, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    bail!("the credential broker needs macOS");

    let mut bound: Vec<String> = slots.iter().flat_map(|s| s.shape.hosts.iter().cloned()).collect();
    bound.sort();
    bound.dedup();
    let wants = |d: Delivery| slots.iter().any(|s| active_routes(&s.shape).any(|r| r.delivery == d));
    let (wants_git, wants_env_proxy, wants_base) = (wants(Delivery::GitProxy), wants(Delivery::EnvProxy), wants(Delivery::BaseUrl));
    // one CA per spawn, shared by both MITM deliveries; each has its own
    // proxy credentials so a CONNECT is only MITM'd for the one that asked.
    let mitm_port = args.proxy_port.filter(|_| wants_git || wants_env_proxy);
    let mut strip_env: Vec<String> = Vec::new();
    for k in slots.iter().flat_map(|s| recipe::strip_env(&s.shape)) {
        if !strip_env.contains(&k) { strip_env.push(k); }
    }
    let ca = match mitm_port { Some(_) => Some(mitm::Ca::mint(&bound)?), None => None };
    let (git_marker, env_marker, base_marker) = (random_hex(), random_hex(), random_hex());
    let ca_pem = args.dir.join("ca.pem");
    let bundle = args.dir.join("ca-bundle.pem");
    let node_ca = args.dir.join("node-ca.pem");
    if let Some(ca) = &ca {
        std::fs::write(&ca_pem, &ca.pem)?;
        if wants_env_proxy {
            let base = inherited_pem(&["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"])
                .unwrap_or_else(|| std::fs::read(SYSTEM_ROOTS).unwrap_or_default());
            std::fs::write(&bundle, concat_pem(base, &ca.pem))?;
            let extra = inherited_pem(&["NODE_EXTRA_CA_CERTS"]).unwrap_or_default();
            std::fs::write(&node_ca, concat_pem(extra, &ca.pem))?;
        }
    }
    let spawn = Arc::new(Spawn {
        task_id: args.task_id.to_string(),
        started: Live {
            role: args.role.clone(),
            allows: args.task_allows.to_vec(),
            secrets: role_secrets(args.role, args.secrets).cloned().collect(),
        },
        hosts: args.host_patterns.iter().filter_map(|p| Regex::new(p).ok()).collect(),
        allow_all: args.allow_all_hosts,
        proxy_auth: proxy_basic(&git_marker),
        env_proxy_auth: proxy_basic(&env_marker),
        base_marker: base_marker.clone(),
        ca,
        deps,
        slots,
    });

    let gh = spawn.route(Delivery::GhSocket).map(|(s, _)| s);
    let gh_dir = args.dir.join("gh");
    let socket_path = gh.map(|_| args.dir.join("gh.sock"));
    #[cfg(unix)]
    let listener = match &socket_path {
        Some(p) => {
            std::fs::create_dir_all(&gh_dir)?;
            std::fs::write(gh_dir.join("config.yml"), format!("http_unix_socket: {}\n", p.display()))?;
            Some(socket::listen(spawn.clone(), p)?)
        }
        None => None,
    };
    #[cfg(unix)]
    let base_url = if wants_base { Some(baseurl::listen(spawn.clone())?) } else { None };
    #[cfg(unix)]
    let base_url_port = base_url.as_ref().map(|l| l.port);
    #[cfg(not(unix))]
    let base_url_port: Option<u16> = None;

    let proxy_url = |marker: &str| mitm_port.map(|p| format!("http://{PROXY_USER}:{marker}@127.0.0.1:{p}"));
    let git_url = proxy_url(&git_marker).filter(|_| wants_git);
    let git = spawn.route(Delivery::GitProxy).zip(git_url.as_deref())
        .and_then(|((s, r), url)| Some(GitEnv { host: r.host()?, placeholder: &s.placeholder, ca_pem: &ca_pem, proxy_url: url }));
    let git_base = std::env::var("GIT_CONFIG_COUNT").ok().and_then(|v| v.trim().parse().ok()).unwrap_or(0);
    let mut env = render_env(gh.map(|s| (s.placeholder.as_str(), gh_dir.as_path())), git, git_base);
    for s in spawn.slots.iter().filter(|s| s.shape.recipe == Recipe::ApiKey) {
        env.extend(api_key_env(&s.shape, &s.placeholder, base_url_port.map(|p| (p, base_marker.as_str()))));
    }
    if let Some(url) = proxy_url(&env_marker).filter(|_| wants_env_proxy) {
        env.extend(env_proxy_env(&url, &bundle, &node_ca));
    }

    live_add(args.task_id, &spawn, true);
    Ok(BrokerHandle {
        task_id: args.task_id.to_string(),
        env,
        strip_env,
        rw_paths: if socket_path.is_some() { vec![gh_dir.to_string_lossy().into_owned()] } else { Vec::new() },
        ro_paths: vec![args.dir.to_string_lossy().into_owned()],
        socket_path,
        base_url_port,
        spawn,
        #[cfg(unix)]
        listener,
        #[cfg(unix)]
        base_url,
        dir: args.dir,
    })
}

// ─── Keychain probe ──────────────────────────────────────────────────

/// Status of a secret's Keychain item. Never carries the value.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "status", content = "detail")]
pub enum SecretStatus {
    Readable,
    Locked,
    Missing,
    Denied,
    Error(String),
}

/// Read the item once and report whether it worked. The first read of an
/// item may show macOS's "Termic wants to access" prompt.
pub fn probe(s: &SecretDef) -> SecretStatus {
    match keychain::read_fresh(s) {
        Ok(_) => SecretStatus::Readable,
        Err(st) => st,
    }
}

/// Save a pasted value as the Termic-owned item for secret `id`, returning
/// the store it landed in. Write-only: no command reads it back.
pub fn store_owned(id: &str, name: &str, value: &str) -> Result<crate::secrets::KeychainKind, String> {
    if !crate::secrets::id_ok(id) { return Err("bad secret id".into()); }
    keychain::store(id, name, value)
}

/// Delete the Termic-owned item of a removed secret, from both stores.
pub fn forget_owned(id: &str) {
    if crate::secrets::id_ok(id) { keychain::forget(id); }
}

/// Delete the owned item for `id` unless a saved secret still uses it: the
/// add dialog's cleanup when the store worked and the settings save did
/// not. Returns whether it deleted.
pub fn forget_unsaved(saved: &[SecretDef], id: &str) -> bool {
    if saved.iter().any(|s| s.id == id) { return false; }
    forget_owned(id);
    true
}

pub fn protected_available() -> bool { keychain::protected_available() }

// ─── event tracker ───────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Default)]
pub struct UsedEntry {
    /// The role that judged the request: the task's role when it arrived.
    pub role: String,
    pub secret: String,
    pub host: String,
    /// "GET" -> 38, "POST" -> 6, or "fetch"/"push" for git.
    pub methods: Vec<(String, u64)>,
    pub last_seen_unix_ms: u128,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct BlockedEntry {
    /// The role that denied it, as it was when the request arrived. A
    /// role-scoped Allow lands on this one, even after a switch.
    pub role: String,
    pub secret: String,
    pub host: String,
    pub method: String,
    pub path: String,
    /// Which rule denied it, human-readable ("DENY * everything else").
    pub rule: String,
    pub count: u64,
    pub last_seen_unix_ms: u128,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct NoSecretEntry {
    pub host: String,
    pub count: u64,
    pub last_seen_unix_ms: u128,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct SuspiciousEntry {
    /// `placeholder_unbound_host` | `keychain_denied` | `wrong_peer` |
    /// `foreign_token`
    pub kind: String,
    pub host: String,
    pub detail: String,
    pub count: u64,
    pub last_seen_unix_ms: u128,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct BrokerEvents {
    pub used: Vec<UsedEntry>,
    pub blocked: Vec<BlockedEntry>,
    pub no_secret: Vec<NoSecretEntry>,
    pub suspicious: Vec<SuspiciousEntry>,
}

#[derive(Clone, Debug, Serialize, Default, PartialEq, Eq)]
pub struct BrokerCounts {
    pub blocked: u64,
    pub suspicious: u64,
    /// The part of `suspicious` that is `foreign_token`: gh on this spawn's
    /// socket sent a token that is not its placeholder.
    pub foreign_token: u64,
    pub no_secret: u64,
    pub used: u64,
    pub paused: bool,
    /// Live agent spawns of this task that block the Keychain, with a
    /// broker or without one (`LiveHold`).
    pub live: u64,
    /// Secret ids of the role those spawns follow now that some live spawn
    /// has no slot for (a new kind of secret, a new env var, new hosts, or
    /// no broker at all), sorted. They apply when that agent restarts; the
    /// rest of the role applies now.
    pub pending: Vec<String>,
    /// Secret ids of that role some live spawn uses from its next request
    /// on at least one host (`RolePreview::now` and `some`), sorted. Empty
    /// while `pending` is not means the running agents have no secrets.
    pub serving: Vec<String>,
    /// The role id `pending` and `serving` describe: the role the live
    /// spawns follow at this poll, `""` for No secrets or no live spawn.
    /// Right after a save a reply can still describe the old role, and an
    /// id both roles hold would otherwise read as the new role's.
    pub role: String,
}

/// Per-task events, same shape as proxy.rs's DENY_TRACKER. Keyed so a
/// repeat bumps a count instead of adding a row. No header values, ever.
/// Keys hold agent-chosen strings (paths, hosts), so each map is capped at
/// `MAX_ROWS` (oldest evicted) and every string truncated.
#[derive(Default)]
struct TaskEvents {
    used: HashMap<(String, String, String), UsedEntry>,
    blocked: HashMap<(String, String, String, String, String), BlockedEntry>,
    no_secret: HashMap<String, NoSecretEntry>,
    /// one row per (kind, host); `detail` is the latest.
    suspicious: HashMap<(String, String), SuspiciousEntry>,
}

impl TaskEvents {
    fn is_empty(&self) -> bool {
        self.used.is_empty() && self.blocked.is_empty() && self.no_secret.is_empty() && self.suspicious.is_empty()
    }

    fn snapshot(&self) -> BrokerEvents {
        fn sorted<T: Clone>(m: impl Iterator<Item = T>, at: impl Fn(&T) -> u128) -> Vec<T> {
            let mut v: Vec<T> = m.collect();
            v.sort_by_key(|e| std::cmp::Reverse(at(e)));
            v
        }
        BrokerEvents {
            used: sorted(self.used.values().cloned(), |e| e.last_seen_unix_ms),
            blocked: sorted(self.blocked.values().cloned(), |e| e.last_seen_unix_ms),
            no_secret: sorted(self.no_secret.values().cloned(), |e| e.last_seen_unix_ms),
            suspicious: sorted(self.suspicious.values().cloned(), |e| e.last_seen_unix_ms),
        }
    }
}

static EVENTS: OnceLock<Mutex<HashMap<String, TaskEvents>>> = OnceLock::new();
static PAUSED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
/// task -> each live brokered spawn.
static LIVE: OnceLock<Mutex<HashMap<String, Vec<Arc<Spawn>>>>> = OnceLock::new();
/// task -> the live seam of each `LiveHold`.
static HOLDS: OnceLock<Mutex<HashMap<String, Vec<LiveRules>>>> = OnceLock::new();

/// A Keychain-blocked agent spawn with no broker (it started on No secrets,
/// or its broker failed to start). It counts in `BrokerCounts::live` and
/// makes its task's whole role pending, since it has no slot to serve any
/// of it. Never `is_brokered`: it holds no placeholder. Released on drop.
pub struct LiveHold {
    task_id: String,
    live: LiveRules,
}

impl LiveHold {
    pub fn new(task_id: &str, profile: crate::profiles::ProfileId) -> Self {
        Self::with(task_id, Arc::new(move |task, role| live_rules(&profile, task, role)))
    }

    fn with(task_id: &str, live: LiveRules) -> Self {
        HOLDS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
            .entry(task_id.to_string()).or_default().push(live.clone());
        Self { task_id: task_id.to_string(), live }
    }
}

impl Drop for LiveHold {
    fn drop(&mut self) {
        let mut g = HOLDS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
        let Some(holds) = g.get_mut(&self.task_id) else { return };
        if let Some(i) = holds.iter().position(|l| Arc::ptr_eq(l, &self.live)) { holds.swap_remove(i); }
        if holds.is_empty() { g.remove(&self.task_id); }
    }
}

const MAX_ROWS: usize = 200;
/// Longest path / host / detail kept in an event row.
const MAX_FIELD: usize = 512;

fn clip(s: &str) -> String {
    if s.len() <= MAX_FIELD { return s.to_string(); }
    let mut end = MAX_FIELD;
    while !s.is_char_boundary(end) { end -= 1; }
    format!("{}…", &s[..end])
}

/// Drop the least recently seen row once a map is past `MAX_ROWS`.
fn cap<K: Clone + Eq + std::hash::Hash, V>(m: &mut HashMap<K, V>, at: impl Fn(&V) -> u128) {
    while m.len() > MAX_ROWS {
        let Some(k) = m.iter().min_by_key(|(_, v)| at(v)).map(|(k, _)| k.clone()) else { break };
        m.remove(&k);
    }
}

fn with_events<T>(task_id: &str, f: impl FnOnce(&mut TaskEvents) -> T) -> T {
    let mut g = EVENTS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    f(g.entry(task_id.to_string()).or_default())
}

fn now_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

fn record_used(task_id: &str, role: &str, secret: &str, host: &str, method: &str) {
    let host = clip(host);
    with_events(task_id, |e| {
        let u = e.used.entry((role.into(), secret.into(), host.clone()))
            .or_insert_with(|| UsedEntry { role: role.into(), secret: secret.into(), host, ..Default::default() });
        match u.methods.iter_mut().find(|(m, _)| m == method) {
            Some((_, n)) => *n += 1,
            None => u.methods.push((clip(method), 1)),
        }
        u.last_seen_unix_ms = now_ms();
        cap(&mut e.used, |u| u.last_seen_unix_ms);
    })
}

fn record_blocked(task_id: &str, role: &str, secret: &str, host: &str, method: &str, path: &str, rule: &str) {
    let (host, method, path) = (clip(host), clip(method), clip(path));
    with_events(task_id, |e| {
        let b = e.blocked.entry((role.into(), secret.into(), host.clone(), method.clone(), path.clone())).or_insert_with(|| BlockedEntry {
            role: role.into(), secret: secret.into(), host, method, path, ..Default::default()
        });
        b.rule = clip(rule);
        b.count += 1;
        b.last_seen_unix_ms = now_ms();
        cap(&mut e.blocked, |b| b.last_seen_unix_ms);
    })
}

fn record_no_secret(task_id: &str, host: &str) {
    let host = clip(host);
    with_events(task_id, |e| {
        let n = e.no_secret.entry(host.clone()).or_insert_with(|| NoSecretEntry { host, ..Default::default() });
        n.count += 1;
        n.last_seen_unix_ms = now_ms();
        cap(&mut e.no_secret, |n| n.last_seen_unix_ms);
    })
}

pub(crate) fn record_suspicious(task_id: &str, kind: &str, host: &str, detail: &str) {
    crate::dlog(&format!("[broker/{task_id}] SUSPICIOUS {kind} host={host} {detail}"));
    let host = clip(host);
    with_events(task_id, |e| {
        let s = e.suspicious.entry((kind.into(), host.clone())).or_insert_with(|| SuspiciousEntry { kind: kind.into(), host, ..Default::default() });
        s.detail = clip(detail);
        s.count += 1;
        s.last_seen_unix_ms = now_ms();
        cap(&mut e.suspicious, |s| s.last_seen_unix_ms);
    })
}

/// A spawn of `task_id` started (`up`) or ended.
fn live_add(task_id: &str, spawn: &Arc<Spawn>, up: bool) {
    let mut g = LIVE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let spawns = g.entry(task_id.to_string()).or_default();
    if up {
        spawns.push(spawn.clone());
    } else if let Some(i) = spawns.iter().position(|s| Arc::ptr_eq(s, spawn)) {
        spawns.swap_remove(i);
    }
    if spawns.is_empty() { g.remove(task_id); }
}

/// `preview` of the role the key's live spawns follow now: `restart` is
/// what some live spawn cannot serve (`Spawn::serves`; with a hold, all of
/// it), `now` and `some` what is used from the next request somewhere.
fn live_preview(key: &str, spawns: &[Arc<Spawn>], holds: &[LiveRules]) -> (String, RolePreview) {
    // ponytail: one task-file read and settings parse per poll while an
    // agent is live (the chip polls the active task every 2s; the broker
    // already reads both per request). Every spawn under one key follows
    // the same live role: an agent key follows its task, and a shell key
    // has one spawn.
    let live = match (spawns.first(), holds.first()) {
        (Some(sp), _) => sp.live(),
        (None, Some(h)) => match h(key, "") { Some(l) => l, None => return Default::default() },
        (None, None) => return Default::default(),
    };
    (live.role.id.clone(), preview(Some(&live.role), &live.secrets, spawns, holds.len()))
}

/// What a switch to a role would do to the agents running now.
#[derive(Clone, Debug, Serialize, Default, PartialEq, Eq)]
pub struct RolePreview {
    /// Running agent spawns that block the Keychain, brokered or not.
    pub live: u64,
    /// The role's secret ids every one of them serves on every host from
    /// its next request, sorted.
    pub now: Vec<String>,
    /// The role's secret ids not in `now` that at least one of them serves
    /// on at least one host from its next request, sorted. Each is also in
    /// `restart`: it is live in part and complete after a restart.
    pub some: Vec<String>,
    /// The rest of the role's secrets (every id not in `now`, so `some`
    /// too), which some agent or host gets only after a restart, sorted.
    pub restart: Vec<String>,
}

/// Split `role`'s secrets by whether every live spawn can serve them (the
/// broker's own `fits`), and, for the rest, whether any spawn can on any
/// host. The broker decides per spawn and per host, so a secret only some
/// of it can carry still reaches a running agent now (`some`). A hold
/// serves none. No live agent, or No secrets (`None`), leaves every list
/// empty.
fn preview(role: Option<&Role>, secrets: &[SecretDef], spawns: &[Arc<Spawn>], holds: usize) -> RolePreview {
    let mut p = RolePreview { live: (spawns.len() + holds) as u64, ..Default::default() };
    let Some(role) = role.filter(|_| p.live > 0) else { return p };
    for s in role_secrets(role, secrets) {
        if holds == 0 && spawns.iter().all(|sp| sp.serves(s)) {
            p.now.push(s.id.clone());
            continue;
        }
        p.restart.push(s.id.clone());
        if spawns.iter().any(|sp| sp.serves_some(s)) { p.some.push(s.id.clone()); }
    }
    for l in [&mut p.now, &mut p.some, &mut p.restart] {
        l.sort();
        l.dedup();
    }
    p
}

/// The task's live brokered spawns and holds, snapshotted.
fn live_spawns(task_id: &str) -> (Vec<Arc<Spawn>>, Vec<LiveRules>) {
    let spawns = LIVE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
        .get(task_id).cloned().unwrap_or_default();
    let holds = HOLDS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
        .get(task_id).cloned().unwrap_or_default();
    (spawns, holds)
}

/// `preview` against the task's agents running now (`broker_role_preview`).
pub fn role_preview(task_id: &str, role: Option<&Role>, secrets: &[SecretDef]) -> RolePreview {
    let (spawns, holds) = live_spawns(task_id);
    preview(role, secrets, &spawns, holds.len())
}

/// A shell's key is also paused while its task is: "pause this task" means
/// every credential the task's tabs hold, not just its agents'.
fn is_paused(key: &str) -> bool {
    let g = PAUSED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    g.contains(key) || parse_shell_key(key).is_some_and(|(task, _)| g.contains(task))
}

/// Whether any live agent spawn of the task holds a broker.
pub fn is_brokered(task_id: &str) -> bool {
    LIVE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()).contains_key(task_id)
}

pub fn events(task_id: &str) -> BrokerEvents {
    EVENTS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
        .get(task_id).map(TaskEvents::snapshot).unwrap_or_default()
}

pub fn counts(task_id: &str) -> BrokerCounts {
    let mut c = EVENTS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
        .get(task_id)
        .map(|e| BrokerCounts {
            blocked: e.blocked.values().map(|b| b.count).sum(),
            suspicious: e.suspicious.values().map(|s| s.count).sum(),
            foreign_token: e.suspicious.values().filter(|s| s.kind == "foreign_token").map(|s| s.count).sum(),
            no_secret: e.no_secret.values().map(|n| n.count).sum(),
            used: e.used.values().flat_map(|u| u.methods.iter().map(|(_, n)| *n)).sum(),
            ..Default::default()
        })
        .unwrap_or_default();
    c.paused = is_paused(task_id);
    let (spawns, holds) = live_spawns(task_id);
    c.live = (spawns.len() + holds.len()) as u64;
    // outside the locks: it reads the task and settings from disk.
    let (role, p) = live_preview(task_id, &spawns, &holds);
    c.role = role;
    c.serving = p.now.into_iter().chain(p.some).collect();
    c.serving.sort();
    c.pending = p.restart;
    c
}

/// Every task with any event, for the Settings -> Secrets Activity tab.
pub fn all_events() -> Vec<(String, BrokerEvents)> {
    let g = EVENTS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let mut out: Vec<(String, BrokerEvents)> = g.iter().filter(|(_, e)| !e.is_empty()).map(|(t, e)| (t.clone(), e.snapshot())).collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Forget the task's events, unless one of its agents still holds a broker:
/// a second tab or a restart must not erase what a running agent did.
pub fn clear_events(task_id: &str) {
    if is_brokered(task_id) { return; }
    if let Some(m) = EVENTS.get() {
        m.lock().unwrap_or_else(|e| e.into_inner()).remove(task_id);
    }
}

/// Forget a shell's events and pause: a shell key belongs to one tab, and a
/// killed or respawned shell is a new identity. Unlike `clear_events`, no
/// live check: the caller is replacing or ending the only holder.
pub fn forget_shell(key: &str) {
    if parse_shell_key(key).is_none() { return; }
    if let Some(m) = EVENTS.get() { m.lock().unwrap_or_else(|e| e.into_inner()).remove(key); }
    if let Some(m) = PAUSED.get() { m.lock().unwrap_or_else(|e| e.into_inner()).remove(key); }
}

/// Forget every shell key of `task_id` (archive).
pub fn forget_task_shells(task_id: &str) {
    let mine = |k: &String| parse_shell_key(k).is_some_and(|(t, _)| t == task_id);
    if let Some(m) = EVENTS.get() { m.lock().unwrap_or_else(|e| e.into_inner()).retain(|k, _| !mine(k)); }
    if let Some(m) = PAUSED.get() { m.lock().unwrap_or_else(|e| e.into_inner()).retain(|k| !mine(k)); }
}

/// Drop the blocked rows an Allow just covered, from any role, so the row
/// (and the chip's count) does not come back on the next poll.
pub fn clear_blocked(task_id: &str, secret: &str, host: &str, method: &str, path: &str) {
    if let Some(m) = EVENTS.get() {
        if let Some(e) = m.lock().unwrap_or_else(|e| e.into_inner()).get_mut(task_id) {
            e.blocked.retain(|(_, s, h, mt, p), _| !(s == secret && h == host && mt.eq_ignore_ascii_case(method) && p == path));
        }
    }
}

/// Pause: every brokered request of the task is refused until resumed. Live.
pub fn set_paused(task_id: &str, paused: bool) {
    let mut g = PAUSED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    if paused { g.insert(task_id.to_string()); } else { g.remove(task_id); }
}

/// Record a Keychain access the cage denied (fed from the sandbox path-deny
/// stream), shown as Suspicious.
pub fn record_keychain_denied(task_id: &str, path: &str) {
    record_suspicious(task_id, "keychain_denied", "", path);
}

/// A started broker with no network or Keychain behind it, for other
/// modules' tests.
#[cfg(test)]
pub(crate) fn test_handle(task_id: &str, proxy_port: Option<u16>) -> BrokerHandle {
    let deps = Deps {
        connector: Arc::new(|_, _| Err(std::io::Error::other("offline"))),
        peer_ok: Arc::new(|_, _| true),
        tcp_peer: None,
        read_secret: Arc::new(|_| Err(SecretStatus::Missing)),
        live: Arc::new(|_, _| None),
    };
    let s = SecretDef { id: "gh".into(), name: "gh".into(), service: "gh:github.com".into(), account: "alice".into(),
        hosts: crate::secrets::Recipe::Github.default_hosts(), ..Default::default() };
    let role = Role { id: "r".into(), name: "r".into(), secrets: vec!["gh".into()], ..Default::default() };
    start_with(StartArgs {
        task_id, role: &role, secrets: &[s], task_allows: &[], host_patterns: vec![], allow_all_hosts: false,
        proxy_port, dir: new_spawn_dir().unwrap(),
    }, deps).unwrap()
}

#[cfg(all(test, unix))]
mod tests;
