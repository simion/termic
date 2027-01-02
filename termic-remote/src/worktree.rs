//! Cutting a task's worktree: which base, which branch, and git's own ways
//! of refusing. The desktop runs it for its own repos and, over `exec`, for
//! a server's; termic-server runs it where it is, for a task a phone starts
//! with no desktop around. One copy, so a task is the same whoever made it.

use std::path::Path;

/// git, where the repo is.
pub trait Git {
    fn git(&self, args: &[&str], cwd: &Path) -> Result<String, String>;
    /// Bring one `<remote>/<ref>` up to date. Nothing to do for anything else.
    fn fetch(&self, repo: &Path, remote_ref: &str) -> Result<(), String>;
}

fn remotes(g: &dyn Git, repo: &Path) -> Vec<String> {
    g.git(&["remote"], repo)
        .map(|s| s.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
        .unwrap_or_default()
}

pub fn default_remote(g: &dyn Git, repo: &Path) -> String {
    let all = remotes(g, repo);
    if all.iter().any(|r| r == "origin") {
        return "origin".into();
    }
    all.into_iter().next().unwrap_or_else(|| "origin".into())
}

pub fn base_branch(g: &dyn Git, repo: &Path, remote: &str) -> Result<String, String> {
    if !remote.is_empty() {
        let head_ref = format!("refs/remotes/{remote}/HEAD");
        if let Ok(full) = g.git(&["symbolic-ref", "--quiet", &head_ref], repo) {
            // "refs/remotes/origin/dev" -> "dev"
            if let Some(b) = full.trim().strip_prefix(&format!("refs/remotes/{remote}/")).filter(|b| !b.is_empty()) {
                return Ok(b.to_string());
            }
        }
    }
    for b in ["main", "master", "develop"] {
        if g.git(&["rev-parse", "--verify", b], repo).is_ok() {
            return Ok(b.to_string());
        }
    }
    Err(format!("no main/master/develop branch in {}", repo.display()))
}

/// The base of a repo nobody pinned one for. A repo with no remote (a folder
/// `git init`-ed there) has only the local branch: what resolves.
pub fn default_base(g: &dyn Git, repo: &Path) -> String {
    let remote = default_remote(g, repo);
    let b = base_branch(g, repo, &remote).unwrap_or_else(|_| "main".into());
    let tracked = format!("{remote}/{b}");
    // The tracked ref itself: `resolve_base` also takes `origin/main` for a
    // plain `main`, and the task would record a base git cannot diff against.
    if !remote.is_empty() && resolve_base(g, repo, &tracked).as_deref() == Some(&tracked) { tracked } else { b }
}

/// `base` as a ref that exists here, or None.
pub fn resolve_base(g: &dyn Git, repo: &Path, base: &str) -> Option<String> {
    // `^{commit}` so a ref that exists but does not name a commit (a tree, a
    // blob, an annotated tag pointing at neither) is rejected here rather than
    // failing later inside `git branch`.
    let exists = |r: &str| g.git(&["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")], repo).is_ok();
    if exists(base) {
        return Some(base.to_string());
    }
    // Strip a leading "<remote>/" segment: "origin/main" -> "main",
    // "origin/feature/x" -> "feature/x" (split on the FIRST slash only).
    if let Some((_, local)) = base.split_once('/') {
        if exists(local) {
            return Some(local.to_string());
        }
    }
    // ...and the reverse, which is the case that actually bites people:
    // a BARE name that exists only as `refs/remotes/<remote>/<name>`.
    //
    // `gh pr view <n> --json headRefName` returns a bare branch name, and for
    // any branch outside `remote.origin.fetch` that name exists only as a
    // remote-tracking ref. `git checkout <name>` DWIMs it into a tracking
    // branch; `git rev-parse --verify <name>` does not, so anything built on
    // rev-parse rejected a name a user reasonably expects to work.
    //
    // git's own rule is "exactly one remote has it", so an ambiguous name
    // stays unresolved rather than picking a remote by luck. The default
    // remote wins outright when it has the ref, matching `default_remote`.
    // No "is it unqualified" guard here: a branch NAME routinely contains a
    // slash (`feature/pr-1`), and git DWIMs those exactly the same way. The
    // strip-the-remote branch above already covers `origin/main`, and probing
    // `refs/remotes/origin/origin/main` for it simply finds nothing.
    let qualified = format!("refs/remotes/{}/{base}", default_remote(g, repo));
    if exists(&qualified) {
        return Some(qualified);
    }
    let all = remotes(g, repo);
    let mut hits = all.iter().map(|r| format!("refs/remotes/{r}/{base}")).filter(|q| exists(q));
    match (hits.next(), hits.next()) {
        (Some(one), None) => Some(one),
        _ => None,
    }
}

