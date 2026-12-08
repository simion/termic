//! Relinking a task to the git worktree its agent actually works in.
//!
//! A task's `path` used to be frozen at creation. That broke the moment an
//! agent made its own worktree mid-conversation (claude's `EnterWorktree`),
//! or `/resume`d a conversation that lived in another worktree: the sidebar,
//! git panel and breadcrumb kept showing the old checkout while the agent
//! worked somewhere else. This module is the Rust half of the fix:
//!
//! - `task_worktree_offer` classifies a directory the agent reported against
//!   the task's project: same place, a free worktree it could adopt, one
//!   another task already owns, or nothing termic can link to.
//! - `task_relink_worktree` rewrites `path` / `branch` / `base_branch` /
//!   `is_main_checkout` after the user said yes. It never runs on its own.
//! - `task_dismiss_worktree_offer` remembers a "Not now" per task and path.
//! - `claude_transcript_last_cwd` reads where a resumed claude conversation
//!   last worked, because `/resume` switches the conversation but not the
//!   process cwd, so the hook's `cwd` cannot say it.
//!
//! See docs/data-model.md "Relinking a task" for what the rewrite does and
//! does not carry over.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::{canon_str, git, load_projects_all, load_tasks_all, save_task, spotlight_get, Task};

/// What a directory the agent reported means for its task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum WorktreeOffer {
    /// Nothing to offer: the task already points there, or the task is of a
    /// kind relinking does not cover (multi-repo, non-git, archived).
    None,
    /// A registered worktree of the task's repo (or its main checkout) that
    /// no live task points at. `branch` is empty on a detached HEAD.
    Free { path: String, branch: String, main_checkout: bool },
    /// The worktree belongs to another live task.
    Held { path: String, task_id: String, task_name: String },
    /// Not inside any worktree of this task's repo.
    Foreign,
}

/// The `worktree <path>` entries of `git worktree list --porcelain`, with
/// their branch (empty when detached), skipping bare entries.
fn listed_worktrees(porcelain: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for block in porcelain.split("\n\n") {
        let mut path = None;
        let mut branch = String::new();
        let mut bare = false;
        for line in block.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                path = Some(p.to_string());
            } else if let Some(b) = line.strip_prefix("branch ") {
                branch = b.strip_prefix("refs/heads/").unwrap_or(b).to_string();
            } else if line == "bare" {
                bare = true;
            }
        }
        if let (Some(p), false) = (path, bare) {
            out.push((p, branch));
        }
    }
    out
}

/// True when `inner` is `outer` or below it, compared by path component so
/// `/r/app-2` is not read as inside `/r/app`.
fn path_within(inner: &str, outer: &str) -> bool {
    Path::new(inner).starts_with(Path::new(outer))
}

/// The repository a checkout belongs to: its absolute, canonical
/// `--git-common-dir`. `git worktree list` alone is no proof, because it
/// reads `.git/worktrees/*/gitdir`, which an agent caged to the main checkout
/// can write: a forged entry can name a checkout of ANOTHER repo, and a
/// relink would carry the task, and its sandbox, there. A real worktree of
/// this repo shares its common dir, a forged one does not.
fn common_dir(dir: &Path) -> Option<String> {
    git(&["rev-parse", "--path-format=absolute", "--git-common-dir"], dir).ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(|s| canon_str(&s))
}

/// Does `target` share the project repo's common dir? False when either side
/// cannot be read, so an unreadable target is refused rather than trusted.
fn same_repo(target: &Path, repo: &Path) -> bool {
    matches!((common_dir(target), common_dir(repo)), (Some(a), Some(b)) if a == b)
}

/// Pure half of `task_worktree_offer`. Every path is already canonical.
///
/// The worktree a cwd belongs to is the LONGEST listed path containing it:
/// claude puts its worktrees under `<repo>/.claude/worktrees/`, so the main
/// checkout contains every one of them.
pub(crate) fn classify_offer(
    task_id: &str,
    task_path: &str,
    cwd: &str,
    main_root: &str,
    worktrees: &[(String, String)],
    live_tasks: &[(String, String, String)], // (id, name, canonical path)
) -> WorktreeOffer {
    let Some((wt, branch)) = worktrees.iter()
        .filter(|(p, _)| path_within(cwd, p))
        .max_by_key(|(p, _)| p.len())
    else {
        return WorktreeOffer::Foreign;
    };
    if wt == task_path {
        return WorktreeOffer::None;
    }
    // The main checkout is never held: any number of tasks may sit on it
    // (each "open repo" is one), so another task there is no reason not to
    // go back. A worktree belongs to one task.
    if let Some((id, name, _)) = live_tasks.iter().find(|(id, _, p)| id != task_id && p == wt && wt != main_root) {
        return WorktreeOffer::Held { path: wt.clone(), task_id: id.clone(), task_name: name.clone() };
    }
    WorktreeOffer::Free { path: wt.clone(), branch: branch.clone(), main_checkout: wt == main_root }
}

