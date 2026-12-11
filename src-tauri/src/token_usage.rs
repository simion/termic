//! Which task ate the quota: tokens per task, agent and model, read from the
//! agents' own session logs.
//!
//! The live usage feed (agent_usage.rs, the status line) says HOW MUCH of a
//! plan is gone, per account. It cannot say WHERE it went: claude's status
//! line reports one session's running cost while a turn runs, and nothing at
//! all for a session that ran while termic was closed. The session logs have
//! every API call with its token counts and a timestamp, so a window like "the
//! last 5 hours" is a filter rather than something termic had to be awake to
//! record.
//!
//! Tokens, not dollars, on purpose: dollars need a per-model price table that
//! goes silently wrong the day prices move (docs/ideas/usage-footer.md). The
//! model is reported next to the count, which is what tells an Opus-heavy task
//! from a Haiku one.
//!
//! Sources, measured on claude 2.1.341 and codex 0.16x:
//! - claude: `<config>/projects/<cwd>/<session>.jsonl`, one `assistant` line
//!   per content block, ALL carrying the same `message.id` and usage. Counting
//!   lines would multiply a call by its block count, so a message counts once,
//!   and the LAST line wins because it carries the final output count.
//!   Subagents write `<session>/subagents/*.jsonl` with the parent's
//!   `sessionId`, so their spend lands on the task that spawned them.
//! - codex: `<home>/sessions/YYYY/MM/DD/rollout-*.jsonl`. `token_count`
//!   events carry a cumulative `total_token_usage`; the same event can repeat
//!   with an unchanged total, so the spend is the DELTA between totals, never
//!   the sum of `last_token_usage`. `input_tokens` includes the cached part.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    /// Input that was neither written to nor read from the cache.
    pub input: u64,
    pub output: u64,
    pub cache_write: u64,
    pub cache_read: u64,
}

impl Tokens {
    fn add(&mut self, o: &Tokens) {
        self.input += o.input;
        self.output += o.output;
        self.cache_write += o.cache_write;
        self.cache_read += o.cache_read;
    }
}

/// One agent session's spend inside the window.
#[derive(Debug, Default)]
struct Session {
    agent: &'static str,
    cwd: String,
    account: Option<String>,
    last_at: String,
    by_model: HashMap<String, Tokens>,
}

/// A config dir and the account it belongs to (`None`: the ordinary login).
#[derive(Debug, Clone)]
struct Root {
    dir: PathBuf,
    account: Option<String>,
}

fn u(v: &Value, k: &str) -> u64 {
    v.get(k).and_then(Value::as_u64).unwrap_or(0)
}

fn in_window(ts: &str, since: &DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc3339(ts).map(|t| t.with_timezone(&Utc) >= *since).unwrap_or(false)
}

/// Skip a file nobody wrote to inside the window: most logs are older, and
/// reading them all would be the slow part.
fn touched_since(p: &Path, since: &DateTime<Utc>) -> bool {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .map(|t| DateTime::<Utc>::from(t) >= *since)
        .unwrap_or(false)
}

fn jsonl_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() && depth > 0 {
            jsonl_files(&p, depth - 1, out);
        } else if ft.is_file() && p.extension().is_some_and(|x| x == "jsonl") {
            out.push(p);
        }
    }
}

