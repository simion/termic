//! GitHub Copilot CLI sessions as turns, for a remote client's chat view.
//!
//! Copilot keeps a session as `~/.copilot/session-state/<id>/events.jsonl`,
//! one event per line (`type`, `timestamp`, `data`), the same for `-p` and
//! the interactive TUI; a resumed session appends to its file. Its first
//! event, `session.start`, names the cwd. Measured on 1.0.119.

use crate::transcript::{bounded, one_line, TRANSCRIPT_TURNS};
use crate::transcript_opencode::{diff_lines, patch_body, patch_files};
use crate::wire::Turn;
use std::path::{Path, PathBuf};

/// The task's session: `session_id` (the session-state folder's name) when
/// known, else the newest session that started in `cwd`.
pub fn read_copilot(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    let f = copilot_session(&home.join(".copilot").join("session-state"), session_id, cwd, since)
        .ok_or("no Copilot session for this task yet (has the agent replied?)")?;
    let jsonl = std::fs::read_to_string(&f).map_err(|e| format!("could not read the transcript ({e})"))?;
    Ok(parse_copilot_events(&jsonl))
}

/// `<dir>/<id>/events.jsonl`, or without an id the most recently written
/// one whose `session.start` names `cwd`. A folder without events is a
/// session nobody typed into yet.
pub fn copilot_session(dir: &Path, session_id: Option<&str>, cwd: &str, since: Option<std::time::SystemTime>) -> Option<PathBuf> {
    if let Some(id) = session_id {
        let f = dir.join(id).join("events.jsonl");
        return (!id.contains(['/', '\\']) && f.is_file()).then_some(f);
    }
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path().join("events.jsonl"))
        .filter_map(|f| Some((f.metadata().ok()?.modified().ok()?, f)))
        .collect();
    files.sort_by_key(|f| std::cmp::Reverse(f.0));
    // A bounded look back: the cwd's latest session is recent.
    files.into_iter().take(400).map(|f| f.1).filter(|f| crate::transcript::written_since(f, since)).find(|f| session_cwd(f).as_deref() == Some(cwd))
}

/// The cwd in a session's first line (`session.start`).
fn session_cwd(f: &Path) -> Option<String> {
    use std::io::{BufRead, Read};
    let mut first = String::new();
    std::io::BufReader::new(std::fs::File::open(f).ok()?.take(1 << 20)).read_line(&mut first).ok()?;
    let v: serde_json::Value = serde_json::from_str(&first).ok()?;
    (v.get("type")?.as_str()? == "session.start").then(|| v.pointer("/data/context/cwd")?.as_str().map(str::to_string))?
}

