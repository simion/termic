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
use std::io::{BufRead, BufReader, Write};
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
        // Saturating: a format change that puts a huge number here must not panic.
        self.input = self.input.saturating_add(o.input);
        self.output = self.output.saturating_add(o.output);
        self.cache_write = self.cache_write.saturating_add(o.cache_write);
        self.cache_read = self.cache_read.saturating_add(o.cache_read);
    }
}

/// One agent session's spend inside the window.
#[derive(Debug, Default)]
struct Session {
    agent: &'static str,
    cwd: String,
    account: Option<String>,
    first_at: String,
    last_at: String,
    /// The agent's own name for the session (Claude's /rename or AI title,
    /// Codex's thread name), shown when no task owns it.
    title: Option<String>,
    by_model: HashMap<String, Tokens>,
}

impl Session {
    fn seen(&mut self, ts: &str) {
        let ts = ts_parse(ts).unwrap_or_else(|| ts.to_string());
        let ts = ts.as_str();
        if self.first_at.is_empty() || ts < self.first_at.as_str() {
            self.first_at = ts.to_string();
        }
        if ts > self.last_at.as_str() {
            self.last_at = ts.to_string();
        }
    }
}

/// A config dir and the account it belongs to (`None`: the ordinary login).
#[derive(Debug, Clone)]
struct Root {
    dir: PathBuf,
    account: Option<String>,
    /// The base agent whose files live here (`claude`, `grok`…).
    agent: &'static str,
}

/// One timestamp form for every agent, so they compare as plain strings.
fn ts_norm(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn ts_parse(ts: &str) -> Option<String> {
    DateTime::parse_from_rfc3339(ts).ok().map(|t| ts_norm(t.with_timezone(&Utc)))
}

fn ts_micros(us: i64) -> Option<String> {
    DateTime::from_timestamp_micros(us).map(ts_norm)
}

/// Add one call (or turn) to its session. Shared by every reader but Claude's
/// and Codex's, which predate it.
#[allow(clippy::too_many_arguments)]
fn credit(sessions: &mut HashMap<String, Session>, root: &Root, sid: &str, cwd: &str, title: Option<&str>, ts: &str, model: &str, t: Tokens) {
    if sid.is_empty() || t == Tokens::default() {
        return;
    }
    let s = sessions.entry(format!("{}:{sid}", root.agent)).or_insert_with(|| Session {
        agent: root.agent,
        account: root.account.clone(),
        ..Default::default()
    });
    if s.cwd.is_empty() {
        s.cwd = cwd.to_string();
    }
    if s.title.is_none() {
        s.title = title.filter(|t| !t.is_empty()).map(str::to_string);
    }
    s.seen(ts);
    s.by_model.entry(model.to_string()).or_default().add(&t);
}

fn json_lines(p: &Path) -> impl Iterator<Item = Value> {
    std::fs::File::open(p).ok().into_iter().flat_map(|f| {
        BufReader::new(f).lines().map_while(Result::ok).filter_map(|l| serde_json::from_str::<Value>(&l).ok())
    })
}

fn s_at<'a>(v: &'a Value, ptr: &str) -> &'a str {
    v.pointer(ptr).and_then(Value::as_str).unwrap_or_default()
}

fn n_at(v: &Value, ptr: &str) -> u64 {
    v.pointer(ptr).and_then(Value::as_u64).unwrap_or(0)
}

/// Rows of a read-only sqlite query as JSON. The system `sqlite3` reads the
/// live WAL too; an agent's database is never opened for writing.
fn sqlite_json(db: &Path, sql: &str) -> Vec<Value> {
    if !db.is_file() {
        return Vec::new();
    }
    let out = std::process::Command::new("sqlite3").arg("-readonly").arg("-json").arg(db).arg(sql)
        .stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output();
    out.ok().and_then(|o| serde_json::from_slice::<Vec<Value>>(&o.stdout).ok()).unwrap_or_default()
}

/// GitHub Copilot: session-state/<id>/events.jsonl, one usage_record per call.
fn scan_copilot(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    for d in read_dirs(&root.dir.join("session-state")) {
        let f = d.join("events.jsonl");
        if !touched_since(&f, since) {
            continue;
        }
        let sid = d.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let ws = std::fs::read_to_string(d.join("workspace.yaml")).unwrap_or_default();
        let yaml = |k: &str| ws.lines().find_map(|l| l.strip_prefix(k).map(|v| v.trim().to_string()));
        let (cwd, name) = (yaml("cwd:").unwrap_or_default(), yaml("name:"));
        let mut seen_ids = HashSet::new();
        for v in json_lines(&f) {
            if s_at(&v, "/type") != "session.usage_record" {
                continue;
            }
            let u = &v["data"]["usage"];
            let Some(ts) = ts_parse(s_at(&v, "/timestamp")).filter(|t| in_window(t, since)) else { continue };
            if !seen_ids.insert(s_at(u, "/accounting/usageId").to_string()) && !s_at(u, "/accounting/usageId").is_empty() {
                continue;
            }
            let read = n_at(u, "/cacheReadTokens");
            let t = Tokens { input: n_at(u, "/inputTokens").saturating_sub(read), output: n_at(u, "/outputTokens"), cache_write: n_at(u, "/cacheWriteTokens"), cache_read: read };
            credit(sessions, root, &sid, &cwd, name.as_deref(), &ts, s_at(u, "/model"), t);
        }
    }
}