fn scan_claude(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    // projects/<cwd>/<session>.jsonl and projects/<cwd>/<session>/subagents/*.jsonl
    let mut files = Vec::new();
    jsonl_files(&root.dir.join("projects"), 3, &mut files);
    // message id -> (session, model, tokens, ts, cwd); last line wins. Shared by
    // every file: a resumed or forked session repeats its parent's messages.
    let mut msgs: HashMap<String, (String, String, Tokens, String, String)> = HashMap::new();
    for f in files.into_iter().filter(|f| touched_since(f, since)) {
        let Ok(file) = std::fs::File::open(&f) else { continue };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if !line.contains("\"usage\"") || !line.contains("\"assistant\"") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if v.get("type").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let Some(ts) = v.get("timestamp").and_then(Value::as_str) else { continue };
            if !in_window(ts, since) {
                continue;
            }
            let m = &v["message"];
            let model = m.get("model").and_then(Value::as_str).unwrap_or("");
            // Client-side placeholder turns (errors, interrupts): no API call.
            if model.is_empty() || model == "<synthetic>" {
                continue;
            }
            let Some(us) = m.get("usage") else { continue };
            let Some(sid) = v.get("sessionId").and_then(Value::as_str) else { continue };
            let id = m.get("id").and_then(Value::as_str).map(str::to_string)
                .unwrap_or_else(|| v.get("uuid").and_then(Value::as_str).unwrap_or_default().to_string());
            let t = Tokens {
                input: u(us, "input_tokens"),
                output: u(us, "output_tokens"),
                cache_write: u(us, "cache_creation_input_tokens"),
                cache_read: u(us, "cache_read_input_tokens"),
            };
            let cwd = v.get("cwd").and_then(Value::as_str).unwrap_or_default().to_string();
            // A copy keeps the session it first appeared in.
            let sid = msgs.get(&id).map_or_else(|| sid.to_string(), |m| m.0.clone());
            msgs.insert(id, (sid, model.to_string(), t, ts.to_string(), cwd));
        }
    }
    for (_, (sid, model, t, ts, cwd)) in msgs {
        let s = sessions.entry(format!("claude:{sid}")).or_insert_with(|| Session {
            agent: "claude",
            account: root.account.clone(),
            ..Default::default()
        });
        if s.cwd.is_empty() {
            s.cwd = cwd;
        }
        if ts > s.last_at {
            s.last_at = ts;
        }
        s.by_model.entry(model).or_default().add(&t);
    }
}

fn scan_codex(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    let mut files = Vec::new();
    jsonl_files(&root.dir.join("sessions"), 3, &mut files);
    for f in files.into_iter().filter(|f| touched_since(f, since)) {
        let Ok(file) = std::fs::File::open(&f) else { continue };
        let (mut sid, mut cwd, mut model) = (String::new(), String::new(), String::from("unknown"));
        let mut prev = Tokens::default();
        let mut by_model: HashMap<String, Tokens> = HashMap::new();
        let mut last_at = String::new();
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let interesting = line.contains("\"session_meta\"") || line.contains("\"turn_context\"") || line.contains("\"token_count\"");
            if !interesting {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            let p = &v["payload"];
            match v.get("type").and_then(Value::as_str) {
                Some("session_meta") => {
                    sid = p.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
                    cwd = p.get("cwd").and_then(Value::as_str).unwrap_or_default().to_string();
                }
                Some("turn_context") => {
                    if let Some(m) = p.get("model").and_then(Value::as_str) {
                        model = m.to_string();
                    }
                }
                Some("event_msg") if p.get("type").and_then(Value::as_str) == Some("token_count") => {
                    let Some(tot) = p.pointer("/info/total_token_usage") else { continue };
                    let input = u(tot, "input_tokens");
                    let cached = u(tot, "cached_input_tokens");
                    let cur = Tokens {
                        input: input.saturating_sub(cached),
                        output: u(tot, "output_tokens"),
                        cache_write: u(tot, "cache_write_input_tokens"),
                        cache_read: cached,
                    };
                    // A total that went DOWN is a counter restart: all of it is new.
                    let base = if cur.input + cur.cache_read < prev.input + prev.cache_read { Tokens::default() } else { prev };
                    let delta = Tokens {
                        input: cur.input.saturating_sub(base.input),
                        output: cur.output.saturating_sub(base.output),
                        cache_write: cur.cache_write.saturating_sub(base.cache_write),
                        cache_read: cur.cache_read.saturating_sub(base.cache_read),
                    };
                    prev = cur;
                    let ts = v.get("timestamp").and_then(Value::as_str).unwrap_or_default();
                    if delta != Tokens::default() && in_window(ts, since) {
                        by_model.entry(model.clone()).or_default().add(&delta);
                        if ts > last_at.as_str() {
                            last_at = ts.to_string();
                        }
                    }
                }
                _ => {}
            }
        }
        if sid.is_empty() || by_model.is_empty() {
            continue;
        }
        let s = sessions.entry(format!("codex:{sid}")).or_insert_with(|| Session {
            agent: "codex",
            cwd: cwd.clone(),
            account: root.account.clone(),
            ..Default::default()
        });
        if last_at > s.last_at {
            s.last_at = last_at;
        }
        for (m, t) in by_model {
            s.by_model.entry(m).or_default().add(&t);
        }
    }
}

