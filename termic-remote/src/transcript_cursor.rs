//! Cursor's CLI agent (`cursor-agent`, Termic's "cursor") transcripts as
//! turns, for a remote client's chat view. A chat lives in
//! `~/.cursor/chats/<md5 of cwd>/<chat id>/`: `meta.json` names its `cwd`,
//! `store.db` is SQLite with a `meta` table (key "0": hex of a JSON object
//! whose `latestRootBlobId` names the conversation's root) and a `blobs`
//! table of content-addressed blobs (sha256 hex ids). The root is a
//! protobuf whose field 1 lists, in order, the ids of the conversation's
//! messages, each a JSON blob in the AI SDK's message shape (`role`,
//! `content` as a string or typed parts). Read from cursor-agent
//! 2026.10.01. Despite a `blobEncryptionKey` in the meta, the blobs were
//! plaintext there.
//!
//! The chat id is the `conversation_id` Cursor's hooks report, and the
//! name of the `agent-transcripts/<id>/` export Cursor also writes.

use std::path::{Path, PathBuf};

use crate::transcript::{bounded, TRANSCRIPT_TURNS};
use crate::transcript_grok::{plain_id, summary, write_diff};
use crate::wire::Turn;

/// Cursor's messages (JSON, in order) -> turns. System messages, Cursor's
/// summaries and reasoning are left out. A person's prompt is the inside
/// of its `<user_query>`, its time from the `<timestamp>` Cursor writes
/// beside it; a user message with no query (the `<user_info>`/`<rules>`
/// preamble, reminders) is Cursor's, not theirs. Tool calls are AI SDK
/// `tool-call` parts, their results `tool-result` parts of a `tool`
/// message, matched by `toolCallId`.
pub fn parse_cursor_messages<'a>(messages: impl IntoIterator<Item = &'a str>) -> Vec<Turn> {
    let mut out: Vec<Turn> = Vec::new();
    let mut calls: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut done: std::collections::HashSet<String> = std::collections::HashSet::new();
    for m in messages {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(m) else { continue };
        if v.pointer("/providerOptions/cursor/isSummary").and_then(|b| b.as_bool()) == Some(true) {
            continue;
        }
        let role = v.get("role").and_then(|r| r.as_str()).unwrap_or("");
        let parts: Vec<serde_json::Value> = match v.get("content") {
            Some(serde_json::Value::String(s)) => vec![serde_json::json!({ "type": "text", "text": s })],
            Some(serde_json::Value::Array(a)) => a.clone(),
            _ => continue,
        };
        for p in &parts {
            let s = |k: &str| p.get(k).and_then(|x| x.as_str()).unwrap_or("");
            match (role, s("type")) {
                ("user", "text") => {
                    let text = s("text");
                    let Some(query) = between(text, "<user_query>", "</user_query>") else { continue };
                    let ts = between(text, "<timestamp>", "</timestamp>").and_then(cursor_time);
                    push(&mut out, Turn { role: "user".into(), text: query.trim().into(), ts, ..Default::default() });
                }
                ("assistant", "text") => push(&mut out, Turn { role: "assistant".into(), text: s("text").trim().into(), ..Default::default() }),
                ("assistant", "tool-call") => {
                    // AI SDK v4 calls it `args`, v5 `input`.
                    let args = p.get("args").or(p.get("input"));
                    calls.insert(s("toolCallId").to_string(), out.len());
                    out.push(Turn { role: "tool".into(), text: summary(args), tool: Some(s("toolName").to_string()), detail: write_diff(args), ..Default::default() });
                }
                ("tool", "tool-result") => {
                    done.insert(s("toolCallId").to_string());
                    if let Some(t) = calls.get(s("toolCallId")).and_then(|&i| out.get_mut(i)).filter(|t| t.detail.is_none()) {
                        t.detail = result_text(p.get("result").or(p.get("output")));
                    }
                }
                _ => {}
            }
        }
    }
    for (id, &i) in &calls {
        if !done.contains(id) {
            out[i].pending = true;
        }
    }
    let skip = out.len().saturating_sub(TRANSCRIPT_TURNS);
    out.drain(..skip);
    out
}

