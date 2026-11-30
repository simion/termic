//! The stream's Noise handshake (<https://noiseprotocol.org>, #478), by the
//! `snow` crate: `Noise_NNpsk0_25519_ChaChaPoly_SHA256`, the pair key as the
//! pre-shared key.
//!
//! ```text
//! host   -> client  host_salt (16 B, clear: the same first frame as ever)
//! client -> host    'N' || client_id (16 B raw) || [psk, e]   (48 B)
//! host   -> client  [e, ee]                                   (48 B)
//! client -> host    sealed hello, and the stream as before
//! ```
//!
//! - The psk proves both ends hold the pair key; the ephemeral exchange gives
//!   each connection keys the pair key alone cannot rebuild, so a key stolen
//!   later opens no recording (forward secrecy, which `seal` never had).
//! - The prologue binds the protocol, both ids and the host's salt: a first
//!   message recorded from another connection is refused.
//! - A Noise message holds at most 65535 bytes and a stream message may hold
//!   16 MB, so a message is sent as chunks: `1` before the last, `0` before
//!   the others, each its own Noise message. The nonces are Noise's own
//!   counters, so a dropped, repeated or reordered chunk ends the connection.

use std::io;
use std::sync::Arc;

use snow::{HandshakeState, StatelessTransportState};

use crate::seal::{KEY_LEN, SALT_LEN};
use crate::MAX_FRAME;

const PARAMS: &str = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
const MARK: u8 = b'N';
const TAG: usize = 16;
const HS_LEN: usize = 32 + TAG;
/// What a client's first frame is, when it speaks Noise (a `seal` one is 32).
pub const FIRST_LEN: usize = 1 + 16 + HS_LEN;
/// Plaintext per chunk, after its one-byte flag.
const CHUNK: usize = 65535 - TAG - 1;

fn bad(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, why.to_string())
}

fn state(key: &[u8; KEY_LEN], salt: &[u8; SALT_LEN], host_id: &str, client_id: &str, initiator: bool) -> Result<HandshakeState, snow::Error> {
    let mut prologue = format!("termic-noise-v1|{host_id}|{client_id}|").into_bytes();
    prologue.extend_from_slice(salt);
    let b = snow::Builder::new(PARAMS.parse()?).prologue(&prologue)?.psk(0, key)?;
    if initiator { b.build_initiator() } else { b.build_responder() }
}

/// The client id and the Noise message of a client's first frame, if it is one.
pub fn parse_first(frame: &[u8]) -> Option<([u8; 16], &[u8])> {
    (frame.len() == FIRST_LEN && frame[0] == MARK).then(|| (frame[1..17].try_into().expect("16 bytes"), &frame[17..]))
}

pub struct ClientStart(HandshakeState);

/// The client's first frame, and what finishes the handshake.
pub fn client_start(key: &[u8; KEY_LEN], salt: &[u8; SALT_LEN], host_id: &str, client_id: &str, id: &[u8; 16]) -> io::Result<(Vec<u8>, ClientStart)> {
    let mut hs = state(key, salt, host_id, client_id, true).map_err(io::Error::other)?;
    let mut frame = vec![MARK];
    frame.extend_from_slice(id);
    let mut buf = [0u8; HS_LEN];
    let n = hs.write_message(&[], &mut buf).map_err(io::Error::other)?;
    frame.extend_from_slice(&buf[..n]);
    Ok((frame, ClientStart(hs)))
}

impl ClientStart {
    pub fn finish(mut self, reply: &[u8]) -> io::Result<(Sender, Receiver)> {
        self.0.read_message(reply, &mut [0u8; HS_LEN]).map_err(|_| bad("the host's answer did not check out"))?;
        split(self.0)
    }
}

/// The host's side of a client's first message under `key`; None when this is
/// not the key it was made with.
pub fn host_reply(key: &[u8; KEY_LEN], salt: &[u8; SALT_LEN], host_id: &str, client_id: &str, msg: &[u8]) -> io::Result<Option<(Vec<u8>, Sender, Receiver)>> {
    let mut hs = state(key, salt, host_id, client_id, false).map_err(io::Error::other)?;
    if hs.read_message(msg, &mut [0u8; HS_LEN]).is_err() {
        return Ok(None);
    }
    let mut reply = vec![0u8; HS_LEN];
    let n = hs.write_message(&[], &mut reply).map_err(io::Error::other)?;
    reply.truncate(n);
    let (tx, rx) = split(hs)?;
    Ok(Some((reply, tx, rx)))
}

fn split(hs: HandshakeState) -> io::Result<(Sender, Receiver)> {
    let t = Arc::new(hs.into_stateless_transport_mode().map_err(io::Error::other)?);
    Ok((Sender { t: t.clone(), n: 0 }, Receiver { t, n: 0, part: Vec::new() }))
}

pub struct Sender {
    t: Arc<StatelessTransportState>,
    n: u64,
}

impl Sender {
    /// `plain` as the frames to send, in order.
    pub fn seal(&mut self, plain: &[u8]) -> io::Result<Vec<Vec<u8>>> {
        let count = plain.len().div_ceil(CHUNK).max(1);
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let piece = &plain[i * CHUNK..plain.len().min((i + 1) * CHUNK)];
            let mut p = Vec::with_capacity(piece.len() + 1);
            p.push((i + 1 == count) as u8);
            p.extend_from_slice(piece);
            let mut f = vec![0u8; p.len() + TAG];
            let n = self.t.write_message(self.n, &p, &mut f).map_err(io::Error::other)?;
            f.truncate(n);
            // u64 frames will not run out; refuse to wrap rather than reuse a nonce.
            self.n = self.n.checked_add(1).ok_or_else(|| io::Error::other("frame counter exhausted"))?;
            out.push(f);
        }
        Ok(out)
    }
}