/// One line of the report: a task (or a folder no task owns), one agent, one
/// model.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    /// `None` for a session no task can be matched to: the user's own claude
    /// in a terminal, or a task deleted since.
    pub task_id: Option<String>,
    pub task_name: Option<String>,
    pub project_name: Option<String>,
    pub archived: bool,
    /// The session's working directory, which is the only name an unmatched
    /// session has.
    pub folder: String,
    /// The agent entry id where a tab names it (a clone like `claude-work`),
    /// else the base agent.
    pub agent: String,
    pub account: Option<String>,
    pub model: String,
    #[serde(flatten)]
    pub tokens: Tokens,
    pub sessions: u32,
    pub last_at: String,
}

/// Sessions to rows. A session goes to the task whose tab holds its id; one
/// with no tab left (closed, or never reported) goes to the task whose
/// worktree it ran in. A main-checkout task shares its folder with every
/// other session there, so it only ever gets sessions by id.
fn attribute(sessions: HashMap<String, Session>, projects: &[crate::Project], tasks: &[crate::Task]) -> Vec<UsageRow> {
    let mut by_sid: HashMap<&str, (&crate::Task, &str)> = HashMap::new();
    for t in tasks {
        // Weakest first, so a tab's own id wins: past ids, then per-agent ids, then tabs.
        for s in &t.past_session_ids {
            by_sid.insert(s, (t, ""));
        }
        for (cli, s) in &t.agent_session_ids {
            by_sid.insert(s, (t, cli.as_str()));
        }
        for p in t.persisted_tabs.iter().chain(&t.right_split_tabs) {
            if let Some(s) = p.session_id.as_deref() {
                by_sid.insert(s, (t, p.cli.as_str()));
            }
        }
    }
    let by_cwd = |cwd: &str| {
        tasks.iter().filter(|t| !t.is_main_checkout && !t.path.is_empty()).find(|t| {
            cwd == t.path || cwd.strip_prefix(t.path.as_str()).is_some_and(|r| r.starts_with('/') || r.starts_with('\\'))
        })
    };
    // A session in a project's own checkout (no worktree task) still names the project.
    let by_project = |cwd: &str| {
        projects.iter().filter(|p| p.server.is_none() && !p.root_path.is_empty()).filter(|p| {
            cwd == p.root_path || cwd.strip_prefix(p.root_path.as_str()).is_some_and(|r| r.starts_with('/') || r.starts_with('\\'))
        }).max_by_key(|p| p.root_path.len())
    };
    let mut rows: HashMap<(Option<String>, String, String, Option<String>, String), UsageRow> = HashMap::new();
    for (key, s) in sessions {
        let sid = key.split_once(':').map(|(_, s)| s).unwrap_or_default();
        let (task, agent) = match by_sid.get(sid) {
            Some((t, cli)) if !cli.is_empty() => (Some(*t), cli.to_string()),
            Some((t, _)) => (Some(*t), s.agent.to_string()),
            None => (by_cwd(&s.cwd), s.agent.to_string()),
        };
        for (model, t) in s.by_model {
            let k = (task.map(|t| t.id.clone()), s.cwd.clone(), agent.clone(), s.account.clone(), model.clone());
            // Unmatched sessions group by folder; matched ones by task alone.
            let k = if task.is_some() { (k.0, String::new(), k.2, k.3, k.4) } else { k };
            let row = rows.entry(k).or_insert_with(|| UsageRow {
                task_id: task.map(|t| t.id.clone()),
                task_name: task.map(|t| t.name.clone()),
                project_name: match task {
                    Some(t) => projects.iter().find(|p| p.id == t.project_id),
                    None => by_project(&s.cwd),
                }.map(|p| p.name.clone()),
                archived: task.is_some_and(|t| t.archived),
                folder: task.map(|t| t.path.clone()).unwrap_or_else(|| s.cwd.clone()),
                agent: agent.clone(),
                account: s.account.clone(),
                model,
                tokens: Tokens::default(),
                sessions: 0,
                last_at: String::new(),
            });
            row.tokens.add(&t);
            row.sessions += 1;
            if s.last_at > row.last_at {
                row.last_at = s.last_at.clone();
            }
        }
    }
    let mut out: Vec<UsageRow> = rows.into_values().collect();
    out.sort_by(|a, b| b.last_at.cmp(&a.last_at));
    out
}

