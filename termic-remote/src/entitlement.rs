//! Entitlement tokens (docs/remote.md, Push and Relay): what a phone sends
//! in `push_reg` to say its person may use termic.dev's push and relay.
//! Checked offline by every host (a desktop, a termic-server), as the phone
//! and termic.dev check it.
//!
//! ```text
//! token   = b64url(payload_json) "." b64url(ed25519 signature over the b64url payload bytes)
//! payload = { "sub": "...", "ent": ["relay","push"], "exp": <unix seconds>, "prod": "..." }
//! ```
//!
//! Valid = the signature checks AND `exp` is in the future AND `ent` holds
//! the feature.

use serde::Deserialize;

/// termic.dev's ed25519 public key (raw 32 bytes, base64url).
pub const PUBLIC_KEY: &str = "XR-JQ5AidZgpV81fnUS5OeDkI_K99ArQ079FacPdRrc";

pub const PUSH: &str = "push";
pub const RELAY: &str = "relay";

#[derive(Deserialize)]
struct Payload {
    #[serde(default)]
    ent: Vec<String>,
    exp: i64,
}

pub fn now_s() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Whether `token` grants `feature` now.
pub fn valid(token: &str, feature: &str) -> bool {
    crate::unb64url(PUBLIC_KEY).and_then(|k| expiry_with(token, feature, &k)).is_some_and(|exp| exp > now_s())
}

/// When `token`, signed by `public_key`'s owner, stops granting `feature`,
/// expired or not; None when it is not a genuine token for it.
pub fn expiry_with(token: &str, feature: &str, public_key: &[u8]) -> Option<i64> {
    let (payload_b64, sig_b64) = token.trim().split_once('.')?;
    let sig = crate::unb64url(sig_b64)?;
    let key = ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key);
    key.verify(payload_b64.as_bytes(), &sig).ok()?;
    let p = crate::unb64url(payload_b64).and_then(|b| serde_json::from_slice::<Payload>(&b).ok())?;
    p.ent.iter().any(|e| e == feature).then_some(p.exp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shipped_key_is_32_bytes_and_refuses_what_it_did_not_sign() {
        assert_eq!(crate::unb64url(PUBLIC_KEY).unwrap().len(), 32);
        let p = crate::b64url(br#"{"ent":["push"],"exp":99999999999}"#);
        assert!(!valid(&format!("{p}.{}", crate::b64url(&[0u8; 64])), PUSH));
        assert!(!valid("", PUSH) && !valid("a.b", PUSH));
    }
}
