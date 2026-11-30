// repo_config.rs — the repo-root `.termic.yaml`.
//
// `.termic.yaml` is committed to the repo and shared by the termic GUI
// and (phase 2) the standalone `termic` CLI. It owns repo-shared
// behavior config: setup/run/archive scripts, the preview URL template,
// files-to-copy globs, and the agent sandbox allow-lists.
//
// SECURITY: termic always reads/writes `.termic.yaml` at the project's
// `root_path` (the user's main checkout), never a per-task
// worktree. That path is OUTSIDE every per-task sandbox, so a
// caged agent cannot write the config that gates its own sandbox.
// See `repo_config_for` in lib.rs.
//
// Plain serde round-trip via `serde_yml` — read into `RepoConfig`,
// write back. Hand-written comments are not preserved across a write;
// `HEADER` is re-emitted as the first line on every one.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const FILE_NAME: &str = ".termic.yaml";

/// First line of every `.termic.yaml` termic writes. The file lands in a
/// team's repo, where most readers have never heard of termic, so it says
/// what wrote it and where to look. Written by `save`, the only writer, so a
/// scaffold and every later edit from the UI both carry it.
pub const HEADER: &str = "# Termic repo config: https://termic.dev\n";

/// Which sandbox allow-list a write targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AllowKind {
    Host,
    Path,
}

// ───────────────────────────── schema ─────────────────────────────

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct RepoConfig {
    pub version: u32,
    pub scripts: RepoScripts,
    pub sandbox: RepoSandbox,
    /// Glob patterns hidden from the "All files" tree for this repo
    /// (team-shared, committed). Matched against each entry's name and
    /// its task-relative path. Unioned with the user's personal
    /// `Settings.file_tree_exclude`. `.git` is always hidden regardless.
    #[serde(deserialize_with = "de_vec")]
    pub exclude: Vec<String>,
    /// Extra named ports (GH #196), team-shared. Each entry is an env
    /// var NAME (e.g. `API_PORT`); every new task gets a unique port
    /// per name, frozen into the task at creation. Names are used
    /// verbatim, no prefixing. Values are allocated per task, so this
    /// list carries names only.
    #[serde(deserialize_with = "de_vec")]
    pub extra_named_ports: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct RepoScripts {
    pub setup: String,
    pub run: String,
    pub archive: String,
    /// Preview URL template — same `$PORT` / `$TERMIC_PORT` expansion
    /// as the project's legacy `preview_url`.
    pub preview_url: String,
    /// Globs copied from the repo root into each new task worktree.
    #[serde(deserialize_with = "de_vec")]
    pub files_to_copy: Vec<String>,
    /// Extra named run commands, team-shared (GH #124). Surfaced in the
    /// RunControls dropdown alongside the personal `Project.run_scripts`.
    /// Distinct from the single primary `run` above (the Run button).
    #[serde(deserialize_with = "de_vec")]
    pub run_scripts: Vec<RunCommand>,
}

/// One named extra run command. Mirrors the TS `RunCommand`. `command` is
/// a freeform shell line; `label` names the menu entry / run tab.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct RunCommand {
    pub label: String,
    pub command: String,
    /// Where this command's server answers (#479), `$TERMIC_PORT` and named
    /// ports expanded per task. Empty: no preview, and nothing written.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub preview_url: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct RepoSandbox {
    /// New tasks of this repo start sandboxed when true.
    pub enabled_by_default: bool,
    /// Extra allowed-host regexes for the per-task network proxy,
    /// on top of the built-in per-CLI + package-registry allow-list.
    #[serde(deserialize_with = "de_vec")]
    pub allowed_hosts: Vec<String>,
    /// Extra writable paths, on top of the built-in defaults. `$HOME`
    /// and `$WORKSPACE` tokens are expanded at spawn time.
    #[serde(deserialize_with = "de_vec")]
    pub allowed_paths: Vec<String>,
}

/// Deserialize a list that may be written as YAML null (`key:` with no
/// value) into an empty `Vec`. Plain `#[serde(default)]` only covers an
/// absent key, not an explicit null.
fn de_vec<'de, D, T>(d: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(d)?.unwrap_or_default())
}

// ───────────────────────────── load ─────────────────────────────

/// Read `<repo_root>/.termic.yaml`. `Ok(None)` = file absent (fine —
/// the project falls back to legacy `projects.json` fields). `Err` =
/// the file exists but is malformed; callers surface that to the user.
pub fn load(repo_root: &Path) -> Result<Option<RepoConfig>> {
    let path = repo_root.join(FILE_NAME);
    // A server project's repo: read the file on the box (server_projects.rs).
    if let Some(server) = crate::server_projects::server_for_path(repo_root) {
        let (code, out, _) = crate::server_projects::exec_on(&server, repo_root, &["cat", "--", FILE_NAME], &[])
            .map_err(|e| anyhow::anyhow!(e))?;
        if code != 0 {
            return Ok(None);
        }
        let text = String::from_utf8_lossy(&out);
        let cfg: RepoConfig = serde_yml::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
        return Ok(Some(cfg));
    }
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let cfg: RepoConfig =
        serde_yml::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
    Ok(Some(cfg))
}