/// Every config dir an agent session could have written to: the default ones,
/// each profile's relocated ones, and every account and Docker login store.
fn roots() -> Vec<Root> {
    let mut out = Vec::new();
    let Some(home) = dirs::home_dir() else { return out };
    // The e2e build runs against the real home: it reads only the logins
    // under its own data dir, so a spec sees its fixtures and never a
    // developer's real sessions.
    let home_roots = !cfg!(feature = "e2e");
    if home_roots {
        out.push(Root { dir: home.join(".claude"), account: None });
        out.push(Root { dir: home.join(".codex"), account: None });
    }
    for id in crate::profiles_registry().ids().into_iter().filter(|_| home_roots) {
        let agents = crate::load_settings_in(&id).agents;
        for a in &agents {
            if let Some(d) = crate::agent_dirs::instance_config_dir(&agents, &a.id, &home) {
                out.push(Root { dir: d, account: None });
            }
        }
    }
    if let Ok(g) = crate::global_dir() {
        // logins/<agent>/<account>
        for agent in read_dirs(&g.join("logins")) {
            for acct in read_dirs(&agent) {
                let name = acct.file_name().map(|n| n.to_string_lossy().into_owned());
                out.push(Root { dir: acct, account: name });
            }
        }
        // docker-agents/<agent> for the ordinary login, docker-agents/<agent>/<account> for named ones.
        for agent in read_dirs(&g.join("docker-agents")) {
            for acct in read_dirs(&agent) {
                let name = acct.file_name().map(|n| n.to_string_lossy().into_owned());
                out.push(Root { dir: acct, account: name });
            }
            out.push(Root { dir: agent, account: None });
        }
    }
    let mut seen = HashSet::new();
    out.retain(|r| seen.insert(r.dir.canonicalize().unwrap_or_else(|_| r.dir.clone())));
    out
}

fn read_dirs(p: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(p)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect())
        .unwrap_or_default()
}

fn report_from(roots: &[Root], since: DateTime<Utc>, projects: &[crate::Project], tasks: &[crate::Task]) -> Vec<UsageRow> {
    let mut sessions = HashMap::new();
    // Login dirs often link `projects` to ~/.claude/projects: read each real dir once.
    let mut scanned = HashSet::new();
    let mut first = |d: PathBuf| d.is_dir() && scanned.insert(d.canonicalize().unwrap_or(d));
    for r in roots {
        if first(r.dir.join("projects")) {
            scan_claude(r, &since, &mut sessions);
        }
        if first(r.dir.join("sessions")) {
            scan_codex(r, &since, &mut sessions);
        }
    }
    attribute(sessions, projects, tasks)
}

