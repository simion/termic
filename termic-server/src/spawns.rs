//! How each task's agent was last started, so this box can start it again
//! with no desktop around: a phone sends to a task whose agent ended, or
//! presses Start (docs/remote.md, "A phone straight to a server").
//!
//! The desktop alone knows how an agent is started (its registry, the
//! task's settings), so nothing is decided here: the last `pty_open` of
//! `<task>:agent` is kept as it came, and replayed with the one change that
//! makes it continue the conversation instead of opening a second one.
//! `spawns.json` is 0600 like everything in the data dir: an agent's
//! environment can hold the keys it signs in with.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::state::TaskRec;
use crate::util;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Spawn {
    pub cwd: String,
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
}

pub struct Spawns {
    path: PathBuf,
    map: Mutex<HashMap<String, Spawn>>,
}

impl Spawns {
    pub fn load(dir: &Path) -> Spawns {
        let path = dir.join("spawns.json");
        let map = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Spawns { path, map: Mutex::new(map) }
    }

    pub fn get(&self, task: &str) -> Option<Spawn> {
        self.map.lock().unwrap().get(task).cloned()
    }

    /// Remember `task`'s last start, and forget tasks not in `known`.
    pub fn put(&self, task: &str, s: Spawn, known: &[String]) {
        let mut m = self.map.lock().unwrap();
        m.retain(|id, _| known.contains(id));
        if m.get(task) == Some(&s) {
            return;
        }
        m.insert(task.to_string(), s);
        let r = serde_json::to_vec(&*m).map_err(std::io::Error::other).and_then(|b| util::write_private(&self.path, &b));
        if let Err(e) = r {
            util::log(&format!("could not save spawns.json: {e}"));
        }
    }
}

/// The value after `flag` in `argv` (`--flag v` or `--flag=v`).
fn value_of<'a>(argv: &'a [String], flag: &str) -> Option<&'a str> {
    argv.iter().enumerate().find_map(|(i, a)| {
        if a == flag {
            return argv.get(i + 1).map(String::as_str);
        }
        a.strip_prefix(flag)?.strip_prefix('=')
    })
}

/// `argv` without `flag` and its value.
fn without(argv: &[String], flag: &str) -> Vec<String> {
    let mut out = Vec::with_capacity(argv.len());
    let mut skip = false;
    for a in argv {
        if std::mem::take(&mut skip) {
            continue;
        }
        if a == flag {
            skip = true;
        } else if !a.strip_prefix(flag).is_some_and(|r| r.starts_with('=')) {
            out.push(a.clone());
        }
    }
    out
}

/// The Claude session this start opened or resumed.
pub fn claude_session(s: &Spawn) -> Option<&str> {
    value_of(&s.argv, "--session-id").or_else(|| value_of(&s.argv, "--resume")).filter(|id| util::valid_task_id(id))
}

/// Where Claude keeps the conversations of `cwd`, for an agent started with
/// `env` (an account's own config dir).
pub fn claude_dir(env: &[(String, String)], cwd: &str) -> PathBuf {
    let base = env.iter().find(|(k, _)| k == "CLAUDE_CONFIG_DIR").map(|(_, v)| PathBuf::from(v)).unwrap_or_else(|| util::home().join(".claude"));
    base.join("projects").join(termic_remote::transcript::claude_project_dir_name(cwd))
}

/// The argv that starts `t`'s agent again. `fresh`: a new conversation.
/// Otherwise it continues the last one: by id for Claude, by folder for the
/// agents that only know "the latest here", and only where the folder is the
/// task's own (a shared checkout's latest may be another task's).
pub fn again(t: &TaskRec, s: &Spawn, fresh: bool) -> Vec<String> {
    let argv = &s.argv;
    let has = |x: &str| argv.iter().any(|a| a == x);
    match t.agent.as_str() {
        "claude" => {
            if fresh {
                let mut v = without(&without(argv, "--session-id"), "--resume");
                v.retain(|a| a != "--continue" && a != "-c");
                v.extend(["--session-id".into(), util::uuid()]);
                return v;
            }
            match value_of(argv, "--session-id") {
                // Claude refuses an id that exists, and cannot resume one it
                // never wrote (an agent closed before its first message).
                Some(id) if claude_dir(&s.env, &s.cwd).join(format!("{id}.jsonl")).exists() => {
                    let mut v = without(argv, "--session-id");
                    v.extend(["--resume".into(), id.to_string()]);
                    v
                }
                _ => argv.clone(),
            }
        }
        "codex" if fresh => match argv.iter().position(|a| a == "resume") {
            Some(i) => argv[..i].to_vec(),
            None => argv.clone(),
        },
        "codex" if !has("resume") && !t.is_main_checkout => argv.iter().cloned().chain(["resume".into(), "--last".into()]).collect(),
        "agy" | "antigravity" | "opencode" => {
            let mut v = argv.clone();
            if fresh {
                v.retain(|a| a != "--continue");
            } else if !t.is_main_checkout && !has("--continue") && !has("--session") {
                v.push("--continue".into());
            }
            v
        }
        _ => argv.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b6c6a52-0d5e-4b3c-9f5e-2f1f6a0c7d11";

    fn task(agent: &str, main: bool) -> TaskRec {
        TaskRec { id: "t".into(), agent: agent.into(), is_main_checkout: main, ..Default::default() }
    }
    fn spawn(argv: &[&str], cfg: &Path) -> Spawn {
        Spawn { cwd: "/srv/api".into(), argv: argv.iter().map(|s| s.to_string()).collect(), env: vec![("CLAUDE_CONFIG_DIR".into(), cfg.to_string_lossy().into())] }
    }

    #[test]
    fn claude_resumes_the_session_it_was_started_with_once_it_exists() {
        let cfg = std::env::temp_dir().join(format!("ts-spawn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cfg);
        let s = spawn(&["claude", "--model", "opus", "--session-id", ID], &cfg);
        assert_eq!(again(&task("claude", true), &s, false), s.argv, "never written: the same id mints it");
        let dir = claude_dir(&s.env, &s.cwd);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{ID}.jsonl")), "{}\n").unwrap();
        assert_eq!(again(&task("claude", true), &s, false), ["claude", "--model", "opus", "--resume", ID]);
        let resumed = spawn(&["claude", "--resume", ID], &cfg);
        assert_eq!(again(&task("claude", true), &resumed, false), resumed.argv);
        assert_eq!(claude_session(&resumed), Some(ID));
        let fresh = again(&task("claude", true), &resumed, true);
        assert_eq!(fresh[..2], ["claude", "--session-id"]);
        assert_ne!(fresh[2], ID);
        let _ = std::fs::remove_dir_all(&cfg);
    }

    #[test]
    fn a_folder_resume_is_only_for_a_folder_of_its_own() {
        let s = spawn(&["codex", "--yolo"], Path::new("/x"));
        assert_eq!(again(&task("codex", false), &s, false), ["codex", "--yolo", "resume", "--last"]);
        assert_eq!(again(&task("codex", true), &s, false), s.argv, "a shared checkout's latest is anyone's");
        let r = spawn(&["codex", "--yolo", "resume", "--last"], Path::new("/x"));
        assert_eq!(again(&task("codex", false), &r, false), r.argv);
        assert_eq!(again(&task("codex", false), &r, true), ["codex", "--yolo"]);
        assert_eq!(again(&task("agy", false), &spawn(&["agy"], Path::new("/x")), false), ["agy", "--continue"]);
        assert_eq!(again(&task("made-up", false), &spawn(&["x", "y"], Path::new("/x")), true), ["x", "y"]);
    }
}