pub struct Receiver {
    t: Arc<StatelessTransportState>,
    n: u64,
    part: Vec<u8>,
}

impl Receiver {
    /// A whole message, or None while more of it is to come.
    pub fn open(&mut self, frame: &[u8]) -> io::Result<Option<Vec<u8>>> {
        let broken = || io::Error::new(io::ErrorKind::InvalidData, "a frame failed to open");
        let mut p = vec![0u8; frame.len()];
        let n = self.t.read_message(self.n, frame, &mut p).map_err(|_| broken())?;
        self.n = self.n.checked_add(1).ok_or_else(broken)?;
        let (&last, body) = p[..n].split_first().ok_or_else(broken)?;
        if last > 1 || self.part.len() + body.len() > MAX_FRAME {
            return Err(broken());
        }
        self.part.extend_from_slice(body);
        Ok((last == 1).then(|| std::mem::take(&mut self.part)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const CLIENT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const SALT: [u8; 16] = [1; 16];

    type Ends = ((Sender, Receiver), (Sender, Receiver));
    fn connect(client_key: [u8; 32], host_key: [u8; 32], salt: [u8; 16], host_id: &str) -> Option<Ends> {
        let (first, cs) = client_start(&client_key, &SALT, HOST, CLIENT, &[0xbb; 16]).unwrap();
        let (id, msg) = parse_first(&first).unwrap();
        assert_eq!(id, [0xbb; 16]);
        let (reply, tx, rx) = host_reply(&host_key, &salt, host_id, CLIENT, msg).unwrap()?;
        Some(((tx, rx), cs.finish(&reply).unwrap()))
    }

    #[test]
    fn messages_flow_both_ways_whatever_their_size() {
        let ((mut htx, mut hrx), (mut ctx, mut crx)) = connect([9; 32], [9; 32], SALT, HOST).unwrap();
        for len in [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK, 400_000] {
            let m: Vec<u8> = (0..len).map(|i| i as u8).collect();
            for (tx, rx) in [(&mut ctx, &mut hrx), (&mut htx, &mut crx)] {
                let frames = tx.seal(&m).unwrap();
                let (last, rest) = frames.split_last().unwrap();
                for f in rest {
                    assert!(f.len() <= 65535);
                    assert_eq!(rx.open(f).unwrap(), None);
                }
                assert_eq!(rx.open(last).unwrap().unwrap(), m);
            }
        }
    }

    #[test]
    fn a_wrong_key_another_host_or_a_replay_is_refused() {
        assert!(connect([9; 32], [9; 32], SALT, HOST).is_some());
        assert!(connect([9; 32], [8; 32], SALT, HOST).is_none(), "wrong key");
        assert!(connect([9; 32], [9; 32], SALT, CLIENT).is_none(), "another host");
        assert!(connect([9; 32], [9; 32], [2; 16], HOST).is_none(), "a first message from another connection");
    }

    #[test]
    fn a_dropped_repeated_reflected_or_changed_frame_ends_it() {
        let ends = || connect([9; 32], [9; 32], SALT, HOST).unwrap();
        let ((_, mut hrx), (mut ctx, mut crx)) = ends();
        let a = ctx.seal(b"a").unwrap().remove(0);
        let b = ctx.seal(b"b").unwrap().remove(0);
        assert!(crx.open(&a).is_err(), "reflected");
        assert!(hrx.open(&b).is_err(), "out of order");
        assert!(hrx.open(&a).is_ok());
        assert!(hrx.open(&a).is_err(), "repeated");
        let ((_, mut hrx), (mut ctx, _)) = ends();
        let mut f = ctx.seal(b"send rm -rf").unwrap().remove(0);
        f[0] ^= 1;
        assert!(hrx.open(&f).is_err(), "changed");
        assert!(hrx.open(&[]).is_err(), "empty");
    }

    #[test]
    fn chunks_without_an_end_stop_at_the_frame_limit() {
        let ((_, mut hrx), (ctx, _)) = connect([9; 32], [9; 32], SALT, HOST).unwrap();
        let mut p = vec![0u8; CHUNK + 1];
        p[0] = 0;
        let mut n = 0;
        loop {
            let mut f = vec![0u8; p.len() + TAG];
            ctx.t.write_message(n, &p, &mut f).unwrap();
            n += 1;
            if hrx.open(&f).is_err() {
                break;
            }
            assert!((n as usize) * CHUNK <= MAX_FRAME, "kept buffering past the limit");
        }
    }

    /// Two connections under one pair key share nothing: what one sealed, the
    /// other's keys do not open.
    #[test]
    fn every_connection_has_its_own_keys() {
        let (_, (mut a, _)) = connect([9; 32], [9; 32], SALT, HOST).unwrap();
        let ((_, mut rx), _) = connect([9; 32], [9; 32], SALT, HOST).unwrap();
        assert!(rx.open(&a.seal(b"x").unwrap()[0]).is_err());
    }
}