/// Copilot's events -> turns. A user message's `content` is what the person
/// typed (`transformedContent` is that plus what Copilot injects); an
/// assistant message carries its reply and its tool requests, and a
/// `tool.execution_complete` the result, by `toolCallId`. Reasoning and
/// bookkeeping events are left out.
pub fn parse_copilot_events(jsonl: &str) -> Vec<Turn> {
    let mut out: Vec<Turn> = Vec::new();
    let mut calls: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for line in jsonl.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let ts = v.get("timestamp").and_then(|t| t.as_str()).map(str::to_string);
        let Some(d) = v.get("data") else { continue };
        let s = |k: &str| d.get(k).and_then(|x| x.as_str()).unwrap_or("");
        match v.get("type").and_then(|t| t.as_str()).unwrap_or("") {
            "user.message" => turn(&mut out, "user", s("content"), None, ts, None),
            "assistant.message" => {
                turn(&mut out, "assistant", s("content"), None, ts.clone(), None);
                for r in d.get("toolRequests").and_then(|r| r.as_array()).into_iter().flatten() {
                    let name = r.get("name").and_then(|n| n.as_str()).unwrap_or("tool").to_string();
                    let args = r.get("arguments");
                    if let Some(id) = r.get("toolCallId").and_then(|i| i.as_str()) {
                        calls.insert(id.to_string(), out.len());
                    }
                    turn(&mut out, "tool", &summary(args), Some(name), ts.clone(), edit_detail(args));
                    out.last_mut().unwrap().pending = true;
                }
            }
            "tool.execution_complete" => {
                let Some(t) = calls.get(s("toolCallId")).and_then(|&i| out.get_mut(i)) else { continue };
                t.pending = false;
                if t.detail.is_none() {
                    let text = d
                        .pointer("/result/content")
                        .and_then(|c| c.as_str())
                        .or_else(|| d.pointer("/error/message").and_then(|c| c.as_str()))
                        .or_else(|| d.get("error").and_then(|c| c.as_str()))
                        .unwrap_or("");
                    // bash ends its output with "<shellId: 0 completed with exit code 0>".
                    let text = match text.trim_end().rsplit_once('\n') {
                        Some((body, last)) if last.starts_with("<shellId: ") => body,
                        _ => text,
                    };
                    t.detail = bounded(text);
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

/// One line saying what a call does: its command, path or pattern; an
/// apply_patch (whose arguments are the patch itself) names its files.
fn summary(args: Option<&serde_json::Value>) -> String {
    match args {
        Some(serde_json::Value::String(patch)) => one_line(&patch_files(patch).join(", ")),
        Some(a) => {
            // "message": ask_user's question.
            let pick = ["command", "path", "pattern", "url", "query", "description", "prompt", "message"];
            one_line(pick.iter().find_map(|k| a.get(*k).and_then(|v| v.as_str())).unwrap_or(""))
        }
        None => String::new(),
    }
}

/// An edit's change as `-`/`+` lines: apply_patch's patch, edit's
/// `old_str`/`new_str`, create's `file_text` (all added).
fn edit_detail(args: Option<&serde_json::Value>) -> Option<String> {
    if let Some(serde_json::Value::String(patch)) = args {
        return patch_files(patch).first().and_then(|_| patch_body(patch));
    }
    let s = |k: &str| args?.get(k)?.as_str();
    if let (Some(old), Some(new)) = (s("old_str"), s("new_str")) {
        return bounded(&diff_lines(old, new));
    }
    s("file_text").and_then(|c| bounded(&diff_lines("", c)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn events() -> String {
        [
            json!({"type":"session.start","timestamp":"t0","data":{"sessionId":"s1","context":{"cwd":"/w"}}}),
            json!({"type":"system.message","timestamp":"t0","data":{"content":"You are..."}}),
            json!({"type":"user.message","timestamp":"t1","data":{"content":"list then edit","transformedContent":"<current_datetime>x</current_datetime>\n\nlist then edit"}}),
            json!({"type":"assistant.message","timestamp":"t2","data":{"content":"","reasoningText":"hmm","toolRequests":[
                {"toolCallId":"a","name":"bash","arguments":{"command":"ls","description":"List files"}}]}}),
            json!({"type":"tool.execution_start","timestamp":"t2","data":{"toolCallId":"a","toolName":"bash"}}),
            json!({"type":"tool.execution_complete","timestamp":"t3","data":{"toolCallId":"a","success":true,"result":{"content":"README.md\n<shellId: 0 completed with exit code 0>"}}}),
            json!({"type":"assistant.message","timestamp":"t4","data":{"content":"","toolRequests":[
                {"toolCallId":"b","name":"apply_patch","arguments":"*** Begin Patch\n*** Update File: README.md\n@@\n # t\n+hello\n*** End Patch\n"},
                {"toolCallId":"c","name":"edit","arguments":{"path":"/w/a.txt","old_str":"x","new_str":"y"}},
                {"toolCallId":"d","name":"view","arguments":{"path":"/w/b.txt"}}]}}),
            json!({"type":"tool.execution_complete","timestamp":"t5","data":{"toolCallId":"b","success":true,"result":{"content":"Modified 1 file(s)"}}}),
            json!({"type":"tool.execution_complete","timestamp":"t5","data":{"toolCallId":"c","success":false,"error":{"message":"no match"}}}),
            json!({"type":"assistant.message","timestamp":"t6","data":{"content":"DONE","toolRequests":[]}}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n")
    }

    #[test]
    fn copilot_events_read_as_turns() {
        let t = parse_copilot_events(&events());
        let got: Vec<(&str, &str, Option<&str>)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.tool.as_deref())).collect();
        assert_eq!(
            got,
            vec![
                ("user", "list then edit", None),
                ("tool", "ls", Some("bash")),
                ("tool", "README.md", Some("apply_patch")),
                ("tool", "/w/a.txt", Some("edit")),
                ("tool", "/w/b.txt", Some("view")),
                ("assistant", "DONE", None),
            ]
        );
        assert_eq!(t[0].ts.as_deref(), Some("t1"));
        assert_eq!(t[1].detail.as_deref(), Some("README.md"));
        assert_eq!(t[2].detail.as_deref(), Some("*** Update File: README.md\n@@\n # t\n+hello"));
        assert_eq!(t[3].detail.as_deref(), Some("-x\n+y"));
        assert!(!t[1].pending && !t[2].pending && !t[3].pending && t[4].pending);
    }

    /// ask_user's question is its `message` (measured on 1.0.119); the
    /// chat showed an empty tool row.
    #[test]
    fn an_ask_user_call_shows_its_question() {
        let ev = [
            json!({"type":"assistant.message","timestamp":"t1","data":{"content":"","toolRequests":[
                {"toolCallId":"q","name":"ask_user","arguments":{"message":"Which colour: red, green or blue?","requestedSchema":{"properties":{"colour":{"type":"string","enum":["red","green","blue"]}}}}}]}}),
            json!({"type":"tool.execution_complete","timestamp":"t2","data":{"toolCallId":"q","success":true,"result":{"content":"User responded: green"}}}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n");
        let t = parse_copilot_events(&ev);
        assert_eq!(t[0].text, "Which colour: red, green or blue?");
        assert_eq!(t[0].detail.as_deref(), Some("User responded: green"));
    }

    #[test]
    fn a_copilot_session_is_found_by_id_or_by_folder() {
        let dir = std::env::temp_dir().join(format!("termic-cp-{}", std::process::id()));
        let state = dir.join(".copilot/session-state");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(read_copilot(&dir, "/w", None, None).unwrap_err().contains("no Copilot session"));
        for (id, cwd) in [("s1", "/w"), ("s2", "/w2")] {
            std::fs::create_dir_all(state.join(id)).unwrap();
            let start = json!({"type":"session.start","data":{"context":{"cwd":cwd}}});
            let user = json!({"type":"user.message","data":{"content":format!("hi {id}")}});
            std::fs::write(state.join(id).join("events.jsonl"), format!("{start}\n{user}\n")).unwrap();
        }
        std::fs::create_dir_all(state.join("empty")).unwrap();
        assert_eq!(read_copilot(&dir, "/w", None, None).unwrap()[0].text, "hi s1");
        assert_eq!(read_copilot(&dir, "/w2", None, None).unwrap()[0].text, "hi s2");
        assert_eq!(read_copilot(&dir, "/x", Some("s2"), None).unwrap()[0].text, "hi s2");
        assert!(read_copilot(&dir, "/x", None, None).is_err());
        assert!(read_copilot(&dir, "/w", Some("../s1"), None).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
