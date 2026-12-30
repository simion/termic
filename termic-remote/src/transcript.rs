//! Agent transcripts as turns, for a remote client's chat view. Shared by
//! the desktop (cli_server.rs) and the headless server, so both read a
//! session the same way.

use crate::wire::Turn;

/// How many turns a remote transcript carries: the recent conversation,
/// not a whole day's session.
pub const TRANSCRIPT_TURNS: usize = 200;
/// A tool call's input is summarised to this many characters.
const TOOL_SUMMARY_CHARS: usize = 160;

/// The task's conversation for a remote client (docs/remote.md): the
/// person's prompts, the agent's replies, and one line per tool call.
/// Returns the task's id with it, resolved from an id or a name.
/// Claude Code JSONL -> turns. Sidechain lines (a subagent's internal
/// conversation) and tool results are left out; the result of a tool is
/// what the agent says about it next.
pub fn parse_claude_jsonl(jsonl: &str) -> Vec<Turn> {
    let mut out = parse_claude_all(jsonl);
    let skip = out.len().saturating_sub(TRANSCRIPT_TURNS);
    out.drain(..skip);
    out
}

/// A Claude session file's recent turns, read from its end: a long
/// session's file runs to hundreds of MB, and a phone watching a working
/// agent asks every few seconds, which re-read and re-parsed the whole file
/// each time (130 MB: 74 ms of parsing alone). Parses the last 4 MB, then
/// 4x that until it holds `TAIL_MARGIN` turns past the cap (the oldest turn
/// of a window can be cut in half, and a call's result can land before its
/// window) or reaches the start. `read_from(offset)` returns the file's
/// bytes from `offset` to its end.
pub fn parse_claude_tail(len: u64, read_from: &mut dyn FnMut(u64) -> std::io::Result<Vec<u8>>) -> std::io::Result<Vec<Turn>> {
    const TAIL_MARGIN: usize = 20;
    let mut window: u64 = 4 << 20;
    loop {
        let start = len.saturating_sub(window);
        let bytes = read_from(start)?;
        let text = String::from_utf8_lossy(&bytes);
        // Mid-line: the first line is a fragment.
        let text = if start > 0 { text.split_once('\n').map_or("", |(_, rest)| rest) } else { &text };
        let mut out = parse_claude_all(text);
        if start == 0 || out.len() > TRANSCRIPT_TURNS + TAIL_MARGIN {
            let skip = out.len().saturating_sub(TRANSCRIPT_TURNS);
            out.drain(..skip);
            return Ok(out);
        }
        window = window.saturating_mul(4);
    }
}

/// [`parse_claude_tail`] over a file on this machine.
pub fn parse_claude_file(path: &std::path::Path) -> std::io::Result<Vec<Turn>> {
    use std::io::{Read, Seek, SeekFrom};
    let len = std::fs::metadata(path)?.len();
    parse_claude_tail(len, &mut |off| {
        let mut f = std::fs::File::open(path)?;
        f.seek(SeekFrom::Start(off))?;
        let mut b = Vec::new();
        f.read_to_end(&mut b)?;
        Ok(b)
    })
}

