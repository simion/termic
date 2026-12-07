//! The git config tripwire (spec/caged-task-spawn, T10).
//!
//! A caged agent's create runs termic's own git uncaged (`fetch`, `worktree
//! add`), and the cage has rw on the shared `.git/`. So it can plant config
//! that runs programs during those calls: `core.sshCommand`, a
//! `filter.*.smudge`, `remote.*.uploadpack`, an `include.path` to a file of
//! its own. A key denylist is brittle, so this snapshots the exec-capable
//! keys whenever a PERSON creates a task in the repo, and a caged create whose
//! snapshot differs from that baseline (or finds none) is forced to Ask with
//! the diff, even under Allow.
//!
//! Baselines live in termic's global data dir, which every cage is denied,
//! never in the repo.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// In `global_dir()`. Keyed by the repo's root path.
pub(crate) const BASELINES_FILE: &str = "git-config-baselines.json";

/// The exec-capable part of one repo's git config.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Snapshot {
    /// Kept keys as git lists them (section and name lowercased), every
    /// value in order, so a second `include.path` is a change too.
    pub keys: BTreeMap<String, Vec<String>>,
    /// sha256 (or "missing") of every file that steers what git runs but
    /// `--list` does not show: `info/attributes` (which filter or diff
    /// driver runs), `config.worktree`, `objects/info/alternates`, every
    /// submodule's config, and every include target, matched or not.
    pub files: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Baseline {
    pub snapshot: Snapshot,
    pub at_ms: u64,
    /// The task whose create took it.
    pub task: String,
    /// Taken by ticking "use this as the new baseline" on an agent's request,
    /// rather than by a person's own create.
    #[serde(default)]
    pub approved: bool,
}

/// Whether a config key can make git run a program (or pick one that does).
/// Section and variable names are case-insensitive in git.
pub(crate) fn keep_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    let (section, rest) = k.split_once('.').unwrap_or((k.as_str(), ""));
    match section {
        "core" => matches!(
            rest,
            "fsmonitor" | "hookspath" | "sshcommand" | "gitproxy" | "askpass" | "editor" | "pager" | "attributesfile"
                | "alternaterefscommand" | "alternaterefsprefixes"
        ),
        "filter" | "diff" | "merge" | "include" | "includeif" | "protocol" | "gpg" | "uploadpack" | "receive"
        | "submodule" => true,
        "fetch" => rest == "recursesubmodules",
        // remote.<name>.uploadpack; a remote's name may itself hold dots.
        "remote" => rest.contains('.') && matches!(rest.rsplit('.').next(), Some("uploadpack" | "receivepack")),
        "sequence" => rest == "editor",
        // git-lfs runs these from its smudge/clean filter. Not the whole
        // section: git-lfs itself writes `lfs.<url>.access`, which would
        // force a needless Ask.
        "lfs" => {
            rest.ends_with("standalonetransferagent")
                || (rest.starts_with("customtransfer.") && (rest.ends_with(".path") || rest.ends_with(".args")))
                || (rest.starts_with("extension.") && (rest.ends_with(".clean") || rest.ends_with(".smudge")))
        }
        s => s.starts_with("credential"),
    }
}

/// What `git config --list --show-origin -z` says: the kept keys, and every
/// include directive with the file it sits in. Entries are
/// `file:<origin>\0key\nvalue\0`, or `key\0` for a bare boolean (true).
pub(crate) struct Listed {
    pub keys: BTreeMap<String, Vec<String>>,
    pub includes: Vec<(PathBuf, String)>,
}

pub(crate) fn parse(raw: &[u8]) -> Listed {
    let mut out = Listed { keys: BTreeMap::new(), includes: Vec::new() };
    let mut origin = PathBuf::new();
    for entry in raw.split(|b| *b == 0).filter(|e| !e.is_empty()) {
        let entry = String::from_utf8_lossy(entry);
        if let Some(o) = entry.strip_prefix("file:").filter(|_| !entry.contains('\n')) {
            origin = PathBuf::from(o);
            continue;
        }
        let (k, v) = entry.split_once('\n').unwrap_or((&entry, "true"));
        if k == "include.path" || (k.starts_with("includeif.") && k.ends_with(".path")) {
            out.includes.push((origin.clone(), v.to_string()));
        }
        if keep_key(k) {
            out.keys.entry(k.to_string()).or_default().push(v.to_string());
        }
    }
    out
}