/// The task and the reason it cannot be relinked, if any. Shared by the
/// offer (which then says `None`) and the relink (which then refuses).
fn relinkable(task: &Task) -> Result<(), String> {
    if task.archived { return Err("the task is archived".into()); }
    if !task.composition.is_empty() {
        return Err("multi-repo tasks cannot be relinked".into());
    }
    Ok(())
}

fn offer_sync(task_id: &str, cwd: &str) -> Result<WorktreeOffer, String> {
    let tasks = load_tasks_all();
    let task = tasks.iter().find(|t| t.id == task_id).ok_or("no such task")?;
    if relinkable(task).is_err() { return Ok(WorktreeOffer::None); }
    let proj = load_projects_all().into_iter().find(|p| p.id == task.project_id)
        .ok_or("project not found")?;
    // A server project's paths name directories on that box (docs/remote.md),
    // and its task record lives there too: nothing here can relink it.
    if proj.non_git || proj.server.is_some() { return Ok(WorktreeOffer::None); }
    let cwd_canon = canon_str(cwd);
    let task_canon = canon_str(&task.path);
    // The common case on every turn: the agent is where the task says.
    // Answered before any git call.
    if path_within(&cwd_canon, &task_canon) && !task.is_main_checkout {
        return Ok(WorktreeOffer::None);
    }
    let repo = PathBuf::from(&proj.root_path);
    let listed = git(&["worktree", "list", "--porcelain"], &repo).map_err(|e| e.to_string())?;
    let worktrees: Vec<(String, String)> = listed_worktrees(&listed).into_iter()
        .map(|(p, b)| (canon_str(&p), b))
        .collect();
    let live: Vec<(String, String, String)> = tasks.iter()
        .filter(|t| !t.archived && t.project_id == proj.id)
        .map(|t| (t.id.clone(), t.name.clone(), canon_str(&t.path)))
        .collect();
    let offer = classify_offer(task_id, &task_canon, &cwd_canon, &canon_str(&proj.root_path), &worktrees, &live);
    // Listed is not enough (`common_dir`): a checkout of another repo is
    // not offered at all, the same answer as a directory outside the repo.
    let offered = match &offer {
        WorktreeOffer::Free { path, .. } | WorktreeOffer::Held { path, .. } => Some(path),
        _ => None,
    };
    if let Some(p) = offered {
        if !same_repo(Path::new(p), &repo) { return Ok(WorktreeOffer::Foreign); }
    }
    Ok(offer)
}

/// Classify a directory the agent reported (its live cwd, or where a resumed
/// conversation last worked) against the task. Read-only.
#[tauri::command]
pub(crate) async fn task_worktree_offer(task_id: String, cwd: String) -> Result<WorktreeOffer, String> {
    tauri::async_runtime::spawn_blocking(move || offer_sync(&task_id, &cwd))
        .await.map_err(|e| e.to_string())?
}

