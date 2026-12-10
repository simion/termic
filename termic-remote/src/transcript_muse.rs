//! Muse Code sessions as turns (muse 1.4). Each session is an event log,
//! `~/.local/share/muse/sessions/YYYY/MM/DD/<session id>/session.jsonl`; the
//! session id is a UUID, the one its hooks report as `session_id`.
//! `~/.local/share/muse/session-index.db` indexes them: `sessions` has the
//! log's path (`session_log_path`) and the folder it runs in
//! (`workspace_root`). Of the many events, the conversation is the `run`
//! ones: `started` (the person's prompt), `assistant_message_committed`,
//! `assistant_tool_calls_committed` and `tool_result_batch_committed`.
//! Reasoning (`reasoning_committed`) is left out.

use crate::transcript::{bounded, one_line, TRANSCRIPT_TURNS};
use crate::wire::Turn;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub fn parse_muse_jsonl(jsonl: &str) -> Vec<Turn> {
    let mut out: Vec<Turn> = Vec::new();
    let mut calls: HashMap<String, usize> = HashMap::new();
    let mut done: HashSet<String> = HashSet::new();
    for line in jsonl.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        if v.pointer("/payload/kind").and_then(|k| k.as_str()) != Some("run") {
            continue;
        }
        let Some(e) = v.pointer("/payload/event") else { continue };
        let ts = v.get("recorded_at").and_then(|t| t.as_i64()).map(iso_from_micros);
        let s = |k: &str| e.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
        match e.get("kind").and_then(|k| k.as_str()) {
            Some("started") => push(&mut out, "user", s("prompt"), None, ts, None),
            Some("assistant_message_committed") => push(&mut out, "assistant", s("text"), None, ts, None),
            // A turn the model never answered (402 billing, auth, ...): the
            // screen says "model failed: <reason>", and so does the chat.
            Some("model_failure_terminal_intent") => push(&mut out, "assistant", format!("model failed: {}", s("reason")), None, ts, None),
            Some("assistant_tool_calls_committed") => {
                for c in e.get("tool_calls").and_then(|c| c.as_array()).into_iter().flatten() {
                    let name = c.get("name").and_then(|n| n.as_str()).unwrap_or("tool").to_string();
                    // `args` is the model's JSON, as a string.
                    let args = c.get("args").and_then(|a| a.as_str()).and_then(|a| serde_json::from_str::<serde_json::Value>(a).ok());
                    if let Some(id) = c.get("call_id").and_then(|i| i.as_str()) {
                        calls.insert(id.to_string(), out.len());
                    }
                    push(&mut out, "tool", summary(args.as_ref()), Some(name), ts.clone(), args.as_ref().and_then(edit_diff));
                }
            }
            Some("tool_result_batch_committed") => {
                for r in e.get("results").and_then(|r| r.as_array()).into_iter().flatten() {
                    let Some(id) = r.get("tool_call_id").and_then(|i| i.as_str()) else { continue };
                    done.insert(id.to_string());
                    let text = r.get("text").and_then(|t| t.as_str()).unwrap_or("");
                    // bash answers with a JSON report; its `output` is what ran.
                    let output = serde_json::from_str::<serde_json::Value>(text)
                        .ok()
                        .and_then(|j| j.get("output").and_then(|o| o.as_str()).map(str::to_string))
                        .unwrap_or_else(|| text.to_string());
                    if let Some(t) = calls.get(id).and_then(|&i| out.get_mut(i)).filter(|t| t.detail.is_none()) {
                        t.detail = bounded(&output);
                    }
                }
            }
            _ => {}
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

fn push(out: &mut Vec<Turn>, role: &str, text: String, tool: Option<String>, ts: Option<String>, detail: Option<String>) {
    let text = text.trim().to_string();
    if !text.is_empty() || tool.is_some() {
        out.push(Turn { role: role.into(), text, tool, ts, detail, pending: false, files: Vec::new() });
    }
}

/// One line saying what a call does: its command, path or query.
fn summary(args: Option<&serde_json::Value>) -> String {
    let Some(a) = args else { return String::new() };
    ["command", "path", "pattern", "query", "url", "name", "description"]
        .iter()
        .find_map(|k| a.get(*k).and_then(|v| v.as_str()))
        .map(one_line)
        .unwrap_or_default()
}

/// edit_file's `find`/`replace` (write_file's `content`, all added) as
/// `-`/`+` lines.
fn edit_diff(a: &serde_json::Value) -> Option<String> {
    let s = |k: &str| a.get(k).and_then(|v| v.as_str());
    let lines = |t: &str, sign: char| t.lines().map(|l| format!("{sign}{l}")).collect::<Vec<_>>();
    if let (Some(old), Some(new)) = (s("find"), s("replace")) {
        return bounded(&[lines(old, '-'), lines(new, '+')].concat().join("\n"));
    }
    s("content").filter(|_| s("path").is_some()).and_then(|c| bounded(&lines(c, '+').join("\n")))
}

/// Microseconds since the epoch as an ISO timestamp (UTC, milliseconds).
fn iso_from_micros(us: i64) -> String {
    let (secs, ms) = (us.div_euclid(1_000_000), us.rem_euclid(1_000_000) / 1000);
    let (days, sod) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{ms:03}Z", sod / 3600, sod % 3600 / 60, sod % 60)
}

/// The task's session log: the one named `session_id` when the tab
/// recorded it, else the most recently active top-level session in `cwd`.
/// The index is read read-only (muse writes it, WAL); a session it has not
/// indexed yet is still found by id from its folder.
fn muse_session(data: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Option<PathBuf> {
    use rusqlite::{OpenFlags, OptionalExtension};
    let indexed = || -> Option<String> {
        let con = rusqlite::Connection::open_with_flags(
            data.join("session-index.db"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()?;
        let row = match session_id {
            Some(id) => con.query_row("SELECT session_log_path FROM sessions WHERE session_id = ?1", [id], |r| r.get(0)),
            // A subagent's or reminder's own session is not the task's.
            None => con.query_row(
                "SELECT session_log_path FROM sessions WHERE workspace_root = ?1
                   AND msp_parent_session_id IS NULL AND msp_spawned_by_parent_session_id IS NULL
                   AND updated_at_us >= ?2
                 ORDER BY updated_at_us DESC LIMIT 1",
                rusqlite::params![cwd, crate::transcript::since_us(since)],
                |r| r.get(0),
            ),
        };
        row.optional().ok().flatten()
    };
    if let Some(p) = indexed().map(PathBuf::from).filter(|p| p.is_file()) {
        return Some(p);
    }
    let id = session_id?;
    let dirs = |d: &Path| std::fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()).collect::<Vec<_>>();
    for y in dirs(&data.join("sessions")) {
        for m in dirs(&y) {
            for d in dirs(&m) {
                let f = d.join(id).join("session.jsonl");
                if f.is_file() {
                    return Some(f);
                }
            }
        }
    }
    None
}

pub fn read_muse(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    let f = muse_session(&home.join(".local/share/muse"), cwd, session_id, since)
        .ok_or("no Muse session for this task yet (has the agent replied?)")?;
    let jsonl = std::fs::read_to_string(&f).map_err(|e| format!("could not read the transcript ({e})"))?;
    Ok(parse_muse_jsonl(&jsonl))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(at: i64, event: &str) -> String {
        format!(r#"{{"sequence":1,"recorded_at":{at},"payload_type":"runtime.session","payload":{{"kind":"run","run_id":"r1","event":{event}}}}}"#)
    }

    fn log() -> String {
        [
            r#"{"retained_frame":"session_permission_transaction","children":[]}"#.to_string(),
            r#"{"recorded_at":1,"payload_type":"runtime.session.route_facts","payload":{"kind":"route_facts","record":{"cwd":"/w"}}}"#.to_string(),
            run(1_796_290_080_187_692, r#"{"kind":"started","prompt":"list then edit"}"#),
            run(2, r#"{"kind":"reasoning_committed","text":"private"}"#),
            run(3, r#"{"kind":"assistant_tool_calls_committed","tool_calls":[{"call_id":"c0","name":"bash","args":"{\"command\":\"ls\",\"description\":\"List\"}"}]}"#),
            run(4, r#"{"kind":"tool_result_batch_committed","results":[{"tool_call_id":"c0","text":"{\"exit_code\":0,\"output\":\"a.txt\\n\"}"}]}"#),
            run(5, r#"{"kind":"assistant_message_committed","text":"Now the edit."}"#),
            run(6, r#"{"kind":"assistant_tool_calls_committed","tool_calls":[{"call_id":"c1","name":"edit_file","args":"{\"path\":\"a.txt\",\"find\":\"one\",\"replace\":\"one\\ntwo\"}"},{"call_id":"c2","name":"bash","args":"{\"command\":\"make\"}"}]}"#),
            run(7, r#"{"kind":"tool_result_batch_committed","results":[{"tool_call_id":"c1","text":"edited"}]}"#),
            "not json".to_string(),
        ]
        .join("\n")
    }

    #[test]
    fn a_session_log_reads_as_turns() {
        let t = parse_muse_jsonl(&log());
        let got: Vec<(&str, &str, Option<&str>)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.tool.as_deref())).collect();
        assert_eq!(
            got,
            vec![
                ("user", "list then edit", None),
                ("tool", "ls", Some("bash")),
                ("assistant", "Now the edit.", None),
                ("tool", "a.txt", Some("edit_file")),
                ("tool", "make", Some("bash")),
            ]
        );
        assert_eq!(t[0].ts.as_deref(), Some("2026-12-03T09:28:00.187Z"));
        assert_eq!(t[1].detail.as_deref(), Some("a.txt"), "bash's output, not its JSON report");
        assert_eq!(t[3].detail.as_deref(), Some("-one\n+one\n+two"));
        assert_eq!((t[3].pending, t[4].pending), (false, true));
    }

    #[test]
    fn a_failed_model_call_reads_as_its_error() {
        // Shape off a live 1.4.25 session whose provider answered 402.
        let log = [
            r#"{"payload":{"kind":"run","event":{"kind":"started","prompt":"capital of France?"}}}"#,
            r#"{"payload":{"kind":"run","event":{"kind":"model_failure_terminal_intent","reason":"API error 402: Billing verification failed. (billing_error)"}}}"#,
            r#"{"payload":{"kind":"run","event":{"kind":"terminal","reason":"API error 402: Billing verification failed. (billing_error)"}}}"#,
        ]
        .join("\n");
        let t = parse_muse_jsonl(&log);
        assert_eq!(t.len(), 2, "one error turn, not one per event: {t:?}");
        assert_eq!((t[1].role.as_str(), t[1].text.as_str()), ("assistant", "model failed: API error 402: Billing verification failed. (billing_error)"));
    }

    #[test]
    fn timestamps_are_utc() {
        assert_eq!(iso_from_micros(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_micros(951_782_400_000_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn a_session_is_found_by_id_or_by_folder() {
        let home = std::env::temp_dir().join(format!("termic-muse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let data = home.join(".local/share/muse");
        assert!(read_muse(&home, "/w", None, None).unwrap_err().contains("no Muse session"));
        let mk = |id: &str, prompt: &str| {
            let d = data.join("sessions/2026/12/03").join(id);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("session.jsonl"), run(1, &format!(r#"{{"kind":"started","prompt":"{prompt}"}}"#))).unwrap();
            d.join("session.jsonl").to_string_lossy().into_owned()
        };
        let (a, b, c, child) = (mk("aaaa", "older"), mk("bbbb", "newer"), mk("cccc", "elsewhere"), mk("dddd", "child"));
        mk("eeee", "not indexed yet");
        let con = rusqlite::Connection::open(data.join("session-index.db")).unwrap();
        con.execute_batch(
            "CREATE TABLE sessions (session_id TEXT PRIMARY KEY, session_log_path TEXT NOT NULL, workspace_root TEXT, updated_at_us INTEGER,
                                    msp_parent_session_id TEXT, msp_spawned_by_parent_session_id TEXT);",
        )
        .unwrap();
        for (id, path, root, at, parent) in [("aaaa", &a, "/w", 1, None), ("bbbb", &b, "/w", 2, None), ("cccc", &c, "/w-two", 3, None), ("dddd", &child, "/w", 4, Some("bbbb"))] {
            con.execute("INSERT INTO sessions VALUES (?1, ?2, ?3, ?4, ?5, NULL)", rusqlite::params![id, path, root, at, parent]).unwrap();
        }
        let first = |t: Vec<Turn>| t[0].text.clone();
        assert_eq!(first(read_muse(&home, "/w", None, None).unwrap()), "newer", "newest top-level session in exactly this folder");
        assert_eq!(first(read_muse(&home, "/ignored", Some("aaaa"), None).unwrap()), "older");
        assert_eq!(first(read_muse(&home, "/ignored", Some("eeee"), None).unwrap()), "not indexed yet");
        assert!(read_muse(&home, "/w", Some("ffff"), None).is_err());
        assert!(read_muse(&home, "/w-", None, None).is_err());
        let _ = std::fs::remove_dir_all(&home);
    }
}
