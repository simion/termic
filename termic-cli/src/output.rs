//! Text renderers for the read verbs. Pure string builders so the
//! output contract is golden-testable. Copy rule: no em dashes in any
//! CLI output.

use serde::Serialize;
use termic_proto::{CaffeinateData, PhoneLink, PhonesData, RestartData, UpdateData, GroupData, PeerInfo, PeerPairData, PeersData, 
    send_mode, AgentsData, ApplyData, ArchiveData, DiffData, DiffStat, NewData, OpenData,
    ProjectInfo, ProjectRemoveData, PromptEntry, QuitData, RenameData, ResultData, SendData,
    StreamEvent, TabCloseData, TabData, TabStatus, TaskStatus, TaskSummary, WaitData, WaitOutcome,
    WaitResult,
};

/// One JSON object, compact, exactly as documented in each verb's help.
pub fn json<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "{}".into())
}

/// One stream-json event line: the wire event minus its transport
/// fields (`id`, `stream`), which are connection plumbing, not output.
pub fn event_line(ev: &StreamEvent) -> String {
    let mut v = serde_json::to_value(ev).unwrap_or_default();
    if let Some(o) = v.as_object_mut() {
        o.remove("id");
        o.remove("stream");
    }
    serde_json::to_string(&v).unwrap_or_else(|_| "{}".into())
}

/// The stream-json terminator: the verb's result object tagged
/// `"event":"result"`, so consumers read one uniform NDJSON stream.
pub fn result_line<T: Serialize>(v: &T) -> String {
    let val = serde_json::to_value(v).unwrap_or_default();
    match val {
        serde_json::Value::Object(o) => {
            let mut out = serde_json::Map::new();
            out.insert("event".into(), serde_json::Value::String("result".into()));
            out.extend(o);
            serde_json::to_string(&serde_json::Value::Object(out)).unwrap_or_else(|_| "{}".into())
        }
        other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".into()),
    }
}

pub fn list_quiet(tasks: &[TaskSummary]) -> String {
    tasks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>().join("\n")
}

pub fn diff_cell(diff: &Option<DiffStat>) -> String {
    match diff {
        None => "-".into(),
        Some(d) => {
            let mut s = format!("{}f +{} -{}", d.files_changed, d.insertions, d.deletions);
            if d.untracked > 0 {
                s.push_str(&format!(" {}u", d.untracked));
            }
            s
        }
    }
}

pub fn state_cell(state: &Option<String>) -> String {
    state.clone().unwrap_or_else(|| "-".into())
}

pub fn list_text(tasks: &[TaskSummary]) -> String {
    if tasks.is_empty() {
        return "no tasks".into();
    }
    // Project then task, matching how tasks are addressed everywhere else
    // (`status project/task`, the `project/name` ambiguity errors). Rows
    // arrive already sorted by (project, name), so this reads top-down.
    let header = ["PROJECT", "TASK", "AGENT", "STATE", "DIFF", "BRANCH"];
    let rows: Vec<[String; 6]> = tasks
        .iter()
        .map(|t| {
            [
                t.project.clone(),
                t.name.clone(),
                t.agent.clone(),
                state_cell(&t.work_state),
                diff_cell(&t.diff),
                t.branch.clone(),
            ]
        })
        .collect();
    // Width by CHARACTER count, not bytes: Rust's `{:width$}` pads strings
    // by chars, so a byte-length width over-pads any multi-byte name and
    // skews the table. (Still not display-width-aware for CJK, but names
    // are normally ASCII slugs.)
    let cells = |s: &str| s.chars().count();
    let mut widths: Vec<usize> = header.iter().map(|h| cells(h)).collect();
    for row in &rows {
        for (i, cell) in row.iter().enumerate() {
            widths[i] = widths[i].max(cells(cell));
        }
    }
    let fmt_row = |cells: &[String]| -> String {
        cells
            .iter()
            .enumerate()
            .map(|(i, c)| {
                if i == cells.len() - 1 {
                    c.clone()
                } else {
                    format!("{:w$}", c, w = widths[i])
                }
            })
            .collect::<Vec<_>>()
            .join("  ")
            .trim_end()
            .to_string()
    };
    let mut out = vec![fmt_row(&header.map(String::from))];
    out.extend(rows.iter().map(|r| fmt_row(r)));
    out.join("\n")
}

/// One `status` tab row: `[n] title (facts)`, where the facts are the
/// kind or agent, the per-tab state when one exists, the queue depth,
/// and default-ness.
fn tab_row(t: &TabStatus) -> String {
    let mut bits: Vec<String> = Vec::new();
    bits.push(if t.kind == "agent" { t.agent.clone() } else { t.kind.clone() });
    // Liveness outranks state: a dead tab's state is by definition
    // stale (a stopped task keeps workState on its tabs), and "done"
    // on a tab with no PTY would invite a send that errors.
    if t.kind == "agent" && !t.live {
        bits.push("not running".into());
    } else if let Some(st) = &t.state {
        bits.push(st.clone());
    }
    if t.queued > 0 {
        bits.push(format!("{} queued", t.queued));
    }
    if t.is_default {
        bits.push("default".into());
    }
    format!("[{}] {} ({})", t.index, t.title, bits.join(", "))
}

pub fn status_text(t: &TaskStatus) -> String {
    let s = &t.summary;
    let mut lines: Vec<String> = Vec::new();
    let mut push = |k: &str, v: String| lines.push(format!("{k:<13}{v}"));
    push("name:", s.name.clone());
    push("project:", s.project.clone());
    push("agent:", s.agent.clone());
    let state = match (s.work_state.as_deref(), s.open_tabs) {
        // No answer from the webview at all (busy, or still booting).
        (None, _) => "unknown (Termic UI did not answer)".into(),
        // Known to the app, but no agent is running for it.
        (Some("inactive"), _) => "inactive (no agent open)".into(),
        (Some(st), Some(n)) if n > 0 => format!("{st} ({n} tabs open)"),
        (Some(st), _) => st.to_string(),
    };
    push("state:", state);
    let branch = if s.base_branch.is_empty() {
        s.branch.clone()
    } else {
        format!("{} (from {})", s.branch, s.base_branch)
    };
    push("branch:", branch);
    push("path:", s.path.clone());
    push("sandbox:", t.sandbox.clone());
    push("sessions:", t.sessions.to_string());
    // The strip, one row per tab, numbered exactly as `--tab <n>` counts
    // them. Absent (not empty) when the webview has not answered: an
    // unknown strip must not render as "no tabs". Ids stay in the --json
    // shape; the index and title here are the human handles.
    if let Some(tabs) = &t.tabs {
        if tabs.is_empty() {
            push("tabs:", "none open".into());
        } else {
            for (i, tab) in tabs.iter().enumerate() {
                push(if i == 0 { "tabs:" } else { "" }, tab_row(tab));
            }
        }
    }
    let dirty = match (&t.dirty_files, &s.diff) {
        (Some(n), Some(d)) => format!(
            "{n} ({} changed, +{} -{}, {} untracked)",
            d.files_changed, d.insertions, d.deletions, d.untracked
        ),
        (Some(n), None) => n.to_string(),
        (None, _) => "unknown (not a git checkout?)".into(),
    };
    push("dirty files:", dirty);
    push("created:", s.created.clone());
    if s.is_main_checkout {
        push("checkout:", "main checkout (shared with other main-checkout tasks)".into());
    }
    lines.join("\n")
}

pub fn open_text(d: &OpenData) -> String {
    match &d.task {
        Some(t) => format!("opened {}/{} in Termic", t.project, t.name),
        None => "raised the Termic window (no task matched here)".into(),
    }
}

/// The block `termic new` prints at the `created` event (text mode).
pub fn new_created_text(t: &TaskSummary) -> String {
    let mut lines = vec![format!("created {}/{}", t.project, t.name)];
    let mut push = |k: &str, v: String| lines.push(format!("  {k:<8}{v}"));
    push("agent:", t.agent.clone());
    if t.is_main_checkout {
        push("mode:", "main checkout (shared with the live repo)".into());
    } else {
        let branch = if t.base_branch.is_empty() {
            t.branch.clone()
        } else {
            format!("{} (from {})", t.branch, t.base_branch)
        };
        push("branch:", branch);
    }
    push("path:", t.path.clone());
    push("id:", t.id.clone());
    // Say it out loud: an agent that does not know its tasks are grouped
    // never names the group, and the user reads "grp-orchestrator" forever.
    if let Some(g) = &t.group {
        push("group:", format!("{} (name it: termic group --name \"...\")", g.name));
    } else if let Some(p) = &t.spawned_by {
        // Spawned into another project: groups stay within one project, so
        // say where the link went rather than let the agent look for a group.
        push("from:", format!("{p} (another project, so no shared group)"));
    }
    lines.join("\n")
}