pub fn branch_new(g: &dyn Git, repo: &Path, branch: &str, base: &str) -> Result<String, String> {
    g.git(&["branch", "--no-track", branch, base], repo).map_err(|e| {
        if g.git(&["rev-parse", "--verify", "--quiet", "HEAD"], repo).is_err() {
            format!(
                "{} has no commits yet, so there is nothing to branch a task from. \
                 Make a first commit (git commit --allow-empty -m \"Initial commit\"), then try again.",
                repo.display()
            )
        } else {
            e
        }
    })
}

/// Turn the branch a user asked to CHECK OUT (New Task's "Existing branch"
/// mode, `termic new --checkout`) into a local branch that exists, so the
/// ordinary `git worktree add <path> <branch>` can take it from there.
///
/// `requested` is a local branch (`alice/fix`), a remote-tracking one
/// (`origin/alice/fix`), or a bare name that so far exists only on the remote
/// (a colleague's branch, possibly pushed after the last fetch). The last two
/// become a local branch tracking the remote one, which is what
/// `git checkout <name>` DWIMs to and what makes push and pull on it work.
///
/// NEVER cuts a branch from a base. The new-branch path does exactly that for
/// a name it cannot find, which is how a colleague's remote-only branch used
/// to come out as a fresh branch off main wearing their branch's name: the
/// agent reviewed main and nothing said so. Here an unknown name is an error.
///
/// A local branch wins over the remote one even when the two have diverged:
/// it may hold the user's own commits, and a checkout must not move it.
///
/// Split out of `task_create_sync` so it can be tested (that function takes an
/// `AppHandle`); `progress` is its `emit_create_progress`.
pub fn checkout_existing(
    g: &dyn Git,
    repo: &Path,
    requested: &str,
    fetch: bool,
    progress: &mut dyn FnMut(String),
) -> Result<String, String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err("name the branch to check out.".into());
    }
    let invalid = || format!("'{requested}' is not a valid branch name.");
    // The name reaches `git fetch` and `git branch` as an argument, so a
    // leading dash would be read as an option. Checked before
    // check-ref-format, which would otherwise take it as one too.
    if requested.starts_with('-') || g.git(&["check-ref-format", "--branch", requested], repo).is_err() {
        return Err(invalid());
    }
    let has = |r: &str| g.git(&["rev-parse", "--verify", "--quiet", r], repo).is_ok();
    let is_local = |b: &str| has(&format!("refs/heads/{b}"));
    if is_local(requested) {
        progress(format!("Using local branch '{requested}'."));
        return Ok(requested.to_string());
    }
    // `origin/alice/fix` names its remote; a bare `alice/fix` means the
    // default one. Only a CONFIGURED remote counts as a prefix, so a branch
    // that merely contains a slash is not split.
    let remotes = remotes(g, repo);
    let (remote, name) = match requested.split_once('/') {
        Some((r, rest)) if !rest.is_empty() && remotes.iter().any(|x| x == r) => {
            (r.to_string(), rest.to_string())
        }
        _ => (default_remote(g, repo), requested.to_string()),
    };
    if name.starts_with('-') {
        return Err(invalid());
    }
    if is_local(&name) {
        progress(format!("Using local branch '{name}'."));
        return Ok(name);
    }
    let remote_ref = format!("{remote}/{name}");
    if fetch {
        progress(format!("Fetching '{remote_ref}'…"));
        // Not fatal: offline, or a remote that wants credentials, still
        // leaves whatever this repo fetched last, which may well be enough.
        if let Err(e) = g.fetch(repo, &remote_ref) {
            progress(format!("{e}. Using what this repo already has."));
        }
    }
    let tracking = format!("refs/remotes/{remote_ref}");
    if has(&format!("{tracking}^{{commit}}")) {
        g.git(&["branch", "--track", &name, &tracking], repo)?;
        progress(format!("Created local branch '{name}' tracking '{remote_ref}'."));
        return Ok(name);
    }
    Err(format!(
        "no branch '{requested}' in this repo or on {remote}. Check the name, or push the branch first."
    ))
}

