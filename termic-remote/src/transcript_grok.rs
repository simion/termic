//! Grok (`~/.grok/bin/grok`) transcripts as turns, for a remote client's
//! chat view. Grok keeps a session in
//! `~/.grok/sessions/<percent-encoded cwd>/<session id>/`; its
//! `updates.jsonl` is the append-only ACP `session/update` stream grok's own
//! `/resume` replays (its docs call it the authoritative conversation log),
//! one event per line with a `timestamp_us`. `chat_history.jsonl` is what
//! the model was sent (system prompt, `<user_info>`, reminders) and carries
//! no times, so it is not read. Measured on grok 4.7, 2026-12, headless
//! (`-p`) and interactive alike.

use std::path::{Path, PathBuf};

use crate::transcript::{bounded, one_line, TRANSCRIPT_TURNS};
use crate::wire::Turn;

/// grok's updates.jsonl -> turns. The person's prompt arrives clean
/// (`user_message_chunk`; what grok injects lives only in
/// chat_history.jsonl), replies as `agent_message_chunk`s (consecutive
/// ones are one message), each call as a `tool_call` whose
/// `tool_call_update`s carry its diff and, once `completed`/`failed`, its
/// output. Thoughts and hook/bookkeeping events are left out.
pub fn parse_grok_updates(jsonl: &str) -> Vec<Turn> {
    let mut out: Vec<Turn> = Vec::new();
    let mut calls: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut done: std::collections::HashSet<String> = std::collections::HashSet::new();
    // The previous event was a chunk of this role: the next one continues it.
    let mut chunk: Option<&'static str> = None;
    for line in jsonl.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let Some(u) = v.pointer("/params/update") else { continue };
        let ts = v.get("timestamp_us").and_then(|t| t.as_i64()).map(|us| iso_ms(us / 1000));
        let s = |k: &str| u.get(k).and_then(|x| x.as_str()).unwrap_or("");
        let kind = s("sessionUpdate");
        let role = match kind {
            "user_message_chunk" => Some("user"),
            "agent_message_chunk" => Some("assistant"),
            _ => None,
        };
        if let Some(role) = role {
            let text = u.pointer("/content/text").and_then(|t| t.as_str()).unwrap_or("");
            match out.last_mut().filter(|_| chunk == Some(role)) {
                Some(t) => t.text.push_str(text),
                None => out.push(Turn { role: role.into(), text: text.into(), ts, ..Default::default() }),
            }
            chunk = Some(role);
            continue;
        }
        chunk = None;
        match kind {
            "tool_call" => {
                let input = u.get("rawInput");
                calls.insert(s("toolCallId").to_string(), out.len());
                out.push(Turn { role: "tool".into(), text: summary(input), tool: Some(s("title").to_string()), ts, detail: write_diff(input), ..Default::default() });
            }
            "tool_call_update" => {
                let Some(t) = calls.get(s("toolCallId")).and_then(|&i| out.get_mut(i)) else { continue };
                let content = u.get("content").and_then(|c| c.as_array()).map(Vec::as_slice).unwrap_or_default();
                // An edit's diff wins over its "file updated" output.
                let diffs: Vec<String> = content
                    .iter()
                    .filter(|c| c.get("type").and_then(|t| t.as_str()) == Some("diff"))
                    .map(|c| diff_lines(c.get("oldText").and_then(|x| x.as_str()).unwrap_or(""), c.get("newText").and_then(|x| x.as_str()).unwrap_or("")))
                    .collect();
                if !diffs.is_empty() {
                    t.detail = bounded(&diffs.join("\n@@\n"));
                }
                // Before it finishes, an update's text is the call's description.
                if matches!(s("status"), "completed" | "failed") {
                    done.insert(s("toolCallId").to_string());
                    if t.detail.is_none() {
                        let text: Vec<&str> = content.iter().filter_map(|c| c.pointer("/content/text").and_then(|x| x.as_str())).collect();
                        t.detail = bounded(&text.join("\n"));
                    }
                }
            }
            // A turn that ended (or was cancelled) has nothing still running.
            "turn_completed" => done.extend(calls.keys().cloned()),
            _ => {}
        }
    }
    for (id, &i) in &calls {
        if !done.contains(id) {
            out[i].pending = true;
        }
    }
    for t in &mut out {
        t.text = t.text.trim().to_string();
    }
    out.retain(|t| t.tool.is_some() || !t.text.is_empty());
    let skip = out.len().saturating_sub(TRANSCRIPT_TURNS);
    out.drain(..skip);
    out
}