fn parse_claude_all(jsonl: &str) -> Vec<Turn> {
    let mut out: Vec<Turn> = Vec::new();
    // Prompts typed while Claude works wait in its queue (enqueue, then a
    // remove once Claude reads them): still waiting at the end = "queued".
    // The operations alone drift: a dequeue names nothing, a remove's text
    // can differ from its enqueue, and popAll empties it. So a prompt also
    // leaves the queue when it shows up as sent, and a finished turn
    // empties it (Claude drains its queue when a turn ends). Without these,
    // a long session left consumed prompts on the phone as Queued for good.
    let mut queue: Vec<(String, Option<String>)> = Vec::new();
    // What was said on a call, not yet echoed: when Claude is busy it also
    // queues the words as a plain prompt and sends them as a user line.
    // Shown once, from the call.
    let mut spoken: Vec<String> = Vec::new();
    let echo = |spoken: &mut Vec<String>, text: &str| match spoken.iter().position(|s| s == text.trim()) {
        Some(i) => { spoken.remove(i); true }
        None => false,
    };
    // A tool call's place in `out`, by its id, for its result to land on.
    let mut calls: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut results: std::collections::HashSet<String> = std::collections::HashSet::new();
    // The slash command (its place in `out`) its output lands on.
    let mut command: Option<usize> = None;
    // `/goal clear` was just drawn from the goal's own status.
    let mut cleared = false;
    // The goal last cleared or met: Claude writes its status again when it
    // resumes or compacts, and it ended once.
    let mut goal_over: Option<String> = None;
    // Claude's own "send the user this file" calls.
    let mut sends: std::collections::HashSet<String> = std::collections::HashSet::new();
    let sent = |queue: &mut Vec<(String, Option<String>)>, text: &str| {
        if let Some(i) = queue.iter().position(|(q, _)| q == text.trim()) {
            queue.remove(i);
        }
    };
    for line in jsonl.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        if v.get("type").and_then(|t| t.as_str()) == Some("queue-operation") {
            let text = v.get("content").and_then(|c| c.as_str()).unwrap_or("").trim().to_string();
            match v.get("operation").and_then(|o| o.as_str()) {
                // A subagent's hand-back is queued like a prompt but is not
                // the person's: it shows once Claude takes it (below).
                Some("enqueue") if text.contains("<agent-message") => {}
                // A call's words are queued for the transcript only; they
                // show from their voice_call_talk line (below), never queued.
                Some("enqueue") if voice_talk(&text).is_some() => {}
                Some("enqueue") if spoken.contains(&text) => {}
                Some("enqueue") if !text.is_empty() => {
                    queue.push((text, v.get("timestamp").and_then(|t| t.as_str()).map(str::to_string)))
                }
                Some("popAll") => queue.clear(),
                // A dequeue names nothing: it takes the oldest.
                Some("dequeue") | Some("remove") => {
                    let i = if text.is_empty() { Some(0) } else { queue.iter().position(|(q, _)| *q == text) };
                    if let Some(i) = i.filter(|&i| i < queue.len()) {
                        queue.remove(i);
                    }
                }
                _ => {}
            }
            continue;
        }
        // A subagent's conversation, and what Claude writes for itself: the
        // summary it continues from after a compaction is a "user" line
        // nobody typed (isCompactSummary, isVisibleInTranscriptOnly).
        let flag = |k: &str| v.get(k).and_then(|s| s.as_bool()) == Some(true);
        // What was said on a `/voice call`, both sides, as Claude Code prints
        // it in the terminal: a system line, so it never reaches the API.
        if v.get("subtype").and_then(|t| t.as_str()) == Some("voice_call_talk") {
            if let Some((role, text)) = v.get("content").and_then(|c| c.as_str()).and_then(voice_talk) {
                let ts = v.get("timestamp").and_then(|t| t.as_str()).map(str::to_string);
                if role == "user" {
                    spoken.push(text.clone());
                }
                out.push(Turn { role: role.into(), text, tool: None, ts, detail: None, pending: false, files: Vec::new() });
            }
            continue;
        }
        // A subagent's final report, handed back to this session: Claude
        // writes it as an isMeta "user" line ("Another Claude session sent a
        // message: <agent-message ...>"). Its own turn, so a client can show
        // it as the agent's report rather than drop it or call it the user's.
        if flag("isMeta") && !flag("isSidechain") {
            let text = v.pointer("/message/content").and_then(|c| c.as_str()).unwrap_or("");
            if let Some(report) = agent_report(text) {
                let ts = v.get("timestamp").and_then(|t| t.as_str()).map(str::to_string);
                out.push(Turn { role: "assistant".into(), text: report, tool: Some("Subagent".into()), ts, detail: None, pending: false, files: Vec::new() });
                continue;
            }
        }
        if flag("isSidechain") || flag("isCompactSummary") || flag("isVisibleInTranscriptOnly") || flag("isMeta") {
            continue;
        }
        let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let ts = v.get("timestamp").and_then(|t| t.as_str()).map(str::to_string);
        // Commands Claude runs itself (`/rename`, `/goal clear`) are "user"
        // or "system" lines, whichever (measured on 2.1.358: both).
        if kind == "system" {
            let text = v.get("content").and_then(|c| c.as_str()).unwrap_or("");
            match v.get("subtype").and_then(|t| t.as_str()) {
                Some("local_command") => {
                    command_line(&mut out, &mut command, &mut cleared, text, &ts);
                }
                Some("informational") => {
                    if let Some(name) = text.strip_prefix("Unknown command: ") {
                        push_turn(&mut out, "user", name.to_string(), None, ts, Some("Unknown command".into()));
                    }
                }
                _ => {}
            }
            continue;
        }
        // How a goal ended. Cleared mid-turn, this is the only record of it;
        // cleared while idle, the command's own lines follow.
        if let Some(g) = v.get("attachment").filter(|a| kind == "attachment" && a.get("type").and_then(|t| t.as_str()) == Some("goal_status")) {
            let goal = g.get("condition").and_then(|c| c.as_str()).unwrap_or("").to_string();
            let is = |k: &str| g.get(k).and_then(|m| m.as_bool()) == Some(true);
            if !is("met") {
                goal_over = None;
            } else if goal_over.as_ref() != Some(&goal) {
                if is("sentinel") {
                    push_turn(&mut out, "user", "/goal clear".into(), None, ts, bounded(&format!("Goal cleared: {goal}")));
                    cleared = true;
                } else {
                    let why = g.get("reason").and_then(|r| r.as_str()).and_then(bounded);
                    push_turn(&mut out, "tool", "Goal achieved".into(), Some("Goal".into()), ts, why);
                }
                goal_over = Some(goal);
            }
            continue;
        }
        // A prompt sent while Claude is still mid-turn is not a user line:
        // Claude records it as a queued_command attachment and folds it into
        // the next tool result. It is still the person's words.
        if kind == "attachment" {
            let a = v.get("attachment");
            let queued = a.and_then(|a| a.get("type")).and_then(|t| t.as_str()) == Some("queued_command")
                && a.and_then(|a| a.get("commandMode")).and_then(|m| m.as_str()) == Some("prompt");
            if let Some(text) = a.and_then(|a| a.get("prompt")).and_then(|p| p.as_str()).filter(|_| queued) {
                let text = text.trim();
                sent(&mut queue, text);
                if !text.is_empty() && !echo(&mut spoken, text) {
                    out.push(Turn { role: "user".into(), text: unwrap_pastes(text), tool: None, ts, detail: None, pending: false, files: Vec::new() });
                }
            }
            continue;
        }
        if kind != "user" && kind != "assistant" {
            continue;
        }
        if kind == "assistant" && v.pointer("/message/stop_reason").and_then(|r| r.as_str()) == Some("end_turn") {
            queue.clear();
        }
        let Some(content) = v.pointer("/message/content") else { continue };
        let push = |out: &mut Vec<Turn>, role: &str, text: String, tool: Option<String>, detail: Option<String>| {
            push_turn(out, role, text, tool, ts.clone(), detail)
        };
        match content {
            serde_json::Value::String(text) => {
                if kind == "user" && command_line(&mut out, &mut command, &mut cleared, text, &ts) {
                    continue;
                }
                // What Claude wraps in tags is not the person's words.
                if kind == "user" && (injected(text) || echo(&mut spoken, text)) {
                    continue;
                }
                if kind == "user" {
                    sent(&mut queue, text);
                }
                let text = if kind == "user" { unwrap_pastes(text) } else { text.clone() };
                push(&mut out, kind, text, None, None);
            }
            serde_json::Value::Array(blocks) => {
                for b in blocks {
                    match b.get("type").and_then(|t| t.as_str()) {
                        Some("text") => {
                            let text = b.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string();
                            if kind == "user" && command_line(&mut out, &mut command, &mut cleared, &text, &ts) {
                                continue;
                            }
                            if kind == "user" && (injected(&text) || echo(&mut spoken, &text)) {
                                continue;
                            }
                            if kind == "user" {
                                sent(&mut queue, &text);
                            }
                            let text = if kind == "user" { unwrap_pastes(&text) } else { text };
                            push(&mut out, kind, text, None, None);
                        }
                        Some("tool_use") if kind == "assistant" => {
                            let name = b.get("name").and_then(|n| n.as_str()).unwrap_or("tool").to_string();
                            if let Some(id) = b.get("id").and_then(|i| i.as_str()) {
                                calls.insert(id.to_string(), out.len());
                                if name == "SendUserFile" {
                                    sends.insert(id.to_string());
                                }
                            }
                            if name == "SendUserFile" {
                                let caption = b.pointer("/input/caption").and_then(|c| c.as_str()).unwrap_or("");
                                push(&mut out, "tool", caption.to_string(), Some(name), None);
                                continue;
                            }
                            push(&mut out, "tool", tool_summary(b.get("input")), Some(name), edit_diff(b.get("input")));
                        }
                        // A call's result arrives in the next user line,
                        // by the call's id. An edit keeps its diff: "the
                        // file was updated" says less than the change.
                        Some("tool_result") if kind == "user" => {
                            if let Some(id) = b.get("tool_use_id").and_then(|i| i.as_str()) {
                                results.insert(id.to_string());
                            }
                            let call = b.get("tool_use_id").and_then(|i| i.as_str()).filter(|i| sends.contains(*i));
                            if let Some((id, &i)) = call.and_then(|id| calls.get(id).map(|i| (id, i))) {
                                if let Some(t) = out.get_mut(i) {
                                    t.files = sent_files(id, v.pointer("/toolUseResult/attachments"));
                                }
                            }
                            let at = b.get("tool_use_id").and_then(|i| i.as_str()).and_then(|i| calls.get(i)).copied();
                            if let Some(t) = at.and_then(|i| out.get_mut(i)).filter(|t| t.detail.is_none()) {
                                t.detail = result_text(b.get("content"));
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    mark_pending(&mut out, &calls, &results);
    out.extend(queue.into_iter().filter(|(t, _)| !injected(t)).map(|(text, ts)| Turn { role: "queued".into(), text: unwrap_pastes(&text), tool: None, ts, detail: None, pending: false, files: Vec::new() }));
    out
}

/// The files a SendUserFile call delivered: Claude records each one's path.
fn sent_files(call: &str, list: Option<&serde_json::Value>) -> Vec<crate::wire::TurnFile> {
    let list = list.and_then(|l| l.as_array()).map(Vec::as_slice).unwrap_or_default();
    list.iter()
        .enumerate()
        .filter_map(|(n, a)| {
            let src = a.get("path")?.as_str()?.to_string();
            let name = src.rsplit(['/', '\\']).next().unwrap_or_default().to_string();
            let mime = a.get("media_type").and_then(|m| m.as_str()).unwrap_or_default().to_string();
            Some(crate::wire::TurnFile { id: format!("{call}-{n}"), name, mime, size: a.get("size").and_then(|s| s.as_u64()).unwrap_or(0), src })
        })
        .collect()
}

/// A prompt with pasted text: the paste is the person's words, the
/// `<pasted_content id="...">` tags around it are Claude Code's.
fn unwrap_pastes(text: &str) -> String {
    // Opening and closing tags both, each with or without attributes:
    // Claude Code writes `</pasted_content id="c771">` as well as the bare one.
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let at = [rest.find("<pasted_content"), rest.find("</pasted_content")].into_iter().flatten().min();
        let Some(at) = at else { break };
        out.push_str(&rest[..at]);
        let Some(end) = rest[at..].find('>') else { break };
        rest = &rest[at + end + 1..];
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// The report inside a subagent's hand-back (`<agent-message from="…">`):
/// what follows Claude Code's "The report follows:" preamble, with the two
/// spaces it indents every line by taken off. None when it is not one.
fn agent_report(text: &str) -> Option<String> {
    let start = text.find("<agent-message")?;
    let body = &text[start..];
    let body = &body[body.find('>')? + 1..];
    let body = body.split("</agent-message>").next().unwrap_or(body);
    let body = match body.find("The report follows:") {
        Some(i) => &body[i + "The report follows:".len()..],
        None => body,
    };
    let report = body.lines().map(|l| l.strip_prefix("  ").unwrap_or(l)).collect::<Vec<_>>().join("\n");
    let report = report.trim().to_string();
    (!report.is_empty()).then_some(report)
}

/// What is between `<tag>` and `</tag>`.
fn tagged<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let rest = &text[text.find(&format!("<{tag}>"))? + tag.len() + 2..];
    Some(&rest[..rest.find(&format!("</{tag}>"))?])
}

/// A line Claude writes for a slash command, a skill or a `!` command, or for
/// what one printed. The command is the person's turn, as they typed it, and
/// its output that turn's `detail`. `at`: where the last command is, for its
/// output. `cleared`: the goal's own status already drew a `/goal clear`,
/// which this command's lines may repeat. False when the line is none of these.
fn command_line(out: &mut Vec<Turn>, at: &mut Option<usize>, cleared: &mut bool, text: &str, ts: &Option<String>) -> bool {
    let typed = if text.starts_with("<command-") {
        tagged(text, "command-name").map(|name| format!("{name} {}", tagged(text, "command-args").unwrap_or("")).trim().to_string())
    } else if text.starts_with("<bash-input>") {
        tagged(text, "bash-input").map(|c| format!("!{}", c.trim()))
    } else {
        None
    };
    if let Some(typed) = typed.filter(|t| !t.is_empty()) {
        let again = std::mem::take(cleared)
            && out.last().is_some_and(|t| t.role == "user" && t.text == "/goal clear")
            && matches!(typed.as_str(), "/goal clear" | "/goal stop" | "/goal off" | "/goal reset" | "/goal none" | "/goal cancel");
        if again {
            if let Some(t) = out.last_mut() {
                t.text = typed;
            }
        } else {
            push_turn(out, "user", typed, None, ts.clone(), None);
        }
        *at = out.len().checked_sub(1);
        return true;
    }
    let printed: Vec<&str> = ["local-command-stdout", "local-command-stderr", "bash-stdout", "bash-stderr"]
        .iter()
        .filter(|tag| text.starts_with("<local-command-std") || text.starts_with("<bash-std") && tag.starts_with("bash"))
        .filter_map(|tag| tagged(text, tag))
        .collect();
    if printed.is_empty() {
        return false;
    }
    let printed = plain(&printed.join("\n")).replace("(ctrl+o to see full summary)", "");
    let printed = printed.trim_matches(['\n', '\r']).trim_end();
    let goal = printed.trim().starts_with("Goal set: ");
    match at.take().and_then(|i| out.get_mut(i)) {
        // Mid-turn a goal is a queued "Goal set: ..." prompt: the same words
        // here, so it is the same turn to a client.
        Some(t) if goal => t.text = printed.trim().to_string(),
        Some(t) => t.detail = bounded(printed).or(t.detail.take()),
        None if goal => push_turn(out, "user", printed.to_string(), None, ts.clone(), None),
        None => {}
    }
    true
}

/// Whether a turn is a command (`/rename x`, `!ls`), not words: never a name
/// for the task. A path (`/tmp/a is empty`) is words.
pub fn is_command(text: &str) -> bool {
    let first = text.split_whitespace().next().unwrap_or("");
    first.starts_with('!')
        || first.strip_prefix('/').is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | ':' | '.')))
}

/// `s` without its terminal colours (`ESC [ ... m` and the like).
fn plain(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
        } else if chars.next() == Some('[') {
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
        }
    }
    out
}

/// Text Claude records as a user line that is not the person's words:
/// leftover command tags, reminders, background-task notices.
fn injected(text: &str) -> bool {
    ["<command-", "<local-command", "<system-reminder>", "<task-notification>", "[Request interrupted by user"].iter().any(|p| text.starts_with(p))
}

/// One line saying what a tool call does: its command, path, pattern or
/// description, whichever it has, cut to `TOOL_SUMMARY_CHARS`.
fn tool_summary(input: Option<&serde_json::Value>) -> String {
    let Some(input) = input else { return String::new() };
    // Claude's keys, then Codex's (`cmd`) and Antigravity's (a
    // `toolSummary` it writes itself, then `CommandLine`, `Query`, ...).
    let pick = [
        "description", "toolSummary", "command", "cmd", "CommandLine", "file_path", "path", "AbsolutePath", "Path",
        "pattern", "Pattern", "url", "query", "Query", "prompt",
    ]
        .iter()
        .find_map(|k| input.get(*k).and_then(|v| v.as_str()))
        // agy's ask_question: {"questions":[{"question":"Which colour: ...?", ...}]}
        .or_else(|| input.pointer("/questions/0/question").and_then(|v| v.as_str()))
        .unwrap_or("");
    let one_line: String = pick.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() > TOOL_SUMMARY_CHARS {
        let cut: String = one_line.chars().take(TOOL_SUMMARY_CHARS).collect();
        format!("{cut}...")
    } else {
        one_line
    }
}

/// The tool calls in `calls` whose result never arrived are still running.
fn mark_pending(out: &mut [Turn], calls: &std::collections::HashMap<String, usize>, done: &std::collections::HashSet<String>) {
    for (id, &i) in calls {
        if !done.contains(id) {
            if let Some(t) = out.get_mut(i) {
                t.pending = true;
            }
        }
    }
}

/// One turn onto `out`, unless it says nothing (a tool call always says
/// which tool).
fn push_turn(out: &mut Vec<Turn>, role: &str, text: String, tool: Option<String>, ts: Option<String>, detail: Option<String>) {
    let text = text.trim().to_string();
    if !text.is_empty() || tool.is_some() {
        out.push(Turn { role: role.into(), text, tool, ts, detail, pending: false, files: Vec::new() });
    }
}

/// The patch inside a Codex `exec` script: `"*** Begin Patch\n...*** End
/// Patch"` as a string literal, so its newlines and quotes are escaped.
/// Without the Begin/End lines, like apply_patch's.
fn inline_patch(script: &str) -> Option<String> {
    let start = script.find("*** Begin Patch")? + "*** Begin Patch".len();
    let end = start + script[start..].find("*** End Patch")?;
    let body = &script[start..end];
    let body = if body.contains('\n') {
        body.to_string()
    } else {
        body.replace("\\n", "\n").replace("\\t", "\t").replace("\\\"", "\"").replace("\\'", "'").replace("\\\\", "\\")
    };
    let body = body.trim_matches('\n').to_string();
    (!body.is_empty()).then_some(body)
}

/// The shell command inside a Codex `exec` script
/// (`tools.exec_command({cmd:"npm test", ...})`), unescaped: what the call
/// does, where the script around it is only plumbing.
fn exec_command_of(script: &str) -> Option<String> {
    let at = script.find("exec_command(")?;
    let rest = &script[at..];
    let key = rest.find("cmd:").or_else(|| rest.find("\"cmd\":"))?;
    let rest = rest[key..].split_once(':')?.1.trim_start();
    let quote = rest.chars().next().filter(|c| matches!(c, '"' | '\'' | '`'))?;
    let mut out = String::new();
    let mut esc = false;
    for c in rest[1..].chars() {
        match (esc, c) {
            (true, 'n') => { out.push(' '); esc = false; }
            (true, c) => { out.push(c); esc = false; }
            (false, '\\') => esc = true,
            (false, c) if c == quote => return Some(out),
            (false, c) => out.push(c),
        }
    }
    None
}

/// Codex wraps a command's output in a header ("Exit code: 0\nWall time:
/// ...\nOutput:\n"); the output is the part worth showing.
fn codex_output(text: &str) -> String {
    match text.split_once("\nOutput:\n") {
        Some((_, out)) => out.to_string(),
        None => text.to_string(),
    }
}

/// A tool call's detail is cut to this many characters: enough for a
/// test run's tail or a real diff, not a whole file.
const DETAIL_CHARS: usize = 4000;

/// `s` cut to `DETAIL_CHARS`, blank lines around it trimmed; None when empty.
pub(crate) fn bounded(s: &str) -> Option<String> {
    let s = s.trim_end().trim_start_matches(['\n', '\r']);
    if s.trim().is_empty() {
        return None;
    }
    Some(if s.chars().count() > DETAIL_CHARS { format!("{}\n...", s.chars().take(DETAIL_CHARS).collect::<String>()) } else { s.to_string() })
}

/// What an editing call changes, as `-`/`+` lines: Claude's Edit
/// (`old_string`/`new_string`), MultiEdit (`edits`) and Write (`content`,
/// all added).
fn edit_diff(input: Option<&serde_json::Value>) -> Option<String> {
    let input = input?;
    let pair = |e: &serde_json::Value| -> Option<String> {
        let old = e.get("old_string")?.as_str()?;
        let new = e.get("new_string")?.as_str()?;
        let mut d: Vec<String> = old.lines().map(|l| format!("-{l}")).collect();
        d.extend(new.lines().map(|l| format!("+{l}")));
        Some(d.join("\n"))
    };
    if let Some(edits) = input.get("edits").and_then(|e| e.as_array()) {
        return bounded(&edits.iter().filter_map(pair).collect::<Vec<_>>().join("\n@@\n"));
    }
    if let Some(d) = pair(input) {
        return bounded(&d);
    }
    let content = input.get("content")?.as_str()?;
    input.get("file_path")?;
    bounded(&content.lines().map(|l| format!("+{l}")).collect::<Vec<_>>().join("\n"))
}

/// A tool_result's text: a string, or its text blocks joined.
fn result_text(content: Option<&serde_json::Value>) -> Option<String> {
    match content? {
        serde_json::Value::String(s) => bounded(s),
        serde_json::Value::Array(blocks) => bounded(
            &blocks.iter().filter_map(|b| b.get("text").and_then(|t| t.as_str())).collect::<Vec<_>>().join("\n"),
        ),
        _ => None,
    }
}

// ───────────────────────────── codex ──────────────────────────────────

/// Codex's rollout JSONL -> turns. Its `user` messages also carry what
/// Codex injects (`<environment_context>`, `# AGENTS.md instructions`,
/// `<turn_aborted>`, image markers), which are not the person's words;
/// `developer` messages and reasoning are left out, and a tool's output
/// is what the agent says about it next. Versions before 0.150 also wrote
/// `user_message` events, later ones do not, so the response items are
/// the one source that covers both.
pub fn parse_codex_jsonl(jsonl: &str) -> Vec<Turn> {
    let mut out: Vec<Turn> = Vec::new();
    let mut calls: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut results: std::collections::HashSet<String> = std::collections::HashSet::new();
    for line in jsonl.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        // A voice call (`/voice`, 0.179): each side's words as it says them.
        // What Codex then hands its main thread is a `<realtime_delegation>`
        // user message, which `codex_injected` leaves out.
        if v.get("type").and_then(|t| t.as_str()) == Some("realtime_item") {
            let p = &v["payload"];
            if p["type"] == "transcript_segment" {
                if let (Some(role @ ("user" | "assistant")), Some(text)) = (p["role"].as_str(), p["text"].as_str()) {
                    let ts = v.get("timestamp").and_then(|t| t.as_str()).map(str::to_string);
                    push_turn(&mut out, role, text.trim().to_string(), None, ts, None);
                }
            }
            continue;
        }
        if v.get("type").and_then(|t| t.as_str()) != Some("response_item") {
            continue;
        }
        let ts = v.get("timestamp").and_then(|t| t.as_str()).map(str::to_string);
        let Some(p) = v.get("payload") else { continue };
        let str_of = |k: &str| p.get(k).and_then(|x| x.as_str()).unwrap_or("");
        let push = |out: &mut Vec<Turn>, role: &str, text: String, tool: Option<String>, detail: Option<String>| {
            push_turn(out, role, text, tool, ts.clone(), detail)
        };
        match (str_of("type"), str_of("role")) {
            ("message", role @ ("user" | "assistant")) => {
                let want = if role == "user" { "input_text" } else { "output_text" };
                let text = p
                    .get("content")
                    .and_then(|c| c.as_array())
                    .into_iter()
                    .flatten()
                    .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some(want))
                    .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                    .filter(|t| role == "assistant" || !codex_injected(t))
                    .collect::<Vec<_>>()
                    .join("\n");
                push(&mut out, role, text, None, None);
            }
            ("function_call", _) => {
                let args = serde_json::from_str::<serde_json::Value>(str_of("arguments")).ok();
                calls.insert(str_of("call_id").to_string(), out.len());
                push(&mut out, "tool", tool_summary(args.as_ref()), Some(str_of("name").to_string()), None);
            }
            // A call's output, by its call_id. apply_patch keeps its patch.
            ("function_call_output" | "custom_tool_call_output", _) => {
                results.insert(str_of("call_id").to_string());
                // A string, an array of content items (`input_text`), or an
                // object with `content`, by version and tool.
                let text = match p.get("output") {
                    Some(serde_json::Value::String(s)) => s.clone(),
                    Some(serde_json::Value::Array(items)) => {
                        items.iter().filter_map(|i| i.get("text").and_then(|t| t.as_str())).collect::<Vec<_>>().join("\n")
                    }
                    Some(o) => o.get("content").and_then(|c| c.as_str()).unwrap_or("").to_string(),
                    None => String::new(),
                };
                if let Some(t) = calls.get(str_of("call_id")).and_then(|&i| out.get_mut(i)).filter(|t| t.detail.is_none()) {
                    t.detail = bounded(&codex_output(&text));
                }
            }
            // apply_patch: its input is the patch, so name the files it
            // touches and keep the patch. Any other custom tool (`exec`, a
            // script) is summarised by its input; its output is its detail.
            ("custom_tool_call", _) => {
                calls.insert(str_of("call_id").to_string(), out.len());
                let input = str_of("input");
                if str_of("name") == "apply_patch" {
                    let files: Vec<&str> = input
                        .lines()
                        .filter_map(|l| {
                            ["*** Update File: ", "*** Add File: ", "*** Delete File: "].iter().find_map(|k| l.strip_prefix(k))
                        })
                        .collect();
                    let patch: Vec<&str> = input.lines().filter(|l| !l.starts_with("*** Begin Patch") && !l.starts_with("*** End Patch")).collect();
                    push(&mut out, "tool", one_line(&files.join(", ")), Some(str_of("name").to_string()), bounded(&patch.join("\n")));
                } else if let Some(patch) = inline_patch(input) {
                    // An edit through `exec`: the patch is a string in the script.
                    let files: Vec<&str> = patch
                        .lines()
                        .filter_map(|l| ["*** Update File: ", "*** Add File: ", "*** Delete File: "].iter().find_map(|k| l.strip_prefix(k)))
                        .collect();
                    let summary = one_line(&files.join(", "));
                    push(&mut out, "tool", summary, Some(exec_tool_name(input).unwrap_or_else(|| str_of("name").to_string())), bounded(&patch));
                } else if let Some(qs) = js_call_arg(input).as_ref().and_then(|a| a.get("questions")).and_then(|q| q.as_array()) {
                    // Questions asked through `exec`: what was asked, not the script.
                    let asked: Vec<&str> = qs.iter().filter_map(|q| q.get("question").and_then(|t| t.as_str())).collect();
                    push(&mut out, "tool", one_line(&asked.join("  ")), Some("request_user_input".into()), None);
                } else {
                    let summary = exec_command_of(input).unwrap_or_else(|| input.to_string());
                    push(&mut out, "tool", one_line(&summary), Some(exec_tool_name(input).unwrap_or_else(|| str_of("name").to_string())), None);
                }
            }
            ("web_search_call", _) => {
                let action = p.get("action");
                push(&mut out, "tool", tool_summary(action), Some("web_search".into()), None);
            }
            _ => {}
        }
    }
    mark_pending(&mut out, &calls, &results);
    let skip = out.len().saturating_sub(TRANSCRIPT_TURNS);
    out.drain(..skip);
    out
}