/// `group`: the group in one block, or a line saying there is none and how
/// one forms.
pub fn group_text(d: &GroupData) -> String {
    let Some(g) = &d.group else {
        return format!(
            "{} is in no task group (tasks it creates with `new` will form one; `group --name` names it now)",
            d.task
        );
    };
    let name = if g.named { format!("\"{}\"", g.name) } else { format!("\"{}\" (follows its lead task's name)", g.name) };
    let mut lines = vec![format!("{}: task group {name}", d.task)];
    if let Some(c) = &g.color {
        lines.push(format!("  colour:  {c}"));
    }
    if !g.members.is_empty() {
        lines.push(format!("  members: {}", g.members.join(", ")));
    }
    lines.join("\n")
}

/// `run`: one line per configured script.
pub fn run_text(d: &termic_proto::RunData) -> String {
    let mut lines: Vec<String> = if d.targets.is_empty() {
        vec![if d.which == "script" {
            format!("{} has no such run command", d.task)
        } else {
            format!("{} has no {} script configured", d.task, d.which)
        }]
    } else {
        d.targets
            .iter()
            .map(|t| {
                let who = match (&t.label, t.member.is_empty()) {
                    (Some(label), _) => format!("{} ({label})", d.task),
                    (None, true) => d.task.clone(),
                    (None, false) => format!("{} ({})", d.task, t.member),
                };
                let which = if d.which == "script" { "run command" } else { d.which.as_str() };
                let state = match t.outcome.as_deref() {
                    Some("already_running") => "already running",
                    Some("not_running") => "was not running",
                    Some(o) => o,
                    None if t.running => "running",
                    None => "not running",
                };
                let tab = t.tab_id.as_deref().map(|id| format!(", tab {id}")).unwrap_or_default();
                let page = t.preview_url.as_deref().map(|u| format!("\n  preview: {u}")).unwrap_or_default();
                format!("{who}: {which} {state}{tab}: {}{page}", t.script)
            })
            .collect()
    };
    // The project's named run commands (--status), what --script takes.
    if !d.scripts.is_empty() {
        lines.push("run commands (--script <label>):".into());
        for s in &d.scripts {
            let state = if s.running { "running" } else { "not running" };
            let tab = s.tab_id.as_deref().map(|id| format!(", tab {id}")).unwrap_or_default();
            let page = s.preview_url.as_deref().map(|u| format!("\n    preview: {u}")).unwrap_or_default();
            lines.push(format!("  {}: {state}{tab}: {}{page}", s.label, s.command));
        }
    }
    lines.join("\n")
}

/// One line saying how a watched run ended.
pub fn outcome_text(r: &WaitResult) -> String {
    match r.outcome {
        WaitOutcome::Done => match r.state.as_deref() {
            Some("inactive") => "the agent is gone (tab closed or task archived)".into(),
            _ => "agent finished".into(),
        },
        WaitOutcome::NeedsInput => "agent stopped and needs input".into(),
        WaitOutcome::Timeout => match &r.detail {
            Some(d) => format!("stopped watching ({d}); the task keeps running"),
            None => "timed out; the task keeps running in Termic".into(),
        },
        WaitOutcome::NotDelivered => match &r.detail {
            Some(d) => format!("the prompt was never delivered ({d})"),
            None => "the prompt was never delivered".into(),
        },
    }
}

/// `new`'s final text line: the outcome under --wait, nothing otherwise
/// (the created event already printed the task block).
pub fn new_final_text(n: &NewData) -> String {
    match &n.wait {
        Some(r) => outcome_text(r),
        None => String::new(),
    }
}

pub fn wait_text(w: &WaitData) -> String {
    outcome_text(&w.result)
}

pub fn rename_text(r: &RenameData) -> String {
    // Worktree tasks: say out loud that the label moved and the git side
    // did not, so an agent never concludes the branch was renamed too.
    // Main-checkout tasks have no task-owned branch or directory to
    // reassure about.
    if r.task.is_main_checkout {
        format!("renamed {}/{} to \"{}\"", r.task.project, r.old_name, r.task.name)
    } else {
        format!(
            "renamed {}/{} to \"{}\" (branch {} and its directory are unchanged)",
            r.task.project, r.old_name, r.task.name, r.task.branch
        )
    }
}

/// One line naming what went, and, for the default tab, what did NOT.
/// Closing a secondary tab forgets it; closing the default tab only ends
/// the agent, because the task reopens that tab. A caller told only
/// "closed" would read those two as the same thing and be wrong about
/// half of them.
pub fn tab_close_text(c: &TabCloseData) -> String {
    // Same label rule as `tab_text`: the title only earns its place when
    // it says something the cli id does not.
    let label = if c.title.is_empty() || c.title.eq_ignore_ascii_case(&c.cli) {
        c.cli.clone()
    } else {
        format!("{} ({})", c.title, c.cli)
    };
    // `tab close` reaches shell and custom-terminal tabs too, so the noun
    // has to follow the kind: reporting "no agent was running" for a
    // shell tab would read as a failure to find one.
    let noun = if c.tab_kind == "agent" || c.tab_kind.is_empty() { "agent" } else { "terminal" };
    let agent = if c.killed_pty {
        format!("{noun} stopped")
    } else {
        format!("no {noun} was running")
    };
    if c.was_default {
        format!(
            "Closed the default {label} tab {} in {} ({agent}). It stays in the task and reopens with it.",
            c.tab_id, c.task_id
        )
    } else {
        format!(
            "Closed {label} tab {} in {} ({agent}).",
            c.tab_id, c.task_id
        )
    }
}

pub fn archive_text(a: &ArchiveData) -> String {
    // killed_agents counts every live PTY of the task (agents, shells,
    // setup tabs alike), so say "terminals", not "agents".
    let killed = match a.killed_agents {
        0 => "no live terminals".into(),
        1 => "1 live terminal killed".into(),
        n => format!("{n} live terminals killed"),
    };
    format!("archived {}/{} ({killed})", a.project, a.name)
}

pub fn project_list_text(projects: &[ProjectInfo]) -> String {
    if projects.is_empty() {
        return "no projects".into();
    }
    let header = ["NAME", "TASKS", "AGENT", "PATH"];
    let rows: Vec<[String; 4]> = projects
        .iter()
        .map(|p| {
            [p.name.clone(), p.tasks.to_string(), p.default_agent.clone(), format!("{}{}", p.root_path, multi_suffix(p))]
        })
        .collect();
    let cells = |s: &str| s.chars().count();
    let mut widths: Vec<usize> = header.iter().map(|h| cells(h)).collect();
    for row in &rows {
        for (i, cell) in row.iter().enumerate() {
            widths[i] = widths[i].max(cells(cell));
        }
    }
    let fmt_row = |cells: &[String]| -> String {
        cells
            .iter()
            .enumerate()
            .map(|(i, c)| {
                if i == cells.len() - 1 { c.clone() } else { format!("{:w$}", c, w = widths[i]) }
            })
            .collect::<Vec<_>>()
            .join("  ")
            .trim_end()
            .to_string()
    };
    let mut out = vec![fmt_row(&header.map(String::from))];
    out.extend(rows.iter().map(|r| fmt_row(r)));
    out.join("\n")
}

/// The delivery-mode line shared by `send` and `tab -p`. An incapable
/// target gets the honesty note inline (its completion cannot be
/// observed).
fn mode_text(mode: &str, capable: bool) -> String {
    let mut line = match mode {
        send_mode::QUEUED => {
            "prompt queued; it sends when the agent's current turn finishes".to_string()
        }
        send_mode::SPAWNED => {
            "agent starting; the prompt injects once it is ready (unconfirmed without --wait)"
                .to_string()
        }
        _ => "prompt delivered".to_string(),
    };
    if !capable {
        line.push_str(
            " (this agent has work-done detection disabled, so completion cannot be observed)",
        );
    }
    line
}