fn push(out: &mut Vec<Turn>, t: Turn) {
    if !t.text.is_empty() {
        out.push(t);
    }
}

/// The text between the first `open` and the next `close`.
fn between<'a>(s: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = s.find(open)? + open.len();
    Some(&s[start..start + s[start..].find(close)?])
}

/// A tool result as text: a string, AI SDK v5's `{type, value}`, or any
/// other JSON as JSON.
// shortcut: unmeasured, no Cursor session with tool calls was available to read; check against a real one.
fn result_text(r: Option<&serde_json::Value>) -> Option<String> {
    let r = r?;
    let r = r.get("value").filter(|_| r.get("type").is_some()).unwrap_or(r);
    match r {
        serde_json::Value::String(s) => bounded(shell_output(s).unwrap_or(s)),
        serde_json::Value::Null => None,
        other => bounded(&serde_json::to_string_pretty(other).ok()?),
    }
}

/// Shell's result as cursor-agent 2026.12.02 writes it: "Exit code: 0\n\n
/// Command output:\n\n```\n<output>\n```\n\nCommand completed in 432 ms.
/// ..." The output alone, as other agents' chats show it.
fn shell_output(s: &str) -> Option<&str> {
    let rest = s.strip_prefix("Exit code: ")?.split_once("Command output:\n\n```\n")?.1;
    Some(rest.rsplit_once("\n```")?.0.trim_end())
}

/// Cursor's `<timestamp>` ("Friday, Oct 2, 2026, 5:12 PM (UTC+3)") as ISO
/// 8601 with its offset ("2026-10-02T17:12:00+03:00"). None for any other shape.
fn cursor_time(s: &str) -> Option<String> {
    let mut it = s.trim().split(", ").skip(1);
    let (mon, day) = it.next()?.split_once(' ')?;
    let year: u32 = it.next()?.parse().ok()?;
    let (clock, zone) = it.next()?.split_once(" (UTC")?;
    let (hm, ampm) = clock.split_once(' ')?;
    let (h, mi) = hm.split_once(':')?;
    let (h, mi, day): (u32, u32, u32) = (h.parse().ok()?, mi.parse().ok()?, day.parse().ok()?);
    let h = match ampm {
        "AM" => h % 12,
        "PM" => h % 12 + 12,
        _ => return None,
    };
    let m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].iter().position(|x| *x == mon)? + 1;
    let zone = zone.strip_suffix(')')?;
    let offset = if zone.is_empty() {
        "Z".to_string()
    } else {
        let (sign, rest) = zone.split_at(1);
        let (oh, om) = rest.split_once(':').unwrap_or((rest, "0"));
        let (oh, om): (u32, u32) = (oh.parse().ok()?, om.parse().ok()?);
        if !matches!(sign, "+" | "-") {
            return None;
        }
        format!("{sign}{oh:02}:{om:02}")
    };
    Some(format!("{year:04}-{m:02}-{day:02}T{h:02}:{mi:02}:00{offset}"))
}

/// The task's Cursor chat under `chats` (`~/.cursor/chats`): the one named
/// `session_id`, else the most recently updated whose `meta.json` names
/// `cwd`. The chat's directory, which holds `store.db`.
pub fn cursor_chat(chats: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Option<PathBuf> {
    if session_id.is_some_and(|id| !plain_id(id)) {
        return None;
    }
    let mut best: Option<(i64, PathBuf)> = None;
    for proj in std::fs::read_dir(chats).ok()?.flatten() {
        for chat in std::fs::read_dir(proj.path()).into_iter().flatten().flatten() {
            let dir = chat.path();
            if !dir.join("store.db").is_file() {
                continue;
            }
            if let Some(id) = session_id {
                if chat.file_name().to_str() == Some(id) {
                    return Some(dir);
                }
                continue;
            }
            let Some(meta) = std::fs::read(dir.join("meta.json")).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()) else { continue };
            if meta.get("cwd").and_then(|c| c.as_str()) != Some(cwd) {
                continue;
            }
            let at = meta.get("updatedAtMs").and_then(|t| t.as_i64()).unwrap_or(0);
            if at < crate::transcript::since_us(since) / 1000 {
                continue;
            }
            if best.as_ref().is_none_or(|(b, _)| at > *b) {
                best = Some((at, dir));
            }
        }
    }
    best.map(|(_, d)| d)
}

