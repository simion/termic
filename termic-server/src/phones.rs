//! Phones paired straight with this box (docs/remote.md, "A phone straight
//! to a server"): who they are, the port they connect to, the relay they
//! come through away from home, and the pushes this box sends them itself,
//! so a phone needs no desktop to be on.
//!
//! The port is open only while a phone is paired or a pairing is on offer:
//! a server nobody paired a phone with has nothing listening. What answers
//! on it is a WebSocket that closes unless the client proves a pair key
//! (`conn::host_handshake`).

use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use termic_proto::{PhoneInfo, PhoneLink, PhoneOp, PhonesData};
use termic_remote::relay::{self, Relay, RelayHost};
use termic_remote::wire::{ClientKind, ClientMsg, ServerMsg};
use termic_remote::{conn, direct, entitlement, ws, FrameRead, FrameWrite};

use crate::daemon::{Daemon, View};
use crate::state::TaskRec;
use crate::{session, util};

const STREAM_PATH: &str = "/termic-peer/v1/stream";
/// The desktop's range: one port to open in a firewall, whatever it is for.
const PORTS: std::ops::RangeInclusive<u16> = 23620..=23719;
/// How long a pairing link on offer is good for (the desktop's).
pub const PAIR_TTL: Duration = Duration::from_secs(5 * 60);
/// A connection has this long to prove a key.
const HANDSHAKE: Duration = Duration::from_secs(10);
/// Connections not yet proven, at once.
const MAX_UNPROVEN: usize = 32;
const MAX_HEAD: usize = 8 * 1024;
/// A phone with no delays of its own: the desktop's defaults.
const NOTIFY_DEFAULTS: (i32, i32) = (30, 120);
/// How long a state must last before phones hear of it. A push cannot be
/// taken back, and an agent that pauses for a moment looks finished.
const DONE_HOLD: Duration = Duration::from_secs(10);
const ASK_HOLD: Duration = Duration::from_secs(3);
/// A desktop that is there is heard from within this (it pings every 20 s).
const DESK_ANSWERS: Duration = Duration::from_secs(25);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct PushReg {
    pub handle: String,
    pub key: String,
    pub ent: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
struct Phone {
    id: String,
    name: String,
    /// The pair key, hex.
    key: String,
    paired_at_ms: i64,
    last_seen_ms: Option<i64>,
    os: String,
    app_version: String,
    push: Option<PushReg>,
    notify_attention_s: Option<i32>,
    notify_done_s: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
struct Store {
    /// Kept, so a phone's saved address stays right across restarts.
    port: u16,
    relay_addr: String,
    phones: Vec<Phone>,
}

struct Pairing {
    key: [u8; 32],
    until: Instant,
}

struct Live {
    seq: u64,
    phone: String,
    away: bool,
    cut: Box<dyn Fn() + Send>,
    send: Box<dyn Fn(ServerMsg) + Send>,
}

struct Listening {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
}

/// A connected desktop, as far as pushes care: which phones it notifies
/// itself, whether it still answers, and which agents it has on screen.
#[derive(Default)]
pub struct Desk {
    pub covers: Mutex<Vec<String>>,
    pub heard: Mutex<Option<Instant>>,
    pub taps: Arc<Mutex<std::collections::HashMap<String, (Arc<crate::pty::Pty>, u64)>>>,
}

pub struct Phones {
    path: PathBuf,
    store: Mutex<Store>,
    pairing: Mutex<Option<Pairing>>,
    live: Mutex<Vec<Live>>,
    seq: AtomicU64,
    listening: Mutex<Option<Listening>>,
    unproven: AtomicUsize,
    desks: Mutex<Vec<Arc<Desk>>>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn clean_name(n: &str) -> String {
    let n: String = n.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(60).collect();
    if n.is_empty() { "Phone".into() } else { n }
}

/// Where the listener may bind, in order: the port it had, then the range.
/// Tests take any free loopback one (`127.0.0.1:0`): the range is where a
/// Termic on the same machine listens.
fn candidates(saved: u16) -> Vec<SocketAddr> {
    let fixed = std::env::var("TERMIC_SERVER_PHONE_BIND").ok().and_then(|v| v.parse::<SocketAddr>().ok());
    let ip = fixed.map(|a| a.ip()).unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let fresh: Vec<u16> = fixed.map(|a| vec![a.port()]).unwrap_or_else(|| PORTS.collect());
    std::iter::once(saved).filter(|p| *p != 0).chain(fresh).map(|p| SocketAddr::new(ip, p)).collect()
}

impl Phones {
    pub fn load(dir: &std::path::Path) -> Phones {
        let path = dir.join("phones.json");
        let store = match std::fs::read(&path) {
            Ok(b) => serde_json::from_slice(&b).unwrap_or_else(|e| {
                // Kept aside: the phones pair again, but nothing is lost.
                util::log(&format!("phones.json did not parse ({e}); starting without paired phones"));
                let _ = std::fs::rename(&path, path.with_extension(format!("json.corrupt-{}", util::now_secs())));
                Store::default()
            }),
            Err(_) => Store::default(),
        };
        Phones {
            path,
            store: Mutex::new(store),
            pairing: Mutex::new(None),
            live: Mutex::new(Vec::new()),
            seq: AtomicU64::new(1),
            listening: Mutex::new(None),
            unproven: AtomicUsize::new(0),
            desks: Mutex::new(Vec::new()),
        }
    }

    fn save(&self, s: &Store) {
        let r = serde_json::to_vec_pretty(s).map_err(io::Error::other).and_then(|b| util::write_private(&self.path, &b));
        if let Err(e) = r {
            util::log(&format!("could not save phones.json: {e}"));
        }
    }

    fn offering(&self) -> bool {
        self.pairing.lock().unwrap().as_ref().is_some_and(|p| p.until > Instant::now())
    }

    /// A phone may connect: one is paired, or a pairing is on offer.
    fn wanted(&self) -> bool {
        self.offering() || !self.store.lock().unwrap().phones.is_empty()
    }

    fn relay_addr(&self) -> String {
        let mut s = self.store.lock().unwrap();
        if s.relay_addr.is_empty() {
            s.relay_addr = termic_remote::b64url(&util::random_bytes::<16>());
            self.save(&s);
        }
        s.relay_addr.clone()
    }

    /// Where a phone finds this box now, best first.
    pub fn addresses(&self) -> Vec<String> {
        let Some(addr) = self.listening.lock().unwrap().as_ref().map(|l| l.addr) else { return Vec::new() };
        if !addr.ip().is_unspecified() {
            return vec![addr.to_string()];
        }
        termic_remote::net::reachable_addrs().into_iter().map(|ip| SocketAddr::new(ip.into(), addr.port()).to_string()).collect()
    }

    /// The keys a connecting client may hold: its own, then the one on offer
    /// (a phone that was paired, forgot this box, and pairs again).
    fn keys_for(&self, client: &str) -> Vec<[u8; 32]> {
        let mut keys: Vec<[u8; 32]> = self.own_key(client).into_iter().collect();
        if let Some(p) = self.pairing.lock().unwrap().as_ref().filter(|p| p.until > Instant::now()) {
            keys.push(p.key);
        }
        keys
    }

    fn own_key(&self, client: &str) -> Option<[u8; 32]> {
        let s = self.store.lock().unwrap();
        unhex(&s.phones.iter().find(|p| p.id == client)?.key)
    }

    /// A client proved a key. Its name when it may stay: paired already, or
    /// pairing now under the key on offer, which that spends.
    fn admit(&self, client: &str, key_index: usize, hello: &ClientMsg) -> Option<String> {
        let ClientMsg::Hello { name, kind: ClientKind::Phone, os, app_version, .. } = hello else { return None };
        let own = self.own_key(client).is_some();
        let pairing_now = key_index >= usize::from(own);
        let mut s = self.store.lock().unwrap();
        if pairing_now {
            let p = self.pairing.lock().unwrap().take()?;
            s.phones.retain(|x| x.id != client);
            s.phones.push(Phone { id: client.into(), name: clean_name(name), key: util::hex(&p.key), paired_at_ms: now_ms(), ..Default::default() });
            util::log(&format!("paired the phone {}", clean_name(name)));
        }
        let p = s.phones.iter_mut().find(|p| p.id == client)?;
        p.last_seen_ms = Some(now_ms());
        p.os = os.clone().unwrap_or_default();
        p.app_version = app_version.clone().unwrap_or_default();
        let name = p.name.clone();
        self.save(&s);
        Some(name)
    }

    fn list(&self) -> PhonesData {
        let live: Vec<String> = self.live.lock().unwrap().iter().map(|l| l.phone.clone()).collect();
        let s = self.store.lock().unwrap();
        PhonesData {
            enabled: !s.phones.is_empty(),
            phones: s
                .phones
                .iter()
                .map(|p| PhoneInfo { id: p.id.clone(), name: p.name.clone(), connected: live.contains(&p.id), os: p.os.clone(), app_version: p.app_version.clone(), last_seen_ms: p.last_seen_ms })
                .collect(),
            ..Default::default()
        }
    }

    fn find(&self, wanted: &str) -> Result<String, String> {
        let s = self.store.lock().unwrap();
        let w = wanted.trim();
        if s.phones.iter().any(|p| p.id == w) {
            return Ok(w.into());
        }
        match s.phones.iter().filter(|p| p.name.eq_ignore_ascii_case(w)).collect::<Vec<_>>()[..] {
            [one] => Ok(one.id.clone()),
            [] => Err(format!("no paired phone is named \"{w}\"")),
            ref many => Err(format!("{} phones are named \"{w}\"; use the id", many.len())),
        }
    }

    // ── live connections ─────────────────────────────────────────────

    pub fn online(&self, phone: &str, cut: Box<dyn Fn() + Send>, send: Box<dyn Fn(ServerMsg) + Send>) -> u64 {
        let seq = self.seq.fetch_add(1, Ordering::SeqCst);
        self.live.lock().unwrap().push(Live { seq, phone: phone.into(), away: false, cut, send });
        seq
    }

    pub fn offline(&self, seq: u64) {
        self.live.lock().unwrap().retain(|l| l.seq != seq);
    }

    pub fn set_away(&self, seq: u64, on: bool) {
        if let Some(l) = self.live.lock().unwrap().iter_mut().find(|l| l.seq == seq) {
            l.away = on;
        }
    }

    /// The app is open on it right now.
    fn in_front(&self, phone: &str) -> bool {
        self.live.lock().unwrap().iter().any(|l| l.phone == phone && !l.away)
    }

    pub fn desk(&self, d: Arc<Desk>) {
        self.desks.lock().unwrap().push(d);
    }

    pub fn desk_gone(&self, d: &Arc<Desk>) {
        self.desks.lock().unwrap().retain(|x| !Arc::ptr_eq(x, d));
    }

    // ── what a phone sets ────────────────────────────────────────────

    pub fn prefs(&self, phone: &str) -> (i32, i32) {
        let s = self.store.lock().unwrap();
        let p = s.phones.iter().find(|p| p.id == phone);
        (p.and_then(|p| p.notify_attention_s).unwrap_or(NOTIFY_DEFAULTS.0), p.and_then(|p| p.notify_done_s).unwrap_or(NOTIFY_DEFAULTS.1))
    }

    pub fn set_prefs(&self, phone: &str, attention_s: i32, done_s: i32) {
        let clamp = |v: i32| Some(v.clamp(-1, 86_400));
        {
            let mut s = self.store.lock().unwrap();
            let Some(p) = s.phones.iter_mut().find(|p| p.id == phone) else { return };
            (p.notify_attention_s, p.notify_done_s) = (clamp(attention_s), clamp(done_s));
            self.save(&s);
        }
        let (attention_s, done_s) = self.prefs(phone);
        for l in self.live.lock().unwrap().iter().filter(|l| l.phone == phone) {
            (l.send)(ServerMsg::NotifyPrefs { attention_s, done_s });
        }
    }

    pub fn set_push(&self, phone: &str, reg: Option<PushReg>) {
        let mut s = self.store.lock().unwrap();
        let Some(p) = s.phones.iter_mut().find(|p| p.id == phone) else { return };
        if p.push != reg {
            p.push = reg;
            self.save(&s);
        }
    }

    /// termic.dev says that device is gone. Only where to push: the pass
    /// stays, as on the desktop.
    fn forget_handle(&self, phone: &str, handle: &str) {
        let mut s = self.store.lock().unwrap();
        if let Some(r) = s.phones.iter_mut().find(|p| p.id == phone).and_then(|p| p.push.as_mut()).filter(|r| r.handle == handle) {
            r.handle.clear();
            r.key.clear();
            self.save(&s);
        }
    }
}

fn unhex(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 || !s.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

// ───────────────────────────── the verb ──────────────────────────────

/// `phone` from a desktop or this box's own CLI.
pub fn run(d: &Arc<Daemon>, op: PhoneOp) -> Result<PhonesData, String> {
    let ph = &d.phones;
    match op {
        PhoneOp::List => {}
        PhoneOp::Offer => {
            let key = util::random_bytes::<32>();
            let expires_at_ms = now_ms() + PAIR_TTL.as_millis() as i64;
            *ph.pairing.lock().unwrap() = Some(Pairing { key, until: Instant::now() + PAIR_TTL });
            if let Err(e) = refresh(d) {
                *ph.pairing.lock().unwrap() = None;
                return Err(e);
            }
            // Closed at its deadline even when nobody looks.
            let d2 = d.clone();
            std::thread::spawn(move || {
                std::thread::sleep(PAIR_TTL);
                let mine = {
                    let mut p = d2.phones.pairing.lock().unwrap();
                    let mine = p.as_ref().is_some_and(|p| p.key == key);
                    if mine {
                        *p = None;
                    }
                    mine
                };
                if mine {
                    let _ = refresh(&d2);
                }
            });
            return Ok(PhonesData { link: Some(link(d, &key, expires_at_ms)?), ..ph.list() });
        }
        PhoneOp::Cancel => {
            *ph.pairing.lock().unwrap() = None;
            refresh(d)?;
        }
        PhoneOp::Add { id, name } => {
            if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                return Err("that is not a phone's id".into());
            }
            let key = util::random_bytes::<32>();
            {
                let mut s = ph.store.lock().unwrap();
                // Asked again: a new key, and its choices kept.
                let old = s.phones.iter().position(|p| p.id == id).map(|i| s.phones.remove(i)).unwrap_or_default();
                s.phones.push(Phone { id, name: clean_name(&name), key: util::hex(&key), paired_at_ms: now_ms(), ..old });
                ph.save(&s);
            }
            util::log(&format!("paired the phone {} for a desktop", clean_name(&name)));
            refresh(d)?;
            return Ok(PhonesData { link: Some(link(d, &key, 0)?), ..ph.list() });
        }
        PhoneOp::Unpair { phone } => {
            let id = ph.find(&phone)?;
            {
                let mut s = ph.store.lock().unwrap();
                s.phones.retain(|p| p.id != id);
                ph.save(&s);
            }
            for l in ph.live.lock().unwrap().iter().filter(|l| l.phone == id) {
                (l.cut)();
            }
            util::log("unpaired a phone");
            refresh(d)?;
        }
        PhoneOp::Rename { phone, name } => {
            let id = ph.find(&phone)?;
            let mut s = ph.store.lock().unwrap();
            if let Some(p) = s.phones.iter_mut().find(|p| p.id == id) {
                p.name = clean_name(&name);
            }
            ph.save(&s);
        }
        PhoneOp::Pair | PhoneOp::Access { .. } | PhoneOp::Covers { .. } => return Err("termic-server does not take that here".into()),
    }
    Ok(ph.list())
}

fn link(d: &Daemon, key: &[u8; 32], expires_at_ms: i64) -> Result<PhoneLink, String> {
    let hosts = d.phones.addresses();
    if hosts.is_empty() {
        return Err("this server has no network address a phone could reach".into());
    }
    let relay = relay_on().then(|| d.phones.relay_addr());
    let link = termic_remote::pairing::link(&hosts, &d.id, &d.name, key, relay.as_deref());
    Ok(PhoneLink { qr: qr_text(&link), link, expires_at_ms })
}

/// The link as a QR code for a terminal: two rows of modules a line, dark
/// ones drawn (the CLI prints it black on white).
fn qr_text(link: &str) -> String {
    use qrcode::render::unicode::Dense1x2;
    qrcode::QrCode::with_error_correction_level(link.as_bytes(), qrcode::EcLevel::L)
        .map(|c| c.render::<Dense1x2>().quiet_zone(true).dark_color(Dense1x2::Dark).light_color(Dense1x2::Light).build())
        .unwrap_or_default()
}

/// Bring the port, the relay and the start after a reboot in line with
/// whether a phone may connect.
pub fn refresh(d: &Arc<Daemon>) -> Result<(), String> {
    let r = listen(d);
    if relay_on() {
        let host: Arc<dyn RelayHost> = Arc::new(BoxHost(d.clone()));
        RELAY.kick(&host);
    }
    let paired = !d.phones.store.lock().unwrap().phones.is_empty();
    std::thread::spawn(move || autostart(paired));
    r
}

// ───────────────────────────── the port ──────────────────────────────

fn listen(d: &Arc<Daemon>) -> Result<(), String> {
    let ph = &d.phones;
    let mut cur = ph.listening.lock().unwrap();
    if !ph.wanted() {
        if let Some(l) = cur.take() {
            l.stop.store(true, Ordering::SeqCst);
            // The accept is blocking: a connection is what wakes it.
            let ip = if l.addr.ip().is_unspecified() { IpAddr::V4(Ipv4Addr::LOCALHOST) } else { l.addr.ip() };
            let _ = TcpStream::connect_timeout(&SocketAddr::new(ip, l.addr.port()), Duration::from_secs(1));
            util::log("no phone is paired: the port is closed");
        }
        return Ok(());
    }
    if cur.is_some() {
        return Ok(());
    }
    let saved = ph.store.lock().unwrap().port;
    let l = candidates(saved)
        .into_iter()
        .find_map(|a| TcpListener::bind(a).ok())
        .ok_or_else(|| format!("no free port between {} and {} on this server", PORTS.start(), PORTS.end()))?;
    let addr = l.local_addr().map_err(|e| e.to_string())?;
    {
        let mut s = ph.store.lock().unwrap();
        if s.port != addr.port() {
            s.port = addr.port();
            ph.save(&s);
        }
    }
    let stop = Arc::new(AtomicBool::new(false));
    *cur = Some(Listening { addr, stop: stop.clone() });
    util::log(&format!("listening for phones on port {}", addr.port()));
    let d = d.clone();
    std::thread::spawn(move || accept_loop(d, l, stop));
    Ok(())
}

fn accept_loop(d: Arc<Daemon>, l: TcpListener, stop: Arc<AtomicBool>) {
    for s in l.incoming() {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let Ok(s) = s else {
            // Out of descriptors, most likely: not a loop to spin in.
            std::thread::sleep(Duration::from_millis(200));
            continue;
        };
        let Some(slot) = Slot::take(&d) else { continue };
        std::thread::spawn(move || {
            let _ = s.set_read_timeout(Some(HANDSHAKE));
            let _ = s.set_write_timeout(Some(Duration::from_secs(30)));
            let _ = s.set_nodelay(true);
            let Ok(tcp) = s.try_clone() else { return };
            if let Ok((r, w)) = upgrade(s) {
                client(slot, Box::new(r), Box::new(w), Link::Tcp(tcp), plays_relay());
            }
        });
    }
}

/// One of the connections still proving itself.
struct Slot(Arc<Daemon>);

impl Slot {
    fn take(d: &Arc<Daemon>) -> Option<Slot> {
        if d.phones.unproven.fetch_add(1, Ordering::SeqCst) >= MAX_UNPROVEN {
            d.phones.unproven.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Slot(d.clone()))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.phones.unproven.fetch_sub(1, Ordering::SeqCst);
    }
}

type Halves = (ws::WsReader<TcpStream, TcpStream>, ws::WsWriter<TcpStream>);

/// The WebSocket upgrade, and nothing else this port answers.
fn upgrade(mut s: TcpStream) -> io::Result<Halves> {
    let until = Instant::now() + HANDSHAKE;
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= MAX_HEAD || Instant::now() > until {
            return Err(io::ErrorKind::InvalidData.into());
        }
        s.read_exact(&mut b)?;
        head.push(b[0]);
    }
    let Some(key) = ws_key(&head) else {
        let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return Err(io::ErrorKind::InvalidData.into());
    };
    ws::write_upgrade_response(&mut s, &key)?;
    ws::split_tcp(s, ws::End::Server)
}

/// The `Sec-WebSocket-Key` of a request for the stream; None for any other.
fn ws_key(head: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(head).ok()?;
    let mut lines = text.split("\r\n");
    let mut first = lines.next()?.split_whitespace();
    if first.next()? != "GET" || first.next()?.split('?').next()? != STREAM_PATH {
        return None;
    }
    let mut upgrade = false;
    let mut key = None;
    for (k, v) in lines.filter_map(|l| l.split_once(':')) {
        match k.trim().to_ascii_lowercase().as_str() {
            "upgrade" => upgrade = v.trim().eq_ignore_ascii_case("websocket"),
            "sec-websocket-key" => key = Some(v.trim().to_string()),
            _ => {}
        }
    }
    key.filter(|_| upgrade)
}

/// Test seam: a connection on the port counts as one through the relay.
fn plays_relay() -> bool {
    cfg!(debug_assertions) && std::env::var_os("TERMIC_SERVER_PLAY_RELAY").is_some()
}

/// What carries a phone's connection, to bound a silent one and to cut it.
enum Link {
    Tcp(TcpStream),
    Direct(direct::Writer),
}

impl Link {
    fn patience(&self, t: Duration) {
        if let Link::Tcp(s) = self {
            let _ = s.set_read_timeout(Some(t));
        }
    }
    fn cut(&self) {
        match self {
            Link::Tcp(s) => drop(s.shutdown(std::net::Shutdown::Both)),
            Link::Direct(w) => w.kill(),
        }
    }
}

/// Answer a relayed phone's offer of a direct path (WebRTC). Once it opens, a
/// second connection comes in over it, proving itself like any other.
pub fn direct_path(d: &Arc<Daemon>, offer: &str) -> Result<String, String> {
    let d = d.clone();
    direct::answer(offer, util::log, move |r, w| {
        if let Some(slot) = Slot::take(&d) {
            util::log("[direct] path open");
            client(slot, Box::new(r), Box::new(w.clone()), Link::Direct(w), false);
        }
    })
}

/// A phone, over the port, the relay or a direct path: the sealed handshake,
/// then a session.
fn client(slot: Slot, r: Box<dyn FrameRead>, w: Box<dyn FrameWrite>, link: Link, relayed: bool) {
    let d = slot.0.clone();
    link.patience(HANDSHAKE);
    let mut acc = match conn::host_handshake(r, w, &d.id, |id| d.phones.keys_for(id)) {
        Ok(a) => a,
        // Every address is raced, so a phone that got in on another closes
        // the rest: only a refusal is worth a line.
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return util::log(&format!("a phone was refused: {e}")),
        Err(_) => return,
    };
    let Some(name) = d.phones.admit(&acc.client_id, acc.key_index, &acc.hello) else {
        acc.writer.close(conn::CLOSE_UNAUTHENTICATED, "unauthenticated");
        return;
    };
    drop(slot);
    link.patience(session::IDLE_TIMEOUT);
    // It may have been the pairing that kept the port open until now, and
    // the first phone is what the box starts after a reboot for.
    let _ = refresh(&d);
    session::serve_conn(d, acc.reader, acc.writer, acc.hello, Some((acc.client_id, name)), relayed, Arc::new(move || link.cut()));
}

// ───────────────────────────── the relay ─────────────────────────────

static RELAY: Relay = Relay::new();

/// Off in tests, which never dial the real one.
fn relay_on() -> bool {
    std::env::var_os("TERMIC_SERVER_NO_RELAY").is_none()
}

/// What tells a phone where this box waits on the relay.
pub fn relay_message(d: &Daemon) -> Option<ServerMsg> {
    relay_on().then(|| ServerMsg::Relay { addr: d.phones.relay_addr(), servers: vec![relay::SERVER.into()], stun: direct::stun_urls() })
}

struct BoxHost(Arc<Daemon>);

impl RelayHost for BoxHost {
    fn wanted(&self) -> bool {
        self.0.phones.wanted()
    }
    fn addr(&self) -> String {
        self.0.phones.relay_addr()
    }
    fn version(&self) -> String {
        util::version().split('+').next().unwrap_or_default().to_string()
    }
    fn phones(&self) -> usize {
        self.0.phones.store.lock().unwrap().phones.len()
    }
    fn tls(&self) -> io::Result<Arc<rustls::ClientConfig>> {
        tls()
    }
    fn serve(&self, r: relay::Reader, w: relay::Writer, tcp: TcpStream) {
        if let Some(slot) = Slot::take(&self.0) {
            client(slot, Box::new(r), Box::new(w), Link::Tcp(tcp), true);
        }
    }
    fn log(&self, line: &str) {
        util::log(line);
    }
}

/// Verified TLS with the roots compiled in: this is one static file, run on
/// boxes whose trust store may be missing or anywhere.
fn tls() -> io::Result<Arc<rustls::ClientConfig>> {
    static CFG: OnceLock<Result<Arc<rustls::ClientConfig>, String>> = OnceLock::new();
    CFG.get_or_init(|| {
        let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        let mut c = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .with_root_certificates(roots)
            .with_no_client_auth();
        c.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Arc::new(c))
    })
    .clone()
    .map_err(io::Error::other)
}

// ───────────────────────────── pushes ────────────────────────────────

/// What a state change is worth telling a phone: Some(true) it needs you,
/// Some(false) it finished.
pub fn worth(old: &str, new: &str) -> Option<bool> {
    match (old, new) {
        (o, "waiting") if o != "waiting" => Some(true),
        ("working", "done") => Some(false),
        _ => None,
    }
}

/// A task's agent needs someone or finished (monitor). Told to phones after
/// a hold, if it is still so.
pub fn announce(d: &Arc<Daemon>, t: TaskRec, v: View, attention: bool) {
    if d.phones.store.lock().unwrap().phones.is_empty() {
        return;
    }
    let d = d.clone();
    std::thread::spawn(move || {
        let at = Instant::now();
        std::thread::sleep(if attention { ASK_HOLD } else { DONE_HOLD });
        let still = || {
            let now = d.view_of(&t.id);
            now.state == v.state && now.since_ms == v.since_ms
        };
        if !still() {
            return;
        }
        // A desktop notifies its own phones, by its own rules: of any task's
        // question, and of a finish in a task it has open. Heard from since:
        // it is there. A laptop whose lid just closed is not, and looks
        // connected for a while yet.
        let claim = format!("{}:agent", t.id);
        let desks = |heard_since: bool| -> Vec<String> {
            d.phones.desks.lock().unwrap().iter()
                .filter(|k| attention || k.taps.lock().unwrap().contains_key(&claim))
                .filter(|k| !heard_since || k.heard.lock().unwrap().is_some_and(|h| h > at))
                .flat_map(|k| k.covers.lock().unwrap().clone())
                .collect()
        };
        if !desks(false).is_empty() {
            std::thread::sleep(DESK_ANSWERS);
            if !still() {
                return;
            }
        }
        let covered = desks(true);
        let (project, name) = (d.st.lock().unwrap().project_name(&t.project_id), t.name.clone());
        let title = if project.is_empty() { name } else { format!("{project} · {name}") };
        let text = words(&t.agent, &v, attention);
        let targets: Vec<(String, PushReg)> = {
            let phones = d.phones.store.lock().unwrap().phones.clone();
            phones.into_iter().filter(|p| !covered.contains(&p.id) && !d.phones.in_front(&p.id)).filter_map(|p| Some((p.id, p.push?))).collect()
        };
        for (phone, reg) in targets {
            let (a, done) = d.phones.prefs(&phone);
            if (if attention { a } else { done }) < 0 || !entitlement::valid(&reg.ent, entitlement::PUSH) {
                continue;
            }
            push(&d, &phone, &reg, &title, &text, &t.id, attention);
        }
    });
}

fn words(agent: &str, v: &View, attention: bool) -> String {
    let who = match agent {
        "claude" => "Claude",
        "codex" => "Codex",
        "agy" | "antigravity" => "Antigravity",
        other => other,
    };
    match v.question.as_ref().map(|q| q.title.trim()).filter(|q| !q.is_empty()) {
        Some(q) if attention => q.to_string(),
        _ if attention => format!("{who} needs you"),
        _ => format!("{who} finished"),
    }
}

fn push(d: &Daemon, phone: &str, reg: &PushReg, title: &str, text: &str, task: &str, attention: bool) {
    let Some(b) = termic_remote::push::body(&reg.handle, &reg.key, &reg.ent, &d.id, title, text, task, attention) else { return };
    if reg.handle.is_empty() {
        return;
    }
    let json = serde_json::to_string(&b).unwrap_or_default();
    match tls().and_then(|cfg| relay::post_json(cfg, termic_remote::push::HOST, termic_remote::push::PATH, &json)) {
        Ok(c) if (200..300).contains(&c) => util::log(&format!("[push] {} sent", if attention { "needs you" } else { "finished" })),
        Ok(410) => {
            util::log("[push] a phone's device is gone, dropping its registration");
            d.phones.forget_handle(phone, &reg.handle);
        }
        Ok(c) => util::log(&format!("[push] termic.dev answered {c}")),
        Err(e) => util::log(&format!("[push] {e}")),
    }
}

// ───────────────────────── after a reboot ────────────────────────────

/// Marks our line in the user's crontab.
const CRON_MARK: &str = "# termic-server: keeps paired phones connected after a reboot";

/// Only ssh starts this daemon, so with no desktop around a reboot would
/// leave a paired phone with nothing to reach: while one is paired, the
/// user's own crontab starts it. Gone with the last phone.
fn autostart(on: bool) {
    static ONE: Mutex<()> = Mutex::new(());
    let _g = ONE.lock().unwrap();
    // A test's daemon, or a second instance: not the one to start.
    if std::env::var_os("TERMIC_SERVER_HOME").is_some() {
        return;
    }
    use std::process::{Command, Stdio};
    let Ok(out) = Command::new("crontab").arg("-l").stdin(Stdio::null()).output() else {
        return util::log("no crontab here: after a reboot, phones wait until a computer connects");
    };
    let none = String::from_utf8_lossy(&out.stderr).to_lowercase().contains("no crontab");
    if !out.status.success() && !none {
        // Unreadable is not empty: never write over what we could not see.
        return util::log("could not read the crontab; left alone");
    }
    let Ok(have) = String::from_utf8(if out.status.success() { out.stdout } else { Vec::new() }) else {
        return util::log("the crontab is not plain text; left alone");
    };
    let installed = util::home().join(".termic/bin/termic-server");
    let exe = if installed.exists() { installed } else { std::env::current_exe().unwrap_or(installed) };
    let keep: Vec<(String, String)> = ["SHELL", "LANG"].iter().filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?))).collect();
    let Some(next) = crontab_with(&have, on.then(|| cron_line(&exe.to_string_lossy(), &keep)).flatten().as_deref()) else { return };
    let Ok(mut c) = Command::new("crontab").arg("-").stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return };
    if let Some(mut i) = c.stdin.take() {
        let _ = i.write_all(next.as_bytes());
    }
    let ok = c.wait().is_ok_and(|s| s.success());
    util::log(&format!("crontab {}: {}", if ok { "updated" } else { "not updated" }, if on { "starts termic-server after a reboot" } else { "no longer starts termic-server" }));
}

