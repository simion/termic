//! The title an agent gives its own session, read from this computer's files
//! (#512). A task still under its placeholder name (`codex-1`) takes it.
//! Claude's is read by the desktop (cli_server::claude_transcript_file
//! finds the transcript, on a server too); [`claude_title`] parses it.
//!
//! Every agent answers `title_source`: adding an agent means saying where
//! its title lives, or that it has none (docs/adding-an-agent.md).

use std::path::Path;
use std::time::SystemTime;

use serde_json::Value;

/// Where an agent keeps the title it gives a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TitleSource {
    /// `{"type":"ai-title"}` / `{"type":"custom-title"}` lines in the transcript.
    ClaudeTranscript,
    /// `thread_name` in `~/.codex/session_index.jsonl`.
    CodexIndex,
    /// `summary.Title` in agy's `cache/conversation_metadata.json`.
    AgyMetadata,
    /// The `session.title` column of opencode.db.
    OpencodeDb,
    /// `name` in the chat's store.db metadata.
    CursorMeta,
    /// A `{"type":"title"}` line in the omp session.
    OmpSession,
    /// The agent does not title its sessions: the first prompt names the task.
    None,
}

/// Where a built-in agent (by base id) keeps its session title. Every
/// built-in is listed; the desktop's test fails when one is missing.
pub fn title_source(agent: &str) -> Option<TitleSource> {
    Some(match agent {
        "claude" => TitleSource::ClaudeTranscript,
        "codex" => TitleSource::CodexIndex,
        "agy" | "antigravity" => TitleSource::AgyMetadata,
        "opencode" => TitleSource::OpencodeDb,
        "cursor" => TitleSource::CursorMeta,
        "omp" => TitleSource::OmpSession,
        // Measured 2026-12: pi names a session only when told to (--name);
        // copilot's workspace.yaml held only names termic gave it; grok,
        // devin and muse keep no title.
        "pi" | "copilot" | "grok" | "devin" | "muse" | "gemini" => TitleSource::None,
        _ => return None,
    })
}

const MAX_CHARS: usize = 60;
const PROMPT_WORDS: usize = 6;

/// Whether `name` is the placeholder the sidebar hands a new task of `cli`
/// (Sidebar.tsx defaultTaskName): `claude-1`, `codex-12`. A shell task has
/// no agent to name it.
pub fn is_placeholder(name: &str, cli: &str) -> bool {
    let slug = cli.to_lowercase();
    if slug.is_empty() || slug == "shell" {
        return false;
    }
    name == slug
        || name.strip_prefix(&format!("{slug}-")).is_some_and(|n| !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit()))
}

/// One line, trimmed of quotes and a closing full stop, at most `MAX_CHARS`.
pub fn tidy(s: &str) -> Option<String> {
    let one = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let one = one.trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | '“' | '”')).trim_end_matches('.').trim();
    if one.is_empty() {
        return None;
    }
    if one.chars().count() <= MAX_CHARS {
        return Some(one.to_string());
    }
    let cut: String = one.chars().take(MAX_CHARS).collect();
    // At a word break when there is one.
    Some(cut.rsplit_once(' ').map_or(cut.clone(), |(head, _)| head.to_string()).trim_end_matches([',', ';', ':']).to_string())
}

/// A name from a prompt: its first line's first words, capitalised. None
/// for a slash command or a tag (`/init`, `<command-name>`).
pub fn from_prompt(prompt: &str) -> Option<String> {
    let line = prompt.lines().map(str::trim).find(|l| !l.is_empty())?;
    if line.starts_with('/') || line.starts_with('<') || line.starts_with('[') {
        return None;
    }
    let mut words: Vec<&str> = line.split_whitespace().take(PROMPT_WORDS).collect();
    // Cut mid-sentence, a name should not end on "of this" or "the".
    const TRAILING: &[&str] = &["a", "an", "the", "of", "to", "in", "on", "for", "and", "or", "with", "this", "that", "my", "our", "your", "is", "are", "from", "at", "by"];
    while words.len() > 1 && words.last().is_some_and(|w| TRAILING.contains(&w.to_lowercase().trim_end_matches([',', ';', ':']))) {
        words.pop();
    }
    let s = tidy(words.join(" ").trim_end_matches([',', ';', ':', '?', '!']))?;
    let mut c = s.chars();
    Some(c.next().map_or(String::new(), |f| f.to_uppercase().chain(c).collect()))
}