/// Best-effort load for the spawn hot path — never fails, yields an
/// empty config when the file is missing or malformed.
pub fn load_or_default(repo_root: &Path) -> RepoConfig {
    load(repo_root).ok().flatten().unwrap_or_default()
}

// ───────────────────────────── write ─────────────────────────────

/// Write `cfg` to `<repo_root>/.termic.yaml`.
pub fn save(repo_root: &Path, cfg: &RepoConfig) -> Result<()> {
    let mut cfg = cfg.clone();
    if cfg.version == 0 {
        cfg.version = 1;
    }
    let raw = serde_yml::to_string(&cfg).context("serialize .termic.yaml")?;
    let text = format!("{HEADER}{}", indent_block_sequences(&raw));
    let path = repo_root.join(FILE_NAME);
    // A server project's repo: write it on the box (temp file, renamed over).
    if let Some(server) = crate::server_projects::server_for_path(repo_root) {
        let (code, _, err) = crate::server_projects::exec_with_stdin(
            &server, repo_root,
            &["sh", "-c", crate::BOX_WRITE_SH, "sh", FILE_NAME],
            &[], Some(text.as_bytes()),
        ).map_err(|e| anyhow::anyhow!(e))?;
        if code != 0 {
            anyhow::bail!("write {}: {}", path.display(), err.trim());
        }
        return Ok(());
    }
    crate::write_atomic(&path, text.as_bytes()).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

/// serde_yml places block-sequence items at the same indentation as their
/// parent key. This post-processor indents them by parent_indent + 2 so
/// the output looks like:
///
/// ```yaml
/// allowed_hosts:
///   - api.example.com
/// ```
///
/// instead of:
///
/// ```yaml
/// allowed_hosts:
/// - api.example.com
/// ```
fn indent_block_sequences(yaml: &str) -> String {
    let mut result: Vec<String> = Vec::new();
    // Marks, per emitted line, whether it is sequence content (a `- ` item
    // or a continuation line of a map-valued item). Used so the parent-key
    // search skips over an item's own body.
    let mut is_seq: Vec<bool> = Vec::new();
    // The active sequence item being emitted: (dash's original indent, the
    // extra indent we added to it). Continuation lines — the further-indented
    // map fields of a `- label:` item — get the SAME shift so the map stays
    // aligned; without this a multi-line item like `run_scripts` produces
    // invalid YAML.
    let mut active: Option<(usize, usize)> = None;
    for line in yaml.lines() {
        let trimmed = line.trim_start();
        let raw_indent = line.len() - trimmed.len();
        let is_dash = trimmed.starts_with("- ") || trimmed == "-";
        let is_cont = !is_dash
            && !trimmed.is_empty()
            && active.map_or(false, |(dash_indent, _)| raw_indent > dash_indent);
        if is_dash {
            // Parent key indent = the nearest previous line that ISN'T part
            // of a sequence item's body.
            let parent_indent = result
                .iter()
                .zip(is_seq.iter())
                .rev()
                .find(|(l, seq)| !**seq && !l.trim_start().is_empty())
                .map(|(l, _)| l.len() - l.trim_start().len())
                .unwrap_or(0);
            let target = parent_indent + 2;
            let extra = target.saturating_sub(raw_indent);
            active = Some((raw_indent, extra));
            result.push(format!("{}{}", " ".repeat(extra), line));
            is_seq.push(true);
        } else if is_cont {
            let extra = active.map(|(_, e)| e).unwrap_or(0);
            result.push(format!("{}{}", " ".repeat(extra), line));
            is_seq.push(true);
        } else {
            if !trimmed.is_empty() {
                active = None;
            }
            result.push(line.to_string());
            is_seq.push(false);
        }
    }
    let mut out = result.join("\n");
    if yaml.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// Write a fresh `.termic.yaml` if the repo has none. No-op when one
/// already exists. Returns `true` if a file was created.
pub fn scaffold(repo_root: &Path) -> Result<bool> {
    if repo_root.join(FILE_NAME).exists() {
        return Ok(false);
    }
    save(repo_root, &RepoConfig::default())?;
    Ok(true)
}

/// Append `value` to the repo's `.termic.yaml` sandbox allow-list,
/// creating the file if absent. No-op if already present.
pub fn add_allowed(repo_root: &Path, kind: AllowKind, value: &str) -> Result<()> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(());
    }
    let mut cfg = load_or_default(repo_root);
    let list = match kind {
        AllowKind::Host => &mut cfg.sandbox.allowed_hosts,
        AllowKind::Path => &mut cfg.sandbox.allowed_paths,
    };
    if list.iter().any(|v| v == value) {
        return Ok(());
    }
    list.push(value.to_string());
    save(repo_root, &cfg)
}

