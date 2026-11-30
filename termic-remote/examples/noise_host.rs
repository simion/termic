//! A Noise host over stdio, one hex frame per line, for checking the phone's
//! own implementation against this one (termic-mobile, src/noise.test.ts).
//! Sends the salt, answers the handshake, then echoes every message.
use std::io::{BufRead, Write};
use termic_remote::noise;

fn main() {
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    let un = |s: &str| (0..s.len() / 2).map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap()).collect::<Vec<u8>>();
    let put = |s: &str| { println!("{s}"); std::io::stdout().flush().unwrap() };
    let a: Vec<String> = std::env::args().collect();
    let (key, host, client) = (un(&a[1]).try_into().unwrap(), &a[2], &a[3]);
    let salt = termic_remote::seal::random_bytes::<16>();
    put(&hex(&salt));
    let mut lines = std::io::stdin().lock().lines().map(|l| un(l.unwrap().trim()));
    let first = lines.next().unwrap();
    let Some((_, msg)) = noise::parse_first(&first) else { return put("refused") };
    let Some((reply, mut tx, mut rx)) = noise::host_reply(&key, &salt, host, client, msg).unwrap() else { return put("refused") };
    put(&hex(&reply));
    for f in lines {
        match rx.open(&f) {
            Ok(None) => {}
            Ok(Some(m)) => tx.seal(&m).unwrap().iter().for_each(|f| put(&hex(f))),
            Err(_) => return put("refused"),
        }
    }
}