/// The session's title from a claude transcript: the last `/rename`
/// (custom-title) over the generated one (ai-title).
pub fn claude_title(jsonl: &str) -> Option<String> {
    let (mut ai, mut custom) = (None, None);
    for l in jsonl.lines().filter(|l| l.contains("\"aiTitle\"") || l.contains("\"customTitle\"")) {
        let Ok(v) = serde_json::from_str::<Value>(l) else { continue };
        if let Some(t) = v.get("customTitle").and_then(Value::as_str) {
            custom = Some(t.to_string());
        } else if let Some(t) = v.get("aiTitle").and_then(Value::as_str) {
            ai = Some(t.to_string());
        }
    }
    custom.or(ai)
}

/// Codex's name for session `sid` from `session_index.jsonl`: the last line wins.
pub fn codex_index_title(index: &str, sid: &str) -> Option<String> {
    index.lines().filter(|l| l.contains(sid)).filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| v.get("id").and_then(Value::as_str) == Some(sid))
        .filter_map(|v| v.get("thread_name").and_then(Value::as_str).map(str::to_string))
        .last()
}

/// agy's title for conversation `id` from `conversation_metadata.json`.
pub fn agy_metadata_title(json: &str, id: &str) -> Option<String> {
    let v: Value = serde_json::from_str(json).ok()?;
    v.pointer(&format!("/conversations/{id}/summary/Title"))?.as_str().map(str::to_string)
}

/// The last `{"type":"title"}` line of an omp session.
pub fn omp_title(jsonl: &str) -> Option<String> {
    jsonl.lines().filter(|l| l.contains("\"title\"")).filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| v.get("type").and_then(Value::as_str) == Some("title"))
        .filter_map(|v| v.get("title").and_then(Value::as_str).map(str::to_string))
        .last()
}

/// The id at the end of a codex rollout's name (`rollout-<time>-<uuid>.jsonl`).
fn codex_rollout_id(p: &Path) -> Option<String> {
    let stem = p.file_stem()?.to_str()?;
    (stem.len() > 36).then(|| stem[stem.len() - 36..].to_string())
}

/// The title the agent gave the session of a task in `cwd` on this
/// computer, by the agent's base id. `sid` is the session id the tab
/// recorded; `since` is when the task was made (a session found by folder
/// alone must be newer). Claude's is not read here (see the module note).
pub fn local_title(agent: &str, home: &Path, cwd: &str, sid: Option<&str>, since: Option<SystemTime>) -> Option<String> {
    match title_source(agent)? {
        TitleSource::CodexIndex => {
            let sid = match sid {
                Some(s) => s.to_string(),
                None => codex_rollout_id(&crate::transcript::codex_rollout(&home.join(".codex/sessions"), None, cwd, since)?)?,
            };
            codex_index_title(&std::fs::read_to_string(home.join(".codex/session_index.jsonl")).ok()?, &sid)
        }
        TitleSource::AgyMetadata => {
            let id = match sid {
                Some(s) => s.to_string(),
                None => crate::transcript::antigravity_conversation(&home.join(".gemini/antigravity-cli/conversations"), None, cwd, since)?
                    .file_stem()?.to_str()?.to_string(),
            };
            agy_metadata_title(&std::fs::read_to_string(home.join(".gemini/antigravity-cli/cache/conversation_metadata.json")).ok()?, &id)
        }
        TitleSource::OpencodeDb => opencode_title(home, cwd, sid, since),
        TitleSource::CursorMeta => cursor_title(home, cwd, sid, since),
        TitleSource::OmpSession => {
            let f = crate::transcript_pi::pi_session(&home.join(".omp/agent/sessions"), sid, cwd, since)?;
            omp_title(&std::fs::read_to_string(f).ok()?)
        }
        TitleSource::ClaudeTranscript | TitleSource::None => None,
    }
}