/// Grok: sessions/<cwd>/<id>/updates.jsonl, one turn_completed per turn.
fn scan_grok(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    for cwd_dir in read_dirs(&root.dir.join("sessions")) {
        for d in read_dirs(&cwd_dir) {
            let f = d.join("updates.jsonl");
            if !touched_since(&f, since) {
                continue;
            }
            let summary: Value = std::fs::read(d.join("summary.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            let cwd = s_at(&summary, "/info/cwd").to_string();
            let title = summary.get("generated_title").and_then(Value::as_str);
            for v in json_lines(&f) {
                if s_at(&v, "/params/update/sessionUpdate") != "turn_completed" {
                    continue;
                }
                let Some(ts) = v.get("timestamp_us").and_then(Value::as_i64).and_then(ts_micros).filter(|t| in_window(t, since)) else { continue };
                let sid = s_at(&v, "/params/sessionId");
                let Some(by_model) = v.pointer("/params/update/usage/modelUsage").and_then(Value::as_object) else { continue };
                for (model, u) in by_model {
                    let read = n_at(u, "/cachedReadTokens");
                    let t = Tokens { input: n_at(u, "/inputTokens").saturating_sub(read), output: n_at(u, "/outputTokens"), cache_write: n_at(u, "/cacheCreationTokens"), cache_read: read };
                    credit(sessions, root, sid, &cwd, title, &ts, model, t);
                }
            }
        }
    }
}

/// pi and omp: sessions/<cwd>/<ts>_<id>.jsonl; a `session` line, then one
/// assistant message per call.
fn scan_pi(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    let mut files = Vec::new();
    jsonl_files(&root.dir.join("sessions"), 1, &mut files);
    for f in files.into_iter().filter(|f| touched_since(f, since)) {
        let (mut sid, mut cwd) = (String::new(), String::new());
        for v in json_lines(&f) {
            match s_at(&v, "/type") {
                "session" => {
                    sid = s_at(&v, "/id").to_string();
                    cwd = s_at(&v, "/cwd").to_string();
                }
                "message" if s_at(&v, "/message/role") == "assistant" => {
                    let Some(u) = v.pointer("/message/usage") else { continue };
                    let Some(ts) = ts_parse(s_at(&v, "/timestamp")).filter(|t| in_window(t, since)) else { continue };
                    let t = Tokens { input: n_at(u, "/input"), output: n_at(u, "/output"), cache_write: n_at(u, "/cacheWrite"), cache_read: n_at(u, "/cacheRead") };
                    credit(sessions, root, &sid, &cwd, None, &ts, s_at(&v, "/message/model"), t);
                }
                _ => {}
            }
        }
    }
}

/// Antigravity (agy): brain/<id>/.system_generated/logs/transcript_full.jsonl,
/// one step per call. The folder lives in the conversation cache.
fn scan_agy(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    let meta: Value = std::fs::read(root.dir.join("cache/conversation_metadata.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    for d in read_dirs(&root.dir.join("brain")) {
        let f = d.join(".system_generated/logs/transcript_full.jsonl");
        if !touched_since(&f, since) {
            continue;
        }
        let sid = d.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let conv = meta.pointer(&format!("/conversations/{sid}/summary")).cloned().unwrap_or_default();
        let ws = s_at(&conv, "/WorkspaceURIs/0");
        let cwd = ws.strip_prefix("file://").unwrap_or(ws);
        let cwd = percent_encoding::percent_decode_str(cwd).decode_utf8_lossy().into_owned();
        let title = conv.get("Summary").or_else(|| conv.get("Title")).and_then(Value::as_str);
        let mut steps = HashSet::new();
        for v in json_lines(&f) {
            if v.get("input_tokens").is_none() || !steps.insert(n_at(&v, "/step_index")) {
                continue;
            }
            let Some(ts) = ts_parse(s_at(&v, "/created_at")).filter(|t| in_window(t, since)) else { continue };
            let t = Tokens { input: n_at(&v, "/input_tokens"), output: n_at(&v, "/output_tokens"), cache_write: 0, cache_read: n_at(&v, "/cache_read_tokens") };
            credit(sessions, root, &sid, &cwd, title, &ts, s_at(&v, "/model"), t);
        }
    }
}

/// opencode: one sqlite database, an assistant message per call.
fn scan_opencode(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    let db = root.dir.join("opencode.db");
    if !touched_since(&db, since) && !touched_since(&root.dir.join("opencode.db-wal"), since) {
        return;
    }
    let sql = format!(
        "select m.session_id as sid, m.data as data, s.directory as dir, s.title as title from message m join session s on s.id = m.session_id where m.time_created >= {}",
        since.timestamp_millis()
    );
    for r in sqlite_json(&db, &sql) {
        let Ok(d) = serde_json::from_str::<Value>(s_at(&r, "/data")) else { continue };
        if s_at(&d, "/role") != "assistant" {
            continue;
        }
        let Some(ts) = d.pointer("/time/created").and_then(Value::as_i64).and_then(|ms| ts_micros(ms * 1000)) else { continue };
        let tk = &d["tokens"];
        let t = Tokens { input: n_at(tk, "/input"), output: n_at(tk, "/output"), cache_write: n_at(tk, "/cache/write"), cache_read: n_at(tk, "/cache/read") };
        let cwd = Some(s_at(&d, "/path/cwd")).filter(|c| !c.is_empty()).unwrap_or(s_at(&r, "/dir"));
        credit(sessions, root, s_at(&r, "/sid"), cwd, r.get("title").and_then(Value::as_str), &ts, s_at(&d, "/modelID"), t);
    }
}

/// Devin: transcripts/<id>.json, metrics on each agent step; the folder and
/// title are in sessions.db.
fn scan_devin(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    let mut files = Vec::new();
    let Ok(rd) = std::fs::read_dir(root.dir.join("transcripts")) else { return };
    files.extend(rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json") && touched_since(p, since)));
    if files.is_empty() {
        return;
    }
    let info: HashMap<String, (String, String)> = sqlite_json(&root.dir.join("sessions.db"), "select id, working_directory as dir, title from sessions")
        .into_iter()
        .map(|r| (s_at(&r, "/id").to_string(), (s_at(&r, "/dir").to_string(), s_at(&r, "/title").to_string())))
        .collect();
    for f in files {
        let Some(v) = std::fs::read(&f).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { continue };
        let sid = s_at(&v, "/session_id");
        let (cwd, title) = info.get(sid).cloned().unwrap_or_default();
        for st in v.get("steps").and_then(Value::as_array).into_iter().flatten() {
            let Some(m) = st.get("metrics") else { continue };
            let Some(ts) = ts_parse(s_at(st, "/timestamp")).filter(|t| in_window(t, since)) else { continue };
            let cached = n_at(m, "/cached_tokens");
            let t = Tokens { input: n_at(m, "/prompt_tokens").saturating_sub(cached), output: n_at(m, "/completion_tokens"), cache_write: 0, cache_read: cached };
            credit(sessions, root, sid, &cwd, Some(&title), &ts, s_at(st, "/model_name"), t);
        }
    }
}

/// Muse: sessions/YYYY/MM/DD/<id>/session.jsonl, a model_completed per call.
fn scan_muse(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    let mut files = Vec::new();
    jsonl_files(&root.dir.join("sessions"), 4, &mut files);
    for f in files.into_iter().filter(|f| touched_since(f, since)) {
        let mut cwd = String::new();
        for v in json_lines(&f) {
            if s_at(&v, "/payload_type") == "runtime.session.route_facts" {
                cwd = s_at(&v, "/payload/record/cwd").to_string();
                continue;
            }
            if s_at(&v, "/payload/event/kind") != "model_completed" {
                continue;
            }
            let Some(ts) = v.get("recorded_at").and_then(Value::as_i64).and_then(ts_micros).filter(|t| in_window(t, since)) else { continue };
            let u = &v["payload"]["event"]["usage"];
            let read = n_at(u, "/cache_read_tokens");
            let t = Tokens { input: n_at(u, "/input_tokens").saturating_sub(read), output: n_at(u, "/output_tokens"), cache_write: n_at(u, "/cache_write_tokens"), cache_read: read };
            credit(sessions, root, s_at(&v, "/stream/id"), &cwd, None, &ts, s_at(&v, "/payload/event/model"), t);
        }
    }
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
    // session -> (set by the user, title). A /rename beats the AI title.
    let mut titles: HashMap<String, (bool, String)> = HashMap::new();
    for f in files.into_iter().filter(|f| touched_since(f, since)) {
        let Ok(file) = std::fs::File::open(&f) else { continue };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if line.contains("\"customTitle\"") || line.contains("\"aiTitle\"") {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    let custom = v.get("customTitle").and_then(Value::as_str);
                    let title = custom.or_else(|| v.get("aiTitle").and_then(Value::as_str));
                    if let (Some(sid), Some(t)) = (v.get("sessionId").and_then(Value::as_str), title) {
                        let e = titles.entry(sid.to_string()).or_insert((false, String::new()));
                        if custom.is_some() || !e.0 {
                            *e = (custom.is_some(), t.to_string());
                        }
                    }
                }
                continue;
            }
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
        s.seen(&ts);
        if s.title.is_none() {
            s.title = titles.get(&sid).map(|t| t.1.clone());
        }
        s.by_model.entry(model).or_default().add(&t);
    }
}

fn scan_codex(root: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    // Thread names, one JSON line per rename; the last one wins.
    let mut names: HashMap<String, String> = HashMap::new();
    if let Ok(f) = std::fs::File::open(root.dir.join("session_index.jsonl")) {
        for v in BufReader::new(f).lines().map_while(Result::ok).filter_map(|l| serde_json::from_str::<Value>(&l).ok()) {
            if let (Some(id), Some(n)) = (v.get("id").and_then(Value::as_str), v.get("thread_name").and_then(Value::as_str)) {
                names.insert(id.to_string(), n.to_string());
            }
        }
    }
    let mut files = Vec::new();
    jsonl_files(&root.dir.join("sessions"), 3, &mut files);
    for f in files.into_iter().filter(|f| touched_since(f, since)) {
        let Ok(file) = std::fs::File::open(&f) else { continue };
        let (mut sid, mut cwd, mut model) = (String::new(), String::new(), String::from("unknown"));
        let mut prev = Tokens::default();
        let mut by_model: HashMap<String, Tokens> = HashMap::new();
        let (mut first_at, mut last_at) = (String::new(), String::new());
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
                        if first_at.is_empty() {
                            first_at = ts.to_string();
                        }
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
            title: names.get(&sid).cloned(),
            ..Default::default()
        });
        s.seen(&first_at);
        s.seen(&last_at);
        for (m, t) in by_model {
            s.by_model.entry(m).or_default().add(&t);
        }
    }
}

/// One agent run in a task tab, as `pty_spawn` saw it. Credits a session to
/// the task for any agent, even one that never reports its session id.
#[derive(Debug, Clone, PartialEq)]
struct Run {
    task: String,
    /// The base agent (`claude`, `grok`…), as the session logs name it.
    agent: String,
    cwd: String,
    start: String,
    /// `None` while it runs, or when Termic quit first.
    end: Option<String>,
}

fn runs_file() -> Option<PathBuf> {
    crate::global_dir().ok().map(|d| d.join("usage-runs.jsonl"))
}

fn append_run(line: Value) {
    let Some(p) = runs_file() else { return };
    let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) else { return };
    let _ = writeln!(f, "{line}");
}