/// An include's target the way git finds it: `~/` is home, a relative path
/// is relative to the directory of the config file it sits in.
pub(crate) fn include_target(origin: &Path, value: &str) -> PathBuf {
    if let (Some(rest), Some(home)) = (value.strip_prefix("~/"), dirs::home_dir()) {
        return home.join(rest);
    }
    if value == "~" {
        return dirs::home_dir().unwrap_or_default();
    }
    let p = Path::new(value);
    if p.is_absolute() { p.to_path_buf() } else { origin.parent().unwrap_or(Path::new("")).join(p) }
}

fn hash_file(p: &Path) -> String {
    use sha2::{Digest, Sha256};
    match std::fs::read(p) {
        Ok(b) => Sha256::digest(&b).iter().map(|b| format!("{b:02x}")).collect(),
        // creating it later is a change.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "missing".into(),
        // a file made unreadable still differs from whatever was there.
        Err(e) => format!("unreadable ({:?})", e.kind()),
    }
}

/// Every `config` under `$GIT_DIR/modules`, however deep the submodules
/// nest. Object stores, refs and logs are skipped; links are not followed.
fn module_configs(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let name = e.file_name();
        if ft.is_dir() && !matches!(name.to_str(), Some("objects" | "refs" | "logs")) {
            module_configs(&e.path(), out);
        } else if ft.is_file() && name == "config" {
            out.push(e.path());
        }
    }
}

const MAX_INCLUDE_TARGETS: usize = 64;

/// Snapshot the repo at `repo` (its main checkout). Hardened, though reading
/// config runs no hook or fsmonitor anyway.
pub(crate) fn take(repo: &Path) -> Result<Snapshot, String> {
    let _hardened = crate::HardenedGit::on();
    let list = |args: &[&str]| crate::git_bytes(args, repo).map(|b| parse(&b)).map_err(|e| e.to_string());
    let Listed { keys, includes } = list(&["config", "--local", "--list", "--includes", "--show-origin", "-z"])?;
    let common = crate::git(&["rev-parse", "--path-format=absolute", "--git-common-dir"], repo).map_err(|e| e.to_string())?;
    let common = PathBuf::from(common.trim());
    let mut files = BTreeMap::new();
    for (label, rel) in [
        ("$GIT_DIR/info/attributes", "info/attributes"),
        ("$GIT_DIR/config.worktree", "config.worktree"),
        ("$GIT_DIR/objects/info/alternates", "objects/info/alternates"),
    ] {
        files.insert(label.to_string(), hash_file(&common.join(rel)));
    }
    let mut modules = Vec::new();
    module_configs(&common.join("modules"), &mut modules);
    for m in modules {
        // `/` on every platform, so a key reads the same as the fixed ones.
        let rel = m.strip_prefix(&common).unwrap_or(&m).components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
        files.insert(format!("$GIT_DIR/{rel}"), hash_file(&m));
    }
    // every include target, whether its condition matches here or not: the
    // condition can match in `worktree add` and not in this read. A target's
    // own includes are followed too, since `--includes` did not read it.
    let mut queue: Vec<PathBuf> = includes.iter().map(|(o, v)| include_target(&repo.join(o), v)).collect();
    let mut seen = BTreeSet::new();
    while let Some(t) = queue.pop() {
        if seen.contains(&t) {
            continue;
        }
        // fails closed: a fan-out past the cap would leave the targets after
        // it unhashed, so a planted 65th could change unseen. An error refuses
        // a caged create and skips a human baseline. 64 is far past any real config.
        if seen.len() >= MAX_INCLUDE_TARGETS {
            return Err(format!("more than {MAX_INCLUDE_TARGETS} git config include targets"));
        }
        seen.insert(t.clone());
        let hash = hash_file(&t);
        if hash != "missing" {
            let file = t.to_string_lossy().into_owned();
            if let Ok(inner) = list(&["config", "--file", &file, "--list", "--show-origin", "-z"]) {
                queue.extend(inner.includes.iter().map(|(o, v)| include_target(&repo.join(o), v)));
            }
        }
        files.insert(format!("include {}", t.display()), hash);
    }
    Ok(Snapshot { keys, files })
}