/// The conversation's messages (JSON, in order) out of a chat's store.db.
/// Read-only: cursor-agent may be writing it (WAL).
fn cursor_messages(db: &Path) -> Result<Vec<String>, String> {
    use rusqlite::{OpenFlags, OptionalExtension};
    let con = rusqlite::Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("could not open the chat ({e})"))?;
    let bad = |e: rusqlite::Error| format!("not a chat cursor-agent can be read from ({e})");
    let meta: String = con.query_row("SELECT value FROM meta WHERE key = '0'", [], |r| r.get(0)).map_err(bad)?;
    let meta = hex(&meta).and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()).ok_or("the chat's metadata is not readable")?;
    let root_id = meta.get("latestRootBlobId").and_then(|r| r.as_str()).ok_or("the chat has no conversation yet")?;
    let mut blob = con.prepare("SELECT data FROM blobs WHERE id = ?1").map_err(bad)?;
    let mut get = |id: &str| blob.query_row([id], |r| r.get::<_, Vec<u8>>(0)).optional().ok().flatten();
    let root = get(root_id).ok_or("the chat's conversation is missing")?;
    // shortcut: messages compacted into `summaryArchives` are not read, only what the root still lists; read the archives if older history matters.
    Ok(crate::pb::get(&root, &[1])
        .into_iter()
        .filter(|id| id.len() == 32)
        .filter_map(|id| get(&id.iter().map(|b| format!("{b:02x}")).collect::<String>()))
        .filter_map(|b| String::from_utf8(b).ok())
        .collect())
}

pub(crate) fn hex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    (s.len() % 2 == 0).then(|| (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect())?
}

