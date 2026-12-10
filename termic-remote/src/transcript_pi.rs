//! Pi (`pi`) and oh-my-pi (`omp`) sessions as turns. omp is a fork of pi
//! and keeps pi's session format (measured on pi 0.85 and omp 18.2):
//! `<home>/.pi/agent/sessions/<dir>/<time>_<id>.jsonl` and
//! `<home>/.omp/agent/sessions/<dir>/<time>_<id>.jsonl`, one JSON entry a
//! line. The `session` header carries the id and the cwd; omp writes a
//! `title` line before it. Entries form a tree by `id`/`parentId` (pi's
//! `/tree` branches in place), so the conversation is the path from the
//! last entry back to the root. The `<dir>` name is not the cwd in a form
//! worth decoding (omp shortens paths under home), so the header decides.

use crate::transcript::{bounded, one_line, TRANSCRIPT_TURNS};
use crate::wire::Turn;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// The task's pi conversation.
pub fn read_pi(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    let f = pi_session(&home.join(".pi").join("agent").join("sessions"), session_id, cwd, since)
        .ok_or("no Pi session for this task yet (has the agent replied?)")?;
    read(&f)
}

/// The task's omp conversation.
pub fn read_omp(home: &Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    let f = pi_session(&home.join(".omp").join("agent").join("sessions"), session_id, cwd, since)
        .ok_or("no oh-my-pi session for this task yet (has the agent replied?)")?;
    read(&f)
}

fn read(f: &Path) -> Result<Vec<Turn>, String> {
    let jsonl = std::fs::read_to_string(f).map_err(|e| format!("could not read the transcript ({e})"))?;
    Ok(parse_pi_jsonl(&jsonl))
}

/// The session under `sessions`: `*_<id>.jsonl` when the tab recorded the
/// id (the extension API's `sessionManager.getSessionId()`, the header's
/// `id`), else the most recently written whose header cwd is `cwd`.
pub fn pi_session(sessions: &Path, session_id: Option<&str>, cwd: &str, since: Option<std::time::SystemTime>) -> Option<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(sessions)
        .ok()?
        .flatten()
        .flat_map(|d| std::fs::read_dir(d.path()).into_iter().flatten().flatten())
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl") && !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')))
        .collect();
    if let Some(sid) = session_id {
        let suffix = format!("_{sid}.jsonl");
        return files.into_iter().find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().ends_with(&suffix)));
    }
    let key = |p: &PathBuf| (p.metadata().and_then(|m| m.modified()).ok(), p.file_name().map(|n| n.to_os_string()));
    files.sort_by_cached_key(|p| std::cmp::Reverse(key(p)));
    // omp records /tmp where pi records /private/tmp: the same folder.
    let real = std::fs::canonicalize(cwd).ok();
    // A bounded look back: the cwd's latest session is recent.
    files.into_iter().take(400).filter(|f| crate::transcript::written_since(f, since)).find(|f| {
        session_cwd(f).is_some_and(|c| c == cwd || (real.is_some() && std::fs::canonicalize(&c).ok() == real))
    })
}

/// The `cwd` in a session's header, within its first few lines.
fn session_cwd(f: &Path) -> Option<String> {
    use std::io::{BufRead, Read};
    let r = std::io::BufReader::new(std::fs::File::open(f).ok()?.take(1 << 20));
    r.lines().take(3).map_while(Result::ok).find_map(|l| {
        let v: serde_json::Value = serde_json::from_str(&l).ok()?;
        (v.get("type")?.as_str()? == "session").then(|| v.get("cwd")?.as_str().map(str::to_string))?
    })
}