/// An agent started in a task tab.
pub fn run_started(pty: &str, task: &str, agent: &str, cwd: &str) {
    append_run(serde_json::json!({"pty": pty, "task": task, "agent": agent, "cwd": cwd, "start": ts_norm(Utc::now())}));
}

/// That agent exited.
pub fn run_ended(pty: &str) {
    append_run(serde_json::json!({"pty": pty, "end": ts_norm(Utc::now())}));
}

fn load_runs(p: &Path) -> Vec<Run> {
    let Ok(f) = std::fs::File::open(p) else { return Vec::new() };
    let mut runs: Vec<Run> = Vec::new();
    let mut by_pty: HashMap<String, usize> = HashMap::new();
    for v in BufReader::new(f).lines().map_while(Result::ok).filter_map(|l| serde_json::from_str::<Value>(&l).ok()) {
        let str_of = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        let Some(pty) = str_of("pty") else { continue };
        if let Some(end) = str_of("end") {
            if let Some(&i) = by_pty.get(&pty) {
                runs[i].end = Some(end);
            }
        } else if let (Some(task), Some(agent), Some(cwd), Some(start)) = (str_of("task"), str_of("agent"), str_of("cwd"), str_of("start")) {
            by_pty.insert(pty, runs.len());
            runs.push(Run { task, agent, cwd, start, end: None });
        }
    }
    runs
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
    /// For a session no task owns: the agent's own name for it.
    pub session_title: Option<String>,
}