/// `send`'s final text: the wait outcome when watched, the delivery
/// mode otherwise.
pub fn send_text(s: &SendData) -> String {
    if let Some(r) = &s.wait {
        return outcome_text(r);
    }
    mode_text(&s.mode, s.capable)
}

pub fn apply_text(a: &ApplyData) -> String {
    let n = |c: u64, what: &str| match c {
        1 => format!("1 {what}"),
        c => format!("{c} {what}s"),
    };
    format!(
        "applied to the main checkout: {} patched, {} copied",
        n(a.tracked_files, "tracked file"),
        n(a.untracked_files, "untracked file")
    )
}

/// `diff` summary text (without --full; --full prints the raw patch).
pub fn diff_text(d: &DiffData) -> String {
    let mut out = format!(
        "{} files changed, +{} -{} ({} untracked)",
        d.files_changed, d.insertions, d.deletions, d.untracked
    );
    let commits = d.commits.trim();
    if !commits.is_empty() {
        out.push_str("\ncommits:");
        for line in commits.lines() {
            out.push_str("\n  ");
            out.push_str(line);
        }
    }
    out
}

pub fn result_text(r: &ResultData) -> String {
    r.text.clone()
}

pub fn project_add_text(p: &ProjectInfo) -> String {
    format!("added project {} at {}{}", p.name, p.root_path, multi_suffix(p))
}

/// What follows a multi-repo project's path: its member names. Nothing for
/// a single repo, so those lines read as they always did.
fn multi_suffix(p: &ProjectInfo) -> String {
    if p.project_type != "multi" {
        return String::new();
    }
    let names: Vec<&str> = p.members.iter().map(|m| m.name.as_str()).collect();
    if names.is_empty() {
        "  (multi-repo, no members)".into()
    } else {
        format!("  (multi-repo: {})", names.join(", "))
    }
}

/// What a grant means, in the words a person deciding needs.
fn grant_text(g: &str) -> &str {
    match g {
        "drive" => "drive agents",
        "reply" => "reply only",
        other => other,
    }
}

fn peer_row(p: &PeerInfo) -> String {
    let state = if p.revoked_by_peer {
        "no longer paired there".to_string()
    } else if p.online {
        "online".into()
    } else {
        match &p.last_seen {
            Some(t) => format!("last seen {t}"),
            None => "never seen".into(),
        }
    };
    let theirs = p.their_grant.as_deref().map(grant_text).unwrap_or("unknown");
    let mut line = format!(
        "{}  {state}  may here: {}  lets you: {theirs}  id {}",
        p.name,
        grant_text(&p.grant),
        &p.id[..p.id.len().min(8)]
    );
    if p.advertised_name != p.name {
        line.push_str(&format!("  (calls itself {})", p.advertised_name));
    }
    if let Some(a) = &p.address {
        line.push_str(&format!("  {a}"));
    }
    if let Some(n) = &p.note {
        line.push_str(&format!("\n    for: {n}"));
    }
    line
}

/// `peer list`: this machine, then the pairs, then what is in sight.
pub fn peers_text(d: &PeersData) -> String {
    let mut out = format!(
        "This machine: {} (sharing {}{})",
        d.this.name,
        if d.this.sharing { "on" } else { "off" },
        if d.this.addresses.is_empty() { String::new() } else { format!(", {}", d.this.addresses.join(", ")) }
    );
    out.push_str("\n\nPaired:");
    if d.peers.is_empty() {
        out.push_str("\n  none (pair in Settings > Agent access, or `termic peer pair <name or address> <code>`)");
    }
    for p in &d.peers {
        out.push_str("\n  ");
        out.push_str(&peer_row(p));
    }
    if !d.nearby.is_empty() {
        out.push_str("\n\nIn sight, not paired:");
        for n in &d.nearby {
            out.push_str(&format!("\n  {}  {}  Termic {}", n.name, n.address, n.version));
            if n.pairing {
                out.push_str("  (ready to pair: `termic peer pair` it with the code it shows)");
            }
            if !n.compatible {
                out.push_str("  (different version: update both to talk)");
            }
        }
    }
    out
}

pub fn peer_paired_text(p: &PeerPairData) -> String {
    format!(
        "paired with {}. It may {} here; run verbs there with `termic --peer \"{}\" ...`",
        p.peer.name,
        grant_text(&p.peer.grant),
        p.peer.name
    )
}

pub fn project_remove_text(r: &ProjectRemoveData) -> String {
    let tasks = match r.removed_tasks {
        0 => "no tasks".into(),
        1 => "1 task archived".into(),
        n => format!("{n} tasks archived"),
    };
    format!("removed project {} ({tasks})", r.name)
}

/// The confirmation question. Names what actually dies, because that is
/// the whole reason quitting a windowless Termic is a decision at all.
pub fn update_text(u: &UpdateData) -> String {
    let Some(latest) = &u.latest else {
        return format!("Termic {} is the newest on {}.", u.current, u.channel);
    };
    let next = match (&u.note, u.ready) {
        (Some(note), _) => format!("{note}."),
        (None, true) => "It is downloaded: `termic restart` installs it, and so does quitting on macOS and Linux.".into(),
        (None, false) => "`termic update` downloads it.".into(),
    };
    format!("Termic {latest} is out (this is {}). {next}", u.current)
}

pub fn restart_question(r: &RestartData) -> String {
    let what = match &r.update {
        Some(v) => format!("termic: restart Termic into {v}?"),
        None => "termic: restart Termic?".into(),
    };
    let kept = r.live_agents.saturating_sub(r.stopped_agents);
    let mut out = what;
    if kept > 0 {
        out.push_str(&format!(" Keeps running: {}.", plural(kept, "agent", "agents")));
    }
    if r.stopped_agents > 0 {
        out.push_str(&format!(" Stops, then resumes: {}.", plural(r.stopped_agents, "agent", "agents")));
    }
    out
}

pub fn caffeinate_text(c: &CaffeinateData) -> String {
    let mut out = match (c.mode.as_str(), &c.until) {
        ("off", _) => "Caffeinate is off: the computer sleeps as usual.".to_string(),
        ("agents", _) if c.active => format!("Keeping the computer awake while agents work ({} now).", c.working_agents),
        ("agents", _) => "On, waiting: it keeps the computer awake while an agent works.".into(),
        (_, _) if !c.active => "Caffeinate is on, but the computer is not being kept awake.".into(),
        (_, Some(t)) => format!("Keeping the computer awake until {t}."),
        _ => "Keeping the computer awake until you turn it off.".into(),
    };
    if c.mode != "off" {
        out.push_str(if c.display { " The display stays on." } else { " The display may sleep." });
        if c.closed_lid {
            out.push_str(" Works with the lid closed.");
        }
    }
    if let Some(e) = &c.error {
        out.push_str(&format!("\n{e}"));
    }
    out
}

pub fn phones_text(d: &PhonesData) -> String {
    let mut out = format!("Phone access is {}.", if d.enabled { "on" } else { "off (`termic phone on`)" });
    if d.phones.is_empty() {
        out.push_str("\nNo paired phones: `termic phone pair`.");
    }
    for p in &d.phones {
        let os = match p.os.as_str() { "ios" => "  iOS", "android" => "  Android", _ => "" };
        out.push_str(&format!("\n  {}  {}{os}  {}", p.name, if p.connected { "connected" } else { "not connected" }, p.id));
    }
    out
}

pub fn phone_paired_text(d: &PhonesData) -> String {
    let name = d.phones.iter().find(|p| Some(&p.id) == d.paired.as_ref()).map_or("The phone", |p| p.name.as_str());
    format!("{name} is paired. `termic phone unpair` removes it.")
}

/// The QR code and the link. Colours are forced, black on white, so a camera
/// reads it in a dark terminal and a light one. Left out where it would wrap.
pub fn phone_link_text(l: &PhoneLink, tty: bool, cols: Option<usize>) -> String {
    let width = l.qr.lines().map(|q| q.chars().count()).max().unwrap_or(0);
    let mut out = String::new();
    if cols.is_some_and(|c| c < width) {
        out.push_str(&format!("(The QR code needs a terminal {width} columns wide.)\n"));
    } else {
        for line in l.qr.lines() {
            if tty { out.push_str(&format!("\x1b[38;5;16;48;5;231m{line}\x1b[0m\n")) } else { out.push_str(&format!("{line}\n")) }
        }
    }
    out.push_str(&format!(
        "\nScan it with the phone's camera, or open this link on the phone:\n\n{}\n\nWorks once, for 5 minutes. Send it to nobody. Waiting for the phone (Ctrl+C withdraws the link)...",
        l.link
    ));
    out
}

