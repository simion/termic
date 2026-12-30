//! #512: a task created under its placeholder name (`claude-1`) takes the
//! title its agent gives the session (termic_remote::session_title), or,
//! for an agent that titles none, the first words of its first prompt.
//!
//! `Task::auto_name` is the "still waiting for a name" mark. It clears once
//! the agent's title lands, or the user renames the task. Meanwhile an
//! agent that titles its sessions but has not yet gets a provisional name
//! from the prompt; by the third prompt with still no title, that sticks.

use termic_remote::session_title::{self, TitleSource};

use crate::cli_server::CliHost;
use crate::Task;

/// Prompts after which a provisional (prompt-made) name stays.
const SETTLE_AFTER_PROMPTS: usize = 3;
const MAX_CHARS: usize = 60;
const PROMPT_WORDS: usize = 6;

/// Whether `name` is the placeholder the sidebar hands a new task of `cli`
/// (Sidebar.tsx defaultTaskName): `claude-1`, `codex-12`. A shell task has
/// no agent to name it.
pub(crate) fn is_placeholder(name: &str, cli: &str) -> bool {
    let slug = cli.to_lowercase();
    if slug.is_empty() || slug == "shell" {
        return false;
    }
    name == slug
        || name.strip_prefix(&format!("{slug}-")).is_some_and(|n| !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit()))
}

