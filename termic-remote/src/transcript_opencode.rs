//! OpenCode sessions as turns, for a remote client's chat view.
//!
//! OpenCode 1.x keeps every session in one SQLite file,
//! `~/.local/share/opencode/opencode.db`: a `session` row (its `directory`
//! is the cwd, `parent_id` set for a subagent's session), `message` rows
//! (`data` JSON with `role`) and their `part` rows (`data` JSON with
//! `type`: text, reasoning, tool, step-start, ...). Measured on 1.18.

use crate::transcript::{bounded, one_line, TRANSCRIPT_TURNS};
use crate::wire::Turn;
use std::path::Path;

/// The task's session: `session_id` (the `ses_...` id termic's plugin
/// reports) when known, else the newest top-level session in `cwd`.
pub fn read_opencode(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    use rusqlite::{OpenFlags, OptionalExtension};
    const NONE: &str = "no OpenCode session for this task yet (has the agent replied?)";
    let db = home.join(".local").join("share").join("opencode").join("opencode.db");
    if !db.is_file() {
        return Err(NONE.into());
    }
    // Read-only: opencode may be writing it (WAL).
    let con = rusqlite::Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("could not open OpenCode's database ({e})"))?;
    let sid: Option<String> = match session_id {
        Some(id) => con.query_row("SELECT id FROM session WHERE id = ?1", [id], |r| r.get(0)),
        None => con.query_row(
            // time_updated is in ms.
            "SELECT id FROM session WHERE directory = ?1 AND parent_id IS NULL AND time_updated >= ?2 ORDER BY time_updated DESC LIMIT 1",
            rusqlite::params![cwd, crate::transcript::since_us(since) / 1000],
            |r| r.get(0),
        ),
    }
    .optional()
    .map_err(|e| format!("not a database OpenCode's sessions can be read from ({e})"))?;
    let sid = sid.ok_or(NONE)?;
    let mut st = con
        .prepare(
            "SELECT m.data, p.data, strftime('%Y-%m-%dT%H:%M:%fZ', p.time_created / 1000.0, 'unixepoch')
             FROM part p JOIN message m ON m.id = p.message_id
             WHERE p.session_id = ?1 ORDER BY m.time_created, m.id, p.id",
        )
        .map_err(|e| format!("not a database OpenCode's sessions can be read from ({e})"))?;
    let rows: Vec<(String, String, Option<String>)> =
        st.query_map([&sid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(|e| e.to_string())?.flatten().collect();
    Ok(parse_opencode_parts(rows.iter().map(|(m, p, ts)| (m.as_str(), p.as_str(), ts.clone()))))
}

/// (message JSON, part JSON, part time) in time order -> turns. A user
/// message's synthetic parts (what opencode adds: a read file, a
/// reminder) and files are not the person's words; reasoning, step
/// markers and a compaction's summary message are left out.
pub fn parse_opencode_parts<'a>(rows: impl IntoIterator<Item = (&'a str, &'a str, Option<String>)>) -> Vec<Turn> {
    let mut out: Vec<Turn> = Vec::new();
    for (msg, part, ts) in rows {
        let (Ok(m), Ok(p)) = (serde_json::from_str::<serde_json::Value>(msg), serde_json::from_str::<serde_json::Value>(part)) else {
            continue;
        };
        let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("");
        let s = |k: &str| p.get(k).and_then(|v| v.as_str()).unwrap_or("");
        let flag = |k: &str| p.get(k).and_then(|v| v.as_bool()).unwrap_or(false);
        match (role, s("type")) {
            ("user", "text") if !flag("synthetic") && !flag("ignored") => turn(&mut out, "user", s("text"), None, ts, None),
            ("assistant", "text") if m.get("summary").and_then(|v| v.as_bool()) != Some(true) && !flag("synthetic") => {
                turn(&mut out, "assistant", s("text"), None, ts, None)
            }
            ("assistant", "tool") => {
                let state = p.get("state");
                let st = |k: &str| state.and_then(|x| x.get(k)).and_then(|v| v.as_str());
                let input = state.and_then(|x| x.get("input"));
                let detail = edit_detail(input).or_else(|| st("output").or(st("error")).and_then(bounded));
                turn(&mut out, "tool", &summary(input), Some(s("tool").to_string()), ts, detail);
                if matches!(st("status"), Some("pending" | "running")) {
                    out.last_mut().unwrap().pending = true;
                }
            }
            _ => {}
        }
    }
    let skip = out.len().saturating_sub(TRANSCRIPT_TURNS);
    out.drain(..skip);
    out
}