pub fn quit_question(p: &QuitData) -> String {
    if p.live_agents == 0 {
        return "termic: quit Termic?".into();
    }
    // NOTE: quitting also reverts any active spotlight session, which force-
    // checks-out the project's MAIN checkout. That is the one effect reaching
    // outside Termic's own state, so `quit --help` spells it out. It is left
    // out of this one-line question deliberately: spotlight is off by default
    // and naming it here would bury the number that matters.
    let agents = plural(p.live_agents, "agent", "agents");
    let tasks = plural(p.tasks_with_agents, "task", "tasks");
    // Three states, not two. `None` is UNKNOWN (the work-state cache went
    // stale), and saying so beats rendering it the same as "nothing is
    // working" on a question about killing agents.
    let working = match p.working_tasks {
        Some(0) => String::new(),
        Some(n) => format!(" {} still working.", plural(n, "task", "tasks")),
        None => " Work state unknown.".to_string(),
    };
    format!(
        "termic: quit Termic? This kills {agents} across {tasks}.{working}",
    )
}

pub fn quit_text(q: &QuitData) -> String {
    if q.live_agents == 0 {
        return "Termic is quitting.".into();
    }
    // Present tense on purpose: this reply is built and written BEFORE
    // serve_conn fires the teardown, so "killed" would claim something that
    // has not happened yet (guaranteed to follow, but not yet true).
    format!("Termic is quitting; {}.", plural(q.live_agents, "agent", "agents"))
}