/// One line saying what a call does: its command, path, pattern or query.
/// grok's and Cursor's argument names; a search's pattern before the
/// folder it searches; for `ask_user_question`, what it asked.
pub(crate) fn summary(input: Option<&serde_json::Value>) -> String {
    let keys = ["command", "pattern", "query", "file_path", "target_file", "path", "target_directory", "url", "glob_pattern", "description", "prompt"];
    if let Some(s) = input.and_then(|i| keys.iter().find_map(|k| i.get(*k).and_then(|v| v.as_str()))) {
        return one_line(s);
    }
    one_line(&questions(input))
}

/// The questions an ask-the-user call put (`questions[].question`, grok's
/// and Devin's shape), one after another.
pub(crate) fn questions(input: Option<&serde_json::Value>) -> String {
    let qs = input.and_then(|i| i.get("questions")).and_then(|q| q.as_array()).map(Vec::as_slice).unwrap_or_default();
    qs.iter().filter_map(|q| q.get("question").and_then(|t| t.as_str())).collect::<Vec<_>>().join(" ")
}

/// `old` as `-` lines then `new` as `+` lines.
pub(crate) fn diff_lines(old: &str, new: &str) -> String {
    old.lines().map(|l| format!("-{l}")).chain(new.lines().map(|l| format!("+{l}"))).collect::<Vec<_>>().join("\n")
}

/// The diff a call's own arguments carry (search/replace, or a whole
/// file's `content`/`contents`), for a call whose update never came.
pub(crate) fn write_diff(input: Option<&serde_json::Value>) -> Option<String> {
    let input = input?;
    let s = |k: &str| input.get(k).and_then(|v| v.as_str());
    if let (Some(old), Some(new)) = (s("old_string"), s("new_string")) {
        return bounded(&diff_lines(old, new));
    }
    s("file_path").or(s("path"))?;
    bounded(&diff_lines("", s("content").or(s("contents"))?))
}