/// `git worktree add`, healing a registration whose folder is gone.
pub fn add(g: &dyn Git, repo: &Path, path: &Path, args: &[&str]) -> Result<(), String> {
    // The error text includes the echoed command line, so a path that
    // literally contains "already registered" also trips the heal: the
    // extra prune/remove/retry on that path is harmless and the real
    // error still surfaces from the retry.
    match g.git(args, repo) {
        Err(e) if e.contains("already registered") => {
            let absent = !path.exists();
            if !absent && std::fs::read_dir(path).map(|mut d| d.next().is_some()).unwrap_or(true) {
                return Err(e); // live non-empty dir, not ours to clear
            }
            let _ = g.git(&["worktree", "prune"], repo);
            if absent {
                let _ = g.git(&["worktree", "remove", "--force", "--force", &path.to_string_lossy()], repo);
            }
            g.git(args, repo)
        }
        r => r,
    }
    .map(|_| ())
}

/// The folder holding a server project's worktrees: its slug plus the start
/// of its id, or two projects whose names slug alike ("my.app", "my-app")
/// would share one, where one's orphan sweep would delete the other's live
/// worktree.
pub fn project_folder(slug: &str, id: &str) -> String {
    if slug.is_empty() {
        return id.to_string();
    }
    let short: String = id.chars().filter(char::is_ascii_alphanumeric).take(8).collect();
    format!("{slug}-{short}")
}

/// What a task's worktree is cut from.
pub struct Cut<'a> {
    pub repo: &'a Path,
    /// Where it goes; nothing may be there.
    pub path: &'a Path,
    /// The branch to cut, or with `checkout` the existing one to check out.
    pub branch: &'a str,
    /// Cut from this. With `checkout`, only what its diff compares against.
    pub base: &'a str,
    /// The caller named `base` itself: one that does not exist is refused,
    /// where a stored one falls back to HEAD.
    pub base_named: bool,
    pub checkout: bool,
    /// Bring the base up to date first.
    pub fetch: bool,
    /// Leave the files out (git-crypt: the key has to be linked first).
    pub no_checkout: bool,
}