/// Token spend of the last `hours`, per task, agent and model. Reads files
/// that can run to hundreds of megabytes, so it runs off the main thread.
#[tauri::command]
pub async fn token_usage_report(hours: u32) -> Result<Vec<UsageRow>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let since = Utc::now() - chrono::Duration::hours(i64::from(hours.max(1)));
        report_from(&roots(), since, &crate::load_projects_all(), &crate::load_tasks_all())
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, lines: &[String]) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, lines.join("\n")).unwrap();
    }

    fn claude_line(sid: &str, msg: &str, ts: &str, model: &str, out: u64) -> String {
        serde_json::json!({
            "type": "assistant", "sessionId": sid, "timestamp": ts, "cwd": "/w/alpha",
            "message": { "id": msg, "model": model, "usage": {
                "input_tokens": 10, "output_tokens": out,
                "cache_creation_input_tokens": 100, "cache_read_input_tokens": 1000 } }
        }).to_string()
    }

    fn task(id: &str, path: &str, sid: Option<&str>) -> crate::Task {
        let mut t: crate::Task = serde_json::from_value(serde_json::json!({
            "id": id, "project_id": "p", "name": id, "branch": id, "base_branch": "main",
            "path": path, "cli": "claude", "port": 0, "created": "", "archived": false,
        })).unwrap();
        if let Some(s) = sid {
            t.persisted_tabs.push(serde_json::from_value(serde_json::json!({
                "id": "tab1", "cli": "claude-work", "session_id": s,
            })).unwrap());
        }
        t
    }

    #[test]
    fn counts_each_claude_message_once_and_attributes_by_session_then_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = Root { dir: tmp.path().join("claude"), account: Some("work".into()) };
        let now = Utc::now();
        let recent = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let old = (now - chrono::Duration::hours(30)).to_rfc3339();
        write(&root.dir.join("projects/-w-alpha/s1.jsonl"), &[
            // Two content blocks of one message: counted once, last line wins.
            claude_line("s1", "m1", &recent, "claude-opus-5-5", 3),
            claude_line("s1", "m1", &recent, "claude-opus-5-5", 50),
            claude_line("s1", "m2", &recent, "claude-haiku-5-5", 7),
            // Outside the window.
            claude_line("s1", "m0", &old, "claude-opus-5-5", 999),
            // No API call behind it.
            claude_line("s1", "m9", &recent, "<synthetic>", 5),
        ]);
        // A subagent of s1, in its own file.
        write(&root.dir.join("projects/-w-alpha/s1/subagents/agent-a.jsonl"), &[
            claude_line("s1", "m3", &recent, "claude-opus-5-5", 20),
        ]);
        // A session with no tab, in task b's worktree.
        write(&root.dir.join("projects/-w-beta/s2.jsonl"), &[
            serde_json::json!({"type":"assistant","sessionId":"s2","timestamp":recent,"cwd":"/w/beta/sub",
                "message":{"id":"x","model":"claude-opus-5-5","usage":{"output_tokens":1}}}).to_string(),
        ]);
        // A session nobody owns.
        write(&root.dir.join("projects/-tmp/s3.jsonl"), &[
            serde_json::json!({"type":"assistant","sessionId":"s3","timestamp":recent,"cwd":"/tmp/x",
                "message":{"id":"y","model":"claude-opus-5-5","usage":{"output_tokens":2}}}).to_string(),
        ]);
        let tasks = vec![task("a", "/w/alpha", Some("s1")), task("b", "/w/beta", None)];
        // /tmp is a project's own checkout; /tmp/x sits inside it.
        let projects: Vec<crate::Project> = vec![
            serde_json::from_value(serde_json::json!({"id":"p","name":"Tmp","root_path":"/tmp"})).unwrap(),
        ];
        let rows = report_from(&[root], now - chrono::Duration::hours(5), &projects, &tasks);

        let opus_a = rows.iter().find(|r| r.task_id.as_deref() == Some("a") && r.model == "claude-opus-5-5").unwrap();
        assert_eq!(opus_a.tokens, Tokens { input: 20, output: 70, cache_write: 200, cache_read: 2000 });
        assert_eq!(opus_a.agent, "claude-work");
        assert_eq!(opus_a.account.as_deref(), Some("work"));
        let haiku_a = rows.iter().find(|r| r.task_id.as_deref() == Some("a") && r.model == "claude-haiku-5-5").unwrap();
        assert_eq!(haiku_a.tokens.output, 7);
        assert!(!rows.iter().any(|r| r.model == "<synthetic>"));
        assert_eq!(rows.iter().find(|r| r.task_id.as_deref() == Some("b")).unwrap().tokens.output, 1);
        let other = rows.iter().find(|r| r.task_id.is_none()).unwrap();
        assert_eq!((other.folder.as_str(), other.tokens.output, other.project_name.as_deref()), ("/tmp/x", 2, Some("Tmp")));
        assert_eq!(rows.len(), 4);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_login_dir_and_a_copied_message_count_once_and_past_ids_name_the_task() {
        let tmp = tempfile::tempdir().unwrap();
        let home = Root { dir: tmp.path().join("home"), account: None };
        let now = Utc::now().to_rfc3339();
        let line = |sid: &str| serde_json::json!({"type":"assistant","sessionId":sid,"timestamp":now,"cwd":"/w/main",
            "message":{"id":"m1","model":"claude-opus-5-5","usage":{"output_tokens":5}}}).to_string();
        write(&home.dir.join("projects/-w-main/old.jsonl"), &[line("old")]);
        // A resumed session repeats its parent's message.
        write(&home.dir.join("projects/-w-main/new.jsonl"), &[line("new")]);
        // A login whose projects dir is a link to the home one.
        let login = Root { dir: tmp.path().join("login"), account: Some("work".into()) };
        std::fs::create_dir_all(&login.dir).unwrap();
        std::os::unix::fs::symlink(home.dir.join("projects"), login.dir.join("projects")).unwrap();

        let mut t = task("main", "/w/main", Some("current"));
        t.is_main_checkout = true;
        t.past_session_ids = vec!["old".into(), "new".into()];
        let rows = report_from(&[home, login], Utc::now() - chrono::Duration::hours(1), &[], &[t]);
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].task_id.as_deref(), rows[0].tokens.output), (Some("main"), 5));
    }

    #[test]
    fn codex_spend_is_the_delta_between_totals() {
        let tmp = tempfile::tempdir().unwrap();
        let root = Root { dir: tmp.path().join("codex"), account: None };
        let now = Utc::now();
        let ts = |m: i64| (now - chrono::Duration::minutes(m)).to_rfc3339();
        let tc = |m: i64, input: u64, cached: u64, out: u64| serde_json::json!({
            "timestamp": ts(m), "type": "event_msg", "payload": {"type": "token_count", "info": {
                "total_token_usage": {"input_tokens": input, "cached_input_tokens": cached, "output_tokens": out}}}
        }).to_string();
        write(&root.dir.join("sessions/2026/12/10/rollout-x-c1.jsonl"), &[
            serde_json::json!({"timestamp": ts(600), "type": "session_meta", "payload": {"id": "c1", "cwd": "/w/gamma"}}).to_string(),
            serde_json::json!({"timestamp": ts(600), "type": "turn_context", "payload": {"model": "gpt-6"}}).to_string(),
            // Before the window: only a baseline.
            tc(400, 1000, 500, 100),
            tc(30, 3000, 2000, 300),
            // Repeated event with an unchanged total.
            tc(29, 3000, 2000, 300),
            tc(10, 4000, 2500, 350),
        ]);
        let rows = report_from(&[root], now - chrono::Duration::hours(5), &[], &[task("g", "/w/gamma", None)]);
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!((r.task_id.as_deref(), r.agent.as_str(), r.model.as_str()), (Some("g"), "codex", "gpt-6"));
        // input 1000->4000 with cached 500->2500: uncached 500->1500.
        assert_eq!(r.tokens, Tokens { input: 1000, output: 250, cache_write: 0, cache_read: 2000 });
    }

    /// Against this machine's real logs: `cargo test token_usage_live -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn token_usage_live() {
        for hours in [24 * 7, 24 * 30] {
            let t0 = std::time::Instant::now();
            let since = Utc::now() - chrono::Duration::hours(hours);
            let rows = report_from(&roots(), since, &crate::load_projects_all(), &crate::load_tasks_all());
            let matched = rows.iter().filter(|r| r.task_id.is_some()).count();
            let out: u64 = rows.iter().map(|r| r.tokens.output).sum();
            eprintln!("{hours}h: {} rows, {matched} matched to tasks, {out} output tokens, {:?}", rows.len(), t0.elapsed());
            for r in &rows { eprintln!("  {:?} {:?} {} {}", r.task_name, r.folder, r.agent, r.tokens.output); }
        }
    }
}