fn opencode_title(home: &Path, cwd: &str, sid: Option<&str>, since: Option<SystemTime>) -> Option<String> {
    use rusqlite::OpenFlags;
    let db = home.join(".local/share/opencode/opencode.db");
    let con = rusqlite::Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    let title: String = match sid {
        Some(id) => con.query_row("SELECT title FROM session WHERE id = ?1", [id], |r| r.get(0)),
        None => con.query_row(
            "SELECT title FROM session WHERE directory = ?1 AND parent_id IS NULL AND time_updated >= ?2 ORDER BY time_updated DESC LIMIT 1",
            rusqlite::params![cwd, crate::transcript::since_us(since) / 1000],
            |r| r.get(0),
        ),
    }
    .ok()?;
    // Before it titles one, opencode calls a session "New session - <time>".
    (!title.starts_with("New session")).then_some(title)
}

fn cursor_title(home: &Path, cwd: &str, sid: Option<&str>, since: Option<SystemTime>) -> Option<String> {
    use rusqlite::OpenFlags;
    let dir = crate::transcript_cursor::cursor_chat(&home.join(".cursor/chats"), cwd, sid, since)?;
    let con = rusqlite::Connection::open_with_flags(dir.join("store.db"), OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    let meta: String = con.query_row("SELECT value FROM meta WHERE key = '0'", [], |r| r.get(0)).ok()?;
    let meta: Value = serde_json::from_slice(&crate::transcript_cursor::hex(&meta)?).ok()?;
    let name = meta.get("name")?.as_str()?;
    // Cursor's name for a chat it has not titled yet.
    (!matches!(name, "" | "New Agent" | "New Chat")).then(|| name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_prefers_a_rename_over_its_own_title() {
        let ai = r#"{"type":"ai-title","aiTitle":"Fix the login bug","sessionId":"s"}"#;
        assert_eq!(claude_title(&format!("{{\"type\":\"user\"}}\n{ai}\n")).as_deref(), Some("Fix the login bug"));
        let custom = r#"{"type":"custom-title","customTitle":"login","sessionId":"s"}"#;
        assert_eq!(claude_title(&format!("{ai}\n{custom}\n")).as_deref(), Some("login"));
        assert_eq!(claude_title("{\"type\":\"user\"}\n"), None);
    }

    #[test]
    fn codex_takes_the_sessions_last_name() {
        let idx = "{\"id\":\"a\",\"thread_name\":\"First\"}\n{\"id\":\"b\",\"thread_name\":\"Other\"}\n{\"id\":\"a\",\"thread_name\":\"Second\"}\n";
        assert_eq!(codex_index_title(idx, "a").as_deref(), Some("Second"));
        assert_eq!(codex_index_title(idx, "c"), None);
    }

    #[test]
    fn agy_reads_the_conversations_summary_and_skips_one_without() {
        let j = r#"{"conversations":{"x":{"summary":{"Title":"General Greeting"}},"y":{}}}"#;
        assert_eq!(agy_metadata_title(j, "x").as_deref(), Some("General Greeting"));
        assert_eq!(agy_metadata_title(j, "y"), None);
    }

    #[test]
    fn omp_takes_the_last_title_line() {
        let j = "{\"type\":\"session\"}\n{\"type\":\"title\",\"title\":\"A\"}\n{\"type\":\"message\",\"title\":\"no\"}\n{\"type\":\"title\",\"title\":\"B\"}\n";
        assert_eq!(omp_title(j).as_deref(), Some("B"));
    }

    #[test]
    fn a_rollout_names_its_session() {
        let p = Path::new("/x/rollout-2026-12-14T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl");
        assert_eq!(codex_rollout_id(p).as_deref(), Some("0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"));
    }
}