/// The tool a Codex `exec` script calls, when it calls exactly one:
/// `tools.exec_command(...)` is `exec_command`, and a namespaced
/// `tools.message_user__request_user_input` is `request_user_input`.
fn exec_tool_name(script: &str) -> Option<String> {
    let mut names = script.match_indices("tools.").filter_map(|(i, _)| {
        let rest = &script[i + 6..];
        let end = rest.find(|c: char| !(c.is_alphanumeric() || c == '_'))?;
        rest[end..].trim_start().starts_with('(').then(|| rest[..end].rsplit("__").next().unwrap_or(&rest[..end]).to_string())
    });
    let first = names.next()?;
    names.all(|n| n == first).then_some(first)
}

/// A block Codex adds to the person's message: a tagged block (the whole
/// text is `<tag ...>...`), its AGENTS.md preamble, or an image marker.
fn codex_injected(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("# AGENTS.md instructions")
        || t.starts_with("</image>")
        || (t.starts_with('<') && t[1..].starts_with(|c: char| c.is_ascii_lowercase()) && t[1..].split(['>', ' ']).next().is_some_and(|tag| {
            tag.chars().all(|c| c.is_ascii_lowercase() || c == '_') && t.trim_end().ends_with('>')
        }))
}

/// The task's Codex rollout under `sessions` (`~/.codex/sessions`): the
/// one named for `session_id` when the tab recorded it, else the newest
/// whose session started in `cwd`. Rollouts live under YYYY/MM/DD and are
/// named by start time, so name order is time order.
pub fn codex_rollout(sessions: &std::path::Path, session_id: Option<&str>, cwd: &str, since: Option<std::time::SystemTime>) -> Option<std::path::PathBuf> {
    let sorted_desc = |d: &std::path::Path| -> Vec<std::path::PathBuf> {
        let mut v: Vec<_> = std::fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()).collect();
        v.sort();
        v.reverse();
        v
    };
    let mut checked = 0;
    for y in sorted_desc(sessions) {
        for m in sorted_desc(&y) {
            for d in sorted_desc(&m) {
                for f in sorted_desc(&d) {
                    let name = f.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    if !name.ends_with(".jsonl") {
                        continue;
                    }
                    match session_id {
                        Some(sid) => {
                            if name.ends_with(&format!("-{sid}.jsonl")) {
                                return Some(f);
                            }
                        }
                        None => {
                            // A bounded look back: the cwd's latest session is recent.
                            checked += 1;
                            if checked > 400 {
                                return None;
                            }
                            if codex_session_cwd(&f).as_deref() == Some(cwd) && written_since(&f, since) {
                                return Some(f);
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

/// The `cwd` in a rollout's first line (`session_meta`).
fn codex_session_cwd(f: &std::path::Path) -> Option<String> {
    use std::io::{BufRead, Read};
    let mut first = String::new();
    std::io::BufReader::new(std::fs::File::open(f).ok()?.take(1 << 20)).read_line(&mut first).ok()?;
    let v: serde_json::Value = serde_json::from_str(&first).ok()?;
    (v.get("type")?.as_str()? == "session_meta").then(|| v.pointer("/payload/cwd")?.as_str().map(str::to_string))?
}

// ─────────────────────────── antigravity ───────────────────────────────

/// Antigravity (agy) keeps a conversation as a SQLite file of steps, each
/// a protobuf with no published schema. Read from agy 1.5: the step's
/// type is in its own column; a person's prompt (14) carries its text at
/// 19.2, an agent turn (15) its reply at 20.1 and each tool call at 20.7
/// (name 2, JSON arguments 3). Other steps (tool results, bookkeeping)
/// are left out, like Claude's tool results. A shape that does not match
/// reads as nothing rather than as noise.
const AGY_USER: i64 = 14;
const AGY_AGENT: i64 = 15;
/// A tool call's result: its call id at [5,4,1], a command's output at
/// [140,2,3,10,3,4] (measured on agy's run_command, 2026-11).
const AGY_RESULT: i64 = 132;

pub fn parse_antigravity_steps<'a>(steps: impl IntoIterator<Item = (i64, &'a [u8])>) -> Vec<Turn> {
    use crate::pb;
    let mut out: Vec<Turn> = Vec::new();
    // A call's place in `out`, by its id, for its result step to land on.
    let mut calls: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut results: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut heard: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (kind, payload) in steps {
        match kind {
            AGY_USER => {
                let text = pb::text(payload, &[19, 2]).unwrap_or_default();
                match agy_talk(&text) {
                    // A call (`/voice live`): its lines, each once.
                    Some(lines) => {
                        for (key, role, said) in lines {
                            if heard.insert(key) {
                                push_turn(&mut out, role, said, None, None, None);
                            }
                        }
                    }
                    None => push_turn(&mut out, "user", text, None, None, None),
                }
            }
            AGY_AGENT => {
                push_turn(&mut out, "assistant", pb::text(payload, &[20, 1]).unwrap_or_default(), None, None, None);
                for call in pb::get(payload, &[20, 7]) {
                    let Some(name) = pb::text(call, &[2]) else { continue };
                    let args = pb::text(call, &[3]).and_then(|a| serde_json::from_str::<serde_json::Value>(&a).ok());
                    if let Some(id) = pb::text(call, &[1]) {
                        calls.insert(id, out.len());
                    }
                    let diff = args.as_ref().and_then(agy_edit_diff);
                    push_turn(&mut out, "tool", tool_summary(args.as_ref()), Some(name), None, diff);
                }
            }
            // A call's result: a command's terminal output. An edit keeps its diff.
            AGY_RESULT => {
                if let Some(id) = pb::text(payload, &[5, 4, 1]) {
                    results.insert(id);
                }
                let at = pb::text(payload, &[5, 4, 1]).and_then(|id| calls.get(&id).copied());
                if let Some(t) = at.and_then(|i| out.get_mut(i)).filter(|t| t.detail.is_none()) {
                    t.detail = pb::text(payload, &[140, 2, 3, 10, 3, 4]).and_then(|o| bounded(&o.replace("\r\n", "\n")));
                }
            }
            _ => {}
        }
    }
    mark_pending(&mut out, &calls, &results);
    let skip = out.len().saturating_sub(TRANSCRIPT_TURNS);
    out.drain(..skip);
    out
}

/// What agy's voice call hands its agent, as a person's prompt:
/// `<talker_agent_context>` around lines `[<time>] user: "..."` (the
/// person) and `[<time>] talker: "..."` (the voice). Each block repeats
/// some lines of the last, so a line is keyed by its time and speaker.
fn agy_talk(text: &str) -> Option<Vec<(String, &'static str, String)>> {
    let text = text.trim();
    // A call's first prompt opens with agy's own instructions, which name
    // the context tag themselves: skip past their end, not to that mention.
    let text = match text.strip_prefix("<voice_instructions>") {
        Some(rest) => match rest.split_once("</voice_instructions>") {
            Some((_, after)) if !after.trim().is_empty() => after.trim(),
            _ => return Some(Vec::new()),
        },
        None => text,
    };
    let body = text.strip_prefix("<talker_agent_context>")?;
    let body = body.trim_end().strip_suffix("</talker_agent_context>").unwrap_or(body);
    let mut out: Vec<(String, &'static str, String)> = Vec::new();
    for line in body.lines() {
        let line = line.trim();
        let parsed = line.strip_prefix('[').and_then(|r| r.split_once("] ")).and_then(|(at, rest)| {
            let (who, said) = rest.split_once(": ")?;
            let role = match who {
                "user" => "user",
                "talker" => "assistant",
                _ => return None,
            };
            Some((format!("{at} {who}"), role, said.trim().trim_matches('"').to_string()))
        });
        match parsed {
            Some(l) => out.push(l),
            // A quote that runs over lines continues the last one.
            None => {
                if let Some(last) = out.last_mut() {
                    last.2 = format!("{}\n{}", last.2, line.trim_end_matches('"'));
                }
            }
        }
    }
    Some(out)
}

/// What an agy editing call changes, as `-`/`+` lines: edit_file's
/// `Target`/`Replacement`, write_file's `Content` (all added).
fn agy_edit_diff(args: &serde_json::Value) -> Option<String> {
    let s = |k: &str| args.get(k).and_then(|v| v.as_str());
    if let (Some(old), Some(new)) = (s("Target"), s("Replacement")) {
        let mut d: Vec<String> = old.lines().map(|l| format!("-{l}")).collect();
        d.extend(new.lines().map(|l| format!("+{l}")));
        return bounded(&d.join("\n"));
    }
    s("Content").and_then(|c| bounded(&c.lines().map(|l| format!("+{l}")).collect::<Vec<_>>().join("\n")))
}

/// The questions of the last `ask_question` in an agy conversation, as
/// asked (screen::attach_agy_quiz checks they are the ones on screen):
/// `{"questions":[{"question","options":["..."],"is_multi_select"}]}`.
pub fn last_agy_quiz(db: &std::path::Path) -> Option<Vec<crate::wire::QuizItem>> {
    use crate::wire::{QuizChoice, QuizItem};
    let rows = antigravity_rows(db, None).ok()?;
    let args = rows.iter().rev().filter(|(k, _)| *k == AGY_AGENT).find_map(|(_, p)| {
        crate::pb::get(p, &[20, 7]).into_iter().rev()
            .find(|c| crate::pb::text(c, &[2]).as_deref() == Some("ask_question"))
            .and_then(|c| crate::pb::text(c, &[3]))
    })?;
    let v: serde_json::Value = serde_json::from_str(&args).ok()?;
    let items: Vec<QuizItem> = v.get("questions")?.as_array()?.iter().map(|q| QuizItem {
        header: String::new(),
        question: q.get("question").and_then(|t| t.as_str()).unwrap_or_default().to_string(),
        multi: q.get("is_multi_select").and_then(|m| m.as_bool()).unwrap_or(false),
        options: q.get("options").and_then(|o| o.as_array()).into_iter().flatten()
            .filter_map(|o| o.as_str())
            .map(|l| QuizChoice { label: l.to_string(), ..Default::default() })
            .collect(),
    }).collect();
    let ok = !items.is_empty() && items.iter().all(|i| !i.question.is_empty() && !i.options.is_empty());
    ok.then_some(items)
}

/// Read an agy conversation file. Read-only: agy may be writing it (WAL).
pub fn read_antigravity(db: &std::path::Path) -> Result<Vec<Turn>, String> {
    let rows = antigravity_rows(db, None)?;
    Ok(parse_antigravity_steps(rows.iter().map(|(k, p)| (*k, p.as_slice()))))
}

fn antigravity_rows(db: &std::path::Path, limit: Option<u32>) -> Result<Vec<(i64, Vec<u8>)>, String> {
    use rusqlite::OpenFlags;
    let con = rusqlite::Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("could not open the conversation ({e})"))?;
    let sql = match limit {
        Some(n) => format!("SELECT step_type, step_payload FROM steps WHERE step_type = {AGY_USER} ORDER BY idx LIMIT {n}"),
        None => "SELECT step_type, step_payload FROM steps ORDER BY idx".to_string(),
    };
    let mut st = con.prepare(&sql).map_err(|e| format!("not a conversation agy can be read from ({e})"))?;
    let rows = st
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?.unwrap_or_default())))
        .map_err(|e| e.to_string())?
        .flatten()
        .collect();
    Ok(rows)
}

/// The task's agy conversation in `dir`
/// (`~/.gemini/antigravity-cli/conversations`): `<id>.db` when the tab
/// recorded the conversation id, else the newest whose first prompt names
/// `cwd` as its workspace (`file://<cwd>` in that step, wherever agy keeps
/// it in the message).
pub fn antigravity_conversation(dir: &std::path::Path, conversation: Option<&str>, cwd: &str, since: Option<std::time::SystemTime>) -> Option<std::path::PathBuf> {
    if let Some(id) = conversation {
        let f = dir.join(format!("{id}.db"));
        return f.is_file().then_some(f);
    }
    let mut dbs: Vec<(std::time::SystemTime, std::path::PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "db"))
        .filter_map(|p| Some((p.metadata().ok()?.modified().ok()?, p)))
        .collect();
    dbs.sort_by_key(|d| std::cmp::Reverse(d.0));
    let needle = format!("file://{cwd}");
    let ends = |b: &[u8], at: usize| b.get(at).is_none_or(|c| !(c.is_ascii_alphanumeric() || matches!(c, b'/' | b'-' | b'_' | b'.')));
    dbs.into_iter().take(40).map(|(_, p)| p).filter(|p| written_since(p, since)).find(|p| {
        antigravity_rows(p, Some(1)).ok().and_then(|r| r.into_iter().next()).is_some_and(|(_, payload)| {
            payload.windows(needle.len()).enumerate().any(|(i, w)| w == needle.as_bytes() && ends(&payload, i + needle.len()))
        })
    })
}

/// One line, cut to `TOOL_SUMMARY_CHARS`.
pub(crate) fn one_line(s: &str) -> String {
    let one: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > TOOL_SUMMARY_CHARS {
        format!("{}...", one.chars().take(TOOL_SUMMARY_CHARS).collect::<String>())
    } else {
        one
    }
}

/// A task's conversation for an agent other than Claude, from `home`:
/// each agent's own session store (Codex's rollouts, agy's conversation
/// files, the rest in transcript_<agent>.rs), found by the session id the
/// tab recorded or, without one, by the task's folder.
/// Whether `p` was written at or after `since`. Without a session id the
/// folder decides, and a task made in the folder of an archived one with
/// the same name found that one's conversation (GH #505): a session last
/// written before the task existed is not the task's.
pub(crate) fn written_since(p: &std::path::Path, since: Option<std::time::SystemTime>) -> bool {
    since.is_none_or(|s| p.metadata().and_then(|m| m.modified()).is_ok_and(|t| t >= s))
}

/// `since` in microseconds since the epoch, 0 without one: for the agents
/// whose sessions carry their own time (scaled to each one's unit).
pub(crate) fn since_us(since: Option<std::time::SystemTime>) -> i64 {
    since.and_then(|s| s.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_micros() as i64)
}

/// `since`: when the task was made; a session found by folder alone must
/// have been written since (see [`written_since`]).
pub fn other_agent(agent: &str, home: &std::path::Path, cwd: &str, session_id: Option<&str>, since: Option<std::time::SystemTime>) -> Result<Vec<Turn>, String> {
    match agent {
        "codex" => {
            let f = codex_rollout(&home.join(".codex").join("sessions"), session_id, cwd, since)
                .ok_or("no Codex session for this task yet (has the agent replied?)")?;
            let jsonl = std::fs::read_to_string(&f).map_err(|e| format!("could not read the transcript ({e})"))?;
            Ok(parse_codex_jsonl(&jsonl))
        }
        "agy" | "antigravity" => {
            let dir = home.join(".gemini").join("antigravity-cli").join("conversations");
            let f = antigravity_conversation(&dir, session_id, cwd, since).ok_or("no Antigravity conversation for this task yet (has the agent replied?)")?;
            read_antigravity(&f)
        }
        "pi" => crate::transcript_pi::read_pi(home, cwd, session_id, since),
        "omp" => crate::transcript_pi::read_omp(home, cwd, session_id, since),
        "opencode" => crate::transcript_opencode::read_opencode(home, cwd, session_id, since),
        "copilot" => crate::transcript_copilot::read_copilot(home, cwd, session_id, since),
        "grok" => crate::transcript_grok::read_grok(home, cwd, session_id, since),
        "cursor" => crate::transcript_cursor::read_cursor(home, cwd, session_id, since),
        "devin" => crate::transcript_devin::read_devin(home, cwd, session_id, since),
        "muse" => crate::transcript_muse::read_muse(home, cwd, session_id, since),
        other => Err(format!("this task runs \"{other}\", whose conversations Termic does not read")),
    }
}

/// Claude Code's transcript-directory name for a cwd: every character
/// that is not ASCII alphanumeric becomes '-' ("/Users/x/.config/dotfiles"
/// -> "-Users-x--config-dotfiles").
pub fn claude_project_dir_name(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// The agent's last message out of a Claude Code JSONL transcript: the
/// last "assistant" line carrying non-empty text content (tool-use-only
/// turns are skipped). Shared by the desktop's `result` and termic-server.
pub fn last_assistant_text(jsonl: &str) -> Option<String> {
    for line in jsonl.lines().rev() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        if v.get("type").and_then(|t| t.as_str()) != Some("assistant") {
            continue;
        }
        // Sidechain lines are a subagent's internal conversation
        // interleaved in the same transcript; their last message is not
        // the agent's answer.
        if v.get("isSidechain").and_then(|s| s.as_bool()) == Some(true) {
            continue;
        }
        let Some(content) = v.pointer("/message/content") else { continue };
        let text = match content {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Array(blocks) => blocks
                .iter()
                .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => continue,
        };
        if !text.trim().is_empty() {
            return Some(text);
        }
    }
    None
}

/// Where the newest turn of a Claude Code JSONL transcript stands.
#[derive(Debug, Clone, PartialEq)]
pub enum LastTurn {
    /// The turn ended (`stop_reason` other than `tool_use`); its last text.
    Finished(String),
    /// The turn ended with no text in it.
    NoText,
    /// The turn has not been written to its end yet: the agent's work-done
    /// signal can land a few ms before its final line does, and reading
    /// then would serve an EARLIER message of the turn as its answer.
    Unfinished,
}

/// The newest turn's answer, refusing a turn whose last line is not in yet.
/// A turn starts at the last real prompt (a non-sidechain `user` line that
/// is not a tool result). A transcript that never records `stop_reason`
/// (older Claude Code) reads as `last_assistant_text` always did.
pub fn last_turn_text(jsonl: &str) -> LastTurn {
    let lines: Vec<serde_json::Value> = jsonl.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let main = |v: &serde_json::Value| v.get("isSidechain").and_then(|s| s.as_bool()) != Some(true);
    let kind = |v: &serde_json::Value, k: &str| v.get("type").and_then(|t| t.as_str()) == Some(k);
    let stop = |v: &serde_json::Value| v.pointer("/message/stop_reason").and_then(|s| s.as_str()).map(str::to_string);
    if !lines.iter().any(|v| kind(v, "assistant") && stop(v).is_some()) {
        return last_assistant_text(jsonl).map_or(LastTurn::NoText, LastTurn::Finished);
    }
    let is_prompt = |v: &serde_json::Value| {
        kind(v, "user")
            && main(v)
            && match v.pointer("/message/content") {
                Some(serde_json::Value::String(_)) => true,
                Some(serde_json::Value::Array(b)) => !b.iter().any(|x| x.get("type").and_then(|t| t.as_str()) == Some("tool_result")),
                _ => false,
            }
    };
    let start = lines.iter().rposition(is_prompt).map_or(0, |i| i + 1);
    let turn: Vec<&serde_json::Value> = lines[start..].iter().filter(|v| kind(v, "assistant") && main(v)).collect();
    match turn.last().and_then(|v| stop(v)) {
        Some(s) if s != "tool_use" => {}
        _ => return LastTurn::Unfinished,
    }
    let text = turn.iter().rev().find_map(|v| {
        let t = match v.pointer("/message/content")? {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Array(blocks) => blocks
                .iter()
                .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => return None,
        };
        (!t.trim().is_empty()).then_some(t)
    });
    text.map_or(LastTurn::NoText, LastTurn::Finished)
}

/// [`last_turn_text`] of a file on this machine, read from its end: the
/// last 1 MB, then 4x that until the part read holds the last prompt and a
/// line with a `stop_reason` (then nothing before it can change the answer)
/// or reaches the start. A long session's file runs to hundreds of MB, and
/// reading it whole parsed every line into memory.
pub fn last_turn_text_file(path: &std::path::Path) -> std::io::Result<LastTurn> {
    use std::io::{Read, Seek, SeekFrom};
    let len = std::fs::metadata(path)?.len();
    let mut window: u64 = 1 << 20;
    loop {
        let start = len.saturating_sub(window);
        let mut f = std::fs::File::open(path)?;
        f.seek(SeekFrom::Start(start))?;
        let mut b = Vec::new();
        f.read_to_end(&mut b)?;
        let text = String::from_utf8_lossy(&b);
        let text = if start > 0 { text.split_once('\n').map_or("", |(_, rest)| rest) } else { &text };
        if start == 0 || settles_last_turn(text) {
            return Ok(last_turn_text(text));
        }
        window = window.saturating_mul(4);
    }
}

/// Whether `jsonl` alone decides `last_turn_text`: it has a real prompt
/// (where the last turn starts) and an assistant line with a stop_reason
/// (which switches off the old-format fallback that reads everything).
fn settles_last_turn(jsonl: &str) -> bool {
    let (mut prompt, mut stopped) = (false, false);
    for v in jsonl.lines().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok()) {
        let kind = v.get("type").and_then(|t| t.as_str());
        if kind == Some("assistant") && v.pointer("/message/stop_reason").and_then(|s| s.as_str()).is_some() {
            stopped = true;
        }
        if kind == Some("user") && v.get("isSidechain").and_then(|s| s.as_bool()) != Some(true) {
            prompt |= match v.pointer("/message/content") {
                Some(serde_json::Value::String(_)) => true,
                Some(serde_json::Value::Array(b)) => !b.iter().any(|x| x.get("type").and_then(|t| t.as_str()) == Some("tool_result")),
                _ => false,
            };
        }
        if prompt && stopped {
            return true;
        }
    }
    false
}