/// One line, trimmed of quotes and a closing full stop, at most `MAX_CHARS`.
fn tidy(s: &str) -> Option<String> {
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
pub(crate) fn from_prompt(prompt: &str) -> Option<String> {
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

/// The id the agent reported for the task's own tab.
fn tab_session(t: &Task) -> Option<String> {
    t.persisted_tabs.iter().chain(&t.right_split_tabs).filter(|p| p.cli == t.cli && p.session_id.is_some()).max_by_key(|p| p.is_default).and_then(|p| p.session_id.clone())
}

/// The title the agent gave `t`'s session, wherever the task runs.
fn agent_title(host: &dyn CliHost, t: &Task, base: &str) -> Option<String> {
    let source = session_title::title_source(base)?;
    let fs = crate::cli_server::files_of(host, t);
    let sid = tab_session(t);
    // A shared checkout's folder is also other sessions': only an id says which is the task's.
    if sid.is_none() && t.is_main_checkout && source != TitleSource::ClaudeTranscript {
        return None;
    }
    match source {
        TitleSource::ClaudeTranscript => {
            let (file, fs) = crate::cli_server::claude_transcript_file(host, t).ok()?;
            let text = if fs.is_server() { fs.read_to_string(&file).ok()? } else { head_and_tail(&file)? };
            session_title::claude_title(&text).filter(|title| usable_title(title, t))
        }
        _ if fs.is_server() => {
            // On a box only what a file read reaches: codex's index and agy's metadata, by the tab's id.
            let home = fs.home()?;
            let sid = sid?;
            match source {
                TitleSource::CodexIndex => session_title::codex_index_title(&fs.read_to_string(&home.join(".codex/session_index.jsonl")).ok()?, &sid),
                TitleSource::AgyMetadata => session_title::agy_metadata_title(&fs.read_to_string(&home.join(".gemini/antigravity-cli/cache/conversation_metadata.json")).ok()?, &sid),
                _ => None,
            }
        }
        _ => {
            let made = chrono::DateTime::parse_from_rfc3339(&t.created).ok().map(std::time::SystemTime::from);
            session_title::local_title(base, &host.home_dir()?, &t.path, sid.as_deref(), made)
        }
    }
}

/// A title the task may take. Not its placeholder (a session started with
/// `--name claude-1` reports that back as its title), but a title equal to
/// the CURRENT name is: dropping it fell back to the prompt's words, and in
/// "Always" the name then flipped between the two on every turn.
fn usable_title(title: &str, t: &Task) -> bool {
    !is_placeholder(title, &t.cli)
}

/// Claude writes its ai-title near the start and a /rename anywhere: the
/// first and last MB of a transcript that can run to hundreds.
fn head_and_tail(f: &std::path::Path) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    const MB: u64 = 1 << 20;
    let mut file = std::fs::File::open(f).ok()?;
    let len = file.metadata().ok()?.len();
    let mut buf = Vec::new();
    (&mut file).take(MB).read_to_end(&mut buf).ok()?;
    if len > 2 * MB {
        file.seek(SeekFrom::Start(len - MB)).ok()?;
        buf.push(b'\n');
        file.take(MB).read_to_end(&mut buf).ok()?;
    } else {
        file.read_to_end(&mut buf).ok()?;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// What `t` should be called now, and whether that is final. None: nothing to go on yet.
fn decide(host: &dyn CliHost, t: &Task, follow: bool) -> Option<(String, bool)> {
    let (base, _) = host.agent_base_and_dir(t);
    let titles_itself = session_title::title_source(&base).is_some_and(|s| s != TitleSource::None);
    if let Some(title) = agent_title(host, t, &base).and_then(|s| tidy(&s)) {
        return Some((title, settles(true, titles_itself, 0, follow)));
    }
    let (_, turns) = crate::cli_server::transcript_turns(host, &t.id, None).ok()?;
    let prompts: Vec<&str> = turns.iter().filter(|x| x.role == "user" && !termic_remote::transcript::is_command(&x.text)).map(|x| x.text.as_str()).collect();
    let name = prompts.iter().find_map(|p| from_prompt(p))?;
    Some((name, settles(false, titles_itself, prompts.len(), follow)))
}

/// Whether a name is final, so the task stops listening to its agent.
/// `follow` (Settings > Tasks, "Always") keeps listening for as long as the
/// agent can title its session, so its later renames reach the task; an
/// agent that cannot settles on its first prompt's words either way.
fn settles(from_agent: bool, titles_itself: bool, prompts: usize, follow: bool) -> bool {
    if !titles_itself {
        return true;
    }
    !follow && (from_agent || prompts >= SETTLE_AFTER_PROMPTS)
}

/// `name`, or `name 2`, `name 3`… the first no live task of the project holds.
fn free_name(list: &[Task], t: &Task, name: &str) -> String {
    (1..100).map(|n| if n == 1 { name.to_string() } else { format!("{name} {n}") })
        .find(|c| crate::task_name_conflict(list, &t.project_id, c, Some(&t.id)).is_none())
        .unwrap_or_else(|| name.to_string())
}

/// Names a task still waiting for one, from what its agent has written so
/// far. The task as saved when it changed.
pub(crate) fn run(host: &dyn CliHost, id: &str, follow: bool) -> Result<Option<Task>, String> {
    let t = crate::load_tasks_all().into_iter().find(|t| t.id == id).ok_or("no such task")?;
    if !t.auto_name || t.archived {
        return Ok(None);
    }
    let Some((name, done)) = decide(host, &t, follow) else { return Ok(None) };
    // Re-read: the user may have renamed it while the agent's files were read.
    let mut list = crate::load_tasks_all();
    let idx = list.iter().position(|w| w.id == id).ok_or("no such task")?;
    if !list[idx].auto_name {
        return Ok(None);
    }
    let name = if name == list[idx].name { name } else { free_name(&list, &list[idx], &name) };
    if name == list[idx].name && !done {
        return Ok(None);
    }
    let w = &mut list[idx];
    w.name = name;
    w.auto_name = !done;
    crate::save_task(w).map_err(|e| e.to_string())?;
    Ok(Some(w.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_equal_to_the_name_is_kept_and_a_placeholder_is_not() {
        let t = Task { name: "Bad dad joke request".into(), cli: "claude".into(), ..Default::default() };
        assert!(usable_title("Bad dad joke request", &t));
        assert!(usable_title("Fix login", &t));
        assert!(!usable_title("claude-1", &t));
    }

    #[test]
    fn once_settles_on_the_agents_title_and_always_keeps_following() {
        // Once: the agent's title is final; a prompt's words wait for it, up to 3 prompts.
        assert!(settles(true, true, 0, false));
        assert!(!settles(false, true, 1, false));
        assert!(settles(false, true, SETTLE_AFTER_PROMPTS, false));
        // Always: nothing is final while the agent can still title the session.
        assert!(!settles(true, true, 0, true));
        assert!(!settles(false, true, 10, true));
        // An agent with no title of its own settles on its prompt either way.
        assert!(settles(false, false, 1, false));
        assert!(settles(false, false, 1, true));
    }

    #[test]
    fn the_sidebars_placeholders_and_nothing_else() {
        for (n, cli) in [("claude-1", "claude"), ("codex-12", "codex"), ("claude", "claude"), ("my-agent-3", "my-agent")] {
            assert!(is_placeholder(n, cli), "{n}");
        }
        for (n, cli) in [("claude-01", "claude"), ("claude-x", "claude"), ("login fix", "claude"), ("codex-1", "claude"), ("terminal-1", "shell"), ("claude-", "claude")] {
            assert!(!is_placeholder(n, cli), "{n}");
        }
    }

    #[test]
    fn a_prompt_gives_its_first_words() {
        assert_eq!(from_prompt("fix the login redirect when the session expires, please").as_deref(), Some("Fix the login redirect when"));
        assert_eq!(from_prompt("list the top-level folders of this repo").as_deref(), Some("List the top-level folders"));
        assert_eq!(from_prompt("\n  why does CI fail?\nmore").as_deref(), Some("Why does CI fail"));
        assert_eq!(from_prompt("/init"), None);
        assert_eq!(from_prompt("<command-name>/clear</command-name>"), None);
        assert_eq!(from_prompt("   "), None);
    }

    #[test]
    fn a_long_title_is_cut_at_a_word() {
        let t = tidy(&"word ".repeat(30)).unwrap();
        assert!(t.chars().count() <= MAX_CHARS && t.ends_with("word"), "{t}");
        assert_eq!(tidy("\"Quoted title.\"").as_deref(), Some("Quoted title"));
    }

    /// Adding an agent means saying where its title lives (docs/adding-an-agent.md).
    #[test]
    fn every_built_in_agent_says_where_its_title_lives() {
        for a in crate::default_agents() {
            assert!(session_title::title_source(&a.id).is_some(), "{} has no title source: add it to termic_remote::session_title::title_source", a.id);
        }
    }
}
