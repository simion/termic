//! The direct path (docs/remote.md, "Direct path"): a phone that reached
//! this computer through the relay offers WebRTC over that connection
//! (`ClientMsg::P2pOffer`), this side answers, and once ICE punches through
//! both NATs the phone opens a second connection over the data channel. That
//! connection is served exactly like one from the LAN or the relay
//! (the desktop's `remote_server::serve_conn`, termic-server's `phones.rs`): the sealed handshake runs end to end over
//! it, so the data channel is only a pipe, and the trust model is the relay's.
//!
//! One thread per path runs str0m on one UDP socket (a host candidate and,
//! outside the e2e build, a server-reflexive one from our STUN). It blocks
//! on that socket with str0m's own deadline; a frame to send wakes it with
//! a one-byte datagram from a second socket (`Kick`), so nothing polls.
//!
//! A frame can be larger than an SCTP message, so frames travel as chunks of
//! at most `CHUNK` bytes behind a one-byte header, 1 on the last (`chunks`,
//! `Joiner`); the phone does the same (termic-mobile `p2p.ts`).

use std::collections::VecDeque;
use std::io::{self, ErrorKind};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::change::SdpOffer;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};
use crate::{FrameRead, FrameWrite, MAX_FRAME};

/// Where the host writes its log.
pub type Log = fn(&str);

/// termic-backend's STUN (`src/stun.rs`), UDP. Its own name, DNS only (grey
/// cloud): the relay's name is proxied by Cloudflare, which carries no UDP.
/// A name, not the address, so the server can move without a release.
const STUN: &str = "stun.termic.dev:3478";

/// STUN's IPv4 address, looked up now (our sockets are IPv4). None offline.
fn stun_addr() -> Option<SocketAddr> {
    use std::net::ToSocketAddrs;
    STUN.to_socket_addrs().ok()?.find(SocketAddr::is_ipv4)
}

/// The largest piece of a frame in one data channel message, header
/// included. Well under the 64 KiB browsers and react-native-webrtc take.
pub const CHUNK: usize = 16 * 1024;

/// Phones ping every 20 s; this much silence means the other end is gone.
const IDLE_TIMEOUT: Duration = Duration::from_secs(75);

/// A path whose data channel has not opened by now never will.
const OPEN_WITHIN: Duration = Duration::from_secs(20);

/// What phones are told to ask (`ServerMsg::Relay`): none in the e2e build,
/// which never leaves the machine.
pub fn stun_urls() -> Vec<String> {
    if cfg!(feature = "e2e") {
        Vec::new()
    } else {
        vec![format!("stun:{STUN}")]
    }
}

/// `frame` as data channel messages: byte 0 is 1 on the last, 0 before it.
pub fn chunks(frame: &[u8]) -> Vec<Vec<u8>> {
    let body = CHUNK - 1;
    let n = frame.len().div_ceil(body).max(1);
    (0..n)
        .map(|i| {
            let part = &frame[(i * body).min(frame.len())..((i + 1) * body).min(frame.len())];
            let mut m = Vec::with_capacity(part.len() + 1);
            m.push(u8::from(i + 1 == n));
            m.extend_from_slice(part);
            m
        })
        .collect()
}

/// Puts frames back together from `chunks`.
#[derive(Default)]
pub struct Joiner {
    buf: Vec<u8>,
}

impl Joiner {
    /// The whole frame once `msg` is its last chunk. A frame past
    /// `MAX_FRAME` is an error, as it is over a WebSocket.
    pub fn push(&mut self, msg: &[u8]) -> io::Result<Option<Vec<u8>>> {
        let Some((&last, part)) = msg.split_first() else {
            return Err(io::Error::new(ErrorKind::InvalidData, "empty chunk"));
        };
        if self.buf.len() + part.len() > MAX_FRAME {
            return Err(io::Error::new(ErrorKind::InvalidData, "frame too large"));
        }
        self.buf.extend_from_slice(part);
        Ok((last == 1).then(|| std::mem::take(&mut self.buf)))
    }
}

enum Cmd {
    Send(Vec<u8>),
    Close,
}

/// Wakes the str0m thread, which blocks on its UDP socket.
struct Kick {
    sock: UdpSocket,
    to: SocketAddr,
}

impl Kick {
    fn kick(&self) {
        let _ = self.sock.send_to(&[0], self.to);
    }
}