/// Cut it. Returns the branch it is on.
pub fn cut(g: &dyn Git, c: &Cut, log: &mut dyn FnMut(&str), say: &mut dyn FnMut(String)) -> Result<String, String> {
    let (repo, base) = (c.repo, c.base);
    let fetch_base = |log: &mut dyn FnMut(&str)| {
        if let Err(e) = g.fetch(repo, base) {
            log(&format!("fetching {base}: {e}; using local ref"));
        }
    };
    let unresolved = |what: &str| {
        format!("{what} '{base}' does not resolve in {}. Fetch it first (git fetch origin {base}), or pass a ref that exists.", repo.display())
    };
    // Checking out an EXISTING branch: resolve it to a local branch first,
    // fetching and tracking a remote-only one, so the reuse path below takes
    // it as it is. It must never reach the new-branch path, which would cut a
    // fresh branch with that name from the base.
    let branch = if c.checkout {
        // The base only sets what the diff compares against here, but it
        // still has to be fresh: a colleague who branched from a newer main
        // than this repo's last fetch would otherwise have main's commits
        // mixed into their diff. Same fetch the new-branch path does.
        if c.fetch {
            say(format!("Fetching '{base}'…"));
            fetch_base(log);
        }
        // A typed base that names nothing would quietly compare against HEAD.
        // Checked BEFORE the branch resolves, so a refusal leaves no branch
        // behind.
        if c.base_named && resolve_base(g, repo, base).is_none() {
            return Err(unresolved("compare-against ref"));
        }
        checkout_existing(g, repo, c.branch, c.fetch, say)?
    } else {
        c.branch.to_string()
    };
    let at = c.path.to_string_lossy();
    let mut args = vec!["worktree", "add"];
    if c.no_checkout {
        args.push("--no-checkout");
    }
    args.extend([at.as_ref(), branch.as_str()]);
    let made = if g.git(&["rev-parse", "--verify", &branch], repo).is_ok() {
        // A checkout already said which branch it is using and how it got it.
        if !c.checkout {
            say(format!("Branch '{branch}' already exists locally, reusing it."));
        }
        Ok(())
    } else {
        // Refresh the remote-tracking base ref first so the new branch is cut
        // from the latest remote commit, not a stale local origin/* (GH #79).
        // Best-effort and time-bounded.
        if c.fetch {
            say(format!("Fetching '{base}' from origin…"));
            fetch_base(log);
        }
        // Resolve to a ref that exists (local-only repos have no origin/main).
        //
        // A base the USER supplied is verified rather than resolved: if it
        // names nothing, refuse. The fallback to HEAD is correct for a stored
        // base and catastrophic for this one, because the caller asked for a
        // specific commit and would get whatever the main checkout happens to
        // be sitting on, reported as the ref they asked for. An agent then
        // reviews an unrelated branch and says so confidently.
        //
        // AFTER the fetch above, deliberately: a ref that exists only on the
        // remote is fetchable, and rejecting it before trying would refuse
        // something that does work.
        let from = match resolve_base(g, repo, base) {
            Some(r) => r,
            None if c.base_named => return Err(unresolved("base ref")),
            None => "HEAD".into(),
        };
        say(format!("Branching '{branch}' from '{from}'…"));
        // `--no-track` (branch_new): cut straight from "origin/main", the
        // branch would have origin/main as its upstream, and deleting it
        // later can offer to delete that too.
        branch_new(g, repo, &branch, &from).map(|_| ())
    };
    let made = made.and_then(|()| {
        say(format!("Adding worktree at {}…", c.path.display()));
        add(g, repo, c.path, &args)
    });
    log(&format!("[worktree] add {} for '{branch}' in {}: {}", c.path.display(), repo.display(), made.as_ref().err().map_or("ok", String::as_str)));
    made.map_err(|e| {
        // git allows a branch in only one worktree at a time. The branch was
        // the whole point of a checkout, so renaming the task is no way out:
        // the other worktree has to let go of it.
        if !e.contains("already used by worktree") {
            e
        } else if c.checkout {
            format!("branch '{branch}' is already checked out in another worktree, and git allows a branch in only one at a time.")
        } else {
            format!("branch '{branch}' is already checked out elsewhere. Pick a different task name.")
        }
    })?;
    say("Worktree added.".into());
    Ok(branch)
}

/// Copy what pattern $3 matches in the repo ($1) into the same place in the
/// worktree ($2): a project's "files to copy" on a box. `sh`, globbed there.
pub const COPY_SH: &str = "cd \"$1\" || exit 0; set +f; for f in $3; do [ -e \"$f\" ] || continue; [ -e \"$2/$f\" ] && continue; mkdir -p \"$2/$(dirname \"$f\")\" && cp -a \"$f\" \"$2/$f\"; done";

/// Link $1/$3 as $2/$3 when the repo has it and the worktree does not (the
/// agents' config dirs).
pub const LINK_SH: &str = "[ -e \"$1/$3\" ] && [ ! -e \"$2/$3\" ] && ln -s \"$1/$3\" \"$2/$3\"; true";

/// 1 or 0 a line, for each program named, as the login shell finds it.
pub const WHICH_SH: &str = "for p; do command -v \"$p\" >/dev/null 2>&1 && echo 1 || echo 0; done";

#[cfg(test)]
mod tests {
    use super::*;

    /// Only these refs exist.
    struct Refs(&'static [&'static str]);
    impl Git for Refs {
        fn git(&self, args: &[&str], _: &Path) -> Result<String, String> {
            let r = args.last().unwrap().trim_end_matches("^{commit}");
            if args[0] == "rev-parse" && self.0.contains(&r) { Ok(String::new()) } else { Err("no".into()) }
        }
        fn fetch(&self, _: &Path, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn a_repo_with_no_remote_records_a_base_git_can_diff_against() {
        assert_eq!(default_base(&Refs(&["main"]), Path::new("/")), "main");
        assert_eq!(default_base(&Refs(&["master", "origin/master"]), Path::new("/")), "origin/master");
    }

    #[test]
    fn two_projects_whose_names_slug_alike_do_not_share_a_folder() {
        assert_eq!(project_folder("my-app", "ab-cd1234567"), "my-app-abcd1234");
        assert_eq!(project_folder("", "x"), "x");
    }
}