fn turn(out: &mut Vec<Turn>, role: &str, text: &str, tool: Option<String>, ts: Option<String>, detail: Option<String>) {
    let text = text.trim().to_string();
    if !text.is_empty() || tool.is_some() {
        out.push(Turn { role: role.into(), text, tool, ts, detail, pending: false, files: Vec::new() });
    }
}

/// One line saying what a call does: its command, path, pattern, ...;
/// a patch names the files it touches.
fn summary(input: Option<&serde_json::Value>) -> String {
    let Some(input) = input else { return String::new() };
    if let Some(patch) = input.get("patchText").and_then(|v| v.as_str()) {
        return one_line(&patch_files(patch).join(", "));
    }
    let pick = ["command", "filePath", "path", "pattern", "url", "query", "description", "prompt"];
    // The question tool's input is `questions[]`: show what it asked (measured on 1.18.32).
    let asked = || input.pointer("/questions/0/question").and_then(|v| v.as_str());
    one_line(pick.iter().find_map(|k| input.get(*k).and_then(|v| v.as_str())).or_else(asked).unwrap_or(""))
}

/// An edit's (`oldString`/`newString`), write's (`content`) or patch's
/// (`patchText`) change as `-`/`+` lines.
fn edit_detail(input: Option<&serde_json::Value>) -> Option<String> {
    let s = |k: &str| input?.get(k)?.as_str();
    if let (Some(old), Some(new)) = (s("oldString"), s("newString")) {
        return bounded(&diff_lines(old, new));
    }
    if let Some(patch) = s("patchText") {
        return patch_body(patch);
    }
    s("filePath")?;
    s("content").and_then(|c| bounded(&diff_lines("", c)))
}

/// `old` as `-` lines then `new` as `+` lines.
pub(crate) fn diff_lines(old: &str, new: &str) -> String {
    let mut d: Vec<String> = old.lines().map(|l| format!("-{l}")).collect();
    d.extend(new.lines().map(|l| format!("+{l}")));
    d.join("\n")
}

/// The files an apply_patch-style patch (`*** Update File: x`) touches.
pub(crate) fn patch_files(patch: &str) -> Vec<&str> {
    patch.lines().filter_map(|l| ["*** Update File: ", "*** Add File: ", "*** Delete File: "].iter().find_map(|k| l.strip_prefix(k))).collect()
}