/// Frames from the phone, whole.
pub struct Reader {
    rx: mpsc::Receiver<Vec<u8>>,
}

impl FrameRead for Reader {
    fn recv(&mut self) -> io::Result<Option<Vec<u8>>> {
        match self.rx.recv_timeout(IDLE_TIMEOUT) {
            Ok(f) => Ok(Some(f)),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(io::Error::new(ErrorKind::TimedOut, "idle")),
            Err(mpsc::RecvTimeoutError::Disconnected) => Ok(None),
        }
    }
}

/// Frames to the phone; also ends the path (`Writer::kill`).
#[derive(Clone)]
pub struct Writer {
    tx: mpsc::Sender<Cmd>,
    kick: Arc<Kick>,
}

impl Writer {
    /// End the path: the reader sees the end, the thread stops.
    pub fn kill(&self) {
        let _ = self.tx.send(Cmd::Close);
        self.kick.kick();
    }
}

impl FrameWrite for Writer {
    fn send(&mut self, frame: &[u8]) -> io::Result<()> {
        self.tx.send(Cmd::Send(frame.to_vec())).map_err(|_| io::Error::new(ErrorKind::BrokenPipe, "direct path closed"))?;
        self.kick.kick();
        Ok(())
    }

    fn close(&mut self, _code: u16, _reason: &str) {
        self.kill();
    }
}