/// A pi/omp session JSONL -> turns: the person's prompts, the replies, and
/// one turn per tool call, carrying its edit diff or its output. Thinking,
/// model changes, extension entries and summaries are left out.
pub fn parse_pi_jsonl(jsonl: &str) -> Vec<Turn> {
    let entries: Vec<serde_json::Value> = jsonl
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v.get("id").is_some() && v.get("type").and_then(|t| t.as_str()) != Some("session"))
        .collect();
    let by_id: HashMap<&str, usize> = entries.iter().enumerate().filter_map(|(i, v)| Some((v.get("id")?.as_str()?, i))).collect();
    // The current branch: the last entry and its ancestors.
    let mut path = Vec::new();
    let mut at = entries.len().checked_sub(1);
    while let Some(i) = at {
        if path.len() > entries.len() {
            break; // a cycle; never in a file pi wrote
        }
        path.push(i);
        at = entries[i].get("parentId").and_then(|p| p.as_str()).and_then(|p| by_id.get(p).copied());
    }
    path.reverse();

    let mut out: Vec<Turn> = Vec::new();
    let mut calls: HashMap<String, usize> = HashMap::new();
    let mut done: HashSet<String> = HashSet::new();
    let turn = |role: &str, text: String, tool: Option<String>, ts: &Option<String>, detail: Option<String>| Turn {
        role: role.into(),
        text: text.trim().to_string(),
        tool,
        ts: ts.clone(),
        detail,
        pending: false,
        files: Vec::new(),
    };
    for e in path.into_iter().map(|i| &entries[i]) {
        if e.get("type").and_then(|t| t.as_str()) != Some("message") {
            continue;
        }
        let Some(m) = e.get("message") else { continue };
        let ts = e.get("timestamp").and_then(|t| t.as_str()).map(str::to_string);
        let s = |k: &str| m.get(k).and_then(|x| x.as_str()).unwrap_or("");
        match s("role") {
            // omp marks a prompt it wrote itself (a subagent's task) "agent".
            "user" if matches!(s("attribution"), "" | "user") => {
                let text = content_text(m.get("content"));
                if !text.trim().is_empty() {
                    out.push(turn("user", text, None, &ts, None));
                }
            }
            "assistant" => {
                for b in m.get("content").and_then(|c| c.as_array()).into_iter().flatten() {
                    match b.get("type").and_then(|t| t.as_str()) {
                        Some("text") => {
                            let text = b.get("text").and_then(|t| t.as_str()).unwrap_or("");
                            if !text.trim().is_empty() {
                                out.push(turn("assistant", text.into(), None, &ts, None));
                            }
                        }
                        Some("toolCall") => {
                            let args = b.get("arguments");
                            if let Some(id) = b.get("id").and_then(|i| i.as_str()) {
                                calls.insert(id.to_string(), out.len());
                            }
                            let name = b.get("name").and_then(|n| n.as_str()).unwrap_or("tool").to_string();
                            out.push(turn("tool", summary(args), Some(name), &ts, args.and_then(args_diff)));
                        }
                        _ => {}
                    }
                }
            }
            // A call's result: an edit keeps the diff from its call, or
            // takes the one the tool reports (omp's edit is a patch
            // language, so only its result says what changed).
            "toolResult" => {
                let id = s("toolCallId");
                done.insert(id.to_string());
                if let Some(t) = calls.get(id).and_then(|&i| out.get_mut(i)).filter(|t| t.detail.is_none()) {
                    t.detail = m
                        .pointer("/details/diff")
                        .and_then(|d| d.as_str())
                        .and_then(result_diff)
                        .or_else(|| bounded(&drop_wall_time(&content_text(m.get("content")))));
                }
            }
            // A command the person ran themselves with `!`.
            "bashExecution" => out.push(turn("tool", one_line(s("command")), Some("bash".into()), &ts, bounded(s("output")))),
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

/// A string, or its text blocks joined.
fn content_text(c: Option<&serde_json::Value>) -> String {
    match c {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(blocks)) => {
            blocks.iter().filter_map(|b| b.get("text").and_then(|t| t.as_str())).collect::<Vec<_>>().join("\n")
        }
        _ => String::new(),
    }
}

/// One line saying what a call does: its command, path or pattern; for
/// omp's edit, the file its patch names (`[path#TAG]`); else omp's `i`,
/// the intent the model states with every call.
fn summary(args: Option<&serde_json::Value>) -> String {
    let Some(a) = args else { return String::new() };
    let pick = ["command", "path", "pattern", "url", "query"].iter().find_map(|k| a.get(*k).and_then(|v| v.as_str()));
    let patch_file = || {
        let first = a.get("input")?.as_str()?.lines().find(|l| !l.trim().is_empty())?.trim();
        let inner = first.strip_prefix('[')?.strip_suffix(']')?;
        Some(inner.rsplit_once('#').map_or(inner, |(p, _)| p))
    };
    one_line(pick.or_else(patch_file).or_else(|| a.get("i").and_then(|v| v.as_str())).unwrap_or(""))
}

/// What an editing call changes, as `-`/`+` lines: pi's edit (`edits` of
/// `oldText`/`newText`, or one pair at the top level in older pi), write's
/// `content` (all added).
fn args_diff(a: &serde_json::Value) -> Option<String> {
    let pair = |e: &serde_json::Value| -> Option<String> {
        let (old, new) = (e.get("oldText")?.as_str()?, e.get("newText")?.as_str()?);
        let mut d: Vec<String> = old.lines().map(|l| format!("-{l}")).collect();
        d.extend(new.lines().map(|l| format!("+{l}")));
        Some(d.join("\n"))
    };
    if let Some(edits) = a.get("edits").and_then(|e| e.as_array()) {
        return bounded(&edits.iter().filter_map(pair).collect::<Vec<_>>().join("\n@@\n"));
    }
    if let Some(d) = pair(a) {
        return bounded(&d);
    }
    a.get("path")?;
    bounded(&a.get("content")?.as_str()?.lines().map(|l| format!("+{l}")).collect::<Vec<_>>().join("\n"))
}

/// The changed lines of a tool's `details.diff`, line numbers dropped:
/// pi writes `+12 text`, omp `+12|text`; context lines start with a space.
fn result_diff(diff: &str) -> Option<String> {
    let lines: Vec<String> = diff
        .lines()
        .filter_map(|l| {
            let sign = l.chars().next().filter(|c| matches!(c, '+' | '-'))?;
            let rest = l[1..].trim_start_matches(' ').trim_start_matches(|c: char| c.is_ascii_digit());
            let rest = rest.strip_prefix('|').or_else(|| rest.strip_prefix(' ')).unwrap_or(rest);
            Some(format!("{sign}{rest}"))
        })
        .collect();
    bounded(&lines.join("\n"))
}

/// omp ends a command's output with a `Wall time: ...` line.
fn drop_wall_time(text: &str) -> String {
    let t = text.trim_end();
    match t.rsplit_once('\n') {
        Some((head, last)) if last.starts_with("Wall time:") => head.to_string(),
        _ => t.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("termic-transcript-pi-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// The shape of a pi session (synthetic): a prompt, a command, an edit,
    /// a write still running, and the thinking that is left out.
    const PI: &str = r#"{"type":"session","version":3,"id":"s1","timestamp":"2026-01-02T09:00:00.000Z","cwd":"/w/app"}
{"type":"model_change","id":"a1","parentId":null,"timestamp":"2026-01-02T09:00:00.100Z","provider":"p","modelId":"m"}
{"type":"message","id":"a2","parentId":"a1","timestamp":"2026-01-02T09:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"list then edit"}]}}
{"type":"message","id":"a3","parentId":"a2","timestamp":"2026-01-02T09:00:02.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"On it."},{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"ls -la"}}]}}
{"type":"message","id":"a4","parentId":"a3","timestamp":"2026-01-02T09:00:03.000Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"a.txt\n"}],"isError":false}}
{"type":"message","id":"a5","parentId":"a4","timestamp":"2026-01-02T09:00:04.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"c2","name":"edit","arguments":{"path":"a.txt","edits":[{"oldText":"x","newText":"x\ny"}]}}]}}
{"type":"message","id":"a6","parentId":"a5","timestamp":"2026-01-02T09:00:05.000Z","message":{"role":"toolResult","toolCallId":"c2","toolName":"edit","content":[{"type":"text","text":"ok"}],"details":{"diff":" 1 x\n+2 y"},"isError":false}}
{"type":"message","id":"a7","parentId":"a6","timestamp":"2026-01-02T09:00:06.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Done."},{"type":"toolCall","id":"c3","name":"write","arguments":{"path":"b.txt","content":"q"}}]}}
"#;

    /// GH #505: archive a task, make one with the same name (the same
    /// folder), and before its agent has a session the chat showed the
    /// archived task's. A session last written before the task was made is
    /// not the task's; one written since is, and an id still finds any.
    #[test]
    fn a_new_task_in_an_archived_tasks_folder_does_not_get_its_chat() {
        let root = scratch("since");
        std::fs::create_dir_all(root.join("d")).unwrap();
        let old = root.join("d").join("2026-01-01T09-00-00-000Z_old.jsonl");
        std::fs::write(&old, PI).unwrap();
        let made = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        std::fs::File::options().write(true).open(&old).unwrap().set_modified(made - std::time::Duration::from_secs(3600)).unwrap();
        assert_eq!(pi_session(&root, None, "/w/app", Some(made)), None, "the archived task's session");
        assert_eq!(pi_session(&root, None, "/w/app", None), Some(old.clone()), "no time given: as before");
        assert_eq!(pi_session(&root, Some("old"), "/w/app", Some(made)), Some(old.clone()), "a recorded id is the task's own");
        let new = root.join("d").join("2026-01-02T09-00-00-000Z_new.jsonl");
        std::fs::write(&new, PI).unwrap();
        std::fs::File::options().write(true).open(&new).unwrap().set_modified(made + std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(pi_session(&root, None, "/w/app", Some(made)), Some(new));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_pi_session_reads_as_turns() {
        let t = parse_pi_jsonl(PI);
        let got: Vec<(&str, &str, Option<&str>)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.tool.as_deref())).collect();
        assert_eq!(
            got,
            vec![
                ("user", "list then edit", None),
                ("assistant", "On it.", None),
                ("tool", "ls -la", Some("bash")),
                ("tool", "a.txt", Some("edit")),
                ("assistant", "Done.", None),
                ("tool", "b.txt", Some("write")),
            ]
        );
        assert_eq!(t[0].ts.as_deref(), Some("2026-01-02T09:00:01.000Z"));
        assert_eq!(t[2].detail.as_deref(), Some("a.txt"));
        assert_eq!(t[3].detail.as_deref(), Some("-x\n+x\n+y"), "the call's own diff");
        assert_eq!(t[5].detail.as_deref(), Some("+q"));
        assert!(t[5].pending && !t[3].pending && !t[2].pending);
    }

    /// omp's shape (synthetic): a title line before the header, `i` on every
    /// call, an edit whose input is a patch and whose result has the diff,
    /// bookkeeping entries, and a branch abandoned with `/tree`.
    #[test]
    fn an_omp_session_reads_as_turns_along_its_current_branch() {
        let omp = r##"{"type":"title","v":1,"title":"","pad":"   "}
{"type":"session","version":3,"id":"s2","timestamp":"2026-01-02T09:00:00.000Z","cwd":"/w/app"}
{"type":"message","id":"b1","parentId":null,"timestamp":"t1","message":{"role":"user","content":[{"type":"text","text":"go"}],"attribution":"user"}}
{"type":"message","id":"b2","parentId":"b1","timestamp":"t2","message":{"role":"assistant","content":[{"type":"text","text":"abandoned"}]}}
{"type":"message","id":"b3","parentId":"b1","timestamp":"t3","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"i":"list","command":"ls"}}]}}
{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1"},"id":"b4","parentId":"b3","timestamp":"t4"}
{"type":"message","id":"b5","parentId":"b4","timestamp":"t5","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"a.txt\n\n\nWall time: 0.01 seconds"}],"isError":false}}
{"type":"message","id":"b6","parentId":"b5","timestamp":"t6","message":{"role":"assistant","content":[{"type":"toolCall","id":"c2","name":"edit","arguments":{"i":"add y","input":"[a.txt#38C0]\nPUT >1:\n+y"}}]}}
{"type":"message","id":"b7","parentId":"b6","timestamp":"t7","message":{"role":"toolResult","toolCallId":"c2","toolName":"edit","content":[{"type":"text","text":"[a.txt#CB81]"}],"details":{"diff":" 1|x\n-2|old\n+2|y"},"isError":false}}
{"type":"message","id":"b8","parentId":"b7","timestamp":"t8","message":{"role":"user","content":[{"type":"text","text":"subagent task"}],"attribution":"agent"}}
{"type":"message","id":"b9","parentId":"b8","timestamp":"t9","message":{"role":"bashExecution","command":"git status","output":"clean","exitCode":0}}
{"type":"custom","customType":"session_exit","data":{},"id":"b10","parentId":"b9","timestamp":"t10"}
"##;
        let t = parse_pi_jsonl(omp);
        let got: Vec<(&str, &str)> = t.iter().map(|t| (t.role.as_str(), t.text.as_str())).collect();
        assert_eq!(got, vec![("user", "go"), ("tool", "ls"), ("tool", "a.txt"), ("tool", "git status")]);
        assert_eq!(t[1].detail.as_deref(), Some("a.txt"), "omp's timing line dropped");
        assert_eq!(t[2].detail.as_deref(), Some("-old\n+y"), "the diff the edit reported, numbers dropped");
        assert_eq!(t[3].detail.as_deref(), Some("clean"));
        assert!(t.iter().all(|t| !t.pending));
    }

    #[test]
    fn a_session_is_found_by_id_or_by_folder() {
        let root = scratch("find");
        let dir = root.join("--w-app--");
        std::fs::create_dir_all(&dir).unwrap();
        let header = |id: &str, cwd: &str| format!("{{\"type\":\"session\",\"version\":3,\"id\":\"{id}\",\"cwd\":\"{cwd}\"}}\n");
        std::fs::write(dir.join("2026-01-01T09-00-00-000Z_aaaa.jsonl"), header("aaaa", "/w/app")).unwrap();
        std::fs::write(dir.join("2026-01-02T09-00-00-000Z_bbbb.jsonl"), format!("{{\"type\":\"title\"}}\n{}", header("bbbb", "/w/app"))).unwrap();
        std::fs::write(dir.join("2026-01-03T09-00-00-000Z_cccc.jsonl"), header("cccc", "/w/app/sub")).unwrap();
        let name = |p: Option<PathBuf>| p.and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()));
        assert_eq!(name(pi_session(&root, Some("aaaa"), "/ignored", None)).as_deref(), Some("2026-01-01T09-00-00-000Z_aaaa.jsonl"));
        assert_eq!(name(pi_session(&root, None, "/w/app", None)).as_deref(), Some("2026-01-02T09-00-00-000Z_bbbb.jsonl"), "the newest for that folder");
        assert_eq!(pi_session(&root, Some("nope"), "/w/app", None), None);
        assert_eq!(pi_session(&root, None, "/w", None), None, "a parent folder is not the task's");
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(read_pi(&root, "/w/app", None, None).unwrap_err(), "no Pi session for this task yet (has the agent replied?)");
    }
}