/// Sessions to rows. A session goes to the task whose tab holds its id; one
/// with no tab left (closed, or never reported) goes to the task whose
/// worktree it ran in. A main-checkout task shares its folder with every
/// other session there, so it only ever gets sessions by id.
fn attribute(sessions: HashMap<String, Session>, projects: &[crate::Project], tasks: &[crate::Task], runs: &[Run]) -> Vec<UsageRow> {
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
    // The run of this agent, in this folder, that was live when the session
    // began. The latest one wins: a run with no end (Termic quit) is open-ended.
    let by_run = |s: &Session| {
        runs.iter().rev().find(|r| {
            r.agent == s.agent && r.cwd == s.cwd && r.start.as_str() <= s.first_at.as_str()
                && r.end.as_deref().is_none_or(|e| s.first_at.as_str() <= e)
        }).and_then(|r| tasks.iter().find(|t| t.id == r.task))
    };
    // A session in a project's own checkout (no worktree task) still names the project.
    let by_project = |cwd: &str| {
        projects.iter().filter(|p| p.server.is_none() && !p.root_path.is_empty()).filter(|p| {
            cwd == p.root_path || cwd.strip_prefix(p.root_path.as_str()).is_some_and(|r| r.starts_with('/') || r.starts_with('\\'))
        }).max_by_key(|p| p.root_path.len())
    };
    type Key = (Option<String>, String, String, Option<String>, String, Option<String>);
    let mut rows: HashMap<Key, UsageRow> = HashMap::new();
    for (key, s) in sessions {
        let sid = key.split_once(':').map(|(_, s)| s).unwrap_or_default();
        let (task, agent) = match by_sid.get(sid) {
            Some((t, cli)) if !cli.is_empty() => (Some(*t), cli.to_string()),
            Some((t, _)) => (Some(*t), s.agent.to_string()),
            None => (by_run(&s).or_else(|| by_cwd(&s.cwd)), s.agent.to_string()),
        };
        let title = if task.is_some() { None } else { s.title.clone() };
        for (model, t) in s.by_model {
            // Matched sessions group by task; the rest by folder and session name.
            let k = match task {
                Some(t) => (Some(t.id.clone()), String::new(), agent.clone(), s.account.clone(), model.clone(), None),
                None => (None, s.cwd.clone(), agent.clone(), s.account.clone(), model.clone(), title.clone()),
            };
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
                session_title: title.clone(),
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
/// Where each agent keeps its own files by default, under the home folder.
const HOME_DIRS: &[(&str, &str)] = &[
    ("claude", ".claude"), ("codex", ".codex"), ("copilot", ".copilot"), ("grok", ".grok"),
    ("pi", ".pi"), ("omp", ".omp"), ("agy", ".gemini"),
    ("opencode", ".local/share"), ("devin", ".local/share"), ("muse", ".local/share"),
];

/// The agent's base id, as the readers know it, or None for one with no reader.
fn base_agent(id: &str) -> Option<&'static str> {
    let base = crate::docker::hook_agent(id);
    let base = if base.is_empty() { id } else { base };
    HOME_DIRS.iter().map(|(a, _)| *a).find(|a| *a == base)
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
        out.extend(HOME_DIRS.iter().map(|(a, d)| Root { dir: home.join(d), account: None, agent: a }));
    }
    for id in crate::profiles_registry().ids().into_iter().filter(|_| home_roots) {
        let agents = crate::load_settings_in(&id).agents;
        for a in &agents {
            if let (Some(agent), Some(d)) = (base_agent(&a.id), crate::agent_dirs::instance_config_dir(&agents, &a.id, &home)) {
                out.push(Root { dir: d, account: None, agent });
            }
        }
    }
    if let Ok(g) = crate::global_dir() {
        // logins/<agent>/<account>; docker-agents/<agent>[/<account>].
        for (kind, named_only) in [("logins", true), ("docker-agents", false)] {
            for agent_dir in read_dirs(&g.join(kind)) {
                let Some(agent) = agent_dir.file_name().and_then(|n| base_agent(&n.to_string_lossy())) else { continue };
                for acct in read_dirs(&agent_dir) {
                    let name = acct.file_name().map(|n| n.to_string_lossy().into_owned());
                    out.push(Root { dir: acct, account: name, agent });
                }
                if !named_only {
                    out.push(Root { dir: agent_dir, account: None, agent });
                }
            }
        }
    }
    out
}

/// The folder an agent's reader starts from, and the file or dir that proves
/// it: a relocated login holds the same layout one level up or down.
fn data_dir(root: &Root) -> Option<(PathBuf, PathBuf)> {
    let (subs, marker): (&[&str], &str) = match root.agent {
        "claude" => (&[""], "projects"),
        "codex" => (&[""], "sessions"),
        "copilot" => (&[""], "session-state"),
        "grok" => (&[""], "sessions"),
        "pi" | "omp" => (&["agent", ""], "sessions"),
        "agy" => (&["antigravity-cli", ""], "brain"),
        "opencode" => (&["opencode", ""], "opencode.db"),
        "devin" => (&["devin/cli", "cli", ""], "transcripts"),
        "muse" => (&["muse", ""], "sessions"),
        _ => return None,
    };
    subs.iter().map(|s| root.dir.join(s)).find(|d| d.join(marker).exists()).map(|d| {
        let m = d.join(marker);
        (d, m)
    })
}

fn read_dirs(p: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(p)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect())
        .unwrap_or_default()
}