/// [`last_quiz`] of a file on this machine, read from its end: the last
/// 1 MB, then 4x that until one is found or the start is reached. A
/// question is asked at the end of a session; reading the file whole cost
/// hundreds of ms on a long one.
pub fn last_quiz_file(path: &std::path::Path) -> std::io::Result<Option<Vec<crate::wire::QuizItem>>> {
    last_from_end(path, last_quiz)
}

/// The questions of the last `request_user_input` in a Codex rollout, read
/// from its end like `last_quiz_file`.
pub fn last_codex_quiz_file(path: &std::path::Path) -> std::io::Result<Option<Vec<crate::wire::QuizItem>>> {
    last_from_end(path, last_codex_quiz)
}

/// `find` over the end of `path`, widening the window until it finds
/// something or has read the whole file.
fn last_from_end<T>(path: &std::path::Path, find: fn(&str) -> Option<T>) -> std::io::Result<Option<T>> {
    use std::io::{Read, Seek, SeekFrom};
    let len = std::fs::metadata(path)?.len();
    let mut window: u64 = 1 << 20;
    loop {
        let start = len.saturating_sub(window);
        let mut f = std::fs::File::open(path)?;
        f.seek(SeekFrom::Start(start))?;
        let mut b = Vec::new();
        f.read_to_end(&mut b)?;
        let text = String::from_utf8_lossy(&b);
        let text = if start > 0 { text.split_once('\n').map_or("", |(_, rest)| rest) } else { &text };
        let found = find(text);
        if found.is_some() || start == 0 {
            return Ok(found);
        }
        window = window.saturating_mul(4);
    }
}

