//! One push notification, sealed to the phone (docs/remote.md, "Push"):
//! what a desktop or a termic-server posts to termic.dev for one phone.
//! termic.dev, Apple and Google see ciphertext, the kind and an opaque
//! collapse id.

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN};
use serde::Serialize;

pub const HOST: &str = "api.termic.dev";
pub const PATH: &str = "/v1/push";

#[derive(Serialize, Debug, PartialEq)]
pub struct Body<'a> {
    pub handle: &'a str,
    pub ent: &'a str,
    pub kind: &'a str,
    pub collapse: String,
    /// The sending computer's id: which of the phone's keys opens `ct`.
    pub c: &'a str,
    pub ct: String,
}

/// The request for one phone: its `handle`, `key` (base64url, 32 bytes) and
/// `ent` as its `push_reg` gave them. None for a damaged key. The caller
/// checks that `ent` grants push.
#[allow(clippy::too_many_arguments)]
pub fn body<'a>(handle: &'a str, key: &str, ent: &'a str, computer: &'a str, title: &str, text: &str, task: &str, attention: bool) -> Option<Body<'a>> {
    let key = crate::unb64url(key).filter(|k| k.len() == 32)?;
    let ct = seal(&key, title, text, task)?;
    Some(Body { handle, ent, kind: if attention { "attention" } else { "done" }, collapse: collapse(&key, task), c: computer, ct })
}

/// `b64url(nonce(12) || ChaCha20-Poly1305(key, json) || tag(16))` of
/// `{"title","body","task"}`: the layout CryptoKit's
/// `ChaChaPoly.SealedBox(combined:)` reads. None for a damaged key.
pub fn seal(key: &[u8], title: &str, body: &str, task: &str) -> Option<String> {
    let key = LessSafeKey::new(UnboundKey::new(&CHACHA20_POLY1305, key).ok()?);
    let nonce = crate::seal::random_bytes::<NONCE_LEN>();
    let mut buf = serde_json::to_vec(&serde_json::json!({ "title": title, "body": body, "task": task })).ok()?;
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut buf).ok()?;
    let mut out = nonce.to_vec();
    out.extend_from_slice(&buf);
    Some(crate::b64url(&out))
}

/// One collapse id per (phone, task), so a newer push replaces an older one
/// on the lock screen. Opaque to the relay: it cannot read the task id.
pub fn collapse(key: &[u8], task: &str) -> String {
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    ctx.update(key);
    ctx.update(task.as_bytes());
    crate::b64url(ctx.finish().as_ref())[..22].to_string()
}