fn scan_root(r: &Root, since: &DateTime<Utc>, sessions: &mut HashMap<String, Session>) {
    match r.agent {
        "claude" => scan_claude(r, since, sessions),
        "codex" => scan_codex(r, since, sessions),
        "copilot" => scan_copilot(r, since, sessions),
        "grok" => scan_grok(r, since, sessions),
        "pi" | "omp" => scan_pi(r, since, sessions),
        "agy" => scan_agy(r, since, sessions),
        "opencode" => scan_opencode(r, since, sessions),
        "devin" => scan_devin(r, since, sessions),
        "muse" => scan_muse(r, since, sessions),
        _ => {}
    }
}

fn report_from(roots: &[Root], since: DateTime<Utc>, projects: &[crate::Project], tasks: &[crate::Task]) -> Vec<UsageRow> {
    let mut sessions = HashMap::new();
    // Login dirs often link their data to the home one: read each real dir once.
    let mut scanned = HashSet::new();
    for r in roots {
        let Some((dir, marker)) = data_dir(r) else { continue };
        if !scanned.insert((r.agent, marker.canonicalize().unwrap_or(marker))) {
            continue;
        }
        let r = &Root { dir, ..r.clone() };
        // One agent whose log format changed under us must not empty the
        // whole report: its reader fails alone and the others still count.
        let scan = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| scan_root(r, &since, &mut sessions)));
        if scan.is_err() {
            crate::dlog(&format!("[token-usage] {} reader failed on {}", r.agent, r.dir.display()));
        }
    }
    attribute(sessions, projects, tasks, &runs_file().map(|p| load_runs(&p)).unwrap_or_default())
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
        let root = Root { dir: tmp.path().join("claude"), account: Some("work".into()), agent: "claude" };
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
        let home = Root { dir: tmp.path().join("home"), account: None, agent: "claude" };
        let now = Utc::now().to_rfc3339();
        let line = |sid: &str| serde_json::json!({"type":"assistant","sessionId":sid,"timestamp":now,"cwd":"/w/main",
            "message":{"id":"m1","model":"claude-opus-5-5","usage":{"output_tokens":5}}}).to_string();
        write(&home.dir.join("projects/-w-main/old.jsonl"), &[line("old")]);
        // A resumed session repeats its parent's message.
        write(&home.dir.join("projects/-w-main/new.jsonl"), &[line("new")]);
        // A login whose projects dir is a link to the home one.
        let login = Root { dir: tmp.path().join("login"), account: Some("work".into()), agent: "claude" };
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
    fn a_run_names_the_task_for_any_agent_and_the_rest_keep_their_session_title() {
        let at = |m: i64| ts_norm(Utc::now() - chrono::Duration::minutes(m));
        let session = |first: String, title: Option<&str>| {
            let mut s = Session { agent: "grok", cwd: "/w/main".into(), title: title.map(str::to_string), ..Default::default() };
            s.seen(&first);
            s.by_model.insert("grok-4.7".into(), Tokens { output: 3, ..Default::default() });
            s
        };
        let sessions = HashMap::from([
            ("grok:in".to_string(), session(at(30), None)),
            ("grok:after".to_string(), session(at(5), Some("Fix the footer"))),
        ]);
        let mut t = task("main", "/w/main", None);
        t.is_main_checkout = true;
        let runs = vec![Run { task: "main".into(), agent: "grok".into(), cwd: "/w/main".into(), start: at(40), end: Some(at(20)) }];
        let rows = attribute(sessions, &[], &[t], &runs);
        let named = rows.iter().find(|r| r.task_id.is_some()).unwrap();
        assert_eq!((named.task_name.as_deref(), named.session_title.as_deref()), (Some("main"), None));
        let other = rows.iter().find(|r| r.task_id.is_none()).unwrap();
        assert_eq!(other.session_title.as_deref(), Some("Fix the footer"));
    }

    #[test]
    fn runs_survive_a_restart_and_an_unended_run_stays_open() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("runs.jsonl");
        write(&p, &[
            serde_json::json!({"pty":"a","task":"t1","agent":"pi","cwd":"/w","start":"2026-12-11T10:00:00.000Z"}).to_string(),
            serde_json::json!({"pty":"b","task":"t2","agent":"pi","cwd":"/w","start":"2026-12-11T11:00:00.000Z"}).to_string(),
            serde_json::json!({"pty":"a","end":"2026-12-11T10:30:00.000Z"}).to_string(),
            "not json".into(),
        ]);
        let runs = load_runs(&p);
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].end.as_deref(), Some("2026-12-11T10:30:00.000Z"));
        assert_eq!(runs[1].end, None);
    }

    /// One sample of each reader's format: (agent, file under the agent's
    /// dir, its lines). Devin's file is one JSON document, not lines.
    fn agent_samples(iso: &str, us: i64) -> Vec<(&'static str, &'static str, Vec<Value>)> {
        use serde_json::json;
        vec![
            // copilot: inputTokens includes the cache read.
            ("copilot", "session-state/c1/events.jsonl", vec![json!({"type":"session.usage_record","timestamp":iso,
                "data":{"usage":{"model":"m","inputTokens":100,"outputTokens":5,"cacheReadTokens":60,"cacheWriteTokens":0,"accounting":{"usageId":"u1"}}}})]),
            // grok: per turn, per model.
            ("grok", "sessions/%2Fw%2Fa/g1/updates.jsonl", vec![json!({"timestamp_us":us,"params":{"sessionId":"g1","update":{
                "sessionUpdate":"turn_completed","usage":{"modelUsage":{"grok-4.7":{"inputTokens":50,"outputTokens":4,"cachedReadTokens":10,"cacheCreationTokens":2}}}}}})]),
            // pi: a session line, then calls.
            ("pi", "agent/sessions/--w--/x_p1.jsonl", vec![
                json!({"type":"session","id":"p1","cwd":"/w/a"}),
                json!({"type":"message","id":"1","timestamp":iso,"message":{"role":"assistant","model":"m","usage":{"input":7,"output":3,"cacheRead":20,"cacheWrite":1}}}),
            ]),
            // agy: one step per call, deduped on step_index.
            ("agy", "antigravity-cli/brain/a1/.system_generated/logs/transcript_full.jsonl", vec![
                json!({"step_index":3,"created_at":iso,"model":"g","input_tokens":11,"cache_read_tokens":9,"output_tokens":2}); 2]),
            // muse: model_completed; input includes the cache read.
            ("muse", "muse/sessions/2026/12/11/m1/session.jsonl", vec![
                json!({"payload_type":"runtime.session.route_facts","payload":{"record":{"cwd":"/w/a"}}}),
                json!({"stream":{"id":"m1"},"recorded_at":us,"payload":{"event":{"kind":"model_completed","model":"mm",
                    "usage":{"input_tokens":30,"output_tokens":6,"cache_read_tokens":20,"cache_write_tokens":0}}}}),
            ]),
            // devin: metrics on agent steps; prompt_tokens includes cached_tokens.
            ("devin", "devin/cli/transcripts/marked-papaya.json", vec![json!({"session_id":"marked-papaya",
                "steps":[{"timestamp":iso,"model_name":"swe","metrics":{"prompt_tokens":40,"completion_tokens":8,"cached_tokens":15}},{"timestamp":iso,"source":"user"}]})]),
            ("claude", "projects/-w-a/s1.jsonl", vec![json!({"type":"assistant","sessionId":"s1","timestamp":iso,"cwd":"/w/a",
                "message":{"id":"m1","model":"opus","usage":{"input_tokens":10,"output_tokens":3,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000}}})]),
            ("codex", "sessions/2026/12/10/rollout-x-c1.jsonl", vec![
                json!({"timestamp":iso,"type":"session_meta","payload":{"id":"c1","cwd":"/w/a"}}),
                json!({"timestamp":iso,"type":"turn_context","payload":{"model":"gpt-6"}}),
                json!({"timestamp":iso,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":50,"cached_input_tokens":20,"output_tokens":5}}}}),
            ]),
        ]
    }

    fn write_samples(d: &Path, samples: &[(&'static str, &'static str, Vec<Value>)]) -> Vec<Root> {
        for (agent, file, lines) in samples {
            write(&d.join(agent).join(file), &lines.iter().map(Value::to_string).collect::<Vec<_>>());
        }
        let ws = d.join("copilot/session-state/c1/workspace.yaml");
        if ws.parent().unwrap().exists() { std::fs::write(ws, "cwd: /w/a\nname: copilot job\n").unwrap(); }
        samples.iter().map(|(a, ..)| Root { dir: d.join(a), account: None, agent: a }).collect()
    }

    #[test]
    fn each_agent_reader_counts_its_own_format() {
        let tmp = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let iso = ts_norm(now - chrono::Duration::minutes(1));
        let us = (now - chrono::Duration::minutes(1)).timestamp_micros();
        let roots = write_samples(tmp.path(), &agent_samples(&iso, us));
        let rows = report_from(&roots, now - chrono::Duration::hours(1), &[], &[]);
        let got = |agent: &str| rows.iter().find(|r| r.agent == agent).map(|r| (r.tokens, r.session_title.clone()));
        let tk = |input, output, cache_write, cache_read| Tokens { input, output, cache_write, cache_read };
        assert_eq!(got("copilot"), Some((tk(40, 5, 0, 60), Some("copilot job".into()))));
        assert_eq!(got("grok"), Some((tk(40, 4, 2, 10), None)));
        assert_eq!(got("pi"), Some((tk(7, 3, 1, 20), None)));
        assert_eq!(got("agy"), Some((tk(11, 2, 0, 9), None)));
        assert_eq!(got("muse"), Some((tk(10, 6, 0, 20), None)));
        assert_eq!(got("devin"), Some((tk(25, 8, 0, 15), None)));
    }

    /// Every value of a kind swapped for another, at any depth: what a
    /// format change looks like to a reader.
    fn drift(v: &Value, f: &dyn Fn(&Value) -> Option<Value>) -> Value {
        if let Some(n) = f(v) { return n; }
        match v {
            Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), drift(x, f))).collect()),
            Value::Array(a) => Value::Array(a.iter().map(|x| drift(x, f)).collect()),
            _ => v.clone(),
        }
    }

    #[test]
    fn a_changed_log_format_never_panics_a_reader() {
        let now = Utc::now();
        let iso = ts_norm(now - chrono::Duration::minutes(1));
        let us = (now - chrono::Duration::minutes(1)).timestamp_micros();
        type Drift = Box<dyn Fn(&Value) -> Option<Value>>;
        let drifts: [(&str, Drift); 6] = [
            ("numbers as strings", Box::new(|v| v.is_number().then(|| Value::from(v.to_string())))),
            ("huge numbers", Box::new(|v| v.is_number().then(|| Value::from(u64::MAX)))),
            ("negative numbers", Box::new(|v| v.is_number().then(|| Value::from(-5)))),
            ("strings as numbers", Box::new(|v| v.is_string().then(|| Value::from(7)))),
            ("objects as arrays", Box::new(|v| v.as_object().filter(|m| !m.contains_key("type")).map(|m| Value::Array(m.values().cloned().collect())))),
            ("nulls", Box::new(|v| (!v.is_object()).then_some(Value::Null))),
        ];
        for (name, f) in &drifts {
            let tmp = tempfile::tempdir().unwrap();
            let samples: Vec<_> = agent_samples(&iso, us).into_iter()
                .map(|(a, file, lines)| (a, file, lines.iter().map(|l| drift(l, f.as_ref())).collect())).collect();
            for r in write_samples(tmp.path(), &samples) {
                let (dir, _) = data_dir(&r).unwrap();
                let mut sessions = HashMap::new();
                // Not report_from: its catch would hide a reader's panic.
                // Read twice, so the same session adds up its own numbers.
                let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let r = Root { dir, ..r.clone() };
                    for _ in 0..2 { scan_root(&r, &(now - chrono::Duration::hours(1)), &mut sessions); }
                    attribute(sessions, &[], &[], &[]);
                }));
                assert!(ok.is_ok(), "{} reader panicked on {name}", r.agent);
            }
        }
        // Lines cut short, or not objects at all, are skipped.
        let tmp = tempfile::tempdir().unwrap();
        let samples: Vec<_> = agent_samples(&iso, us).into_iter().map(|(a, file, lines)| {
            let cut = lines[0].to_string();
            (a, file, [vec![Value::from(&cut[..cut.len() / 2]), Value::Null, Value::from(42), serde_json::json!([])], lines].concat())
        }).collect();
        let roots = write_samples(tmp.path(), &samples);
        let rows = report_from(&roots, now - chrono::Duration::hours(1), &[], &[]);
        for a in ["copilot", "grok", "pi", "agy", "muse", "claude", "codex"] {
            assert!(rows.iter().any(|r| r.agent == a), "{a} lost its good lines to the bad ones");
        }
    }

    #[test]
    fn codex_spend_is_the_delta_between_totals() {
        let tmp = tempfile::tempdir().unwrap();
        let root = Root { dir: tmp.path().join("codex"), account: None, agent: "codex" };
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
            for r in &rows { eprintln!("  {:?} {:?} {:?} {} {} {}", r.task_name, r.session_title, r.folder, r.agent, r.model, r.tokens.output); }
        }
    }
}