fn plural(n: u32, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The registry as a table. `usable` is what a caller acts on, so it gets a
/// column of its own rather than being left implied by the other two: an entry
/// can be enabled but missing from PATH, and that combination is exactly the
/// one that produces a confusing `tab` failure.
pub fn agents_text(a: &AgentsData) -> String {
    if a.agents.is_empty() {
        return "No agents configured.".into();
    }
    // Registry ids are user-editable (`my-custom-terminal` is 18 chars), and
    // this table is documented output, so size the column to the data rather
    // than to a constant that a long id silently breaks. Never narrower than
    // the header.
    let idw = a
        .agents
        .iter()
        .map(|e| e.id.chars().count())
        .max()
        .unwrap_or(0)
        .max("ID".len());
    let mut out = format!("{:<idw$} KIND      ENABLED  INSTALLED  USABLE  ACCOUNTS (* default)\n", "ID");
    for e in &a.agents {
        let installed = match e.installed {
            Some(true) => "yes",
            Some(false) => "no",
            // Blank, not "no": detection may simply not have run.
            None => "-",
        };
        out.push_str(&format!(
            "{:<idw$} {:<9} {:<8} {:<10} {:<7} {}\n",
            e.id,
            e.kind,
            if e.enabled { "yes" } else { "no" },
            installed,
            if e.usable { "yes" } else { "no" },
            e.accounts
                .iter()
                .map(|a| if e.default_account.as_deref() == Some(a) { format!("{a}*") } else { a.clone() })
                .collect::<Vec<_>>()
                .join(", "),
        ));
    }
    out.trim_end().to_string()
}

/// The prompt library as a table (Phase 4). Ids lead because they are
/// the stable selector a script should pin; titles are user-editable
/// conveniences (docs/plans/cli.md).
pub fn prompts_text(prompts: &[PromptEntry]) -> String {
    if prompts.is_empty() {
        return "The prompt library is empty.".into();
    }
    // Custom prompt ids are UUIDs (36 chars) and titles are free text,
    // so both columns size to the data (the agents_text rule), never
    // narrower than their headers.
    let idw = prompts.iter().map(|p| p.id.chars().count()).max().unwrap_or(0).max("ID".len());
    let tw = prompts.iter().map(|p| p.title.chars().count()).max().unwrap_or(0).max("TITLE".len());
    let mut out = format!("{:<idw$} {:<tw$} KIND     ENABLED  MODIFIED  LABELS\n", "ID", "TITLE");
    for p in prompts {
        out.push_str(&format!(
            "{:<idw$} {:<tw$} {:<8} {:<8} {:<9} {}\n",
            p.id,
            p.title,
            if p.builtin { "builtin" } else { "custom" },
            if p.enabled { "yes" } else { "no" },
            // A dash for custom prompts: modified only means something
            // for a builtin (edited away from the shipped text).
            if !p.builtin { "-" } else if p.modified { "yes" } else { "no" },
            // `code-review` among them is what `termic review` picks without -P.
            if p.labels.is_empty() { "-".to_string() } else { p.labels.join(", ") },
        ));
    }
    out.trim_end().to_string()
}

/// One line naming the tab and, crucially, its id: that id is the stable
/// selector, so printing it is what lets a script address the tab it just
/// made instead of racing an index or an agent-authored title.
/// `prop`: the collected view (what the task row shows) and each tab's own
/// properties. `wrote` is a set/clear, which leads with the tab it touched.
pub fn prop_text(p: &termic_proto::PropData, wrote: bool) -> String {
    let mut out = String::new();
    if wrote {
        if let Some(tab) = &p.tab_id {
            out.push_str(&format!("Updated tab {tab} in {}.\n", p.task_id));
        }
    }
    if p.collected.is_empty() {
        out.push_str("No properties.");
        return out;
    }
    out.push_str("Task:\n");
    for c in &p.collected {
        out.push_str(&format!("  {}: {}\n", c.key, c.values.join(", ")));
    }
    for t in &p.tabs {
        let label = if t.title.is_empty() || t.title.eq_ignore_ascii_case(&t.cli) {
            t.cli.clone()
        } else {
            format!("{} ({})", t.title, t.cli)
        };
        out.push_str(&format!("Tab {} {label}:\n", t.tab_id));
        for e in &t.props {
            out.push_str(&format!("  {}: {}\n", e.key, e.value));
        }
    }
    out.trim_end().to_string()
}

/// `tab --tab X --title Y`: what the tab is called now. `reset` is the
/// `--title ""` form, where the title printed is the automatic one.
pub fn tab_rename_text(t: &TabData, reset: bool) -> String {
    if reset {
        format!("Tab {} in {} is back to its automatic title ({}).", t.tab_id, t.task_id, t.title)
    } else {
        format!("Renamed tab {} in {} to \"{}\".", t.tab_id, t.task_id, t.title)
    }
}

pub fn machines_text(d: &termic_proto::MachinesData) -> String {
    if d.machines.is_empty() {
        return "No servers or paired computers.".into();
    }
    let line = |m: &termic_proto::MachineInfo| {
        let state = if m.state == "disconnected" { "off" } else { &m.state };
        let why = m.error.as_deref().filter(|_| m.state == "offline").map(|e| format!(" ({e})")).unwrap_or_default();
        format!("{}  {}  {state}{why}", m.name, m.kind)
    };
    d.machines.iter().map(line).collect::<Vec<_>>().join("\n")
}

/// A plan, numbered as `plan start N` takes it.
pub fn plan_text(t: &termic_proto::PlanData) -> String {
    if t.items.is_empty() {
        return "No plan yet. Write one with: termic plan set \"first step\" \"second step\"".into();
    }
    let done = t.items.iter().filter(|i| i.status == "completed").count();
    let mut out = format!("{done}/{} done", t.items.len());
    for (n, i) in t.items.iter().enumerate() {
        let mark = match i.status.as_str() { "completed" => "[x]", "in_progress" => "[>]", _ => "[ ]" };
        out.push_str(&format!("\n{}. {mark} {}", n + 1, i.text));
    }
    out
}

pub fn account_text(a: &termic_proto::AccountData) -> String {
    if a.accounts.is_empty() {
        return format!("{} has no named accounts. Add them in Settings, Agents.", a.agent);
    }
    let mut out = format!("{} accounts", a.agent);
    for r in &a.accounts {
        let mark = if a.current.as_deref() == Some(r.name.as_str()) { "*" } else { " " };
        let mut notes = Vec::new();
        if r.is_default { notes.push("default"); }
        if !r.signed_in { notes.push("not signed in"); }
        let notes = if notes.is_empty() { String::new() } else { format!(" ({})", notes.join(", ")) };
        out.push_str(&format!("\n{mark} {}{notes}", r.label));
    }
    if a.restarted { out.push_str("\nRestarted the agent on it."); }
    if a.can_auto {
        out.push_str(&format!("\nAutomatic switch: {}", if a.auto_switch { "on" } else { "off" }));
    }
    out
}

pub fn notify_text(n: &termic_proto::NotifyData) -> String {
    let why = |r: &str| match r {
        "open" => "Termic is open on it".to_string(),
        "push" => "can be pushed to".to_string(),
        "off" => "notifications are off in the app".to_string(),
        "denied" => "notifications are off in the phone's settings".to_string(),
        "no_pro" => "no Termic Pro, so no push".to_string(),
        "never" => "set to never in Settings".to_string(),
        _ => "cannot be reached now".to_string(),
    };
    let mut out = vec![match n.desktop.as_str() {
        "shown" => "Desktop: shown.".to_string(),
        "watching" => "Desktop: the user is looking at this task.".to_string(),
        "on" => "Desktop: notifications on.".to_string(),
        "closed" => "Desktop: not shown, the window of this task's profile is closed.".to_string(),
        _ => "Desktop: notifications are off.".to_string(),
    }];
    for p in &n.phones {
        out.push(match p.result.as_deref() {
            Some("sent") => format!("{}: sent.", p.name),
            Some("held") => format!("{}: not sent, the user is at this computer.", p.name),
            Some(_) => format!("{}: not sent ({}).", p.name, why(&p.reach)),
            None => format!("{}: {}.", p.name, why(&p.reach)),
        });
    }
    if n.phones.is_empty() {
        out.push("No paired phones.".into());
    }
    out.push(n.note.clone());
    out.join("\n")
}

pub fn show_text(s: &termic_proto::ShowData) -> String {
    let names: Vec<&str> = s.files.iter().map(|f| f.name.as_str()).collect();
    let mut out = vec![format!("Shown in the task's Shown tab: {}.", names.join(", "))];
    for p in &s.phones {
        out.push(match p.result.as_deref() {
            Some("sent") => format!("{}: told.", p.name),
            Some("held") => format!("{}: in its chat; not notified, the user is at this computer.", p.name),
            _ => format!("{}: in its chat when they open it.", p.name),
        });
    }
    out.join("\n")
}

pub fn mark_text(t: &TabData, state: &str) -> String {
    let label = if t.title.is_empty() { t.cli.clone() } else { t.title.clone() };
    if state == "clear" {
        format!("Cleared the status of tab {label} in {}.", t.task_id)
    } else {
        format!("Marked tab {label} in {} as {state}.", t.task_id)
    }
}

pub fn tab_text(t: &TabData) -> String {
    // `title` is what the tab shows in the GUI, and it is the only useful
    // label when it differs from the cli id: a custom-command task's tab is
    // titled with the TASK NAME, so printing `cli` alone would say "custom".
    let label = if t.title.is_empty() || t.title.eq_ignore_ascii_case(&t.cli) {
        t.cli.clone()
    } else {
        format!("{} ({})", t.title, t.cli)
    };
    let mut out = format!("Opened {label} tab {} in {}.", t.tab_id, t.task_id);
    // `tab -p`: the delivery outcome rides the same reply (send's own
    // vocabulary, so the two verbs never describe one delivery two ways).
    if let Some(p) = &t.prompt {
        out.push('\n');
        out.push_str(&p.wait.as_ref().map_or_else(
            || mode_text(&p.mode, p.capable),
            outcome_text,
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use termic_proto::{AgentEntry, PromptOutcome};

    fn d(tasks: u32, agents: u32, working: Option<u32>) -> QuitData {
        QuitData { running: true, tasks_with_agents: tasks, live_agents: agents, working_tasks: working, quitting: false }
    }

    // The question is the whole safety surface of `quit`: it is the only
    // thing standing between a teardown script and every running agent.
    #[test]
    fn question_names_what_dies() {
        let q = quit_question(&d(2, 3, Some(1)));
        assert!(q.contains("3 agents"), "{q}");
        assert!(q.contains("2 tasks"), "{q}");
        assert!(q.contains("1 task still working"), "{q}");
    }

    #[test]
    fn question_singularises() {
        let q = quit_question(&d(1, 1, Some(0)));
        assert!(q.contains("1 agent across 1 task"), "{q}");
        assert!(!q.contains("still working"), "nothing working, so do not mention it: {q}");
    }

    // The count is per TASK (the work-state cache aggregates that way), so
    // the wording must not imply agents. Two busy tabs in one task is "1 task
    // still working", not "2 agents".
    #[test]
    fn question_says_tasks_not_agents_for_the_working_count() {
        let q = quit_question(&d(2, 5, Some(2)));
        assert!(q.contains("5 agents"), "{q}");
        assert!(q.contains("2 tasks still working"), "{q}");
    }

    // `installed` must render "-" for unknown, never "no": the two mean
    // different things and a user reading "no" would go install something
    // that is already there.
    #[test]
    fn agents_table_distinguishes_unknown_from_missing() {
        let d = AgentsData {
            agents: vec![
                AgentEntry { id: "claude".into(), kind: "agent".into(), enabled: true, installed: Some(true), usable: true, accounts: vec![], default_account: None, account_labels: Default::default() },
                AgentEntry { id: "codex".into(), kind: "agent".into(), enabled: true, installed: Some(false), usable: false, accounts: vec![], default_account: None, account_labels: Default::default() },
                AgentEntry { id: "gemini".into(), kind: "agent".into(), enabled: true, installed: None, usable: true, accounts: vec![], default_account: None, account_labels: Default::default() },
            ],
        };
        let out = agents_text(&d);
        assert!(out.contains("claude"), "{out}");
        // unknown renders as a dash, not "no"
        let gemini = out.lines().find(|l| l.starts_with("gemini")).unwrap();
        assert!(gemini.contains(" -  "), "unknown must be a dash: {gemini}");
        let codex = out.lines().find(|l| l.starts_with("codex")).unwrap();
        assert!(codex.contains("no"), "{codex}");
    }

    #[test]
    fn agents_table_lists_accounts_and_marks_the_default() {
        let d = AgentsData {
            agents: vec![AgentEntry {
                id: "claude".into(), kind: "agent".into(), enabled: true, installed: Some(true), usable: true,
                accounts: vec!["Work".into(), "Client A".into()], default_account: Some("Work".into()),
                account_labels: Default::default(),
            }],
        };
        let out = agents_text(&d);
        assert!(out.contains("Work*, Client A"), "{out}");
    }

    #[test]
    fn agents_table_is_not_empty_looking_when_there_are_none() {
        assert_eq!(agents_text(&AgentsData { agents: vec![] }), "No agents configured.");
    }

    // Registry ids are user-editable, so the id column cannot be a constant.
    // Every row's KIND must still start at the same column as the header's.
    #[test]
    fn agents_table_stays_aligned_when_an_id_is_longer_than_the_header() {
        let d = AgentsData {
            agents: vec![
                AgentEntry { id: "my-very-long-custom-terminal".into(), kind: "terminal".into(), enabled: true, installed: None, usable: true, accounts: vec![], default_account: None, account_labels: Default::default() },
                AgentEntry { id: "cc".into(), kind: "agent".into(), enabled: true, installed: Some(true), usable: true, accounts: vec![], default_account: None, account_labels: Default::default() },
            ],
        };
        let out = agents_text(&d);
        /// Column where the second field starts: first non-space after the id.
        fn kind_col(line: &str) -> usize {
            let id_end = line.find(' ').expect("row has an id");
            line.len() - line[id_end..].trim_start().len()
        }
        let mut lines = out.lines();
        let header = lines.next().unwrap();
        let want = header.find("KIND").expect("header has KIND");
        assert_eq!(kind_col(header), want);
        for l in lines {
            assert_eq!(kind_col(l), want, "misaligned row: {l:?}");
        }
        // And the long id is not truncated.
        assert!(out.contains("my-very-long-custom-terminal"), "{out}");
    }

    // The id is the whole point of the line: it is what a script records.
    #[test]
    fn tab_text_prints_the_id() {
        let t = TabData {
            agent_args: Vec::new(),
            task_id: "ws1".into(), tab_id: "abc-123".into(),
            cli: "claude".into(), title: "claude".into(),
            prompt: None,
        };
        let out = tab_text(&t);
        assert!(out.contains("abc-123"), "{out}");
        assert!(out.contains("claude"), "{out}");
    }

    #[test]
    fn new_verbs_carry_no_em_dashes() {
        let a = agents_text(&AgentsData {
            agents: vec![AgentEntry { id: "claude".into(), kind: "agent".into(), enabled: true, installed: None, usable: true, accounts: vec![], default_account: None, account_labels: Default::default() }],
        });
        let t = tab_text(&TabData {
            agent_args: Vec::new(),
            task_id: "ws1".into(), tab_id: "x".into(), cli: "shell".into(), title: "Terminal".into(),
            prompt: None,
        });
        for s in [a, t] {
            assert!(!s.contains('\u{2014}'), "em dash in CLI output: {s}");
        }
    }

    // A stale work-state cache is UNKNOWN, not idle. Rendering it as silence
    // would make "nothing is working" and "I cannot tell" identical on a
    // prompt about killing agents, which understates what is about to die.
    #[test]
    fn question_says_unknown_rather_than_dropping_the_note() {
        let q = quit_question(&d(2, 3, None));
        assert!(q.contains("3 agents"), "{q}");
        assert!(q.contains("Work state unknown"), "{q}");
        assert!(!q.contains("still working"), "{q}");
    }

    // Nothing running: do not invent a scary question.
    #[test]
    fn question_is_plain_when_nothing_is_running() {
        assert_eq!(quit_question(&d(0, 0, Some(0))), "termic: quit Termic?");
    }

    #[test]
    fn text_reports_the_kill_count() {
        let mut q = d(1, 2, Some(0));
        q.quitting = true;
        assert!(quit_text(&q).contains("2 agents"), "{}", quit_text(&q));
        assert_eq!(quit_text(&d(0, 0, Some(0))), "Termic is quitting.");
    }

    // Copy rule: no em dashes anywhere in CLI output.
    #[test]
    fn no_em_dashes() {
        for s in [quit_question(&d(2, 3, Some(1))), quit_text(&d(1, 2, Some(0)))] {
            assert!(!s.contains('\u{2014}'), "em dash in CLI output: {s}");
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn tab_status(
        index: u32,
        kind: &str,
        agent: &str,
        title: &str,
        state: Option<&str>,
        is_default: bool,
        live: bool,
        queued: u32,
    ) -> TabStatus {
        TabStatus {
            props: Default::default(),
            agent_args: Vec::new(),
            id: format!("tab-{index}"),
            index,
            kind: kind.into(),
            agent: agent.into(),
            title: title.into(),
            state: state.map(str::to_string),
            is_default,
            live,
            queued,
        }
    }

    fn summary() -> TaskSummary {
        TaskSummary {
            props: Default::default(),
            id: "id-1".into(),
            name: "fix-auth".into(),
            project: "web".into(),
            agent: "claude".into(),
            agent_args: Vec::new(),
            branch: "fix-auth".into(),
            base_branch: "main".into(),
            path: "/w/fix-auth".into(),
            is_main_checkout: false,
            created: "2026-01-01T00:00:00Z".into(),
            work_state: Some("working".into()),
            open_tabs: Some(2),
            diff: Some(DiffStat { files_changed: 3, insertions: 10, deletions: 2, untracked: 1 }),
            group: None,
            spawned_by: None,
            spawned_by_tab: None,
            org: None,
            session: None,
            yolo: false,
        }
    }

    #[test]
    fn list_text_golden() {
        let out = list_text(&[summary(), TaskSummary {
            name: "longer-task-name".into(),
            project: "api".into(),
            agent: "codex".into(),
            branch: "b2".into(),
            ..Default::default()
        }]);
        let expected = "\
PROJECT  TASK              AGENT   STATE    DIFF          BRANCH
web      fix-auth          claude  working  3f +10 -2 1u  fix-auth
api      longer-task-name  codex   -        -             b2";
        assert_eq!(out, expected);
    }

    fn shop() -> ProjectInfo {
        let member = |name: &str, root: &str, non_git: bool, base: &str| termic_proto::ProjectMemberInfo {
            name: name.into(),
            root_path: root.into(),
            non_git,
            base_branch: base.into(),
        };
        ProjectInfo {
            id: "p2".into(),
            name: "shop".into(),
            root_path: "/src/shop".into(),
            tasks: 1,
            default_agent: "claude".into(),
            project_type: "multi".into(),
            members: vec![member("api", "/src/api", false, "origin/main"), member("handbook", "/src/docs", true, "")],
            profile: None,
            server: None,
            non_git: false,
        }
    }

    #[test]
    fn project_list_golden_marks_a_multi_repo_project_and_leaves_single_rows_alone() {
        let web = ProjectInfo {
            id: "p1".into(),
            name: "web".into(),
            root_path: "/repo/web".into(),
            tasks: 3,
            default_agent: "claude".into(),
            project_type: "single".into(),
            members: Vec::new(),
            profile: None,
            server: None,
            non_git: false,
        };
        let mut empty = shop();
        empty.name = "bare".into();
        empty.members.clear();
        let expected = "\
NAME  TASKS  AGENT   PATH
web   3      claude  /repo/web
shop  1      claude  /src/shop  (multi-repo: api, handbook)
bare  1      claude  /src/shop  (multi-repo, no members)";
        assert_eq!(project_list_text(&[web, shop(), empty]), expected);
        assert_eq!(project_add_text(&shop()), "added project shop at /src/shop  (multi-repo: api, handbook)");
    }

    #[test]
    fn list_text_empty() {
        assert_eq!(list_text(&[]), "no tasks");
    }

    #[test]
    fn list_text_width_is_char_not_byte_based() {
        // "café" (4 chars / 5 bytes) is the widest TASK, tying the header
        // "TASK" (4). Char-based width => the TASK column is 4 wide, so the
        // name is followed by exactly the 2-space column separator; a
        // byte-based width (the old bug) would size it to 5 and add a space.
        let t = TaskSummary {
            name: "café".into(),
            project: "web".into(),
            agent: "a".into(),
            branch: "b".into(),
            ..Default::default()
        };
        let out = list_text(&[t]);
        let row = out.lines().nth(1).unwrap();
        assert!(row.contains("café  a"), "misaligned row: {row:?}");
    }

    #[test]
    fn status_text_golden() {
        let t = TaskStatus {
            summary: summary(),
            sandbox: "enforce".into(),
            sessions: 2,
            dirty_files: Some(4),
            tabs: None,
        };
        let expected = "\
name:        fix-auth
project:     web
agent:       claude
state:       working (2 tabs open)
branch:      fix-auth (from main)
path:        /w/fix-auth
sandbox:     enforce
sessions:    2
dirty files: 4 (3 changed, +10 -2, 1 untracked)
created:     2026-01-01T00:00:00Z";
        assert_eq!(status_text(&t), expected);
    }

    // The strip block: numbered exactly as `--tab <n>` resolves, one
    // row per tab, kind or agent first, then state, queue, defaultness.
    #[test]
    fn status_text_tabs_golden() {
        let t = TaskStatus {
            summary: summary(),
            sandbox: "enforce".into(),
            sessions: 2,
            dirty_files: Some(4),
            tabs: Some(vec![
                tab_status(1, "agent", "claude", "claude", Some("working"), true, true, 0),
                tab_status(2, "agent", "codex", "fixing tests", Some("done"), false, true, 1),
                tab_status(3, "shell", "shell", "Terminal", None, false, true, 0),
                // Dead tab still carrying a stale workState (a stopped
                // task keeps it): liveness must outrank it, or the row
                // reads "done" and invites a send that errors.
                tab_status(4, "agent", "claude", "claude", Some("done"), false, false, 0),
            ]),
        };
        let out = status_text(&t);
        let expected = "\
tabs:        [1] claude (claude, working, default)
             [2] fixing tests (codex, done, 1 queued)
             [3] Terminal (shell)
             [4] claude (claude, not running)";
        assert!(out.contains(expected), "{out}");
    }

    #[test]
    fn status_text_unknown_strip_prints_nothing_but_empty_says_none() {
        // None = the webview is silent: the block must be ABSENT
        // (unknown is not an empty strip). Some([]) = a real answer.
        let mut t = TaskStatus {
            summary: summary(),
            sandbox: "off".into(),
            sessions: 0,
            dirty_files: None,
            tabs: None,
        };
        assert!(!status_text(&t).contains("tabs:"), "{}", status_text(&t));
        t.tabs = Some(vec![]);
        assert!(status_text(&t).contains("tabs:        none open"), "{}", status_text(&t));
    }

    // tab -p: the outcome line rides the tab reply, in send's own
    // vocabulary, so the two verbs never describe one delivery two ways.
    #[test]
    fn tab_text_prompt_outcomes() {
        let base = TabData {
            agent_args: Vec::new(),
            task_id: "ws1".into(),
            tab_id: "abc".into(),
            cli: "claude".into(),
            title: "claude".into(),
            prompt: None,
        };
        let spawned = TabData {
            prompt: Some(PromptOutcome {
                mode: send_mode::SPAWNED.into(),
                capable: true,
                wait: None,
            }),
            ..base.clone()
        };
        let out = tab_text(&spawned);
        assert!(out.contains("abc"), "{out}");
        assert!(out.contains("agent starting"), "{out}");
        let waited = TabData {
            prompt: Some(PromptOutcome {
                mode: send_mode::SPAWNED.into(),
                capable: true,
                wait: Some(WaitResult {
                    outcome: WaitOutcome::Done,
                    state: Some("done".into()),
                    detail: None,
                }),
            }),
            ..base
        };
        let out = tab_text(&waited);
        assert!(out.contains("agent finished"), "{out}");
        assert!(!out.contains("agent starting"), "wait outcome must replace the mode line: {out}");
    }

    #[test]
    fn status_text_inactive_reads_as_no_agent_not_unknown() {
        let mut s = summary();
        s.work_state = Some("inactive".into());
        s.open_tabs = Some(0);
        let t = TaskStatus { summary: s, sandbox: "off".into(), sessions: 1, dirty_files: Some(4), tabs: None };
        let out = status_text(&t);
        assert!(out.contains("state:       inactive (no agent open)"), "{out}");
        assert!(!out.contains("did not answer"));
        assert!(!out.contains("0 tabs open"));
    }

    #[test]
    fn status_text_degrades_when_webview_and_git_are_silent() {
        let mut s = summary();
        s.work_state = None;
        s.open_tabs = None;
        s.diff = None;
        let t = TaskStatus { summary: s, sandbox: "off".into(), sessions: 0, dirty_files: None, tabs: None };
        let out = status_text(&t);
        assert!(out.contains("state:       unknown (Termic UI did not answer)"));
        assert!(out.contains("dirty files: unknown (not a git checkout?)"));
    }

    #[test]
    fn open_text_variants() {
        assert_eq!(
            open_text(&OpenData { task: Some(summary()), raised: true }),
            "opened web/fix-auth in Termic"
        );
        assert_eq!(
            open_text(&OpenData { task: None, raised: true }),
            "raised the Termic window (no task matched here)"
        );
    }

    #[test]
    fn new_created_text_golden() {
        let out = new_created_text(&summary());
        let expected = "\
created web/fix-auth
  agent:  claude
  branch: fix-auth (from main)
  path:   /w/fix-auth
  id:     id-1";
        assert_eq!(out, expected);
        // Main-checkout tasks show the shared-checkout mode, not a branch.
        let mut s = summary();
        s.is_main_checkout = true;
        let out = new_created_text(&s);
        assert!(out.contains("main checkout"), "{out}");
        assert!(!out.contains("branch:"), "{out}");
    }

    #[test]
    fn new_created_text_names_a_cross_project_parent_instead_of_a_group() {
        let mut s = summary();
        s.spawned_by = Some("api/orchestrate".into());
        let out = new_created_text(&s);
        assert!(out.contains("from:   api/orchestrate (another project"), "{out}");
        // With a group, the group line is the one worth reading.
        s.group = Some(termic_proto::TaskGroupInfo { id: "o".into(), name: "auth".into(), named: true, color: None, members: vec![] });
        let out = new_created_text(&s);
        assert!(out.contains("group:") && !out.contains("from:"), "{out}");
    }

    #[test]
    fn outcome_text_variants() {
        let r = |outcome, state: Option<&str>, detail: Option<&str>| WaitResult {
            outcome,
            state: state.map(str::to_string),
            detail: detail.map(str::to_string),
        };
        assert_eq!(outcome_text(&r(WaitOutcome::Done, Some("done"), None)), "agent finished");
        assert!(outcome_text(&r(WaitOutcome::Done, Some("inactive"), None)).contains("gone"));
        assert_eq!(
            outcome_text(&r(WaitOutcome::NeedsInput, Some("waiting"), None)),
            "agent stopped and needs input"
        );
        assert!(outcome_text(&r(WaitOutcome::Timeout, None, None)).contains("keeps running"));
        assert!(
            outcome_text(&r(WaitOutcome::NotDelivered, None, Some("webview reloaded")))
                .contains("webview reloaded")
        );
    }

    #[test]
    fn tab_close_text_separates_forgotten_from_durable() {
        let c = |title: &str, was_default: bool, killed_pty: bool| TabCloseData {
            task_id: "w1".into(),
            tab_id: "tab-2".into(),
            cli: "claude".into(),
            title: title.into(),
            tab_kind: "agent".into(),
            was_default,
            killed_pty,
        };
        // A secondary tab: gone for good, so nothing is promised about it
        // coming back.
        assert_eq!(
            tab_close_text(&c("reviewing the diff", false, true)),
            "Closed reviewing the diff (claude) tab tab-2 in w1 (agent stopped).",
        );
        // An agent that had already exited is not reported as stopped.
        assert_eq!(
            tab_close_text(&c("reviewing the diff", false, false)),
            "Closed reviewing the diff (claude) tab tab-2 in w1 (no agent was running).",
        );
        // The default tab is DURABLE: saying only "closed" would let a
        // caller conclude it is gone, and it is not.
        let dflt = tab_close_text(&c("claude", true, true));
        assert_eq!(
            dflt,
            "Closed the default claude tab tab-2 in w1 (agent stopped). It stays in the task and reopens with it.",
        );
        // Title == cli adds nothing, so it is not repeated (the tab_text rule).
        assert!(!dflt.contains("claude (claude)"), "{dflt}");
        // A title that only differs from the cli id by case adds nothing,
        // so the cli id is what renders (the tab_text rule).
        assert_eq!(
            tab_close_text(&c("Claude", false, true)),
            "Closed claude tab tab-2 in w1 (agent stopped).",
        );
        // A shell tab has no agent, so "no agent was running" would read
        // as a failure to find one rather than as what happened.
        let shell = TabCloseData {
            task_id: "w1".into(),
            tab_id: "tab-sh".into(),
            cli: "shell".into(),
            title: "Terminal".into(),
            tab_kind: "shell".into(),
            was_default: false,
            killed_pty: true,
        };
        assert_eq!(
            tab_close_text(&shell),
            "Closed Terminal (shell) tab tab-sh in w1 (terminal stopped).",
        );
    }

    #[test]
    fn archive_and_project_text() {
        let a = ArchiveData {
            task_id: "w1".into(),
            name: "fix-auth".into(),
            project: "web".into(),
            killed_agents: 2,
        };
        assert_eq!(archive_text(&a), "archived web/fix-auth (2 live terminals killed)");
        let p = ProjectInfo {
            id: "p1".into(),
            name: "web".into(),
            root_path: "/repo/web".into(),
            tasks: 3,
            default_agent: "claude".into(),
            project_type: "single".into(),
            members: Vec::new(),
            profile: None,
            server: None,
            non_git: false,
        };
        assert_eq!(project_add_text(&p), "added project web at /repo/web");
        let out = project_list_text(&[p]);
        assert!(out.starts_with("NAME"), "{out}");
        assert!(out.contains("web   3      claude  /repo/web"), "{out:?}");
        assert_eq!(project_list_text(&[]), "no projects");
        let r = ProjectRemoveData { name: "web".into(), removed_tasks: 1 };
        assert_eq!(project_remove_text(&r), "removed project web (1 task archived)");
    }

    #[test]
    fn send_text_variants() {
        let s = |mode: &str, capable: bool, wait: Option<WaitResult>| SendData {
            task_id: "w1".into(),
            mode: mode.into(),
            capable,
            wait,
        };
        assert_eq!(send_text(&s(send_mode::DELIVERED, true, None)), "prompt delivered");
        assert!(send_text(&s(send_mode::QUEUED, true, None)).contains("queued"));
        assert!(send_text(&s(send_mode::SPAWNED, true, None)).contains("unconfirmed"));
        assert!(
            send_text(&s(send_mode::DELIVERED, false, None)).contains("cannot be observed"),
            "incapable targets carry the honesty note"
        );
        let done = WaitResult { outcome: WaitOutcome::Done, state: Some("done".into()), detail: None };
        assert_eq!(send_text(&s(send_mode::DELIVERED, true, Some(done))), "agent finished");
    }

    #[test]
    fn apply_and_diff_and_result_text() {
        let a = ApplyData { task_id: "w1".into(), tracked_files: 3, untracked_files: 1 };
        assert_eq!(
            apply_text(&a),
            "applied to the main checkout: 3 tracked files patched, 1 untracked file copied"
        );
        let d = DiffData {
            task_id: "w1".into(),
            files_changed: 2,
            insertions: 10,
            deletions: 3,
            untracked: 1,
            commits: "abc123 fix\ndef456 more\n".into(),
            diff: None,
        };
        let expected = "\
2 files changed, +10 -3 (1 untracked)
commits:
  abc123 fix
  def456 more";
        assert_eq!(diff_text(&d), expected);
        // No commits: the summary line only.
        let d2 = DiffData { commits: "".into(), ..d };
        assert_eq!(diff_text(&d2), "2 files changed, +10 -3 (1 untracked)");
        let r = ResultData {
            task_id: "w1".into(),
            agent: "claude".into(),
            transcript: "/t.jsonl".into(),
            text: "All done.".into(),
        };
        assert_eq!(result_text(&r), "All done.");
        for s in [send_text(&SendData { task_id: "w".into(), mode: "queued".into(), capable: false, wait: None }), apply_text(&a), diff_text(&d2)] {
            assert!(!s.contains('\u{2014}'), "em dash in output: {s}");
        }
    }

    #[test]
    fn event_line_strips_transport_fields() {
        let ev = StreamEvent::setup_output("req-9", "npm install\n".into());
        let v: serde_json::Value = serde_json::from_str(&event_line(&ev)).unwrap();
        assert_eq!(v["event"], "setup_output");
        assert_eq!(v["data"], "npm install\n");
        assert!(v.get("id").is_none());
        assert!(v.get("stream").is_none());
    }

    #[test]
    fn result_line_is_tagged() {
        let w = WaitData {
            task_id: "w1".into(),
            result: WaitResult {
                outcome: WaitOutcome::Done,
                state: Some("done".into()),
                detail: None,
            },
        };
        let v: serde_json::Value = serde_json::from_str(&result_line(&w)).unwrap();
        assert_eq!(v["event"], "result");
        assert_eq!(v["task_id"], "w1");
        assert_eq!(v["outcome"], "done");
    }

    #[test]
    fn output_carries_no_em_dashes() {
        let t = TaskStatus {
            summary: summary(),
            sandbox: "enforce".into(),
            sessions: 2,
            dirty_files: Some(4),
            // Sweeps the tab rows too (every branch of tab_row).
            tabs: Some(vec![
                tab_status(1, "agent", "claude", "claude", Some("working"), true, true, 2),
                tab_status(2, "shell", "shell", "Terminal", None, false, true, 0),
                tab_status(3, "agent", "codex", "codex", None, false, false, 0),
            ]),
        };
        let wait = WaitResult { outcome: WaitOutcome::Timeout, state: None, detail: None };
        for s in [
            list_text(&[summary()]),
            status_text(&t),
            open_text(&OpenData { task: None, raised: true }),
            new_created_text(&summary()),
            outcome_text(&wait),
            archive_text(&ArchiveData {
                task_id: "w".into(),
                name: "n".into(),
                project: "p".into(),
                killed_agents: 0,
            }),
            project_list_text(&[ProjectInfo::default(), shop()]),
            project_remove_text(&ProjectRemoveData { name: "n".into(), removed_tasks: 0 }),
        ] {
            assert!(!s.contains('\u{2014}'), "em dash in output: {s}");
        }
    }
}

/// `scratchpad list` text: one row per pad, id first so it can be copied.
pub fn pad_list_text(pads: &[termic_proto::PadInfo]) -> String {
    if pads.is_empty() {
        return "no scratchpads".to_string();
    }
    pads.iter()
        .map(|p| {
            let title = if p.title.is_empty() { "Untitled" } else { p.title.as_str() };
            format!("{}  {}{}", p.id, title, if p.open { "" } else { "  (not open)" })
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// What `scratchpad clear` prints. Zero is said as zero: "removed 0" reads
/// like something happened.
pub fn pad_cleared_text(n: usize) -> String {
    match n {
        0 => "no scratchpads to remove".to_string(),
        1 => "removed 1 scratchpad".to_string(),
        n => format!("removed {n} scratchpads"),
    }
}

pub fn cadence_text(c: &termic_proto::ScheduleCadence) -> String {
    match c.kind.as_str() {
        "daily" => format!("daily at {}", c.time),
        "weekdays" => format!("weekdays at {}", c.time),
        "once" => format!("once on {} at {}", c.date.as_deref().unwrap_or("?"), c.time),
        "weekly" => {
            let day = match c.weekday.unwrap_or(1) {
                0 => "Sun", 1 => "Mon", 2 => "Tue", 3 => "Wed", 4 => "Thu", 5 => "Fri", 6 => "Sat",
                _ => "day",
            };
            format!("weekly on {day} at {}", c.time)
        }
        _ => format!("{} at {}", c.kind, c.time),
    }
}

pub fn schedule_list_text(schedules: &[termic_proto::ScheduleSummary]) -> String {
    if schedules.is_empty() {
        return "no schedules".to_string();
    }
    schedules
        .iter()
        .map(|s| {
            let status = if s.enabled { "enabled" } else { "paused" };
            let outcome = s.last_outcome.as_deref().unwrap_or("-");
            format!("{:<16}  {:<16}  {:<24}  {:<8}  last: {}", s.task_name, s.project_name, cadence_text(&s.cadence), status, outcome)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn schedule_show_text(
    s: &termic_proto::ScheduleSummary,
    history: &[termic_proto::ScheduleRunInfo],
) -> String {
    let status = if s.enabled { "enabled" } else { "paused" };
    let mut out = Vec::new();
    out.push(format!("name: {}", s.name));
    out.push(format!("task: {} ({})", s.task_name, s.task_id));
    out.push(format!("project: {} ({})", s.project_name, s.project_id));
    out.push(format!("slug: {}", s.slug));
    out.push(format!("status: {}", status));
    out.push(format!("cadence: {}", cadence_text(&s.cadence)));
    if let Some(p) = &s.prompt {
        out.push(format!("prompt: {}", p));
    }
    if let Some(p_id) = &s.prompt_id {
        out.push(format!("prompt_id: {}", p_id));
    }
    out.push(format!("keep_runs: {}", s.keep_runs));
    match s.report_days {
        Some(d) => out.push(format!("report_retention: {} days", d)),
        None => out.push("report_retention: forever".to_string()),
    }
    out.push(format!("catch_up: {}", s.catch_up));
    if let Some(slot) = s.last_slot {
        out.push(format!("last_slot: {}", slot));
    }
    if let Some(outc) = &s.last_outcome {
        out.push(format!("last_outcome: {}", outc));
    }
    if !history.is_empty() {
        out.push(String::new());
        out.push("history:".to_string());
        for h in history {
            let report_str = h.report.as_deref().unwrap_or("-");
            let title_str = h.title.as_deref().unwrap_or("");
            out.push(format!("  {}  {:<10}  {:<24}  {}", h.slot, h.outcome, report_str, title_str));
        }
    }
    out.join("\n")
}

pub fn schedule_set_text(s: &termic_proto::ScheduleSummary) -> String {
    format!("configured schedule \"{}\" on task {}", s.name, s.task_name)
}

pub fn schedule_run_text(r: &termic_proto::ScheduleRunResult) -> String {
    match r.kind.as_str() {
        "started" => format!("started scheduled run {}", r.run_task_id.as_deref().unwrap_or("")),
        "busy" => "schedule run skipped: previous run is still in progress".to_string(),
        _ => format!("schedule run failed: {}", r.error.as_deref().unwrap_or("unknown error")),
    }
}

pub fn schedule_delete_text(task: &str) -> String {
    format!("deleted schedule for task {task}")
}