fn relink_sync(task_id: &str, path: &str) -> Result<Task, String> {
    let tasks = load_tasks_all();
    let mut task = tasks.iter().find(|t| t.id == task_id).cloned().ok_or("no such task")?;
    relinkable(&task)?;
    let proj = load_projects_all().into_iter().find(|p| p.id == task.project_id)
        .ok_or("project not found")?;
    if proj.non_git { return Err("project is not a git repo".into()); }
    if proj.server.is_some() { return Err("tasks on a server cannot be relinked".into()); }
    // Spotlight mirrors THIS task's worktree into the main checkout from a
    // thread that captured the old path; moving under it would leave the
    // main checkout half-applied.
    if spotlight_get(&proj.id).as_deref() == Some(task_id) {
        return Err("stop Spotlight for this task first".into());
    }
    let repo = PathBuf::from(&proj.root_path);
    let target = PathBuf::from(path.trim());
    if !target.is_dir() { return Err(format!("{} does not exist", target.display())); }
    let _ = git(&["worktree", "prune"], &repo);
    let listed = git(&["worktree", "list", "--porcelain"], &repo).map_err(|e| e.to_string())?;
    // Same rule as import: only a registered worktree of THIS repo, never an
    // arbitrary directory an agent-controlled string named.
    if !crate::worktree_listed(&listed, &target) {
        return Err("that path is not a worktree of this repo".into());
    }
    if !same_repo(&target, &repo) {
        return Err("that path is a checkout of another repository".into());
    }
    let target_canon = canon_str(&target.to_string_lossy());
    let main_canon = canon_str(&proj.root_path);
    if target_canon == canon_str(&task.path) {
        return Err("the task already points there".into());
    }
    // Held by a port-free lock: the relink does not allocate ports, but two
    // relinks (or a relink and an import) racing for one worktree must not
    // both pass the occupancy check.
    let _guard = crate::PORT_ALLOC_LOCK.lock();
    let tasks = load_tasks_all();
    // Not for the main checkout, which several tasks share (classify_offer).
    if let Some(other) = tasks.iter().find(|t| {
        t.id != task.id && !t.archived && target_canon != main_canon && canon_str(&t.path) == target_canon
    }) {
        return Err(format!("that worktree is already open as the task \"{}\"", other.name));
    }
    // Reload under the lock so a write that landed since the first read
    // (a tab change, a session id) is not overwritten with a stale copy.
    task = tasks.into_iter().find(|t| t.id == task_id).ok_or("no such task")?;

    let to_main = target_canon == main_canon;
    let branch = git(&["symbolic-ref", "--quiet", "--short", "HEAD"], &target)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    // The base is what the worktree most plausibly came from: the branch the
    // main checkout is on right now, which is where claude's `EnterWorktree`
    // branches from. Moving back to the main checkout, the branch itself, the
    // stand-in import uses.
    let base_branch = if to_main {
        branch.clone()
    } else {
        git(&["symbolic-ref", "--quiet", "--short", "HEAD"], &repo)
            .map(|s| s.trim().to_string())
            .ok()
            .filter(|b| !b.is_empty() && *b != branch)
            .unwrap_or_else(|| branch.clone())
    };
    task.path = if to_main { proj.root_path.clone() } else { target_canon };
    task.is_main_checkout = to_main;
    task.branch = branch;
    task.base_branch = base_branch;
    // The worktree was not cut by termic, so restore must check the branch
    // out rather than cut it fresh from the base (see `checkout_existing`).
    task.checkout_existing = !to_main;
    // Sessions are resumed by id (claude finds one from any directory), so a
    // cwd-based `--continue` in the new directory would pick up a stranger.
    task.has_resumable_history = false;
    // The cached PR belonged to the old branch.
    task.pr_url = None;
    task.pr_number = None;
    task.pr_provider = None;
    task.pr_title = None;
    task.pr_state = None;
    task.pr_state_at = None;
    task.pr_watch = false;
    task.pr_comments_seen_at = None;
    save_task(&task).map_err(|e| e.to_string())?;
    Ok(task)
}

/// Point a task at another worktree of its repo (or back at the main
/// checkout). Only ever called from a user's explicit choice.
#[tauri::command]
pub(crate) async fn task_relink_worktree(task_id: String, path: String) -> Result<Task, String> {
    tauri::async_runtime::spawn_blocking(move || relink_sync(&task_id, &path))
        .await.map_err(|e| e.to_string())?
}

/// Remember "Not now" for this task and worktree, so the offer does not come
/// back for it, across restarts. Another worktree is still offered.
#[tauri::command]
pub(crate) async fn task_dismiss_worktree_offer(task_id: String, path: String) -> Result<Task, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut task = load_tasks_all().into_iter().find(|t| t.id == task_id)
            .ok_or("no such task")?;
        let canon = canon_str(&path);
        if !task.dismissed_worktree_offers.contains(&canon) {
            task.dismissed_worktree_offers.push(canon);
            save_task(&task).map_err(|e| e.to_string())?;
        }
        Ok(task)
    }).await.map_err(|e| e.to_string())?
}