/// The questions of the last AskUserQuestion in a Claude Code JSONL
/// transcript, as asked (screen::attach_quiz checks they are the ones on
/// screen). None when there is none or its input is not that shape.
pub fn last_quiz(jsonl: &str) -> Option<Vec<crate::wire::QuizItem>> {
    use crate::wire::{QuizChoice, QuizItem};
    for line in jsonl.lines().rev() {
        if !line.contains("AskUserQuestion") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) else { continue };
        let Some(input) = blocks.iter().rev().find(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_use") && b.get("name").and_then(|n| n.as_str()) == Some("AskUserQuestion")).and_then(|b| b.get("input")) else { continue };
        let str_of = |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
        let items: Vec<QuizItem> = input.get("questions")?.as_array()?.iter().map(|q| QuizItem {
            header: str_of(q, "header"),
            question: str_of(q, "question"),
            multi: q.get("multiSelect").and_then(|m| m.as_bool()).unwrap_or(false),
            options: q.get("options").and_then(|o| o.as_array()).into_iter().flatten()
                .map(|o| QuizChoice { label: str_of(o, "label"), description: str_of(o, "description"), checked: false })
                .collect(),
        }).collect();
        let ok = !items.is_empty() && items.iter().all(|i| !i.question.is_empty() && !i.options.is_empty());
        return ok.then_some(items);
    }
    None
}

/// The questions of the last `request_user_input` in a Codex rollout, as
/// asked (screen::attach_codex_quiz checks they are the ones on screen).
/// Codex logs the call two ways: a plain function call with JSON arguments,
/// or JavaScript run by its `exec` tool, whose argument is an object
/// literal (unquoted keys) and is read leniently.
pub fn last_codex_quiz(jsonl: &str) -> Option<Vec<crate::wire::QuizItem>> {
    use crate::wire::{QuizChoice, QuizItem};
    for line in jsonl.lines().rev() {
        if !line.contains("request_user_input") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let Some(p) = v.get("payload") else { continue };
        let str_at = |k: &str| p.get(k).and_then(|x| x.as_str());
        let args: Option<serde_json::Value> = match str_at("type") {
            Some("function_call") if str_at("name").is_some_and(|n| n.ends_with("request_user_input")) => {
                str_at("arguments").and_then(|a| serde_json::from_str(a).ok())
            }
            Some("custom_tool_call") => str_at("input").and_then(js_call_arg),
            _ => None,
        };
        let Some(args) = args else { continue };
        let str_of = |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
        let Some(qs) = args.get("questions").and_then(|q| q.as_array()) else { continue };
        let items: Vec<QuizItem> = qs.iter().map(|q| QuizItem {
            header: str_of(q, "header"),
            question: str_of(q, "question"),
            multi: false,
            options: q.get("options").and_then(|o| o.as_array()).into_iter().flatten()
                .map(|o| QuizChoice { label: str_of(o, "label"), description: str_of(o, "description"), checked: false })
                .collect(),
        }).collect();
        let ok = !items.is_empty() && items.iter().all(|i| !i.question.is_empty() && !i.options.is_empty());
        return ok.then_some(items);
    }
    None
}

/// The object passed to `request_user_input(...)` in a piece of JavaScript,
/// as JSON.
fn js_call_arg(src: &str) -> Option<serde_json::Value> {
    let rest = &src[src.find("request_user_input(")?..];
    let rest = &rest[rest.find('{')?..];
    // The object's extent: braces outside strings.
    let (mut depth, mut quote, mut esc, mut end) = (0i32, None::<char>, false, None);
    for (i, c) in rest.char_indices() {
        if let Some(q) = quote {
            if esc { esc = false } else if c == '\\' { esc = true } else if c == q { quote = None }
            continue;
        }
        match c {
            '"' | '\'' | '`' => quote = Some(c),
            '{' | '[' => depth += 1,
            '}' | ']' => {
                depth -= 1;
                if depth == 0 { end = Some(i + 1); break; }
            }
            _ => {}
        }
    }
    serde_json::from_str(&js_to_json(&rest[..end?])).ok()
}

/// A JavaScript object literal as JSON: keys quoted, strings in double
/// quotes, trailing commas dropped. Enough for the literals a model writes.
fn js_to_json(js: &str) -> String {
    let mut out = String::with_capacity(js.len() + 64);
    let cs: Vec<char> = js.chars().collect();
    let mut i = 0;
    while i < cs.len() {
        let c = cs[i];
        if c == '"' || c == '\'' || c == '`' {
            out.push('"');
            i += 1;
            while i < cs.len() && cs[i] != c {
                match cs[i] {
                    '\\' if i + 1 < cs.len() => {
                        // \' needs no escape in JSON; the rest stay as written.
                        if cs[i + 1] == '\'' { out.push('\''); } else { out.push('\\'); out.push(cs[i + 1]); }
                        i += 2;
                        continue;
                    }
                    '"' => out.push_str("\\\""),
                    '\n' => out.push_str("\\n"),
                    ch => out.push(ch),
                }
                i += 1;
            }
            out.push('"');
            i += 1;
            continue;
        }
        if c.is_alphabetic() || c == '_' || c == '$' {
            let start = i;
            while i < cs.len() && (cs[i].is_alphanumeric() || cs[i] == '_' || cs[i] == '$') { i += 1; }
            let word: String = cs[start..i].iter().collect();
            let mut j = i;
            while j < cs.len() && cs[j].is_whitespace() { j += 1; }
            if j < cs.len() && cs[j] == ':' { out.push('"'); out.push_str(&word); out.push('"'); } else { out.push_str(&word); }
            continue;
        }
        if c == '}' || c == ']' {
            let trimmed = out.trim_end().len();
            if out[..trimmed].ends_with(',') { out.truncate(trimmed - 1); }
        }
        out.push(c);
        i += 1;
    }
    out
}


/// One side of a call, from `[TALK FROM A VOICE CALL ...]\nUser (voice): ...`.
fn voice_talk(content: &str) -> Option<(&'static str, String)> {
    let line = content.lines().find(|l| l.starts_with("User (voice):") || l.starts_with("Claude (voice):"))?;
    let rest = content[content.find(line)?..].to_string();
    let (role, text) = match rest.split_once("(voice):")? {
        (who, text) if who.trim() == "User" => ("user", text),
        (_, text) => ("assistant", text),
    };
    Some((role, text.trim().to_string())).filter(|(_, t)| !t.is_empty())
}

#[cfg(test)]
mod tests {