/// A patch without its Begin/End lines, bounded.
pub(crate) fn patch_body(patch: &str) -> Option<String> {
    bounded(&patch.lines().filter(|l| !l.starts_with("*** Begin Patch") && !l.starts_with("*** End Patch")).collect::<Vec<_>>().join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const USER: &str = r#"{"role":"user"}"#;
    const AGENT: &str = r#"{"role":"assistant"}"#;

    fn rows() -> Vec<(&'static str, String, Option<String>)> {
        vec![
            (USER, json!({"type":"text","text":"list then edit"}).to_string(), Some("t1".into())),
            (USER, json!({"type":"text","text":"<file contents>","synthetic":true}).to_string(), None),
            (AGENT, json!({"type":"step-start"}).to_string(), None),
            (AGENT, json!({"type":"reasoning","text":"thinking"}).to_string(), None),
            (AGENT, json!({"type":"tool","tool":"bash","callID":"a","state":{"status":"completed","input":{"command":"ls -a","description":"List"},"output":"x.txt\n"}}).to_string(), Some("t2".into())),
            (AGENT, json!({"type":"tool","tool":"edit","callID":"b","state":{"status":"completed","input":{"filePath":"/r/x.txt","oldString":"a","newString":"a\nb"},"output":"Edit applied successfully."}}).to_string(), None),
            (AGENT, json!({"type":"tool","tool":"apply_patch","callID":"c","state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Add File: y.txt\n+hi\n*** End Patch"},"output":"ok"}}).to_string(), None),
            (AGENT, json!({"type":"tool","tool":"bash","callID":"d","state":{"status":"running","input":{"command":"sleep 9"}}}).to_string(), None),
            (AGENT, json!({"type":"text","text":"DONE"}).to_string(), Some("t3".into())),
            (r#"{"role":"assistant","summary":true}"#, json!({"type":"text","text":"compacted summary"}).to_string(), None),
        ]
    }

    #[test]
    fn opencode_parts_read_as_turns() {
        let r = rows();
        let t = parse_opencode_parts(r.iter().map(|(m, p, ts)| (*m, p.as_str(), ts.clone())));
        let got: Vec<(&str, &str, Option<&str>)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.tool.as_deref())).collect();
        assert_eq!(
            got,
            vec![
                ("user", "list then edit", None),
                ("tool", "ls -a", Some("bash")),
                ("tool", "/r/x.txt", Some("edit")),
                ("tool", "y.txt", Some("apply_patch")),
                ("tool", "sleep 9", Some("bash")),
                ("assistant", "DONE", None),
            ]
        );
        assert_eq!(t[0].ts.as_deref(), Some("t1"));
        assert_eq!(t[1].detail.as_deref(), Some("x.txt"));
        assert_eq!(t[2].detail.as_deref(), Some("-a\n+a\n+b"));
        assert_eq!(t[3].detail.as_deref(), Some("*** Add File: y.txt\n+hi"));
        assert!(t[4].pending && !t[1].pending);
    }

    #[test]
    fn an_opencode_question_reads_as_what_it_asked() {
        let q = json!({"type":"tool","tool":"question","callID":"q","state":{"status":"completed","input":{"questions":[{"question":"Which colour: red, green or blue?","header":"Colour choice","options":[{"label":"red"},{"label":"green"},{"label":"blue"}]}]},"output":"User has answered your questions: \"Which colour: red, green or blue?\"=\"green\"."}}).to_string();
        let t = parse_opencode_parts([(AGENT, q.as_str(), None)]);
        assert_eq!(t[0].text, "Which colour: red, green or blue?");
        assert!(t[0].detail.as_deref().unwrap().ends_with("=\"green\"."));
    }

    #[test]
    fn an_opencode_session_is_found_by_id_or_by_folder() {
        let home = std::env::temp_dir().join(format!("termic-oc-{}", std::process::id()));
        let dir = home.join(".local/share/opencode");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("opencode.db");
        let _ = std::fs::remove_file(&db);
        assert!(read_opencode(&home, "/w", None, None).unwrap_err().contains("no OpenCode session"));
        let con = rusqlite::Connection::open(&db).unwrap();
        con.execute_batch(
            "CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, time_updated INTEGER);
             CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
             CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
             INSERT INTO session VALUES ('ses_old', NULL, '/w', 1), ('ses_new', NULL, '/w', 2), ('ses_sub', 'ses_new', '/w', 3), ('ses_else', NULL, '/w2', 4);",
        )
        .unwrap();
        for (i, sid) in ["ses_old", "ses_new", "ses_sub"].iter().enumerate() {
            con.execute("INSERT INTO message VALUES (?1, ?2, 1000, ?3)", rusqlite::params![format!("m{i}"), sid, USER]).unwrap();
            con.execute(
                "INSERT INTO part VALUES (?1, ?2, ?3, 1796289659193, ?4)",
                rusqlite::params![format!("p{i}"), format!("m{i}"), sid, json!({"type":"text","text":format!("hi {sid}")}).to_string()],
            )
            .unwrap();
        }
        drop(con);
        let t = read_opencode(&home, "/w", None, None).unwrap();
        assert_eq!(t[0].text, "hi ses_new");
        assert_eq!(t[0].ts.as_deref(), Some("2026-12-03T09:20:59.193Z"));
        assert_eq!(read_opencode(&home, "/nowhere", Some("ses_old"), None).unwrap()[0].text, "hi ses_old");
        assert!(read_opencode(&home, "/nowhere", None, None).is_err());
        std::fs::remove_dir_all(&home).unwrap();
    }
}