/// How much of a transcript's end is read before falling back to the whole
/// file. A resumed conversation's last messages sit at the end, and these
/// files reach several MB.
const TAIL_BYTES: u64 = 1 << 20;

/// The `cwd` of the last user or assistant message in a claude transcript.
/// Other entry types are skipped on purpose: they are bookkeeping, and any
/// written by the resume itself carry the NEW process cwd, which would make
/// every resumed conversation look like it lived here. Messages are only
/// written once the user types, which is after the hook has fired.
pub(crate) fn last_message_cwd(jsonl: &str) -> Option<String> {
    for line in jsonl.lines().rev() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if kind != "user" && kind != "assistant" { continue; }
        if let Some(cwd) = v.get("cwd").and_then(|c| c.as_str()) {
            if !cwd.is_empty() { return Some(cwd.to_string()); }
        }
    }
    None
}

/// A transcript path is only read when it looks like one: an absolute
/// `<...>/projects/<dir>/<uuid>.jsonl`. The value came from an agent hook.
fn plausible_transcript(path: &Path) -> bool {
    if !path.is_absolute() { return false; }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
    let Some(stem) = name.strip_suffix(".jsonl") else { return false };
    let uuid_shaped = stem.len() == 36
        && stem.chars().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        });
    let in_projects = path.parent().and_then(|p| p.parent())
        .and_then(|p| p.file_name()).and_then(|n| n.to_str()) == Some("projects");
    uuid_shaped && in_projects
}

fn transcript_last_cwd_sync(path: &Path) -> Result<Option<String>, String> {
    if !plausible_transcript(path) { return Err("not a claude transcript path".into()); }
    let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    if len > TAIL_BYTES {
        f.seek(SeekFrom::Start(len - TAIL_BYTES)).map_err(|e| e.to_string())?;
        let mut tail = Vec::new();
        f.by_ref().take(TAIL_BYTES).read_to_end(&mut tail).map_err(|e| e.to_string())?;
        // The first line of the tail is cut mid-entry; it fails to parse and
        // is skipped like any other unreadable line.
        if let Some(cwd) = last_message_cwd(&String::from_utf8_lossy(&tail)) {
            return Ok(Some(cwd));
        }
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    }
    let mut all = String::new();
    f.read_to_string(&mut all).map_err(|e| e.to_string())?;
    Ok(last_message_cwd(&all))
}