/// Our line. None for a path or value that would need quoting cron lacks.
fn cron_line(exe: &str, env: &[(String, String)]) -> Option<String> {
    let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+@".contains(c));
    if !plain(exe) {
        return None;
    }
    let vars: String = env.iter().filter(|(_, v)| plain(v)).map(|(k, v)| format!("{k}={v} ")).collect();
    Some(format!("@reboot {vars}{exe} daemon >/dev/null 2>&1 {CRON_MARK}"))
}

/// The crontab with our line being `line`; None when it already is.
fn crontab_with(have: &str, line: Option<&str>) -> Option<String> {
    let mut lines: Vec<&str> = have.lines().filter(|l| !l.ends_with(CRON_MARK)).collect();
    lines.extend(line);
    let mut next = lines.join("\n");
    if !next.is_empty() {
        next.push('\n');
    }
    (next != have).then_some(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_users_own_cron_jobs_are_never_touched() {
        let line = cron_line("/home/u/.termic/bin/termic-server", &[("SHELL".into(), "/bin/bash".into()), ("LANG".into(), "a b".into())]).unwrap();
        assert!(line.starts_with("@reboot SHELL=/bin/bash /home/u/.termic/bin/termic-server daemon "), "{line}");
        let have = "MAILTO=\"\"\n0 3 * * * /usr/local/bin/backup\n";
        let with = crontab_with(have, Some(&line)).unwrap();
        assert_eq!(with, format!("{have}{line}\n"));
        assert_eq!(crontab_with(&with, Some(&line)), None, "already there");
        assert_eq!(crontab_with(&with, None).unwrap(), have, "gone, and only ours");
        assert_eq!(crontab_with(have, None), None);
        assert_eq!(crontab_with("", Some("x")).unwrap(), "x\n");
        assert!(cron_line("/home/u/my dir/x", &[]).is_none());
    }

    #[test]
    fn only_a_question_or_a_finished_turn_is_worth_a_push() {
        assert_eq!(worth("working", "waiting"), Some(true));
        assert_eq!(worth("idle", "waiting"), Some(true));
        assert_eq!(worth("waiting", "waiting"), None);
        assert_eq!(worth("working", "done"), Some(false));
        assert_eq!(worth("waiting", "done"), None, "answered elsewhere");
        assert_eq!(worth("working", "idle"), None, "someone was looking");
        assert_eq!(worth("working", "inactive"), None);
    }

    #[test]
    fn only_the_stream_is_answered() {
        let req = |l: &str, h: &str| format!("{l}\r\nHost: x\r\n{h}\r\n\r\n").into_bytes();
        let up = "Upgrade: websocket\r\nSec-WebSocket-Key: abc==";
        assert_eq!(ws_key(&req("GET /termic-peer/v1/stream HTTP/1.1", up)).as_deref(), Some("abc=="));
        assert_eq!(ws_key(&req("GET / HTTP/1.1", up)), None);
        assert_eq!(ws_key(&req("POST /termic-peer/v1/stream HTTP/1.1", up)), None);
        assert_eq!(ws_key(&req("GET /termic-peer/v1/stream HTTP/1.1", "Sec-WebSocket-Key: abc==")), None);
    }

    #[test]
    fn a_spent_or_expired_key_opens_nothing() {
        let dir = std::env::temp_dir().join(format!("ts-phones-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let ph = Phones::load(&dir);
        let id = "ab".repeat(16);
        let hello = |kind| ClientMsg::Hello { v: 1, name: "Pixel".into(), kind, caps: vec![], app_version: Some("1.6.0".into()), grant: None, port: None, os: Some("android".into()) };
        assert!(!ph.wanted() && ph.keys_for(&id).is_empty());
        let offer = |left: Duration| *ph.pairing.lock().unwrap() = Some(Pairing { key: [7; 32], until: Instant::now() + left });
        offer(Duration::ZERO);
        assert!(!ph.wanted() && ph.keys_for(&id).is_empty(), "expired");
        offer(PAIR_TTL);
        assert_eq!(ph.keys_for(&id), [[7; 32]]);
        assert!(ph.admit(&id, 0, &hello(ClientKind::Computer)).is_none(), "only phones pair here");
        assert_eq!(ph.admit(&id, 0, &hello(ClientKind::Phone)).as_deref(), Some("Pixel"));
        assert!(!ph.offering(), "one phone per link");
        assert_eq!(ph.keys_for(&id), [[7; 32]], "its own now");
        assert!(ph.keys_for(&"cd".repeat(16)).is_empty(), "and nobody else's");
        // Kept across a restart, privately.
        let again = Phones::load(&dir);
        assert_eq!(again.list().phones[0].os, "android");
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(dir.join("phones.json")).unwrap().permissions().mode() & 0o777, 0o600);
        // The same phone pairing again replaces itself.
        offer(PAIR_TTL);
        assert_eq!(ph.keys_for(&id).len(), 2);
        ph.pairing.lock().unwrap().as_mut().unwrap().key = [8; 32];
        ph.admit(&id, 1, &hello(ClientKind::Phone)).unwrap();
        assert_eq!((ph.list().phones.len(), ph.keys_for(&id)), (1, vec![[8; 32]]));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
