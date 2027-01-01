//! The link a phone pairs with (docs/remote.md, "Pairing a phone"), made by
//! a desktop or a termic-server. Read by the phone app; additive like the
//! stream: unknown parameters are ignored there.
//!
//! A web address, not the app's `termic-remote://` scheme: scanned with a
//! phone camera, it opens Termic Remote when installed (universal links /
//! app links, verified by termic.dev/.well-known) and termic.dev/remote/pair
//! otherwise, which opens the app or its store. The app's scanner reads any
//! link ending in `pair?` with this query, so older apps pair from it too.
//! Nothing reaches termic.dev when the app opens it; a browser fallback
//! loads a static page, and the key stays in the query.

/// `v` link version, `h` addresses to try in order (comma-separated
/// host:port), `id` this machine's id, `m` its name, `k` the 256-bit key
/// (base64url), `n` 1: this machine speaks Noise, so the first connection
/// already does, `r` (when given) where it waits on the relay, so a phone
/// that is not on its network can still make that first connection.
///
/// The link is a secret: it carries the key.
pub fn link(addresses: &[String], id: &str, name: &str, key: &[u8; 32], relay: Option<&str>) -> String {
    let mut out = format!(
        "https://termic.dev/remote/pair?v=1&h={}&id={id}&m={}&n=1&k={}",
        encode(&addresses.join(",")),
        encode(name),
        crate::b64url(key),
    );
    if let Some(r) = relay {
        out.push_str("&r=");
        out.push_str(&encode(r));
    }
    out
}

/// Percent-encode everything but ASCII letters and digits.
fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_link_escapes_what_it_carries() {
        let l = link(&["192.168.1.20:23620".into(), "100.64.0.7:23620".into()], &"a".repeat(32), "Bob's box", &[0; 32], Some("Ab-9_z"));
        assert_eq!(
            l,
            format!("https://termic.dev/remote/pair?v=1&h=192%2E168%2E1%2E20%3A23620%2C100%2E64%2E0%2E7%3A23620&id={}&m=Bob%27s%20box&n=1&k={}&r=Ab%2D9%5Fz", "a".repeat(32), "A".repeat(43))
        );
        assert!(!link(&[], "x", "y", &[0; 32], None).contains("&r="));
    }
}