/// Where a claude conversation last worked, from its transcript.
#[tauri::command]
pub(crate) async fn claude_transcript_last_cwd(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || transcript_last_cwd_sync(Path::new(&path)))
        .await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wts() -> Vec<(String, String)> {
        vec![
            ("/r/app".into(), "develop".into()),
            ("/r/app/.claude/worktrees/su1".into(), "ju_su1".into()),
            ("/r/app/.claude/worktrees/agent-1".into(), String::new()),
            ("/t/tasks/app/feat".into(), "feat".into()),
        ]
    }

    #[test]
    fn porcelain_parses_branches_and_skips_bare() {
        let p = "worktree /r/app\nHEAD abc\nbranch refs/heads/develop\n\n\
                 worktree /r/app/.claude/worktrees/agent-1\nHEAD def\ndetached\nlocked\n\n\
                 worktree /r/bare\nbare\n";
        assert_eq!(listed_worktrees(p), vec![
            ("/r/app".to_string(), "develop".to_string()),
            ("/r/app/.claude/worktrees/agent-1".to_string(), String::new()),
        ]);
    }

    #[test]
    fn a_nested_worktree_wins_over_the_main_checkout_containing_it() {
        let got = classify_offer("t1", "/r/app", "/r/app/.claude/worktrees/su1/src", "/r/app", &wts(), &[]);
        assert_eq!(got, WorktreeOffer::Free {
            path: "/r/app/.claude/worktrees/su1".into(), branch: "ju_su1".into(), main_checkout: false,
        });
    }

    #[test]
    fn the_tasks_own_directory_offers_nothing() {
        assert_eq!(classify_offer("t1", "/r/app", "/r/app/src", "/r/app", &wts(), &[]), WorktreeOffer::None);
        assert_eq!(
            classify_offer("t1", "/t/tasks/app/feat", "/t/tasks/app/feat", "/r/app", &wts(), &[]),
            WorktreeOffer::None,
        );
    }

    #[test]
    fn a_worktree_another_live_task_holds_is_held_not_free() {
        let live = vec![("t2".to_string(), "Feature".to_string(), "/t/tasks/app/feat".to_string())];
        assert_eq!(
            classify_offer("t1", "/r/app", "/t/tasks/app/feat", "/r/app", &wts(), &live),
            WorktreeOffer::Held { path: "/t/tasks/app/feat".into(), task_id: "t2".into(), task_name: "Feature".into() },
        );
    }

    #[test]
    fn the_main_checkout_is_free_while_another_task_sits_on_it() {
        let live = vec![("t2".to_string(), "Open repo".to_string(), "/r/app".to_string())];
        assert_eq!(
            classify_offer("t1", "/t/tasks/app/feat", "/r/app", "/r/app", &wts(), &live),
            WorktreeOffer::Free { path: "/r/app".into(), branch: "develop".into(), main_checkout: true },
        );
    }

    #[test]
    fn back_to_the_main_checkout_is_offered_as_main() {
        assert_eq!(
            classify_offer("t1", "/t/tasks/app/feat", "/r/app", "/r/app", &wts(), &[]),
            WorktreeOffer::Free { path: "/r/app".into(), branch: "develop".into(), main_checkout: true },
        );
    }

    #[test]
    fn outside_every_worktree_is_foreign_and_a_sibling_prefix_is_not_inside() {
        assert_eq!(classify_offer("t1", "/r/app", "/elsewhere", "/r/app", &wts(), &[]), WorktreeOffer::Foreign);
        // `/r/app-2` shares a string prefix with `/r/app` but is not inside it.
        assert_eq!(classify_offer("t1", "/r/app", "/r/app-2", "/r/app", &wts(), &[]), WorktreeOffer::Foreign);
    }

    #[test]
    fn last_message_cwd_skips_bookkeeping_entries_written_by_the_resume() {
        let jsonl = concat!(
            r#"{"type":"user","cwd":"/r/app"}"#, "\n",
            r#"{"type":"assistant","cwd":"/r/app/.claude/worktrees/su1"}"#, "\n",
            r#"{"type":"system","cwd":"/t/tasks/app/feat"}"#, "\n",
            r#"{"type":"summary"}"#, "\n",
            "not json\n",
        );
        assert_eq!(last_message_cwd(jsonl).as_deref(), Some("/r/app/.claude/worktrees/su1"));
        assert_eq!(last_message_cwd(r#"{"type":"system","cwd":"/x"}"#), None);
    }

    #[test]
    fn only_a_transcript_shaped_path_is_read() {
        // Rooted in the temp dir so each is absolute on Windows too, where
        // `/Users/u/...` has no drive and would fail for the wrong reason.
        let home = std::env::temp_dir().join("u");
        let ok = home.join(".claude/projects/-Users-u-app/00000000-0000-0000-0000-000000000000.jsonl");
        assert!(plausible_transcript(&ok));
        assert!(!plausible_transcript(&home.join("etc/passwd")));
        assert!(!plausible_transcript(Path::new("relative/projects/x/00000000-0000-0000-0000-000000000000.jsonl")));
        assert!(!plausible_transcript(&home.join(".claude/other/x/00000000-0000-0000-0000-000000000000.jsonl")));
        assert!(!plausible_transcript(&home.join(".claude/projects/x/notauuid.jsonl")));
    }

    fn run_git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git").args(args).current_dir(dir)
            .env("GIT_AUTHOR_NAME", "e2e").env("GIT_AUTHOR_EMAIL", "e2e@termic.dev")
            .env("GIT_COMMITTER_NAME", "e2e").env("GIT_COMMITTER_EMAIL", "e2e@termic.dev")
            .status().unwrap().success();
        assert!(ok, "git {args:?}");
    }

    /// A repo on `develop` with a claude-style worktree inside it on `ju_su1`,
    /// a project for it and a main-checkout task `t1` (plus `t2` when asked).
    fn fixture(root: &Path, held_by_t2: bool) -> PathBuf {
        run_git(root, &["init", "-q", "-b", "develop"]);
        run_git(root, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let wt = root.join(".claude/worktrees/su1");
        run_git(root, &["worktree", "add", "-q", "-b", "ju_su1", &wt.to_string_lossy()]);
        crate::save_projects(&[crate::Project {
            id: "p1".into(), name: "p1".into(),
            root_path: root.to_string_lossy().into_owned(),
            ..Default::default()
        }]).unwrap();
        let task = |id: &str, path: &Path, main: bool| Task {
            id: id.into(), project_id: "p1".into(), name: id.into(), cli: "claude".into(),
            path: path.to_string_lossy().into_owned(), is_main_checkout: main,
            branch: "develop".into(), base_branch: "develop".into(),
            has_resumable_history: true, pr_number: Some(7),
            created: "2026-01-01T00:00:00Z".into(),
            ..Default::default()
        };
        save_task(&task("t1", root, true)).unwrap();
        if held_by_t2 { save_task(&task("t2", &wt, false)).unwrap(); }
        wt
    }

    #[test]
    fn relinking_moves_a_main_checkout_task_into_the_worktree_and_back() {
        let repo = tempfile::tempdir().unwrap();
        let root = PathBuf::from(canon_str(&repo.path().to_string_lossy()));
        crate::test_support::with_scratch_data_dir(|_| {
            let wt = fixture(&root, false);
            let wt_canon = canon_str(&wt.to_string_lossy());
            let offer = offer_sync("t1", &wt.join("src").to_string_lossy()).unwrap();
            assert_eq!(offer, WorktreeOffer::Free { path: wt_canon.clone(), branch: "ju_su1".into(), main_checkout: false });

            let t = relink_sync("t1", &wt.to_string_lossy()).unwrap();
            assert_eq!((t.path.as_str(), t.branch.as_str(), t.base_branch.as_str()), (wt_canon.as_str(), "ju_su1", "develop"));
            assert!(!t.is_main_checkout && t.checkout_existing);
            assert!(!t.has_resumable_history, "a cwd --continue in the new dir would find a stranger");
            assert_eq!(t.pr_number, None, "the cached PR belonged to the old branch");
            // Persisted, not just returned.
            let stored = load_tasks_all().into_iter().find(|t| t.id == "t1").unwrap();
            assert_eq!(stored.path, wt_canon);
            assert_eq!(offer_sync("t1", &wt_canon).unwrap(), WorktreeOffer::None);

            // And back, while another task sits on the main checkout (several
            // may): it is offered as such and relinks.
            let mut sibling = stored.clone();
            sibling.id = "t3".into();
            sibling.path = root.to_string_lossy().into_owned();
            sibling.is_main_checkout = true;
            save_task(&sibling).unwrap();
            let back = offer_sync("t1", &root.to_string_lossy()).unwrap();
            assert!(matches!(back, WorktreeOffer::Free { main_checkout: true, .. }), "{back:?}");
            let t = relink_sync("t1", &root.to_string_lossy()).unwrap();
            assert!(t.is_main_checkout && !t.checkout_existing);
            assert_eq!(t.branch, "develop");
        });
    }

    /// What a caged agent can do with write access to the main checkout: add a
    /// `.git/worktrees/<name>` whose `gitdir` names a checkout of ANOTHER
    /// repo. `git worktree list` then lists it like any worktree.
    #[test]
    fn a_forged_worktree_entry_naming_another_repo_is_neither_offered_nor_linked() {
        let repo = tempfile::tempdir().unwrap();
        let root = PathBuf::from(canon_str(&repo.path().to_string_lossy()));
        let foreign = tempfile::tempdir().unwrap();
        let other = PathBuf::from(canon_str(&foreign.path().to_string_lossy()));
        crate::test_support::with_scratch_data_dir(|_| {
            fixture(&root, false);
            run_git(&other, &["init", "-q", "-b", "main"]);
            run_git(&other, &["commit", "-q", "--allow-empty", "-m", "init"]);
            let entry = root.join(".git/worktrees/evil");
            std::fs::create_dir_all(&entry).unwrap();
            // Forward slashes, as git itself writes `gitdir` on every platform:
            // git turns `<dir>/.git` into the listed path by stripping a
            // trailing `/.git`, so a Windows `\.git` would be listed as the
            // `.git` directory itself and test nothing.
            let gitdir = other.join(".git").to_string_lossy().replace('\\', "/");
            std::fs::write(entry.join("gitdir"), format!("{gitdir}\n")).unwrap();
            std::fs::write(entry.join("HEAD"), "ref: refs/heads/develop\n").unwrap();
            std::fs::write(entry.join("commondir"), "../..\n").unwrap();
            let listed = git(&["worktree", "list", "--porcelain"], &root).unwrap();
            assert!(crate::worktree_listed(&listed, &other), "the forgery must be listed for this to test anything: {listed}");

            assert_eq!(offer_sync("t1", &other.join("src").to_string_lossy()).unwrap(), WorktreeOffer::Foreign);
            let err = relink_sync("t1", &other.to_string_lossy()).unwrap_err();
            assert!(err.contains("another repository"), "{err}");
            let t1 = load_tasks_all().into_iter().find(|t| t.id == "t1").unwrap();
            assert_eq!(t1.path, root.to_string_lossy());
        });
    }

    #[test]
    fn relinking_refuses_what_it_must_not_adopt() {
        let repo = tempfile::tempdir().unwrap();
        let root = PathBuf::from(canon_str(&repo.path().to_string_lossy()));
        let elsewhere = tempfile::tempdir().unwrap();
        crate::test_support::with_scratch_data_dir(|_| {
            let wt = fixture(&root, true);
            // Another task's worktree: offered as held, refused on relink.
            let offer = offer_sync("t1", &wt.to_string_lossy()).unwrap();
            assert!(matches!(&offer, WorktreeOffer::Held { task_id, .. } if task_id == "t2"), "{offer:?}");
            assert!(relink_sync("t1", &wt.to_string_lossy()).unwrap_err().contains("already open"));
            // A plain directory, even one inside the repo, is not a worktree.
            std::fs::create_dir_all(root.join("src")).unwrap();
            assert!(relink_sync("t1", &root.join("src").to_string_lossy()).unwrap_err().contains("not a worktree"));
            assert_eq!(offer_sync("t1", &elsewhere.path().to_string_lossy()).unwrap(), WorktreeOffer::Foreign);
            // Where it already is.
            assert!(relink_sync("t1", &root.to_string_lossy()).unwrap_err().contains("already points"));
            // Nothing was written by any refusal.
            let t1 = load_tasks_all().into_iter().find(|t| t.id == "t1").unwrap();
            assert!(t1.is_main_checkout && t1.has_resumable_history);
        });
    }

    #[test]
    fn not_now_is_remembered_once_per_worktree() {
        let repo = tempfile::tempdir().unwrap();
        let root = PathBuf::from(canon_str(&repo.path().to_string_lossy()));
        crate::test_support::with_scratch_data_dir(|_| {
            let wt = fixture(&root, false);
            let rt = tauri::async_runtime::block_on(async {
                task_dismiss_worktree_offer("t1".into(), wt.to_string_lossy().into_owned()).await.unwrap();
                task_dismiss_worktree_offer("t1".into(), wt.to_string_lossy().into_owned()).await.unwrap()
            });
            assert_eq!(rt.dismissed_worktree_offers, vec![canon_str(&wt.to_string_lossy())]);
        });
    }

    #[test]
    fn a_long_transcript_is_read_from_its_tail_and_falls_back_to_the_whole_file() {
        let dir = tempfile::tempdir().unwrap();
        let pdir = dir.path().join("projects").join("-r-app");
        std::fs::create_dir_all(&pdir).unwrap();
        let f = pdir.join("00000000-0000-0000-0000-000000000000.jsonl");
        // A message early on, then more than TAIL_BYTES of bookkeeping: the
        // tail holds no message, so the whole-file pass must find it.
        let mut body = String::from(r#"{"type":"user","cwd":"/r/app/.claude/worktrees/su1"}"#);
        body.push('\n');
        let filler = format!("{}\n", r#"{"type":"system","cwd":"/elsewhere"}"#);
        while (body.len() as u64) < TAIL_BYTES + 4096 { body.push_str(&filler); }
        std::fs::write(&f, &body).unwrap();
        assert_eq!(transcript_last_cwd_sync(&f).unwrap().as_deref(), Some("/r/app/.claude/worktrees/su1"));
        // And a message near the end is found from the tail alone.
        body.push_str(r#"{"type":"assistant","cwd":"/r/app"}"#);
        body.push('\n');
        std::fs::write(&f, &body).unwrap();
        assert_eq!(transcript_last_cwd_sync(&f).unwrap().as_deref(), Some("/r/app"));
    }
}