    /// A `/voice call`, in the shape Claude Code logs it (synthetic): each
    /// side queued for the transcript, then a system voice_call_talk line.
    #[test]
    fn a_voice_call_shows_both_sides_and_nothing_queued() {
        let talk = |who: &str, said: &str| {
            let content = format!("[TALK FROM A VOICE CALL - NOT USER INPUT]\n{who} (voice): {said}");
            [
                serde_json::json!({"type":"queue-operation","operation":"enqueue","content": format!("{who} (voice): {said}")}).to_string(),
                serde_json::json!({"type":"system","subtype":"voice_call_talk","isMeta":true,"level":"info","content": content,"timestamp":"2026-01-01T00:00:00Z"}).to_string(),
            ]
            .join("\n")
        };
        let jsonl = [talk("User", "What is the capital of Japan?"), talk("Claude", "Tokyo.\nIt is also the largest city.")].join("\n");
        let turns = parse_claude_jsonl(&jsonl);
        let got: Vec<(&str, &str, bool)> = turns.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.pending)).collect();
        assert_eq!(got, [("user", "What is the capital of Japan?", false), ("assistant", "Tokyo.\nIt is also the largest city.", false)]);
    }

    /// Said while Claude was busy: Claude Code also queues the words as a
    /// plain prompt and sends them as a user line. Shown once.
    #[test]
    fn words_said_while_claude_works_show_once() {
        let said = "Do you move the microphone back?";
        let jsonl = [
            serde_json::json!({"type":"system","subtype":"voice_call_talk","isMeta":true,"content": format!("[TALK FROM A VOICE CALL - NOT USER INPUT]\nUser (voice): {said}")}).to_string(),
            serde_json::json!({"type":"queue-operation","operation":"enqueue","content": said}).to_string(),
            serde_json::json!({"type":"user","message":{"role":"user","content": said}}).to_string(),
            serde_json::json!({"type":"user","message":{"role":"user","content": "typed later"}}).to_string(),
            serde_json::json!({"type":"user","message":{"role":"user","content": said}}).to_string(),
        ].join("\n");
        let turns = parse_claude_jsonl(&jsonl);
        let got: Vec<(&str, &str, bool)> = turns.iter().map(|t| (t.role.as_str(), t.text.as_str(), t.pending)).collect();
        // The echo goes; the same words typed again later are a new prompt.
        assert_eq!(got, [("user", said, false), ("user", "typed later", false), ("user", said, false)]);
    }
    use super::*;

    #[test]
    fn a_codex_quiz_is_read_from_either_way_codex_logs_it() {
        let js = r#"const result = await tools.message_user__request_user_input({questions:[
  {header:"Language",id:"language",question:"Which language?",options:[
    {label:"Python (Recommended)",description:"Simple, \"concise\"."},
    {label:'Ruby',description:'It\'s readable.'},
  ]},
  {header:"Output",id:"out",question:"What output?",options:[{label:"Hello",description:`Classic`}]}
]});
text(result);"#;
        let line = serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","input":js}}).to_string();
        let q = last_codex_quiz(&line).expect("the exec shape");
        assert_eq!(q.len(), 2);
        assert_eq!(q[0].header, "Language");
        assert_eq!(q[0].options[0].description, "Simple, \"concise\".");
        assert_eq!(q[0].options[1].label, "Ruby");
        assert_eq!(q[0].options[1].description, "It's readable.");
        assert_eq!(q[1].options[0].description, "Classic");
        let args = serde_json::json!({"questions":[{"header":"H","id":"h","question":"Q?","options":[{"label":"A","description":"a"}]}]}).to_string();
        let line2 = serde_json::json!({"type":"response_item","payload":{"type":"function_call","name":"request_user_input","arguments":args}}).to_string();
        // The later call wins.
        let both = format!("{line}\n{line2}");
        let q = last_codex_quiz(&both).expect("the function-call shape");
        assert_eq!((q.len(), q[0].question.as_str()), (1, "Q?"));
        assert!(last_codex_quiz("{\"payload\":{\"type\":\"message\",\"text\":\"request_user_input\"}}").is_none());

        // In the chat: the questions, named for the tool, not the script.
        let turns = parse_codex_jsonl(&line);
        assert_eq!((turns[0].tool.as_deref(), turns[0].text.as_str()), (Some("request_user_input"), "Which language? What output?"));
        assert_eq!(exec_tool_name("const r = await tools.exec_command({cmd:\"ls\"}); text(r.output);").as_deref(), Some("exec_command"));
        assert_eq!(exec_tool_name("await tools.exec_command({}); await tools.view_image({})"), None);
    }

    #[test]
    fn a_long_session_read_from_its_end_matches_reading_it_whole() {
        // Past the first 4 MB window, with a tool call and result per turn,
        // and a prompt still queued at the end.
        let pad = "x".repeat(4000);
        let mut lines = Vec::new();
        for i in 0..1500 {
            lines.push(format!(r#"{{"type":"user","message":{{"content":"prompt {i} {pad}"}}}}"#));
            lines.push(format!(r#"{{"type":"assistant","message":{{"stop_reason":"tool_use","content":[{{"type":"tool_use","id":"t{i}","name":"Bash","input":{{"command":"ls {i}"}}}}]}}}}"#));
            lines.push(format!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"t{i}","content":"ok {i}"}}]}}}}"#));
            lines.push(format!(r#"{{"type":"assistant","message":{{"stop_reason":"end_turn","content":[{{"type":"text","text":"done {i}"}}]}}}}"#));
        }
        lines.push(r#"{"type":"queue-operation","operation":"enqueue","content":"later please"}"#.to_string());
        let jsonl = lines.join("\n");
        assert!(jsonl.len() > 4 << 20);
        let bytes = jsonl.as_bytes();
        let mut reads = Vec::new();
        let tail = parse_claude_tail(bytes.len() as u64, &mut |off| { reads.push(off); Ok(bytes[off as usize..].to_vec()) }).unwrap();
        assert_eq!(tail, parse_claude_jsonl(&jsonl));
        assert_eq!(tail.len(), TRANSCRIPT_TURNS);
        assert_eq!(tail.last().map(|t| t.role.as_str()), Some("queued"));
        assert!(reads[0] > 0, "started from the end, not the start");
        // A short one is read once, whole.
        let short = lines[..8].join("\n");
        let mut n = 0;
        let got = parse_claude_tail(short.len() as u64, &mut |off| { n += 1; Ok(short.as_bytes()[off as usize..].to_vec()) }).unwrap();
        assert_eq!((got, n), (parse_claude_jsonl(&short), 1));
    }

    #[test]
    fn the_last_answer_read_from_the_end_matches_reading_it_whole() {
        let pad = "x".repeat(3000);
        let prompt = |i: usize| format!(r#"{{"type":"user","message":{{"content":"prompt {i} {pad}"}}}}"#);
        let tool = |i: usize| format!(r#"{{"type":"assistant","message":{{"stop_reason":"tool_use","content":[{{"type":"text","text":"step {i}"}},{{"type":"tool_use","id":"t{i}","name":"Bash"}}]}}}}"#);
        let result = |i: usize| format!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"t{i}","content":"{pad}"}}]}}}}"#);
        let fin = r#"{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"all done"}]}}"#.to_string();
        let dir = std::env::temp_dir().join(format!("termic-ltt-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let check = |name: &str, lines: &[String]| {
            let f = dir.join(name);
            let jsonl = lines.join("\n");
            std::fs::write(&f, &jsonl).unwrap();
            assert_eq!(last_turn_text_file(&f).unwrap(), last_turn_text(&jsonl), "{name}");
            last_turn_text(&jsonl)
        };
        let mut many = Vec::new();
        for i in 0..600 { many.extend([prompt(i), tool(i), result(i), fin.clone()]); }
        assert_eq!(check("many", &many), LastTurn::Finished("all done".into()));
        // One turn longer than the first window: the prompt is further back.
        let mut long = vec![prompt(0)];
        for i in 0..600 { long.extend([tool(i), result(i)]); }
        assert_eq!(check("long-unfinished", &long), LastTurn::Unfinished);
        long.push(fin.clone());
        assert_eq!(check("long", &long), LastTurn::Finished("all done".into()));
        // Old format: no stop_reason anywhere, so the whole file decides.
        let old: Vec<String> = (0..600).flat_map(|i| [prompt(i), format!(r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":"old {i}"}}]}}}}"#)]).collect();
        assert_eq!(check("old", &old), LastTurn::Finished("old 599".into()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn last_turn_text_waits_for_the_turn_to_end() {
        let prompt = r#"{"type":"user","message":{"content":"do it"}}"#;
        let early = r#"{"type":"assistant","message":{"stop_reason":"tool_use","content":[{"type":"text","text":"working on it"},{"type":"tool_use","name":"Bash"}]}}"#;
        let tool = r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}"#;
        let fin = r#"{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"hello world, 76 files"}]}}"#;
        let side = r#"{"type":"assistant","isSidechain":true,"message":{"stop_reason":"end_turn","content":[{"type":"text","text":"subagent says"}]}}"#;
        let j = |ls: &[&str]| ls.join("\n");
        // the race: the work-done signal landed before the final line. The
        // turn's earlier text must not come back as its answer.
        assert_eq!(last_turn_text(&j(&[prompt, early, tool])), LastTurn::Unfinished);
        assert_eq!(last_turn_text(&j(&[prompt, early, tool, fin])), LastTurn::Finished("hello world, 76 files".into()));
        // a prompt with nothing after it yet, and a sidechain's end_turn, are unfinished too.
        assert_eq!(last_turn_text(&j(&[prompt, early, tool, fin, prompt])), LastTurn::Unfinished);
        assert_eq!(last_turn_text(&j(&[prompt, early, tool, side])), LastTurn::Unfinished);
        // a finished turn with no text, and a transcript with no stop_reason anywhere.
        let silent = r#"{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"tool_use","name":"Bash"}]}}"#;
        assert_eq!(last_turn_text(&j(&[prompt, silent])), LastTurn::NoText);
        let legacy = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"old format"}]}}"#;
        assert_eq!(last_turn_text(&j(&[prompt, legacy])), LastTurn::Finished("old format".into()));
    }

    #[test]
    fn a_question_read_from_the_end_matches_reading_it_whole() {
        let quiz = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"AskUserQuestion","input":{"questions":[{"question":"Which?","header":"Pick","options":[{"label":"A"}]}]}}]}}"#;
        let filler = format!(r#"{{"type":"user","message":{{"content":"{}"}}}}"#, "x".repeat(3000));
        let dir = std::env::temp_dir().join(format!("termic-quiz-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (name, before, after) in [("near-end", 2000, 3), ("far-back", 3, 2000), ("none", 0, 2000)] {
            let mut lines = vec![filler.clone(); before];
            if name != "none" { lines.push(quiz.to_string()); }
            lines.extend(vec![filler.clone(); after]);
            let jsonl = lines.join("\n");
            let f = dir.join(name);
            std::fs::write(&f, &jsonl).unwrap();
            let got = last_quiz_file(&f).unwrap();
            assert_eq!(serde_json::to_string(&got).unwrap(), serde_json::to_string(&last_quiz(&jsonl)).unwrap(), "{name}");
            assert_eq!(got.is_some(), name != "none", "{name}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_last_ask_user_question_reads_as_a_quiz() {
        let jsonl = [
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"AskUserQuestion","input":{"questions":[{"question":"Old?","header":"Old","options":[{"label":"A"}]}]}}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Two questions."},{"type":"tool_use","name":"AskUserQuestion","input":{"questions":[{"question":"Which foods do you like?","header":"Food","multiSelect":true,"options":[{"label":"Pizza","description":"Hot"},{"label":"Tacos"}]},{"question":"Which drink?","header":"Drink","options":[{"label":"Water"},{"label":"Juice"}]}]}}]}}"#,
            r#"{"type":"user","message":{"content":"unrelated"}}"#,
        ]
        .join("\n");
        let q = last_quiz(&jsonl).expect("a quiz");
        assert_eq!(q.len(), 2);
        assert_eq!((q[0].header.as_str(), q[0].multi, q[0].options.len()), ("Food", true, 2));
        assert_eq!(q[0].options[0].description, "Hot");
        assert_eq!((q[1].question.as_str(), q[1].multi), ("Which drink?", false));
        assert!(last_quiz(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"no"}]}}"#).is_none());
    }

    /// (role, text, detail) of each turn.
    fn lines(log: &[&str]) -> Vec<(String, String, String)> {
        parse_claude_jsonl(&log.join("\n")).into_iter().map(|t| (t.role, t.text, t.detail.unwrap_or_default())).collect()
    }
    fn line(role: &str, text: &str, detail: &str) -> (String, String, String) {
        (role.into(), text.into(), detail.into())
    }

    #[test]
    fn slash_commands_are_the_persons_turns_with_what_they_printed() {
        let got = lines(&[
            r#"{"type":"system","subtype":"local_command","isMeta":false,"content":"<command-name>/rename</command-name>\n            <command-message>rename</command-message>\n            <command-args>my task</command-args>"}"#,
            r#"{"type":"system","subtype":"local_command","isMeta":false,"content":"<local-command-stdout>Session renamed to: my task</local-command-stdout>"}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"<local-command-caveat>The command below was run directly.</local-command-caveat>"}}"#,
            r#"{"type":"user","message":{"content":"<command-name>/compact</command-name>\n<command-args></command-args>"}}"#,
            r#"{"type":"user","message":{"content":"<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m</local-command-stdout>"}}"#,
            r#"{"type":"system","subtype":"informational","content":"Unknown command: /nope"}"#,
            r#"{"type":"system","subtype":"informational","content":"Something else"}"#,
            r#"{"type":"user","message":{"content":"<command-message>tidy</command-message>\n<command-name>/tidy</command-name>\n<command-args>the docs</command-args>"}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"On it."}]}}"#,
            r#"{"type":"user","message":{"content":"<bash-input>ls</bash-input>"}}"#,
            r#"{"type":"user","message":{"content":"<bash-stdout>a.js\nb.js</bash-stdout><bash-stderr></bash-stderr>"}}"#,
            r#"{"type":"system","subtype":"local_command","content":"<command-name>/clear</command-name>\n<command-args></command-args>"}"#,
            r#"{"type":"system","subtype":"local_command","content":"<local-command-stdout></local-command-stdout>"}"#,
        ]);
        assert_eq!(got, [
            line("user", "/rename my task", "Session renamed to: my task"),
            line("user", "/compact", "Compacted"),
            line("user", "/nope", "Unknown command"),
            line("user", "/tidy the docs", ""),
            line("assistant", "On it.", ""),
            line("user", "!ls", "a.js\nb.js"),
            line("user", "/clear", ""),
        ]);
        assert!(got.iter().filter(|l| l.0 == "user").all(|l| is_command(&l.1)));
        assert!(!is_command("/tmp/a.txt is empty") && !is_command("fix the bug") && !is_command("/"));
    }

    #[test]
    fn a_goal_ends_once_cleared_or_met() {
        let set = r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"ship it"}}"#;
        let cleared = r#"{"type":"attachment","attachment":{"type":"goal_status","met":true,"sentinel":true,"condition":"ship it"}}"#;
        let met = r#"{"type":"attachment","attachment":{"type":"goal_status","met":true,"condition":"ship it","reason":"It shipped."}}"#;
        let cmd = r#"{"type":"system","subtype":"local_command","content":"<command-name>/goal</command-name>\n<command-args>clear</command-args>"}"#;
        let said = r#"{"type":"system","subtype":"local_command","content":"<local-command-stdout>Goal cleared: ship it</local-command-stdout>"}"#;
        let none = r#"{"type":"system","subtype":"local_command","content":"<local-command-stdout>No goal set</local-command-stdout>"}"#;
        let clear = line("user", "/goal clear", "Goal cleared: ship it");
        // Mid-turn: the status is all there is.
        assert_eq!(lines(&[set, cleared]), [clear.clone()]);
        // Idle: the command's own lines follow it, one turn all the same.
        assert_eq!(lines(&[set, cleared, cmd, said]), [clear.clone()]);
        assert_eq!(lines(&[set, cleared, cmd, said, cmd, none])[1], line("user", "/goal clear", "No goal set"));
        // Met, and written again on a resume.
        assert_eq!(lines(&[set, met, met]), [line("tool", "Goal achieved", "It shipped.")]);
        assert_eq!(lines(&[set, met, set, cleared]).len(), 2);
    }

    #[test]
    fn a_goal_set_on_an_idle_claude_is_the_persons_turn() {
        let log = [
            r#"{"type":"user","message":{"content":"<command-name>/goal</command-name>\n<command-args>ship it</command-args>"}}"#,
            r#"{"type":"user","message":{"content":"<local-command-stdout>Goal set: ship it</local-command-stdout>"}}"#,
            r#"{"type":"user","message":{"content":"<local-command-stdout>No goal set</local-command-stdout>"}}"#,
        ]
        .join("\n");
        let turns = parse_claude_jsonl(&log);
        assert_eq!(turns.iter().map(|t| (t.role.as_str(), t.text.as_str())).collect::<Vec<_>>(), [("user", "Goal set: ship it")]);
    }

    #[test]
    fn parse_turns_reads_prompts_replies_and_tool_calls() {
        let jsonl = [
            r#"{"type":"user","message":{"content":"fix the login bug"},"timestamp":"2026-10-18T10:00:00Z"}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Looking at it."},{"type":"tool_use","name":"Bash","input":{"command":"grep -rn login src"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"src/a.ts:1"}]}}"#,
            r#"{"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"subagent noise"}]}}"#,
            r#"{"type":"user","message":{"content":"<command-name>/clear</command-name>"}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Fixed."}]}}"#,
            r#"not json"#,
        ]
        .join("\n");
        let turns = parse_claude_jsonl(&jsonl);
        let got: Vec<(String, String, Option<String>)> = turns.iter().map(|t| (t.role.clone(), t.text.clone(), t.tool.clone())).collect();
        assert_eq!(
            got,
            vec![
                ("user".into(), "fix the login bug".into(), None),
                ("assistant".into(), "Looking at it.".into(), None),
                ("tool".into(), "grep -rn login src".into(), Some("Bash".into())),
                ("user".into(), "/clear".into(), None),
                ("assistant".into(), "Fixed.".into(), None),
            ]
        );
        assert_eq!(turns[0].ts.as_deref(), Some("2026-10-18T10:00:00Z"));
    }

    #[test]
    fn a_prompt_queued_mid_turn_is_a_user_turn() {
        // Sent while Claude was still in a turn (here, answering its own
        // question): recorded as an attachment, never as a user line.
        let jsonl = [
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"AskUserQuestion","input":{}}]}}"#,
            r#"{"type":"attachment","attachment":{"type":"queued_command","prompt":"now say PING","commandMode":"prompt"},"timestamp":"2026-10-18T10:01:00Z"}"#,
            r#"{"type":"attachment","attachment":{"type":"queued_command","prompt":"/compact","commandMode":"bash"}}"#,
            r#"{"type":"attachment","attachment":{"type":"file","prompt":"not a prompt"}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"answered"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"PING"}]}}"#,
        ]
        .join("\n");
        let got: Vec<(String, String)> = parse_claude_jsonl(&jsonl).into_iter().skip(1).map(|t| (t.role, t.text)).collect();
        assert_eq!(got, vec![("user".into(), "now say PING".into()), ("assistant".into(), "PING".into())]);
    }

    /// The ways the queue operations alone drifted in long sessions, each
    /// leaving a consumed prompt on the phone as Queued for good.
    #[test]
    fn a_consumed_prompt_never_stays_queued() {
        let queued = |lines: &[&str]| -> Vec<String> {
            parse_claude_jsonl(&lines.join("\n")).into_iter().filter(|t| t.role == "queued").map(|t| t.text).collect()
        };
        // A stale entry ahead of it: the nameless dequeue took the stale one.
        assert!(queued(&[
            r#"{"type":"queue-operation","operation":"enqueue","content":"stale"}"#,
            r#"{"type":"queue-operation","operation":"remove","content":"stale, reworded"}"#,
            r#"{"type":"queue-operation","operation":"enqueue","content":"fix the alignment"}"#,
            r#"{"type":"queue-operation","operation":"dequeue"}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"fix the alignment"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}],"stop_reason":"end_turn"}}"#,
        ]).is_empty());
        // popAll empties it.
        assert!(queued(&[
            r#"{"type":"queue-operation","operation":"enqueue","content":"a"}"#,
            r#"{"type":"queue-operation","operation":"enqueue","content":"b"}"#,
            r#"{"type":"queue-operation","operation":"popAll"}"#,
        ]).is_empty());
        // Sent (it shows up as a user line) even with no matching remove.
        assert!(queued(&[
            r#"{"type":"queue-operation","operation":"enqueue","content":"check the flag"}"#,
            r#"{"type":"user","message":{"content":"check the flag"}}"#,
        ]).is_empty());
        // A finished turn: Claude drains its queue then, whatever was logged.
        assert!(queued(&[
            r#"{"type":"queue-operation","operation":"enqueue","content":"scheduled check"}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}}"#,
        ]).is_empty());
        // ...but one typed after the turn ended is still waiting.
        assert_eq!(queued(&[
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}}"#,
            r#"{"type":"queue-operation","operation":"enqueue","content":"next"}"#,
        ]), vec!["next".to_string()]);
    }

    #[test]
    fn a_prompt_still_waiting_in_the_queue_is_queued() {
        let jsonl = [
            r#"{"type":"user","message":{"content":"start"}}"#,
            r#"{"type":"queue-operation","operation":"enqueue","content":"read by now"}"#,
            r#"{"type":"queue-operation","operation":"remove","content":"read by now"}"#,
            r#"{"type":"attachment","attachment":{"type":"queued_command","prompt":"read by now","commandMode":"prompt"}}"#,
            r#"{"type":"queue-operation","operation":"enqueue","content":"<task-notification>\n<task-id>b1</task-id>"}"#,
            r#"{"type":"queue-operation","operation":"dequeue"}"#,
            r#"{"type":"user","message":{"content":"<task-notification>\n<task-id>b1</task-id>"}}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#,
            r#"{"type":"queue-operation","operation":"enqueue","content":"still waiting"}"#,
        ]
        .join("\n");
        let got: Vec<(String, String)> = parse_claude_jsonl(&jsonl).into_iter().map(|t| (t.role, t.text)).collect();
        assert_eq!(
            got,
            vec![("user".into(), "start".into()), ("user".into(), "read by now".into()), ("queued".into(), "still waiting".into())]
        );
    }

    #[test]
    fn parse_turns_keeps_the_most_recent_turns() {
        let line = r#"{"type":"assistant","message":{"content":"x"}}"#;
        let jsonl = vec![line; TRANSCRIPT_TURNS + 50].join("\n");
        assert_eq!(parse_claude_jsonl(&jsonl).len(), TRANSCRIPT_TURNS);
    }

    #[test]
    fn tool_summary_is_one_bounded_line() {
        let long = serde_json::json!({ "command": format!("echo {}\nnext", "a".repeat(400)) });
        let s = tool_summary(Some(&long));
        assert!(!s.contains('\n'));
        assert!(s.ends_with("...") && s.chars().count() == TOOL_SUMMARY_CHARS + 3);
        assert_eq!(tool_summary(Some(&serde_json::json!({ "description": "Run tests", "command": "npm test" }))), "Run tests");
        assert_eq!(tool_summary(None), "");
    }


    fn scratch(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("termic-transcript-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// The shape of a Codex rollout (retyped, synthetic): what Codex adds
    /// to the person's message is dropped, the rest reads like Claude's.
    #[test]
    fn voice_calls_read_as_turns() {
        // Codex 0.179's call, retyped: both sides, the handoff left out.
        let codex = [
            r#"{"type":"realtime_item","payload":{"type":"realtime_session_started"}}"#,
            r#"{"type":"realtime_item","payload":{"type":"transcript_segment","role":"user","text":" What's your name"}}"#,
            r#"{"type":"realtime_item","payload":{"type":"transcript_segment","role":"assistant","text":"Codex."}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<realtime_delegation>
  <source>transcript_tail_flush</source>
</realtime_delegation>"}]}}"#,
        ]
        .join("\n");
        let t = parse_codex_jsonl(&codex);
        assert_eq!(t.iter().map(|t| (t.role.as_str(), t.text.as_str())).collect::<Vec<_>>(), [("user", "What's your name"), ("assistant", "Codex.")]);
        // agy's context block, and a second one repeating its last line.
        let a = agy_talk("<talker_agent_context>\n[2026-12-21T16:53:07-08:00] user: \"what time is it?\"\n[2026-12-21T16:53:09-08:00] talker: \"It is\nlate.\"\n</talker_agent_context>").unwrap();
        assert_eq!(a.iter().map(|l| (l.1, l.2.as_str())).collect::<Vec<_>>(), [("user", "what time is it?"), ("assistant", "It is\nlate.")]);
        assert!(agy_talk("plain prompt").is_none());
        // The first prompt of a call: instructions that mention the tag.
        let first = agy_talk("<voice_instructions>\nWith <talker_agent_context>, a live voice\n1. Be brief.\n</voice_instructions>\n<talker_agent_context>\n[2026-12-21T16:53:07-08:00] user: \"fix it first\"\n</talker_agent_context>").unwrap();
        assert_eq!(first.iter().map(|l| (l.1, l.2.as_str())).collect::<Vec<_>>(), [("user", "fix it first")]);
        assert!(agy_talk("<voice_instructions>\nBe brief.\n</voice_instructions>").unwrap().is_empty());
    }

    #[test]
    fn codex_rollouts_read_as_turns() {
        let jsonl = [
            r#"{"timestamp":"2026-01-01T10:00:00Z","type":"session_meta","payload":{"id":"s1","cwd":"/Users/u/src/app"}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"<permissions instructions>sandbox</permissions instructions>"}]}}"#,
            r##"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /Users/u/src/app\n\nbe brief"},{"type":"input_text","text":"<environment_context>\n  <cwd>/Users/u/src/app</cwd>\n</environment_context>"}]}}"##,
            r#"{"timestamp":"2026-01-01T10:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"fix the login bug"}]}}"#,
            r#"{"type":"response_item","payload":{"type":"reasoning","summary":[],"encrypted_content":"x"}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"npm test\",\"workdir\":\"/Users/u/src/app\"}","call_id":"c1"}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"1 failing"}}"#,
            r#"{"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","call_id":"c2","input":"*** Begin Patch\n*** Update File: src/login.ts\n@@\n-a\n+b\n*** Add File: src/login.test.ts\n+x\n*** End Patch"}}"#,
            r#"{"type":"response_item","payload":{"type":"web_search_call","action":{"type":"search","query":"oauth refresh token"}}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Fixed."}]}}"#,
            r#"{"type":"event_msg","payload":{"type":"agent_message","message":"Fixed."}}"#,
            r#"not json"#,
        ]
        .join("\n");
        let turns = parse_codex_jsonl(&jsonl);
        let got: Vec<(String, String, Option<String>)> = turns.iter().map(|t| (t.role.clone(), t.text.clone(), t.tool.clone())).collect();
        assert_eq!(
            got,
            vec![
                ("user".into(), "fix the login bug".into(), None),
                ("tool".into(), "npm test".into(), Some("exec_command".into())),
                ("tool".into(), "src/login.ts, src/login.test.ts".into(), Some("apply_patch".into())),
                ("tool".into(), "oauth refresh token".into(), Some("web_search".into())),
                ("assistant".into(), "Fixed.".into(), None),
            ]
        );
        assert_eq!(turns[0].ts.as_deref(), Some("2026-01-01T10:00:01Z"));
        // A command's output is its detail; the patch is apply_patch's.
        assert_eq!(turns[1].detail.as_deref(), Some("1 failing"));
        assert_eq!(turns[2].detail.as_deref(), Some("*** Update File: src/login.ts\n@@\n-a\n+b\n*** Add File: src/login.test.ts\n+x"));
        assert_eq!(turns[3].detail, None);
    }

    #[test]
    fn a_codex_custom_tool_that_is_not_a_patch_keeps_its_output() {
        // Newer Codex: `exec` as a custom tool, outputs as input_text items.
        let jsonl = [
            r#"{"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c1","input":"ls -la\nnpm test"}}"#,
            r#"{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":[{"type":"input_text","text":"total 0"},{"type":"input_text","text":"3 passing"}]}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call","name":"wait","arguments":"{}","call_id":"c2"}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"c2","output":[{"type":"input_text","text":"done"}]}}"#,
        ]
        .join("\n");
        let t = parse_codex_jsonl(&jsonl);
        assert_eq!(t[0].text, "ls -la npm test");
        assert_eq!(t[0].detail.as_deref(), Some("total 0\n3 passing"));
        assert_eq!(t[1].detail.as_deref(), Some("done"));
    }

    #[test]
    fn a_codex_edit_through_exec_shows_its_patch() {
        let script = r#"const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old \"q\"\n+new\n*** End Patch";\ntext(await tools.apply_patch(patch));"#;
        let jsonl = format!(
            "{}\n{}",
            serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c1","input":script}}),
            r#"{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":[{"type":"input_text","text":"Success."}]}}"#,
        );
        let t = parse_codex_jsonl(&jsonl);
        assert_eq!(t[0].text, "src/a.ts");
        assert_eq!(t[0].detail.as_deref(), Some("*** Update File: src/a.ts\n@@\n-old \"q\"\n+new"));
        assert_eq!(inline_patch("no patch here"), None);
    }

    #[test]
    fn a_codex_exec_call_is_summarised_by_its_command() {
        assert_eq!(exec_command_of(r#"const r = await tools.exec_command({cmd:"echo \"hi\" && ls", yield_time_ms: 1000}); text(r);"#).as_deref(), Some(r#"echo "hi" && ls"#));
        assert_eq!(exec_command_of("text(1)"), None);
        assert_eq!(bounded("\n\nout\n").as_deref(), Some("out"));
    }

    #[test]
    fn claude_writes_some_user_lines_for_itself() {
        let jsonl = [
            r#"{"type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"content":"This session is being continued from a previous conversation."}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":[{"type":"text","text":"Base directory for this skill: /x"}]}}"#,
            r#"{"type":"user","message":{"content":"look: <pasted_content id=\"ab12\">\nline one\n</pasted_content> thanks"}}"#,
        ]
        .join("\n");
        let t: Vec<String> = parse_claude_jsonl(&jsonl).into_iter().map(|t| t.text).collect();
        assert_eq!(t, vec!["look: \nline one\n thanks".to_string()]);
        // The closing tag can carry the id too.
        assert_eq!(unwrap_pastes("<pasted_content id=\"c771\">\nwhat is next?\n</pasted_content id=\"c771\">"), "what is next?");
    }

    #[test]
    fn a_paste_sent_mid_turn_loses_its_tags_too() {
        let p = r#"<pasted_content id=\"6991\">\nrun status\n</pasted_content>"#;
        let jsonl = [
            format!(r#"{{"type":"attachment","attachment":{{"type":"queued_command","commandMode":"prompt","prompt":"{p}"}}}}"#),
            format!(r#"{{"type":"queue-operation","operation":"enqueue","content":"{p} later"}}"#),
        ]
        .join("\n");
        let t: Vec<String> = parse_claude_jsonl(&jsonl).into_iter().map(|t| t.text).collect();
        assert_eq!(t, vec!["run status".to_string(), "run status\n later".to_string()]);
    }

    #[test]
    fn a_tool_call_without_its_result_is_still_running() {
        let jsonl = [
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"sleep 60"}}]}}"#,
        ]
        .join("\n");
        let p: Vec<bool> = parse_claude_jsonl(&jsonl).into_iter().map(|t| t.pending).collect();
        assert_eq!(p, vec![false, true]);
        let codex = r#"{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"make\"}","call_id":"c1"}}"#;
        assert!(parse_codex_jsonl(codex)[0].pending);
    }

    #[test]
    fn a_subagent_report_is_its_own_turn_not_the_users() {
        let handback = "Another Claude session sent a message:\n<agent-message from=\"a0f6\">\n[Subagent hand-back] The text below is the final report. The report follows:\n  Linux reports itself.\n\n  **Still to do:** run CI.\n</agent-message>";
        let jsonl = [
            serde_json::json!({"type":"queue-operation","operation":"enqueue","content": handback}).to_string(),
            serde_json::json!({"type":"user","isMeta":true,"message":{"content": handback}}).to_string(),
        ]
        .join("\n");
        let t = parse_claude_jsonl(&jsonl);
        assert_eq!(t.len(), 1, "queued once, shown once it is taken: {t:?}");
        assert_eq!(t[0].role, "assistant", "drawn as the agent's, like any reply");
        assert_eq!(t[0].text, "Linux reports itself.\n\n**Still to do:** run CI.");
        assert_eq!(agent_report("plain text"), None);
    }

    #[test]
    fn codex_output_drops_its_header() {
        assert_eq!(codex_output("Exit code: 0\nWall time: 1s\nOutput:\nok\n"), "ok\n");
        assert_eq!(codex_output("plain"), "plain");
    }

    #[test]
    fn a_claude_tool_call_carries_its_result_or_its_diff() {
        let jsonl = [
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"3 passing"}]}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Edit","input":{"file_path":"/Users/u/a.ts","old_string":"a\nb","new_string":"c"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","content":"The file was updated."}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t3","name":"Write","input":{"file_path":"/Users/u/b.ts","content":"x\ny"}}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t4","name":"Read","input":{"file_path":"/Users/u/c.ts"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t4","content":"   "}]}}"#,
        ]
        .join("\n");
        let d: Vec<Option<String>> = parse_claude_jsonl(&jsonl).into_iter().map(|t| t.detail).collect();
        assert_eq!(d, vec![Some("3 passing".into()), Some("-a\n-b\n+c".into()), Some("+x\n+y".into()), None]);
    }

    #[test]
    fn a_tool_detail_is_bounded() {
        let long = "x".repeat(DETAIL_CHARS + 50);
        let b = bounded(&long).unwrap();
        assert!(b.ends_with("\n...") && b.chars().count() == DETAIL_CHARS + 4);
        assert_eq!(bounded(" \n "), None);
    }

    #[test]
    fn codex_injections_are_recognised_and_words_are_not() {
        for t in ["<environment_context>\n<cwd>/x</cwd>\n</environment_context>", "<turn_aborted> The user interrupted. </turn_aborted>", "<image name=[Image #1]>", "</image>", "# AGENTS.md instructions for /x"] {
            assert!(codex_injected(t), "{t}");
        }
        for t in ["fix the bug", "<div> is not closing", "use <T> here", "#1 priority"] {
            assert!(!codex_injected(t), "{t}");
        }
    }

    #[test]
    fn a_codex_rollout_is_found_by_session_or_by_folder() {
        let root = scratch("codex");
        let day = root.join("2026").join("01").join("02");
        std::fs::create_dir_all(&day).unwrap();
        let meta = |cwd: &str| format!(r#"{{"type":"session_meta","payload":{{"cwd":"{cwd}"}}}}"#);
        std::fs::write(day.join("rollout-2026-01-02T09-00-00-aaaa.jsonl"), meta("/Users/u/src/app")).unwrap();
        std::fs::write(day.join("rollout-2026-01-02T10-00-00-bbbb.jsonl"), meta("/Users/u/src/other")).unwrap();
        let older = root.join("2026").join("01").join("01");
        std::fs::create_dir_all(&older).unwrap();
        std::fs::write(older.join("rollout-2026-01-01T09-00-00-cccc.jsonl"), meta("/Users/u/src/app")).unwrap();
        let name = |p: Option<std::path::PathBuf>| p.and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()));
        assert_eq!(name(codex_rollout(&root, Some("cccc"), "/ignored", None)).as_deref(), Some("rollout-2026-01-01T09-00-00-cccc.jsonl"));
        assert_eq!(name(codex_rollout(&root, None, "/Users/u/src/app", None)).as_deref(), Some("rollout-2026-01-02T09-00-00-aaaa.jsonl"), "the newest for that folder");
        assert_eq!(codex_rollout(&root, Some("nope"), "/Users/u/src/app", None), None, "a recorded id that is not there finds nothing, not a neighbour");
        assert_eq!(codex_rollout(&root, None, "/Users/u/src", None), None, "a parent folder is not the task's");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The shape of an agy step (synthetic, built with the same field
    /// numbers): prompts, replies and tool calls, nothing else.
    fn agy_user(text: &str, workspace: &str) -> Vec<u8> {
        use crate::pb::enc::*;
        [int(1, 14), ld(19, &[ld(2, text.as_bytes()), ld(13, &ld(12, format!("file://{workspace}").as_bytes()))].concat())].concat()
    }
    fn agy_agent(reply: &str, calls: &[(&str, &str)]) -> Vec<u8> {
        use crate::pb::enc::*;
        let mut inner = ld(1, reply.as_bytes());
        inner.extend(ld(3, b"thinking it through"));
        for (name, args) in calls {
            inner.extend(ld(7, &[ld(1, b"call_1"), ld(2, name.as_bytes()), ld(3, args.as_bytes())].concat()));
        }
        [int(1, 15), ld(20, &inner)].concat()
    }

    #[test]
    fn an_antigravity_call_carries_its_output_or_its_diff() {
        use crate::pb::enc::*;
        let call = |id: &str, name: &str, args: &str| ld(7, &[ld(1, id.as_bytes()), ld(2, name.as_bytes()), ld(3, args.as_bytes())].concat());
        let agent = [int(1, 15), ld(20, &[
            call("c1", "run_command", r#"{"CommandLine":"npm test"}"#),
            call("c2", "edit_file", r#"{"Path":"/Users/u/a.ts","Target":"a\nb","Replacement":"c"}"#),
            call("c3", "write_file", r#"{"Path":"/Users/u/b.ts","Content":"x"}"#),
        ].concat())].concat();
        // The result step as agy writes it: the call at 5.4, the terminal's output deep in 140.
        let result = |id: &str, out: &str| [ld(5, &ld(4, &ld(1, id.as_bytes()))), ld(140, &ld(2, &ld(3, &ld(10, &ld(3, &ld(4, out.as_bytes()))))))].concat();
        let (r1, r2) = (result("c1", "3 passing\r\ndone"), result("c2", "edited"));
        let d: Vec<Option<String>> = parse_antigravity_steps([(15, &agent[..]), (132, &r1[..]), (132, &r2[..])]).into_iter().filter(|t| t.role == "tool").map(|t| t.detail).collect();
        assert_eq!(d, vec![Some("3 passing\ndone".into()), Some("-a\n-b\n+c".into()), Some("+x".into())]);
    }

    #[test]
    fn antigravity_steps_read_as_turns() {
        let u = agy_user("why is docker not found?", "/Users/u/src/app");
        let a1 = agy_agent("", &[("run_command", r#"{"CommandLine":"which docker","toolSummary":"Find docker"}"#), ("view_file", r#"{"AbsolutePath":"/Users/u/src/app/a.rs"}"#)]);
        let a2 = agy_agent("PATH misses /usr/local/bin.", &[]);
        let junk = vec![0x0f, 0x01];
        let turns = parse_antigravity_steps([(14, &u[..]), (132, &b"tool output"[..]), (15, &a1[..]), (15, &junk[..]), (15, &a2[..])]);
        let got: Vec<(String, String, Option<String>)> = turns.iter().map(|t| (t.role.clone(), t.text.clone(), t.tool.clone())).collect();
        assert_eq!(
            got,
            vec![
                ("user".into(), "why is docker not found?".into(), None),
                ("tool".into(), "Find docker".into(), Some("run_command".into())),
                ("tool".into(), "/Users/u/src/app/a.rs".into(), Some("view_file".into())),
                ("assistant".into(), "PATH misses /usr/local/bin.".into(), None),
            ],
            "the thinking (20.3) is not a reply, and a step that is not a message reads as nothing"
        );
    }

    #[test]
    fn an_antigravity_conversation_is_found_and_read_from_its_file() {
        let dir = scratch("agy");
        let make = |id: &str, workspace: &str| {
            let con = rusqlite::Connection::open(dir.join(format!("{id}.db"))).unwrap();
            con.execute_batch("CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);").unwrap();
            con.execute("INSERT INTO steps VALUES (0, 14, ?1)", [agy_user("hello", workspace)]).unwrap();
            con.execute("INSERT INTO steps VALUES (1, 15, ?1)", [agy_agent("hi", &[])]).unwrap();
        };
        make("11111111-0000-0000-0000-000000000000", "/Users/u/src/app");
        make("22222222-0000-0000-0000-000000000000", "/Users/u/src/app-two");
        let f = antigravity_conversation(&dir, Some("11111111-0000-0000-0000-000000000000"), "/ignored", None).unwrap();
        assert_eq!(read_antigravity(&f).unwrap().len(), 2);
        let by_folder = antigravity_conversation(&dir, None, "/Users/u/src/app", None).unwrap();
        assert!(by_folder.ends_with("11111111-0000-0000-0000-000000000000.db"), "/app is not a prefix match for /app-two: {by_folder:?}");
        assert_eq!(antigravity_conversation(&dir, Some("33333333-0000-0000-0000-000000000000"), "/Users/u/src/app", None), None);
        assert_eq!(antigravity_conversation(&dir, None, "/Users/u/src", None), None);
        std::fs::write(dir.join("not-sqlite.db"), b"nope").unwrap();
        assert!(read_antigravity(&dir.join("not-sqlite.db")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_claude_sent_keeps_its_path_for_the_host_and_never_on_the_wire() {
        let j = concat!(
            r#"{"type":"assistant","timestamp":"2026-12-01T10:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"SendUserFile","input":{"files":["/tmp/a.png"],"caption":"after","status":"normal"}}]}}"#, "\n",
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"1 file delivered"}]},"toolUseResult":{"caption":"after","attachments":[{"path":"/tmp/a.png","size":12,"isImage":true,"media_type":"image/png"}]}}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_2","name":"Read","input":{"file_path":"/tmp/b.png"}}]}}"#, "\n",
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_2","content":"x"}]},"toolUseResult":{"attachments":[{"path":"/etc/passwd"}]}}"#,
        );
        let t = parse_claude_jsonl(j);
        assert_eq!((t[0].text.as_str(), t[0].files.len()), ("after", 1));
        let f = &t[0].files[0];
        assert_eq!((f.id.as_str(), f.name.as_str(), f.src.as_str()), ("toolu_1-0", "a.png", "/tmp/a.png"));
        assert!(!serde_json::to_string(&t[0]).unwrap().contains("/tmp/a.png"));
        assert!(t[1].files.is_empty(), "only SendUserFile sends files");
    }

}