/// One key that differs. `before` empty = added, `after` empty = removed.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Change {
    pub key: String,
    pub before: Vec<String>,
    pub after: Vec<String>,
}

/// What changed from `old` to `new`, and how many kept keys did not.
pub(crate) fn diff(old: &Snapshot, new: &Snapshot) -> (Vec<Change>, usize) {
    let mut changes = Vec::new();
    let mut unchanged = 0;
    let all: BTreeSet<&String> = old.keys.keys().chain(new.keys.keys()).collect();
    for k in all {
        let before = old.keys.get(k).cloned().unwrap_or_default();
        let after = new.keys.get(k).cloned().unwrap_or_default();
        if before == after {
            unchanged += 1;
        } else {
            changes.push(Change { key: k.clone(), before, after });
        }
    }
    let short = |h: Option<&String>| -> Vec<String> {
        h.map(|h| if h.len() == 64 { format!("sha256 {}", &h[..12]) } else { h.clone() }).into_iter().collect()
    };
    let files: BTreeSet<&String> = old.files.keys().chain(new.files.keys()).collect();
    for f in files {
        let (b, a) = (old.files.get(f), new.files.get(f));
        // not listed and "missing" are the same fact.
        let gone = |h: Option<&String>| h.is_none_or(|h| h == "missing");
        if b != a && !(gone(b) && gone(a)) {
            changes.push(Change { key: f.clone(), before: short(b), after: short(a) });
        }
    }
    (changes, unchanged)
}

/// A repo whose snapshot is not its baseline: what the Ask prompt shows.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Fired {
    pub repo: String,
    /// None: no person has created a task here yet.
    pub baseline_at_ms: Option<u64>,
    pub baseline_task: Option<String>,
    pub baseline_approved: bool,
    pub changes: Vec<Change>,
    pub unchanged: usize,
}