/// Drop `value` from the repo's `.termic.yaml` sandbox allow-list: the undo
/// of [`add_allowed`]. No-op when the file or the entry is absent, so an
/// undo never creates the file.
pub fn remove_allowed(repo_root: &Path, kind: AllowKind, value: &str) -> Result<()> {
    let value = value.trim();
    let Some(mut cfg) = load(repo_root)? else { return Ok(()) };
    let list = match kind {
        AllowKind::Host => &mut cfg.sandbox.allowed_hosts,
        AllowKind::Path => &mut cfg.sandbox.allowed_paths,
    };
    let before = list.len();
    list.retain(|v| v != value);
    if list.len() == before {
        return Ok(());
    }
    save(repo_root, &cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_allowed_undoes_add_and_never_creates_the_file() {
        let dir = tempfile::tempdir().unwrap();
        remove_allowed(dir.path(), AllowKind::Host, "api.acme.com").unwrap();
        assert!(!dir.path().join(FILE_NAME).exists());
        add_allowed(dir.path(), AllowKind::Host, "api.acme.com").unwrap();
        add_allowed(dir.path(), AllowKind::Path, "$HOME/.cache").unwrap();
        remove_allowed(dir.path(), AllowKind::Host, "api.acme.com").unwrap();
        let cfg = load(dir.path()).unwrap().unwrap();
        assert!(cfg.sandbox.allowed_hosts.is_empty());
        assert_eq!(cfg.sandbox.allowed_paths, vec!["$HOME/.cache"]);
    }

    #[test]
    fn every_write_starts_with_the_header_comment() {
        let dir = tempfile::tempdir().unwrap();
        let read = || std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap();
        assert!(scaffold(dir.path()).unwrap());
        let first = read();
        assert!(first.starts_with("# "), "{first}");
        assert_eq!(first.lines().next().unwrap(), HEADER.trim_end());
        assert!(HEADER.contains("https://termic.dev"));
        // A later save rewrites the file: still one header, still first.
        add_allowed(dir.path(), AllowKind::Host, "api.acme.com").unwrap();
        let again = read();
        assert!(again.starts_with(HEADER), "{again}");
        assert_eq!(again.matches("termic.dev").count(), 1);
        // And the comment does not get in the way of reading it back.
        assert_eq!(load(dir.path()).unwrap().unwrap().sandbox.allowed_hosts, vec!["api.acme.com"]);
    }

    #[test]
    fn save_load_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        let cfg = RepoConfig {
            scripts: RepoScripts {
                setup: "npm install\nnpm test".into(),
                run: "npm run dev".into(),
                files_to_copy: vec![".env".into(), ".env.local".into()],
                run_scripts: vec![
                    RunCommand { label: "Build".into(), command: "./build.sh".into(), preview_url: "https://localhost:$TERMIC_PORT/x".into() },
                    RunCommand { label: "Build prod".into(), command: "npm run build:prod".into(), ..Default::default() },
                ],
                ..Default::default()
            },
            ..Default::default()
        };
        save(p, &cfg).unwrap();
        let reloaded = load(p).unwrap().unwrap();
        assert_eq!(reloaded.scripts.setup, "npm install\nnpm test");
        assert_eq!(reloaded.scripts.run, "npm run dev");
        assert_eq!(reloaded.scripts.files_to_copy, vec![".env", ".env.local"]);
        assert_eq!(reloaded.scripts.run_scripts.len(), 2);
        assert_eq!(reloaded.scripts.run_scripts[0].label, "Build");
        assert_eq!(reloaded.scripts.run_scripts[1].command, "npm run build:prod");
        assert_eq!(reloaded.scripts.run_scripts[0].preview_url, "https://localhost:$TERMIC_PORT/x");
        assert_eq!(reloaded.scripts.run_scripts[1].preview_url, "");
        let raw = std::fs::read_to_string(p.join(".termic.yaml")).unwrap();
        assert_eq!(raw.matches("preview_url: https").count(), 1, "a command without one writes none:\n{raw}");
    }

    #[test]
    fn extra_named_ports_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        let cfg = RepoConfig {
            extra_named_ports: vec!["API_PORT".into(), "DB_PORT".into()],
            ..Default::default()
        };
        save(p, &cfg).unwrap();
        let reloaded = load(p).unwrap().unwrap();
        assert_eq!(reloaded.extra_named_ports, vec!["API_PORT", "DB_PORT"]);
    }

    #[test]
    fn extra_named_ports_null_tolerant() {
        // `extra_named_ports:` with no value must load as empty, not error.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE_NAME), "version: 1\nextra_named_ports:\n").unwrap();
        let cfg = load(dir.path()).unwrap().unwrap();
        assert!(cfg.extra_named_ports.is_empty());
    }

    #[test]
    fn add_allowed_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        add_allowed(p, AllowKind::Host, "api.example.com").unwrap();
        add_allowed(p, AllowKind::Host, "api.example.com").unwrap();
        add_allowed(p, AllowKind::Path, "$HOME/.cache").unwrap();
        let cfg = load(p).unwrap().unwrap();
        assert_eq!(cfg.sandbox.allowed_hosts, vec!["api.example.com"]);
        assert_eq!(cfg.sandbox.allowed_paths, vec!["$HOME/.cache"]);
    }
}