/// Answer a phone's offer: the SDP to send back. When the data channel
/// opens, `on_open` runs on a thread of its own with the connection (it
/// serves it; returning ends nothing, the phone or `Writer::kill` does).
pub fn answer(offer: &str, dlog: Log, on_open: impl FnOnce(Reader, Writer) + Send + 'static) -> Result<String, String> {
    // Which kinds of address the phone offered: with no srflx it never
    // reached STUN, and a host-only offer from a carrier network cannot work.
    dlog(&format!("[direct] offer: {}", candidate_kinds(offer)));
    let offer = SdpOffer::from_sdp_string(offer).map_err(|e| format!("bad offer: {e}"))?;
    let ip = local_ip();
    let socket = UdpSocket::bind(SocketAddr::new(ip, 0)).map_err(|e| e.to_string())?;
    let base = socket.local_addr().map_err(|e| e.to_string())?;
    let mut rtc = config().build(Instant::now());
    rtc.add_local_candidate(Candidate::host(base, "udp").map_err(|e| e.to_string())?);
    let mut srflx = false;
    if !cfg!(feature = "e2e") && !ip.is_loopback() {
        match stun(&socket) {
            Some(outside) => {
                if let Ok(c) = Candidate::server_reflexive(outside, base, "udp") {
                    rtc.add_local_candidate(c);
                    srflx = true;
                }
            }
            None => dlog("[direct] no answer from STUN: host candidate only"),
        }
    }
    dlog(&format!("[direct] ours: host{}", if srflx { ", srflx" } else { "" }));
    let answer = rtc.sdp_api().accept_offer(offer).map_err(|e| format!("offer refused: {e}"))?;
    let kick_sock = UdpSocket::bind(SocketAddr::new(ip, 0)).map_err(|e| e.to_string())?;
    let kick = Arc::new(Kick { to: base, sock: kick_sock });
    std::thread::Builder::new()
        .name("termic-direct".into())
        .spawn(move || {
            if let Err(e) = run(rtc, socket, kick, dlog, Box::new(on_open)) {
                dlog(&format!("[direct] ended: {e}"));
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(answer.to_sdp_string())
}

/// str0m with its crypto set per connection (aws-lc-rs, as rustls here),
/// not installed process-wide.
fn config() -> RtcConfig {
    static P: std::sync::OnceLock<Arc<str0m::crypto::CryptoProvider>> = std::sync::OnceLock::new();
    RtcConfig::new().set_crypto_provider(P.get_or_init(|| Arc::new(str0m::crypto::from_feature_flags())).clone())
}

/// The address this machine reaches the internet from: a UDP connect picks
/// the route and sends nothing. Loopback with no route (offline, CI).
fn local_ip() -> IpAddr {
    let route = || -> Option<IpAddr> {
        let s = UdpSocket::bind("0.0.0.0:0").ok()?;
        s.connect(stun_addr()?).ok()?;
        Some(s.local_addr().ok()?.ip())
    };
    if cfg!(feature = "e2e") {
        return IpAddr::V4(Ipv4Addr::LOCALHOST);
    }
    route().filter(|ip| !ip.is_unspecified()).unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

fn tx_id() -> Option<[u8; 12]> {
    use ring::rand::SecureRandom;
    let mut b = [0u8; 12];
    ring::rand::SystemRandom::new().fill(&mut b).ok().map(|()| b)
}

/// This socket's address as STUN sees it, asked from the socket itself so
/// the NAT mapping is the one the phone aims at. RFC 5389 Binding, IPv4.
fn stun(socket: &UdpSocket) -> Option<SocketAddr> {
    let tx = tx_id()?;
    let mut req = vec![0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42];
    req.extend_from_slice(&tx);
    socket.set_read_timeout(Some(Duration::from_millis(700))).ok()?;
    let mut buf = [0u8; 1500];
    let mut found = None;
    let to = stun_addr()?;
    for _ in 0..3 {
        if socket.send_to(&req, to).is_err() {
            break;
        }
        if let Ok((n, _)) = socket.recv_from(&mut buf) {
            found = parse_binding(&buf[..n], &tx);
            if found.is_some() {
                break;
            }
        }
    }
    let _ = socket.set_read_timeout(None);
    found
}

/// The XOR-MAPPED-ADDRESS (IPv4) of a Binding success for `tx`.
fn parse_binding(r: &[u8], tx: &[u8; 12]) -> Option<SocketAddr> {
    if r.len() < 20 || r[0..2] != [0x01, 0x01] || r[8..20] != tx[..] {
        return None;
    }
    let mut at = 20;
    while at + 4 <= r.len() {
        let kind = u16::from_be_bytes([r[at], r[at + 1]]);
        let len = u16::from_be_bytes([r[at + 2], r[at + 3]]) as usize;
        let v = r.get(at + 4..at + 4 + len)?;
        if kind == 0x0020 && len >= 8 && v[1] == 0x01 {
            let port = u16::from_be_bytes([v[2], v[3]]) ^ 0x2112;
            let ip = u32::from_be_bytes([v[4], v[5], v[6], v[7]]) ^ 0x2112_A442;
            return Some(SocketAddr::from((Ipv4Addr::from(ip), port)));
        }
        at += 4 + len.div_ceil(4) * 4;
    }
    None
}

type OnOpen = Box<dyn FnOnce(Reader, Writer) + Send>;

/// One path, then a polite end: SCTP shutdown and DTLS close_notify, so
/// the other side sees it at once rather than when ICE times out.
fn run(mut rtc: Rtc, socket: UdpSocket, kick: Arc<Kick>, dlog: Log, on_open: OnOpen) -> Result<(), String> {
    // str0m's clock starts on its first Timeout input: until then
    // poll_output says nothing is due, and the loop slept 20 s having sent
    // one packet. Behind a NAT that is fatal, since this side's checks are
    // what open it for the phone's (a phone on 4G: "sent 1, got 0").
    rtc.handle_input(Input::Timeout(Instant::now())).map_err(|e| e.to_string())?;
    let r = pump(&mut rtc, &socket, kick, dlog, on_open);
    if rtc.close().is_ok() {
        for _ in 0..64 {
            match rtc.poll_output() {
                Ok(Output::Transmit(t)) => {
                    let _ = socket.send_to(&t.contents, t.destination);
                }
                Ok(Output::Event(_)) => {}
                Ok(Output::Timeout(_)) | Err(_) => break,
            }
        }
    }
    r
}

/// The str0m loop for one path, until the phone goes, ICE gives up, the
/// connection is killed, or the channel never opens.
fn pump(rtc: &mut Rtc, socket: &UdpSocket, kick: Arc<Kick>, dlog: Log, on_open: OnOpen) -> Result<(), String> {
    let local = socket.local_addr().map_err(|e| e.to_string())?;
    let kick_from = kick.sock.local_addr().map_err(|e| e.to_string())?;
    let (cmd_tx, cmd_rx) = mpsc::channel::<Cmd>();
    let mut on_open = Some(on_open);
    let mut frames: Option<mpsc::Sender<Vec<u8>>> = None;
    let mut joiner = Joiner::default();
    let mut channel = None;
    let mut out: VecDeque<Vec<u8>> = VecDeque::new();
    let started = Instant::now();
    let (mut sent, mut got) = (0u32, 0u32);
    let mut buf = vec![0u8; 2048];
    loop {
        // Whatever the channel takes now; the rest waits for room.
        if let Some(mut ch) = channel.and_then(|id| rtc.channel(id)) {
            while let Some(m) = out.front() {
                match ch.write(true, m) {
                    Ok(true) => {
                        out.pop_front();
                    }
                    Ok(false) => break,
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        let deadline = match rtc.poll_output().map_err(|e| e.to_string())? {
            Output::Timeout(t) => t,
            Output::Transmit(t) => {
                sent += 1;
                let _ = socket.send_to(&t.contents, t.destination);
                continue;
            }
            Output::Event(e) => {
                if let Event::IceConnectionStateChange(st) = &e {
                    dlog(&format!("[direct] ice {st:?}"));
                }
                match e {
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected) => return Ok(()),
                    Event::ChannelOpen(id, _) if channel.is_none() => {
                        channel = Some(id);
                        if let Some(mut ch) = rtc.channel(id) {
                            ch.set_buffered_amount_low_threshold(CHUNK * 4);
                        }
                        let (tx, rx) = mpsc::channel();
                        frames = Some(tx);
                        let writer = Writer { tx: cmd_tx.clone(), kick: kick.clone() };
                        if let Some(f) = on_open.take() {
                            std::thread::spawn(move || f(Reader { rx }, writer));
                        }
                    }
                    Event::ChannelData(d) if Some(d.id) == channel => match joiner.push(&d.data) {
                        Ok(Some(frame)) => {
                            if frames.as_ref().is_none_or(|f| f.send(frame).is_err()) {
                                return Ok(());
                            }
                        }
                        Ok(None) => {}
                        Err(e) => return Err(e.to_string()),
                    },
                    Event::ChannelClose(id) if Some(id) == channel => return Ok(()),
                    // The phone closed the whole connection.
                    Event::Closed => return Ok(()),
                    _ => {}
                }
                continue;
            }
        };
        if channel.is_none() && started.elapsed() > OPEN_WITHIN {
            // How far it got: nothing back from the phone means its packets
            // never reached this socket (a NAT that did not open).
            return Err(format!("no direct path (sent {sent}, got {got} from the phone)"));
        }
        let wait = deadline.saturating_duration_since(Instant::now());
        if wait.is_zero() {
            rtc.handle_input(Input::Timeout(Instant::now())).map_err(|e| e.to_string())?;
            continue;
        }
        // Until the channel opens, also wake for OPEN_WITHIN.
        let wait = if channel.is_none() { wait.min(OPEN_WITHIN) } else { wait };
        socket.set_read_timeout(Some(wait)).map_err(|e| e.to_string())?;
        let input = match socket.recv_from(&mut buf) {
            Ok((_, from)) if from == kick_from => {
                for c in cmd_rx.try_iter() {
                    match c {
                        Cmd::Send(f) => out.extend(chunks(&f)),
                        Cmd::Close => return Ok(()),
                    }
                }
                continue;
            }
            Ok((n, source)) => match { got += 1; buf[..n].try_into() } {
                Ok(contents) => Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: local, contents }),
                Err(_) => continue,
            },
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => Input::Timeout(Instant::now()),
            Err(e) => return Err(e.to_string()),
        };
        rtc.handle_input(input).map_err(|e| e.to_string())?;
    }
}

/// A phone for tests, here and in termic-server's.
#[cfg(any(test, feature = "test-phone"))]
pub mod test_phone {
    use super::*;
    pub use str0m::change::SdpAnswer;
    pub use str0m::Event;

    /// The phone's side, as str0m: offers a data channel and pumps UDP.
    pub struct Phone {
        pub rtc: Rtc,
        pub sock: UdpSocket,
        local: SocketAddr,
    }

    impl Phone {
        #[allow(clippy::new_without_default)]
        pub fn new() -> (Phone, String, str0m::change::SdpPendingOffer, str0m::channel::ChannelId) {
            // Where this side binds too: a loopback socket cannot reach it.
            let sock = UdpSocket::bind(SocketAddr::new(local_ip(), 0)).unwrap();
            let local = sock.local_addr().unwrap();
            let mut rtc = config().build(Instant::now());
            rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
            let mut api = rtc.sdp_api();
            let id = api.add_channel("termic".into());
            let (offer, pending) = api.apply().unwrap();
            (Phone { rtc, sock, local }, offer.to_sdp_string(), pending, id)
        }

        /// Run until `done` says so, or fail after 10 s.
        pub fn pump(&mut self, mut done: impl FnMut(&mut Rtc, Option<Event>) -> bool) {
            let t0 = Instant::now();
            let mut buf = vec![0u8; 2048];
            loop {
                assert!(t0.elapsed() < Duration::from_secs(10), "timed out");
                match self.rtc.poll_output().unwrap() {
                    Output::Transmit(t) => {
                        self.sock.send_to(&t.contents, t.destination).unwrap();
                    }
                    Output::Event(e) => {
                        if done(&mut self.rtc, Some(e)) {
                            return;
                        }
                    }
                    Output::Timeout(t) => {
                        if done(&mut self.rtc, None) {
                            return;
                        }
                        let wait = t.saturating_duration_since(Instant::now()).clamp(Duration::from_millis(1), Duration::from_millis(50));
                        self.sock.set_read_timeout(Some(wait)).unwrap();
                        let input = match self.sock.recv_from(&mut buf) {
                            Ok((n, source)) => Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: self.local, contents: buf[..n].try_into().unwrap() }),
                            Err(_) => Input::Timeout(Instant::now()),
                        };
                        self.rtc.handle_input(input).unwrap();
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_phone::{Phone, SdpAnswer};
    use super::*;

    #[test]
    fn chunks_join_back_into_the_frame() {
        for len in [0, 1, CHUNK - 2, CHUNK - 1, CHUNK, 3 * (CHUNK - 1), 300_000] {
            let frame: Vec<u8> = (0..len).map(|i| (i * 7) as u8).collect();
            let parts = chunks(&frame);
            assert!(parts.iter().all(|p| p.len() <= CHUNK && !p.is_empty()), "len {len}");
            assert_eq!(parts.iter().filter(|p| p[0] == 1).count(), 1, "one last chunk, len {len}");
            let mut j = Joiner::default();
            let mut whole = None;
            for p in &parts {
                whole = j.push(p).unwrap();
            }
            assert_eq!(whole.as_deref(), Some(&frame[..]), "len {len}");
        }
    }

    #[test]
    fn a_joiner_refuses_an_empty_chunk_and_an_endless_frame() {
        assert!(Joiner::default().push(&[]).is_err());
        let mut j = Joiner::default();
        let part = vec![0u8; CHUNK];
        let mut refused = false;
        for _ in 0..(MAX_FRAME / (CHUNK - 1) + 2) {
            if j.push(&part).is_err() {
                refused = true;
                break;
            }
        }
        assert!(refused, "a frame that never ends is refused at MAX_FRAME");
    }

    /// Behind a NAT the phone's packets only get in once this side has sent
    /// its own: a phone that never answers must still get a steady stream of
    /// checks. Without a first tick it got one packet in 20 s.
    #[test]
    fn this_side_sends_its_checks_without_waiting_for_the_phone() {
        let (phone, offer, _pending, _) = Phone::new();
        answer(&offer, |_| {}, |_, _| {}).unwrap();
        // The phone never answers: count what arrives in 3 s.
        phone.sock.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
        let mut buf = [0u8; 2000];
        let (t0, mut n) = (Instant::now(), 0);
        while t0.elapsed() < Duration::from_secs(3) {
            if phone.sock.recv_from(&mut buf).is_ok() {
                n += 1;
            }
        }
        // 4 with the first tick (retries back off), 0 without it.
        assert!(n >= 3, "only {n} checks in 3 s");
    }

    /// The live server, by its name (needs the network, so ignored):
    /// `cargo test --lib stun_answers_by_name -- --ignored`.
    #[test]
    #[ignore]
    fn stun_answers_by_name() {
        let sock = UdpSocket::bind(SocketAddr::new(local_ip(), 0)).unwrap();
        let outside = stun(&sock).expect("no answer from stun.termic.dev");
        assert!(!outside.ip().is_unspecified() && !outside.ip().is_loopback(), "{outside}");
    }

    #[test]
    fn counts_the_kinds_of_candidate_in_an_offer_never_the_addresses() {
        let sdp = "v=0\r\na=candidate:1 1 udp 2122 10.0.0.5 50000 typ host\r\na=candidate:2 1 udp 1686 203.0.113.9 41234 typ srflx raddr 10.0.0.5 rport 50000\r\na=candidate:3 1 udp 2122 10.0.0.6 50001 typ host\r\n";
        assert_eq!(candidate_kinds(sdp), "2 host, 1 srflx");
        assert_eq!(candidate_kinds("v=0\r\n"), "no candidates");
    }

    #[test]
    fn reads_the_address_out_of_a_binding_success() {
        let tx = [9u8; 12];
        let mut r = vec![0x01, 0x01, 0x00, 0x0c, 0x21, 0x12, 0xA4, 0x42];
        r.extend_from_slice(&tx);
        r.extend_from_slice(&[0x00, 0x20, 0x00, 0x08, 0x00, 0x01]);
        r.extend_from_slice(&(41234u16 ^ 0x2112).to_be_bytes());
        r.extend_from_slice(&(u32::from(Ipv4Addr::new(203, 0, 113, 9)) ^ 0x2112_A442).to_be_bytes());
        assert_eq!(parse_binding(&r, &tx), Some("203.0.113.9:41234".parse().unwrap()));
        assert_eq!(parse_binding(&r, &[1u8; 12]), None, "another transaction");
        assert_eq!(parse_binding(&r[..20], &tx), None, "no address");
    }

    #[test]
    fn a_phone_reaches_this_side_over_the_data_channel_and_big_frames_survive() {
        let (mut phone, offer, pending, id) = Phone::new();
        // This side: echo every frame back, then end the path on "bye".
        let sdp = answer(&offer, |_| {}, |mut r, mut w| {
            while let Ok(Some(f)) = r.recv() {
                if f == b"bye" {
                    w.kill();
                    return;
                }
                w.send(&f).unwrap();
            }
        })
        .unwrap();
        phone.rtc.sdp_api().accept_answer(pending, SdpAnswer::from_sdp_string(&sdp).unwrap()).unwrap();

        let big: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let mut sent = false;
        let mut joiner = Joiner::default();
        let mut queue: VecDeque<Vec<u8>> = VecDeque::new();
        let mut echoed = None;
        phone.pump(|rtc, e| {
            match e {
                Some(Event::ChannelOpen(..)) if !sent => {
                    sent = true;
                    queue.extend(chunks(&big));
                }
                Some(Event::ChannelData(d)) => {
                    if let Some(f) = joiner.push(&d.data).unwrap() {
                        echoed = Some(f);
                        return true;
                    }
                }
                _ => {}
            }
            if let Some(mut ch) = rtc.channel(id) {
                while let Some(m) = queue.front() {
                    if ch.write(true, m).unwrap() {
                        queue.pop_front();
                    } else {
                        break;
                    }
                }
            }
            false
        });
        assert_eq!(echoed.as_deref(), Some(&big[..]), "300 KB there and back, whole");

        // "bye": this side kills the path, and the phone sees the channel go.
        for m in chunks(b"bye") {
            assert!(phone.rtc.channel(id).unwrap().write(true, &m).unwrap());
        }
        phone.pump(|_, e| matches!(e, Some(Event::Closed | Event::ChannelClose(_) | Event::IceConnectionStateChange(IceConnectionState::Disconnected))));
    }

    #[test]
    fn a_bad_offer_is_refused_with_a_reason() {
        let e = answer("not sdp", |_| {}, |_, _| {}).unwrap_err();
        assert!(e.starts_with("bad offer"), "{e}");
    }
}

/// "2 host, 1 srflx": the kinds of candidate in an SDP, never the addresses.
fn candidate_kinds(sdp: &str) -> String {
    let mut kinds: Vec<(String, usize)> = Vec::new();
    for line in sdp.lines().filter(|l| l.starts_with("a=candidate:")) {
        let kind = line.split_whitespace().skip_while(|w| *w != "typ").nth(1).unwrap_or("?").to_string();
        match kinds.iter_mut().find(|(k, _)| *k == kind) {
            Some((_, n)) => *n += 1,
            None => kinds.push((kind, 1)),
        }
    }
    if kinds.is_empty() {
        return "no candidates".into();
    }
    kinds.iter().map(|(k, n)| format!("{n} {k}")).collect::<Vec<_>>().join(", ")
}