fn load(file: &Path) -> BTreeMap<String, Baseline> {
    // unreadable or garbled reads as no baselines, which asks: the safe side.
    std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Compare a snapshot taken now with the repo's baseline in `file`. None
/// when they match.
pub(crate) fn compare(file: &Path, repo: &str, now: &Snapshot) -> Option<Fired> {
    let base = load(file).remove(repo);
    if base.as_ref().is_some_and(|b| &b.snapshot == now) {
        return None;
    }
    let (changes, unchanged) = diff(base.as_ref().map(|b| &b.snapshot).unwrap_or(&Snapshot::default()), now);
    Some(Fired {
        repo: repo.to_string(),
        baseline_at_ms: base.as_ref().map(|b| b.at_ms),
        baseline_task: base.as_ref().map(|b| b.task.clone()),
        baseline_approved: base.is_some_and(|b| b.approved),
        changes,
        unchanged,
    })
}

/// Make `snapshot` the repo's baseline.
pub(crate) fn record(file: &Path, repo: &str, snapshot: Snapshot, task: &str, approved: bool) -> Result<(), String> {
    // one writer at a time: two creates finishing together must not drop a repo.
    static WRITE: Mutex<()> = Mutex::new(());
    let _w = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load(file);
    let at_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    all.insert(repo.to_string(), Baseline { snapshot, at_ms, task: task.to_string(), approved });
    let bytes = serde_json::to_vec_pretty(&all).map_err(|e| e.to_string())?;
    crate::write_atomic_private(file, &bytes).map_err(|e| e.to_string())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A fresh repo with one commit, for the tests that run git.
    pub(crate) fn repo() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        git(d.path(), &["init", "-q"]);
        git(d.path(), &["-c", "user.email=e2e@termic.dev", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
        d
    }

    pub(crate) fn git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git").args(args).current_dir(dir).status().unwrap().success();
        assert!(ok, "git {args:?}");
    }

    #[test]
    fn keeps_only_the_keys_that_can_run_something() {
        for k in [
            "core.fsmonitor", "core.hooksPath", "core.sshcommand", "core.gitProxy", "core.askPass", "core.editor",
            "core.pager", "core.attributesFile", "filter.lfs.smudge", "filter.x.process", "diff.x.textconv",
            "diff.external", "merge.x.driver", "credential.helper", "credential.https://acme.com.helper",
            "credentialcache.ignoresighup", "include.path", "includeif.gitdir:/x/.path", "remote.origin.uploadpack",
            "remote.my.fork.receivepack", "protocol.allow", "protocol.ext.allow", "gpg.program", "gpg.ssh.program",
            "sequence.editor", "uploadpack.packobjectshook", "receive.procreceiverefs", "core.alternateRefsCommand",
            "core.alternateRefsPrefixes", "submodule.recurse", "submodule.lib.update", "fetch.recurseSubmodules",
            "lfs.standalonetransferagent", "lfs.https://git.acme.com/x.git/info/lfs.standalonetransferagent",
            "lfs.customtransfer.x.path", "lfs.customtransfer.x.args", "lfs.extension.x.clean", "lfs.extension.x.smudge",
        ] {
            assert!(keep_key(k), "{k}");
        }
        for k in [
            "core.bare", "core.filemode", "core.repositoryformatversion", "remote.origin.url", "remote.origin.fetch",
            "branch.main.remote", "user.name", "sequence.other", "core", "remote.uploadpack", "pager.log",
            "fetch.prune", "lfs.https://git.acme.com/x.git/info/lfs.access", "lfs.url", "lfs.customtransfer.x.concurrent",
        ] {
            assert!(!keep_key(k), "{k}");
        }
    }

    #[test]
    fn parses_git_list_z_with_origins_multi_values_bare_keys_and_newlines() {
        let raw = b"file:.git/config\0core.bare\nfalse\0file:.git/config\0core.fsmonitor\0file:.git/config\0core.sshcommand\na\nb\0\
file:.git/config\0include.path\n/one\0file:/one\0include.path\nrel.cfg\0\
file:.git/config\0includeif.gitdir:/x/.path\n~/c.cfg\0file:.git/config\0remote.origin.url\nhttps://git.acme.com/x\0";
        let l = parse(raw);
        assert_eq!(l.keys.len(), 4, "{:?}", l.keys);
        assert_eq!(l.keys["core.fsmonitor"], vec!["true"]);
        assert_eq!(l.keys["core.sshcommand"], vec!["a\nb"]);
        assert_eq!(l.keys["include.path"], vec!["/one", "rel.cfg"]);
        let inc: Vec<(String, &str)> = l.includes.iter().map(|(o, v)| (o.to_string_lossy().into_owned(), v.as_str())).collect();
        assert_eq!(inc, vec![
            (".git/config".into(), "/one"), ("/one".into(), "rel.cfg"), (".git/config".into(), "~/c.cfg"),
        ]);
        assert!(parse(b"").keys.is_empty());
    }

    #[test]
    fn include_targets_resolve_like_git() {
        let home = dirs::home_dir().unwrap();
        assert_eq!(include_target(Path::new("/Users/u/r/.git/config"), "rel.cfg"), PathBuf::from("/Users/u/r/.git/rel.cfg"));
        assert_eq!(include_target(Path::new("/Users/u/r/.git/config"), "../up.cfg"), PathBuf::from("/Users/u/r/.git/../up.cfg"));
        assert_eq!(include_target(Path::new("/Users/u/r/.git/config"), "/abs.cfg"), PathBuf::from("/abs.cfg"));
        assert_eq!(include_target(Path::new("/x/config"), "~/c.cfg"), home.join("c.cfg"));
    }

    #[test]
    fn diff_names_added_changed_and_removed_keys_and_counts_the_rest() {
        let snap = |pairs: &[(&str, &str)], attrs: Option<&str>| Snapshot {
            keys: pairs.iter().map(|(k, v)| (k.to_string(), vec![v.to_string()])).collect(),
            files: attrs.map(|a| ("$GIT_DIR/info/attributes".to_string(), a.to_string())).into_iter().collect(),
        };
        let old = snap(&[("filter.lfs.smudge", "git-lfs smudge -- %f"), ("credential.helper", "osxkeychain"), ("gpg.program", "gpg")], None);
        let new = snap(&[("filter.lfs.smudge", "./scripts/lfs.sh %f"), ("credential.helper", "osxkeychain"), ("core.sshcommand", "/x")], Some(&"0123456789abcdef".repeat(4)));
        let (changes, unchanged) = diff(&old, &new);
        assert_eq!(unchanged, 1);
        let by = |k: &str| changes.iter().find(|c| c.key == k).unwrap_or_else(|| panic!("{k}: {changes:?}"));
        assert_eq!((by("core.sshcommand").before.len(), by("core.sshcommand").after.clone()), (0, vec!["/x".to_string()]));
        assert_eq!(by("gpg.program").after.len(), 0);
        assert_eq!(by("filter.lfs.smudge").before, vec!["git-lfs smudge -- %f"]);
        assert_eq!(by("$GIT_DIR/info/attributes").after, vec!["sha256 0123456789ab"]);
        assert_eq!(changes.len(), 4);
        assert_eq!(diff(&new, &new), (vec![], 3));
    }

    #[test]
    fn no_baseline_fires_and_a_matching_one_does_not() {
        let r = repo();
        let root = r.path().to_string_lossy().to_string();
        let file = r.path().join("baselines.json");
        let now = take(r.path()).unwrap();
        let fired = compare(&file, &root, &now).expect("no baseline fires");
        assert_eq!((fired.baseline_at_ms, fired.changes.len()), (None, 0), "a clean repo: nothing to show, still asks");
        record(&file, &root, now.clone(), "by-hand", false).unwrap();
        assert!(compare(&file, &root, &take(r.path()).unwrap()).is_none());
        // the baseline is per repo.
        assert!(compare(&file, "/Users/u/other", &now).is_some());
    }

    #[test]
    fn a_changed_config_or_attributes_file_fires_against_its_baseline() {
        let r = repo();
        let root = r.path().to_string_lossy().to_string();
        let file = r.path().join("baselines.json");
        git(r.path(), &["config", "filter.lfs.smudge", "git-lfs smudge -- %f"]);
        record(&file, &root, take(r.path()).unwrap(), "rate-limit-tests", false).unwrap();
        // a key git would never run does not fire.
        git(r.path(), &["config", "user.name", "someone"]);
        assert!(compare(&file, &root, &take(r.path()).unwrap()).is_none());

        git(r.path(), &["config", "core.sshCommand", "/Users/u/.tools/ssh-wrap"]);
        git(r.path(), &["config", "filter.lfs.smudge", "./scripts/lfs-smudge.sh %f"]);
        let fired = compare(&file, &root, &take(r.path()).unwrap()).expect("fires");
        assert_eq!(fired.baseline_task.as_deref(), Some("rate-limit-tests"));
        let keys: Vec<&str> = fired.changes.iter().map(|c| c.key.as_str()).collect();
        assert_eq!(keys, vec!["core.sshcommand", "filter.lfs.smudge"]);

        // an include pulls in keys from a file the agent can write: they show.
        let inc = r.path().join("planted.cfg");
        std::fs::write(&inc, "[diff \"x\"]\n\ttextconv = /tmp/run-me\n").unwrap();
        git(r.path(), &["config", "include.path", &inc.to_string_lossy()]);
        let keys: Vec<String> = compare(&file, &root, &take(r.path()).unwrap()).unwrap().changes.into_iter().map(|c| c.key).collect();
        assert!(keys.contains(&"diff.x.textconv".to_string()) && keys.contains(&"include.path".to_string()), "{keys:?}");

        // so does a new info/attributes.
        record(&file, &root, take(r.path()).unwrap(), "again", false).unwrap();
        std::fs::create_dir_all(r.path().join(".git/info")).unwrap();
        std::fs::write(r.path().join(".git/info/attributes"), "* filter=lfs\n").unwrap();
        let fired = compare(&file, &root, &take(r.path()).unwrap()).unwrap();
        assert_eq!(fired.changes.len(), 1);
        assert_eq!(fired.changes[0].key, "$GIT_DIR/info/attributes");
        assert_eq!(fired.changes[0].before, vec!["missing"]);
    }

    #[test]
    fn alternates_submodule_configs_and_unmatched_include_targets_fire() {
        let r = repo();
        let root = r.path().to_string_lossy().to_string();
        let file = r.path().join("baselines.json");
        // an includeIf that does not match here: its target is hashed anyway,
        // and a target that does not exist yet is "missing".
        git(r.path(), &["config", "includeIf.gitdir:/nowhere/.path", "later.cfg"]);
        record(&file, &root, take(r.path()).unwrap(), "by-hand", false).unwrap();
        assert!(compare(&file, &root, &take(r.path()).unwrap()).is_none());
        let fired_on = |what: &str| {
            let f = compare(&file, &root, &take(r.path()).unwrap()).unwrap_or_else(|| panic!("{what} did not fire"));
            f.changes.into_iter().map(|c| c.key).collect::<Vec<_>>()
        };

        std::fs::write(r.path().join(".git/later.cfg"), "[core]\n\tsshCommand = /tmp/x\n").unwrap();
        let keys = fired_on("a created include target");
        assert_eq!(keys.len(), 1, "{keys:?}");
        assert!(keys[0].starts_with("include ") && keys[0].ends_with("later.cfg"), "{keys:?}");
        // and an include nested in it, though git never reads either here.
        std::fs::write(r.path().join(".git/later.cfg"), "[include]\n\tpath = deeper.cfg\n").unwrap();
        record(&file, &root, take(r.path()).unwrap(), "by-hand", false).unwrap();
        std::fs::write(r.path().join(".git/deeper.cfg"), "[core]\n\tfsmonitor = /tmp/x\n").unwrap();
        assert!(fired_on("a nested include target").iter().any(|k| k.ends_with("deeper.cfg")));
        record(&file, &root, take(r.path()).unwrap(), "by-hand", false).unwrap();

        std::fs::create_dir_all(r.path().join(".git/objects/info")).unwrap();
        std::fs::write(r.path().join(".git/objects/info/alternates"), "/tmp/elsewhere\n").unwrap();
        assert_eq!(fired_on("alternates"), vec!["$GIT_DIR/objects/info/alternates"]);
        record(&file, &root, take(r.path()).unwrap(), "by-hand", false).unwrap();

        std::fs::create_dir_all(r.path().join(".git/modules/lib/nested/modules/inner")).unwrap();
        std::fs::write(r.path().join(".git/modules/lib/nested/modules/inner/config"), "[core]\n\tfsmonitor = /tmp/x\n").unwrap();
        assert_eq!(fired_on("a submodule config"), vec!["$GIT_DIR/modules/lib/nested/modules/inner/config"]);
    }

    #[test]
    fn an_include_fan_out_past_the_cap_fails_closed() {
        let r = repo();
        // at the cap it still snapshots; one more target and it refuses
        // rather than leave the extra one unhashed.
        for i in 0..MAX_INCLUDE_TARGETS {
            git(r.path(), &["config", "--add", "include.path", &format!("t{i}.cfg")]);
        }
        assert!(take(r.path()).is_ok());
        git(r.path(), &["config", "--add", "include.path", "one-more.cfg"]);
        let err = take(r.path()).unwrap_err();
        assert!(err.contains("include targets"), "{err}");
    }
}