/// Milliseconds since the epoch as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub(crate) fn iso_ms(ms: i64) -> String {
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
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
    let (h, mi, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

/// A session id that names one directory: no separators, no `..`.
pub(crate) fn plain_id(id: &str) -> bool {
    !id.is_empty() && id != "." && id != ".." && !id.contains(['/', '\\'])
}

/// `%2F`-style escapes undone.
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%').then(|| b.get(i + 1..i + 3)).flatten().and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok());
        match hex {
            Some(x) => {
                out.push(x);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The task's grok session log under `sessions` (`~/.grok/sessions`): the
/// one named `session_id` (Termic launches grok with `--session-id`, and
/// grok's hooks report the same id), else the newest in the directory
/// named for `cwd`.
pub fn grok_session(sessions: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Option<PathBuf> {
    let dirs = std::fs::read_dir(sessions).ok()?.flatten().map(|e| e.path()).filter(|p| p.is_dir());
    if let Some(id) = session_id {
        if !plain_id(id) {
            return None;
        }
        return dirs.map(|d| d.join(id).join("updates.jsonl")).find(|f| f.is_file());
    }
    let dir = dirs.into_iter().find(|d| d.file_name().and_then(|n| n.to_str()).is_some_and(|n| percent_decode(n) == cwd))?;
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path().join("updates.jsonl"))
        .filter_map(|f| Some((f.metadata().ok()?.modified().ok()?, f)))
        .filter(|(_, f)| crate::transcript::written_since(f, since))
        .max_by_key(|(t, _)| *t)
        .map(|(_, f)| f)
}

/// A task's grok conversation, from `home`.
pub fn read_grok(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    let f = grok_session(&home.join(".grok").join("sessions"), cwd, session_id, since).ok_or("no Grok session for this task yet (has the agent replied?)")?;
    let jsonl = std::fs::read_to_string(&f).map_err(|e| format!("could not read the transcript ({e})"))?;
    Ok(parse_grok_updates(&jsonl))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn up(us: i64, update: serde_json::Value) -> String {
        serde_json::json!({ "timestamp_us": us, "method": "session/update", "params": { "sessionId": "s", "update": update } }).to_string()
    }

    /// The shape of grok 4.7's updates.jsonl (retyped, synthetic).
    fn sample() -> String {
        [
            up(1_000_000, serde_json::json!({ "sessionUpdate": "hook_execution", "event_name": "session_start" })),
            up(1_000_000, serde_json::json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "list and edit" } })),
            up(2_000_000, serde_json::json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "secret thoughts" } })),
            up(2_100_000, serde_json::json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "On " } })),
            up(2_100_500, serde_json::json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "it." } })),
            up(2_200_000, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "c0", "title": "run_terminal_command", "rawInput": { "command": "ls", "description": "List files" } })),
            up(2_300_000, serde_json::json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c0", "title": "Execute `ls`", "content": [{ "type": "content", "content": { "type": "text", "text": "List files" } }] })),
            up(2_400_000, serde_json::json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c0", "status": "completed", "content": [{ "type": "content", "content": { "type": "text", "text": "README.md\n" } }] })),
            up(3_000_000, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "title": "search_replace", "rawInput": { "file_path": "README.md", "old_string": "# t", "new_string": "# t\nhello" } })),
            up(3_100_000, serde_json::json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed", "content": [{ "type": "diff", "path": "/r/README.md", "oldText": "# t", "newText": "# t\nhello" }] })),
            up(3_200_000, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "c2", "title": "write", "rawInput": { "file_path": "/r/n.txt", "content": "hi" } })),
            up(3_300_000, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "c3", "title": "grep", "rawInput": { "path": "src", "pattern": "TODO" } })),
            up(4_000_000, serde_json::json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "DONE" } })),
            "not json".to_string(),
        ]
        .join("\n")
    }

    #[test]
    fn grok_updates_read_as_turns() {
        let t = parse_grok_updates(&sample());
        let rows: Vec<(&str, &str, Option<&str>)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.tool.as_deref())).collect();
        assert_eq!(
            rows,
            vec![
                ("user", "list and edit", None),
                ("assistant", "On it.", None),
                ("tool", "ls", Some("run_terminal_command")),
                ("tool", "README.md", Some("search_replace")),
                ("tool", "/r/n.txt", Some("write")),
                ("tool", "TODO", Some("grep")),
                ("assistant", "DONE", None),
            ]
        );
        assert_eq!(t[0].ts.as_deref(), Some("1970-01-01T00:00:01.000Z"));
        assert_eq!(t[2].detail.as_deref(), Some("README.md"), "the output, not the description");
        assert_eq!(t[3].detail.as_deref(), Some("-# t\n+# t\n+hello"));
        assert_eq!(t[4].detail.as_deref(), Some("+hi"), "a write's content before its update arrives");
        assert_eq!(t.iter().map(|t| t.pending).collect::<Vec<_>>(), [false, false, false, false, true, true, false]);
        // A turn that ends leaves nothing running.
        let ended = format!("{}\n{}", sample(), up(5_000_000, serde_json::json!({ "sessionUpdate": "turn_completed", "stop_reason": "cancelled" })));
        assert!(parse_grok_updates(&ended).iter().all(|t| !t.pending));
    }

    /// grok 1.0.100's ask_user_question call (its rawInput, trimmed): the
    /// Chat showed the call with no text at all.
    #[test]
    fn an_ask_user_question_call_reads_as_its_question() {
        let jsonl = [
            up(1_000_000, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "q1", "title": "ask_user_question", "rawInput": { "questions": [{ "question": "Which colour: red, green or blue?", "options": [{ "label": "red", "description": "Red" }] }] } })),
            up(2_000_000, serde_json::json!({ "sessionUpdate": "tool_call_update", "toolCallId": "q1", "status": "completed", "content": [{ "type": "content", "content": { "type": "text", "text": "User has answered your questions: \"Which colour: red, green or blue?\"=\"green\"." } }] })),
        ]
        .join("\n");
        let turns = parse_grok_updates(&jsonl);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].text, "Which colour: red, green or blue?");
        assert!(turns[0].detail.as_deref().unwrap_or_default().contains("=\"green\""));
    }

    #[test]
    fn iso_ms_matches_known_dates() {
        assert_eq!(iso_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_ms(1_796_289_672_814), "2026-12-03T09:21:12.814Z");
    }

    #[test]
    fn a_grok_session_is_found_by_id_or_by_folder() {
        let root = std::env::temp_dir().join(format!("termic-grok-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let make = |cwd_dir: &str, id: &str| {
            let d = root.join(cwd_dir).join(id);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("updates.jsonl"), sample()).unwrap();
        };
        make("%2FUsers%2Fu%2Fapp", "old");
        std::thread::sleep(std::time::Duration::from_millis(20));
        make("%2FUsers%2Fu%2Fapp", "new");
        make("%2FUsers%2Fu%2Fapp-two", "other");
        std::fs::write(root.join("session_search.sqlite"), b"").unwrap();
        assert!(grok_session(&root, "/ignored", Some("other"), None).unwrap().ends_with("other/updates.jsonl"));
        assert!(grok_session(&root, "/Users/u/app", None, None).unwrap().ends_with("new/updates.jsonl"));
        assert_eq!(grok_session(&root, "/Users/u", None, None), None);
        assert_eq!(grok_session(&root, "/x", Some("missing"), None), None);
        assert_eq!(grok_session(&root, "/x", Some("../%2FUsers%2Fu%2Fapp/new"), None), None);
        assert_eq!(read_grok(&root, "/Users/u/app", Some("nope"), None).unwrap_err(), "no Grok session for this task yet (has the agent replied?)");
        let _ = std::fs::remove_dir_all(&root);
    }
}
