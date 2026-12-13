//! Claude's per-session account owner, kept in step with account switching.
//!
//! Claude 2.1.34x writes a `session-owner` record (`accountUuid`,
//! `organizationUuid`) into every transcript and, on `--resume`, compares the
//! LAST one with the signed-in account. A mismatch stops the agent on "This
//! session belongs to another account" (exit / change login / copy to the
//! other account). Termic's account switch resumes the same session on
//! another login by design (`agent_dirs::shared_config_entries` shares the
//! transcripts), so every switch hit that screen.
//!
//! Measured on 2.1.346: appending one `session-owner` record for the account
//! about to run makes the resume go straight through, same session id, and a
//! turn then reaches the API on that account; switching back works the same
//! way. Claude's own "Copy to X and continue" instead branches into a new
//! session id, which would lose the id Termic resumes by.

use serde_json::Value;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// The signed-in account of a claude config, from its `.claude.json`:
/// `(accountUuid, organizationUuid)`. None when signed out.
pub fn account_of(claude_json: &Path) -> Option<(String, String)> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(claude_json).ok()?).ok()?;
    let o = v.get("oauthAccount")?;
    let acc = o.get("accountUuid")?.as_str()?.to_string();
    let org = o.get("organizationUuid").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    (!acc.is_empty()).then_some((acc, org))
}

/// The transcript `<projects>/<any project dir>/<sid>.jsonl`.
fn transcript(projects: &Path, sid: &str) -> Option<PathBuf> {
    std::fs::read_dir(projects).ok()?.flatten().map(|e| e.path().join(format!("{sid}.jsonl"))).find(|p| p.is_file())
}

/// The account of the transcript's last `session-owner` record. Read from the
/// end: transcripts run to tens of megabytes and claude repeats the record on
/// most turns, so the tail almost always has it.
fn last_owner(path: &Path) -> Option<String> {
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    for window in [1u64 << 20, len] {
        let start = len.saturating_sub(window);
        f.seek(SeekFrom::Start(start)).ok()?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).ok()?;
        let text = String::from_utf8_lossy(&buf);
        let found = text.lines().rev().filter(|l| l.contains("\"session-owner\"")).find_map(|l| {
            let v: Value = serde_json::from_str(l).ok()?;
            (v.get("type")?.as_str()? == "session-owner").then(|| v.get("accountUuid")?.as_str().map(str::to_string))?
        });
        if found.is_some() || start == 0 {
            return found;
        }
    }
    None
}

/// Before resuming `sid` under the config at `config_dir` (whose identity is in
/// `claude_json`), record that account as the session's owner if another one
/// owns it. A transcript with no owner record, or a signed-out config, is left
/// alone: claude asks nothing there. Returns whether it wrote.
pub fn claim(config_dir: &Path, claude_json: &Path, sid: &str) -> bool {
    let Some((acc, org)) = account_of(claude_json) else { return false };
    let Some(path) = transcript(&config_dir.join("projects"), sid) else { return false };
    match last_owner(&path) {
        Some(owner) if owner != acc => {}
        _ => return false,
    }
    let line = serde_json::json!({
        "type": "session-owner", "accountUuid": acc, "organizationUuid": org, "via": "login", "sessionId": sid,
    });
    let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(&path) else { return false };
    f.write_all(format!("{line}\n").as_bytes()).is_ok()
}

/// The session id in a claude argv's `--resume <id>`, if any.
/// Split on whitespace too: a spawn wrapped in `sh -c` carries it in one arg.
pub fn resumed_session(args: &[String]) -> Option<&str> {
    let words: Vec<&str> = args.iter().flat_map(|a| a.split_whitespace()).collect();
    let i = words.iter().position(|a| *a == "--resume")?;
    words.get(i + 1).copied().filter(|s| !s.starts_with('-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(acc: &str) -> String {
        format!("{{\"type\":\"session-owner\",\"accountUuid\":\"{acc}\",\"organizationUuid\":\"o\",\"via\":\"login\",\"sessionId\":\"s1\"}}\n")
    }

    fn setup(transcript_body: &str, signed_in: Option<&str>) -> (tempfile::TempDir, PathBuf, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let cfg = d.path().join("cfg");
        std::fs::create_dir_all(cfg.join("projects/-repo")).unwrap();
        std::fs::write(cfg.join("projects/-repo/s1.jsonl"), transcript_body).unwrap();
        let json = d.path().join(".claude.json");
        if let Some(a) = signed_in {
            std::fs::write(&json, format!("{{\"oauthAccount\":{{\"accountUuid\":\"{a}\",\"organizationUuid\":\"org-{a}\"}}}}")).unwrap();
        }
        (d, cfg, json)
    }

    fn owners(cfg: &Path) -> Vec<String> {
        std::fs::read_to_string(cfg.join("projects/-repo/s1.jsonl")).unwrap().lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|v| v["type"] == "session-owner")
            .map(|v| v["accountUuid"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn a_session_owned_by_another_account_is_claimed_once() {
        let body = owner("a") + "{\"type\":\"user\"}\n" + &owner("a");
        let (_d, cfg, json) = setup(&body, Some("b"));
        assert!(claim(&cfg, &json, "s1"));
        assert_eq!(owners(&cfg), ["a", "a", "b"]);
        // Already ours now: nothing more is written.
        assert!(!claim(&cfg, &json, "s1"));
        assert_eq!(owners(&cfg).len(), 3);
    }

    #[test]
    fn its_own_session_no_owner_record_or_signed_out_is_left_alone() {
        let (_d, cfg, json) = setup(&owner("b"), Some("b"));
        assert!(!claim(&cfg, &json, "s1"));
        let (_d, cfg, json) = setup("{\"type\":\"user\"}\n", Some("b"));
        assert!(!claim(&cfg, &json, "s1"));
        let (_d, cfg, json) = setup(&owner("a"), None);
        assert!(!claim(&cfg, &json, "s1"));
        assert!(!claim(&cfg, &json, "missing"));
    }

    #[test]
    fn the_resume_id_is_read_from_the_argv() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(resumed_session(&a(&["--resume", "s1", "--x"])), Some("s1"));
        assert_eq!(resumed_session(&a(&["--resume"])), None);
        assert_eq!(resumed_session(&a(&["--resume", "--x"])), None);
        assert_eq!(resumed_session(&a(&["--session-id", "s1"])), None);
        assert_eq!(resumed_session(&a(&["-c", "claude --resume s1 --verbose"])), Some("s1"));
    }
}