/// A task's Cursor conversation, from `home`.
pub fn read_cursor(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    let dir = cursor_chat(&home.join(".cursor").join("chats"), cwd, session_id, since).ok_or("no Cursor chat for this task yet (has the agent replied?)")?;
    let msgs = cursor_messages(&dir.join("store.db"))?;
    Ok(parse_cursor_messages(msgs.iter().map(String::as_str)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shape of cursor-agent's messages (retyped, synthetic).
    fn sample() -> Vec<String> {
        [
            serde_json::json!({ "role": "system", "content": "You are an AI coding assistant" }),
            serde_json::json!({ "role": "user", "content": "<user_info>\nOS Version: darwin\n</user_info>\n<rules>\nbe nice\n</rules>" }),
            serde_json::json!({ "role": "user", "content": [{ "type": "text", "text": "<timestamp>Friday, Oct 2, 2026, 5:12 PM (UTC+3)</timestamp>\n<user_query>\nlist and edit\n</user_query>" }] }),
            serde_json::json!({ "role": "assistant", "content": [
                { "type": "reasoning", "text": "secret thoughts" },
                { "type": "text", "text": "On it." },
                { "type": "tool-call", "toolCallId": "t1", "toolName": "Shell", "args": { "command": "ls" } },
                { "type": "tool-call", "toolCallId": "t2", "toolName": "StrReplace", "args": { "file_path": "README.md", "old_string": "# t", "new_string": "# t\nhello" } },
                { "type": "tool-call", "toolCallId": "t3", "toolName": "Read", "input": { "path": "a.rs" } }
            ] }),
            serde_json::json!({ "role": "tool", "content": [
                { "type": "tool-result", "toolCallId": "t1", "toolName": "Shell", "result": "README.md\n" },
                { "type": "tool-result", "toolCallId": "t2", "toolName": "StrReplace", "result": { "ok": true } }
            ] }),
            serde_json::json!({ "role": "assistant", "content": [{ "type": "text", "text": "DONE" }] }),
            serde_json::json!({ "role": "user", "content": [{ "type": "text", "text": "summary of earlier" }], "providerOptions": { "cursor": { "isSummary": true } } }),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect()
    }

    #[test]
    fn cursor_messages_read_as_turns() {
        let msgs = sample();
        let t = parse_cursor_messages(msgs.iter().map(String::as_str).chain(["not json"]));
        let rows: Vec<(&str, &str, Option<&str>)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.tool.as_deref())).collect();
        assert_eq!(
            rows,
            vec![
                ("user", "list and edit", None),
                ("assistant", "On it.", None),
                ("tool", "ls", Some("Shell")),
                ("tool", "README.md", Some("StrReplace")),
                ("tool", "a.rs", Some("Read")),
                ("assistant", "DONE", None),
            ]
        );
        assert_eq!(t[0].ts.as_deref(), Some("2026-10-02T17:12:00+03:00"));
        assert_eq!(t[2].detail.as_deref(), Some("README.md"));
        let wrapped = "Exit code: 0\n\nCommand output:\n\n```\nlab-ok\n\n```\n\nCommand completed in 432 ms.\n\nShell state (cwd, env vars) persists for subsequent calls.";
        assert_eq!(result_text(Some(&serde_json::json!(wrapped))).as_deref(), Some("lab-ok"), "Shell's wrapper is not its output");
        assert_eq!(t[3].detail.as_deref(), Some("-# t\n+# t\n+hello"), "an edit keeps its diff over its result");
        assert_eq!(t.iter().map(|t| t.pending).collect::<Vec<_>>(), [false, false, false, false, true, false]);
    }

    #[test]
    fn cursor_timestamps_parse_or_are_left_out() {
        assert_eq!(cursor_time("Monday, Jan 5, 2026, 12:05 AM (UTC-4:30)").as_deref(), Some("2026-01-05T00:05:00-04:30"));
        assert_eq!(cursor_time("Monday, Jan 5, 2026, 12:05 PM (UTC)").as_deref(), Some("2026-01-05T12:05:00Z"));
        assert_eq!(cursor_time("yesterday"), None);
    }

    #[test]
    fn a_cursor_chat_is_found_and_read_from_its_store() {
        use crate::pb::enc::ld;
        let home = std::env::temp_dir().join(format!("termic-cursor-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let chats = home.join(".cursor").join("chats");
        let make = |id: &str, cwd: &str, updated: i64| {
            let dir = chats.join("0123abcd").join(id);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("meta.json"), serde_json::json!({ "cwd": cwd, "updatedAtMs": updated }).to_string()).unwrap();
            let con = rusqlite::Connection::open(dir.join("store.db")).unwrap();
            con.execute_batch("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);").unwrap();
            let mut root = Vec::new();
            for (n, m) in sample().iter().enumerate() {
                let raw = [n as u8 + 1; 32];
                let id: String = raw.iter().map(|b| format!("{b:02x}")).collect();
                con.execute("INSERT INTO blobs VALUES (?1, ?2)", rusqlite::params![id, m.as_bytes()]).unwrap();
                root.extend(ld(1, &raw));
            }
            root.extend(ld(5, b"other state"));
            con.execute("INSERT INTO blobs VALUES ('root', ?1)", [root]).unwrap();
            let meta: String = serde_json::json!({ "agentId": id, "latestRootBlobId": "root" }).to_string().bytes().map(|b| format!("{b:02x}")).collect();
            con.execute("INSERT INTO meta VALUES ('0', ?1)", [meta]).unwrap();
        };
        make("old", "/Users/u/app", 1);
        make("new", "/Users/u/app", 2);
        make("other", "/Users/u/app-two", 3);
        std::fs::create_dir_all(chats.join("0123abcd").join("no-store")).unwrap();
        assert!(cursor_chat(&chats, "/Users/u/app", None, None).unwrap().ends_with("new"));
        assert!(cursor_chat(&chats, "/ignored", Some("other"), None).unwrap().ends_with("other"));
        assert_eq!(cursor_chat(&chats, "/Users/u", None, None), None);
        assert_eq!(cursor_chat(&chats, "/x", Some("../0123abcd/new"), None), None);
        assert_eq!(read_cursor(&home, "/Users/u/app", None, None).unwrap().len(), 6);
        assert_eq!(read_cursor(&home, "/x", Some("no-store"), None).unwrap_err(), "no Cursor chat for this task yet (has the agent replied?)");
        let _ = std::fs::remove_dir_all(&home);
    }
}
