//! Devin CLI sessions as turns (devin 3000.x). Devin keeps every session in
//! one SQLite file, `~/.local/share/devin/cli/sessions.db`: a `sessions` row
//! per session (`id` is the name its hooks report as `session_id`, like
//! "zigzag-ancient"; `working_directory` is its cwd) and its messages as a
//! forest in `message_nodes` (`node_id`, `parent_node_id`, `chat_message`
//! JSON). Devin re-records the system prompt and the prompt as new roots
//! while it starts a turn, so the conversation is the path from the head,
//! `sessions.main_chain_id`, back to its root; the other branches repeat it.

use crate::transcript::{bounded, one_line, TRANSCRIPT_TURNS};
use crate::wire::Turn;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// The chain ending at `head` (the newest node when there is none), oldest
/// first, as turns. `nodes` are (node_id, parent_node_id, chat_message).
pub fn parse_devin_nodes(nodes: &[(i64, Option<i64>, String)], head: Option<i64>) -> Vec<Turn> {
    let by_id: HashMap<i64, (Option<i64>, &str)> = nodes.iter().map(|(id, p, m)| (*id, (*p, m.as_str()))).collect();
    let mut at = head.filter(|h| by_id.contains_key(h)).or_else(|| nodes.iter().map(|n| n.0).max());
    let mut chain: Vec<&str> = Vec::new();
    let mut seen = HashSet::new();
    while let Some(id) = at.filter(|id| seen.insert(*id)) {
        let Some((parent, msg)) = by_id.get(&id) else { break };
        chain.push(msg);
        at = *parent;
    }
    chain.reverse();

    let mut out: Vec<Turn> = Vec::new();
    let mut calls: HashMap<String, usize> = HashMap::new();
    let mut done: HashSet<String> = HashSet::new();
    for msg in chain {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(msg) else { continue };
        let ts = v.pointer("/metadata/created_at").and_then(|t| t.as_str()).map(str::to_string);
        let text = content_text(v.get("content"));
        match v.get("role").and_then(|r| r.as_str()) {
            // A user message Devin writes itself (context, reminders) is not
            // flagged as the person's input.
            Some("user") if v.pointer("/metadata/is_user_input").and_then(|b| b.as_bool()) == Some(true) => {
                push(&mut out, "user", text, None, ts, None);
            }
            Some("assistant") => {
                push(&mut out, "assistant", text, None, ts.clone(), None);
                for c in v.get("tool_calls").and_then(|c| c.as_array()).into_iter().flatten() {
                    let name = c.get("name").and_then(|n| n.as_str()).unwrap_or("tool").to_string();
                    let args = c.get("arguments");
                    if let Some(id) = c.get("id").and_then(|i| i.as_str()) {
                        calls.insert(id.to_string(), out.len());
                    }
                    push(&mut out, "tool", summary(args), Some(name), ts.clone(), args.and_then(edit_diff));
                }
            }
            // A call's result, by its id: a command's own output when Devin
            // kept it apart, else what the tool told the model.
            Some("tool") => {
                let Some(id) = v.get("tool_call_id").and_then(|i| i.as_str()) else { continue };
                done.insert(id.to_string());
                let output = v
                    .pointer("/metadata/extensions/chisel~1terminal_output/text")
                    .and_then(|t| t.as_str())
                    .map(str::to_string)
                    .unwrap_or(text);
                if let Some(t) = calls.get(id).and_then(|&i| out.get_mut(i)).filter(|t| t.detail.is_none()) {
                    t.detail = bounded(&output);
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

/// A message's content: a string, or its text parts joined.
fn content_text(c: Option<&serde_json::Value>) -> String {
    match c {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(parts)) => {
            parts.iter().filter_map(|p| p.get("text").and_then(|t| t.as_str())).collect::<Vec<_>>().join("\n")
        }
        _ => String::new(),
    }
}

/// One line saying what a call does: its command, path or query.
fn summary(args: Option<&serde_json::Value>) -> String {
    let Some(a) = args else { return String::new() };
    ["command", "file_path", "path", "pattern", "query", "url", "description"]
        .iter()
        .find_map(|k| a.get(*k).and_then(|v| v.as_str()))
        .map(one_line)
        // ask_user_question: what it asked.
        .unwrap_or_else(|| one_line(&crate::transcript_grok::questions(Some(a))))
}

/// An edit's `old_string`/`new_string` (or a write's `content`, all added)
/// as `-`/`+` lines.
fn edit_diff(a: &serde_json::Value) -> Option<String> {
    let s = |k: &str| a.get(k).and_then(|v| v.as_str());
    let lines = |t: &str, sign: char| t.lines().map(|l| format!("{sign}{l}")).collect::<Vec<_>>();
    if let (Some(old), Some(new)) = (s("old_string"), s("new_string")) {
        return bounded(&[lines(old, '-'), lines(new, '+')].concat().join("\n"));
    }
    s("content").filter(|_| s("file_path").is_some()).and_then(|c| bounded(&lines(c, '+').join("\n")))
}

/// The task's Devin conversation: the session named `session_id` when the
/// tab recorded it, else the most recently active one started in `cwd`.
/// Read-only: Devin may be writing the database (WAL).
pub fn read_devin(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    use rusqlite::{OpenFlags, OptionalExtension};
    const NONE_YET: &str = "no Devin session for this task yet (has the agent replied?)";
    let db = home.join(".local/share/devin/cli/sessions.db");
    if !db.is_file() {
        return Err(NONE_YET.into());
    }
    let con = rusqlite::Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("could not open Devin's sessions ({e})"))?;
    let row = match session_id {
        Some(id) => con.query_row("SELECT id, main_chain_id FROM sessions WHERE id = ?1", [id], |r| Ok((r.get::<_, String>(0)?, r.get(1)?))),
        None => con.query_row(
            // last_activity_at is in seconds.
            "SELECT id, main_chain_id FROM sessions WHERE working_directory = ?1 AND hidden = 0 AND last_activity_at >= ?2 ORDER BY last_activity_at DESC LIMIT 1",
            rusqlite::params![cwd, crate::transcript::since_us(since) / 1_000_000],
            |r| Ok((r.get::<_, String>(0)?, r.get(1)?)),
        ),
    };
    let (id, head): (String, Option<i64>) = row.optional().map_err(|e| format!("not a Devin database ({e})"))?.ok_or(NONE_YET)?;
    let mut st = con
        .prepare("SELECT node_id, parent_node_id, chat_message FROM message_nodes WHERE session_id = ?1")
        .map_err(|e| format!("not a Devin database ({e})"))?;
    let nodes: Vec<(i64, Option<i64>, String)> =
        st.query_map([&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(|e| e.to_string())?.flatten().collect();
    Ok(parse_devin_nodes(&nodes, head))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A hand-written session in Devin's shape: a first attempt at the
    /// prompt left as its own branch (node 0-1), then the real chain
    /// 2..8 with a command, an edit and a call still running.
    fn nodes() -> Vec<(i64, Option<i64>, String)> {
        let n = |id: i64, p: Option<i64>, m: &str| (id, p, m.to_string());
        vec![
            n(0, None, r#"{"role":"system","content":"You are Devin."}"#),
            n(1, Some(0), r#"{"role":"user","content":"list the files","metadata":{"is_user_input":true}}"#),
            n(2, None, r#"{"role":"system","content":"You are Devin."}"#),
            n(3, Some(2), r#"{"role":"user","content":"list the files","metadata":{"is_user_input":true,"created_at":"2026-12-01T10:00:00Z"}}"#),
            n(4, Some(3), r#"{"role":"user","content":"<system_info>cwd</system_info>","metadata":{}}"#),
            n(5, Some(4), r#"{"role":"assistant","content":"","thinking":{"thinking":"private"},"tool_calls":[{"id":"exec:0#a","name":"exec","arguments":{"command":"ls -la"}}],"metadata":{"created_at":"2026-12-01T10:00:05Z"}}"#),
            n(6, Some(5), r#"{"role":"tool","content":"Output from command in shell x:\na.txt\n\nExit code: 0","tool_call_id":"exec:0#a","metadata":{"extensions":{"chisel/terminal_output":{"text":"a.txt\n"}}}}"#),
            n(7, Some(6), r#"{"role":"assistant","content":[{"type":"text","text":"Adding a line."}],"tool_calls":[{"id":"edit:0#b","name":"edit","arguments":{"file_path":"/w/a.txt","old_string":"one","new_string":"one\ntwo"}},{"id":"exec:1#c","name":"exec","arguments":{"command":"cargo test"}}]}"#),
            n(8, Some(7), r#"{"role":"tool","content":"The file /w/a.txt has been updated.","tool_call_id":"edit:0#b"}"#),
            n(9, Some(5), r#"{"role":"assistant","content":"an abandoned branch"}"#),
        ]
    }

    #[test]
    fn the_main_chain_reads_as_turns() {
        let t = parse_devin_nodes(&nodes(), Some(8));
        let got: Vec<(&str, &str, Option<&str>)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.tool.as_deref())).collect();
        assert_eq!(
            got,
            vec![
                ("user", "list the files", None),
                ("tool", "ls -la", Some("exec")),
                ("assistant", "Adding a line.", None),
                ("tool", "/w/a.txt", Some("edit")),
                ("tool", "cargo test", Some("exec")),
            ],
            "one prompt (not the earlier branch, not the injected context), no thinking, no other branch"
        );
        assert_eq!(t[0].ts.as_deref(), Some("2026-12-01T10:00:00Z"));
        assert_eq!(t[1].detail.as_deref(), Some("a.txt"), "the command's own output, not Devin's wrapper");
        assert_eq!(t[3].detail.as_deref(), Some("-one\n+one\n+two"), "an edit keeps its diff");
        assert_eq!((t[3].pending, t[4].pending), (false, true));
    }

    /// Devin 3000.16.11's ask_user_question (trimmed): the Chat showed the
    /// call with no text at all.
    #[test]
    fn an_ask_user_question_call_reads_as_its_question() {
        let n = |id: i64, p: Option<i64>, m: &str| (id, p, m.to_string());
        let nodes = vec![
            n(0, None, r#"{"role":"user","content":"ask me","metadata":{"is_user_input":true}}"#),
            n(1, Some(0), r#"{"role":"assistant","content":"","tool_calls":[{"id":"q1","name":"ask_user_question","arguments":{"questions":[{"question":"Which colour: red, green or blue?","header":"Colour","options":[{"label":"red"}]}]}}]}"#),
            n(2, Some(1), r#"{"role":"tool","content":"User answered your questions: blue","tool_call_id":"q1"}"#),
        ];
        let turns = parse_devin_nodes(&nodes, Some(2));
        assert_eq!(turns[1].tool.as_deref(), Some("ask_user_question"));
        assert_eq!(turns[1].text, "Which colour: red, green or blue?");
        assert_eq!(turns[1].detail.as_deref(), Some("User answered your questions: blue"));
    }

    #[test]
    fn without_a_head_the_newest_node_is_it() {
        let t = parse_devin_nodes(&nodes(), None);
        assert_eq!(t.last().map(|t| t.text.as_str()), Some("an abandoned branch"));
        assert!(parse_devin_nodes(&[], None).is_empty());
    }

    #[test]
    fn a_session_is_found_by_id_or_by_folder() {
        let home = std::env::temp_dir().join(format!("termic-devin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        assert!(read_devin(&home, "/w", None, None).unwrap_err().contains("no Devin session"));
        let dir = home.join(".local/share/devin/cli");
        std::fs::create_dir_all(&dir).unwrap();
        let con = rusqlite::Connection::open(dir.join("sessions.db")).unwrap();
        con.execute_batch(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, last_activity_at INTEGER NOT NULL, main_chain_id INTEGER, hidden INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, parent_node_id INTEGER, chat_message TEXT, created_at INTEGER);
             INSERT INTO sessions VALUES ('old-one', '/w', 1, 0, 0), ('new-one', '/w', 2, 1, 0), ('other', '/w-two', 3, 0, 0), ('helper', '/w', 4, 0, 1);
             INSERT INTO message_nodes VALUES ('old-one', 0, NULL, '{\"role\":\"user\",\"content\":\"old\",\"metadata\":{\"is_user_input\":true}}', 1);
             INSERT INTO message_nodes VALUES ('new-one', 0, NULL, '{\"role\":\"user\",\"content\":\"new\",\"metadata\":{\"is_user_input\":true}}', 2);
             INSERT INTO message_nodes VALUES ('new-one', 1, 0, '{\"role\":\"assistant\",\"content\":\"hi\"}', 2);",
        )
        .unwrap();
        let texts = |t: Vec<Turn>| t.into_iter().map(|t| t.text).collect::<Vec<_>>();
        assert_eq!(texts(read_devin(&home, "/w", None, None).unwrap()), ["new", "hi"], "the newest visible session in exactly this folder");
        assert_eq!(texts(read_devin(&home, "/ignored", Some("old-one"), None).unwrap()), ["old"]);
        assert!(read_devin(&home, "/w", Some("missing"), None).is_err());
        assert!(read_devin(&home, "/w-", None, None).is_err());
        // GH #505: a session last active before the task was made is not its (seconds here).
        let at = |secs| Some(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs));
        assert_eq!(texts(read_devin(&home, "/w", None, at(2)).unwrap()), ["new", "hi"]);
        assert!(read_devin(&home, "/w", None, at(3)).is_err(), "only sessions older than the task");
        assert_eq!(texts(read_devin(&home, "/ignored", Some("old-one"), at(3)).unwrap()), ["old"], "an id still finds its own");
        let _ = std::fs::remove_dir_all(&home);
    }
}
