//! The credentials of this box: several logins per agent (claude, codex,
//! agy), which one a task runs on, and signing in to one from a phone or a
//! desktop. docs/agent-accounts.md, "On a server".
//!
//! They belong to the box. Nothing is copied from a desktop: a credential set
//! starts as an empty store wired by the code the desktop uses
//! (termic_remote::accounts), and the agent's own login, run here, fills it.
//! Every computer and phone that reaches this box sees this one list.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use termic_proto::{AccountData, AccountOp, AccountRow, AgentCredentials, Credential, CredentialOp, CredentialShare, CredentialsData, ErrorCode, ReplyData, SignIn};
use termic_remote::accounts as store;

use crate::daemon::{fail, Daemon, Fail};
use crate::pty::Pty;
use crate::state::TaskRec;
use crate::util;

/// The agents whose login can be separated and signed in to from afar.
const AGENTS: [&str; 3] = ["claude", "codex", "agy"];
/// The name of the login an agent already had here, until the user names it.
const MAIN: &str = "main";
const MAIN_LABEL: &str = "Main login";
const MAX_NAME: usize = 60;
const MAX_CODE: usize = 4096;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Entry {
    /// The extra ones, in the order they were made. `main` is always there.
    names: Vec<String>,
    labels: BTreeMap<String, String>,
    /// None: the main login.
    default: Option<String>,
    /// Per name, what the user chose to share or not (`share_items`).
    share: BTreeMap<String, HashMap<String, bool>>,
}

impl Entry {
    fn has(&self, name: &str) -> bool {
        name == MAIN || self.names.iter().any(|n| n == name)
    }
    fn label(&self, name: &str) -> String {
        self.labels.get(name).cloned().unwrap_or_else(|| if name == MAIN { MAIN_LABEL.into() } else { name.into() })
    }
    fn all(&self) -> impl Iterator<Item = &str> {
        std::iter::once(MAIN).chain(self.names.iter().map(String::as_str))
    }
}

pub struct Accounts {
    dir: PathBuf,
    map: Mutex<BTreeMap<String, Entry>>,
    /// What each task's agent was last started on.
    running: Mutex<HashMap<String, String>>,
    /// The code given to each sign-in, to leave out of what it says: a
    /// terminal echoes it.
    codes: Mutex<HashMap<String, String>>,
}

fn canon(agent: &str) -> &str {
    if agent == "antigravity" { "agy" } else { agent }
}

fn bad(m: impl Into<String>) -> Fail {
    fail(ErrorCode::BadRequest, m)
}

impl Accounts {
    pub fn load(dir: &Path) -> Accounts {
        store::set_log(util::log);
        let map = std::fs::read(dir.join("accounts.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Accounts { dir: dir.to_path_buf(), map: Mutex::new(map), running: Mutex::default(), codes: Mutex::default() }
    }

    fn entry(&self, agent: &str) -> Entry {
        self.map.lock().unwrap().get(canon(agent)).cloned().unwrap_or_default()
    }

    /// Change one agent's list, and keep it.
    fn edit<T>(&self, agent: &str, f: impl FnOnce(&mut Entry) -> Result<T, Fail>) -> Result<T, Fail> {
        let mut m = self.map.lock().unwrap();
        let mut next = m.clone();
        let r = f(next.entry(canon(agent).to_string()).or_default())?;
        let b = serde_json::to_vec_pretty(&next).map_err(|e| fail(ErrorCode::Internal, e.to_string()))?;
        util::write_private(&self.dir.join("accounts.json"), &b).map_err(|e| fail(ErrorCode::Internal, format!("could not save the credentials list: {e}")))?;
        *m = next;
        Ok(r)
    }

    fn store_dir(&self, agent: &str, name: &str) -> PathBuf {
        self.dir.join("logins").join(canon(agent)).join(store::account_slug(name))
    }

    /// The agent's config dir for a credential set.
    fn config(&self, agent: &str, name: &str) -> PathBuf {
        if name == MAIN {
            return main_config(agent);
        }
        store::config_in_store(canon(agent), &self.store_dir(agent, name))
    }

    /// The name a user means: a name, or what it is shown as.
    fn find(&self, agent: &str, name: &str) -> Option<String> {
        let e = self.entry(agent);
        let r = e.all().find(|n| *n == name).or_else(|| e.all().find(|n| e.label(n).eq_ignore_ascii_case(name) || n.eq_ignore_ascii_case(name)));
        r.map(str::to_string)
    }

    /// What a task runs on: its own `pick` while that exists, else the
    /// default.
    fn current(&self, agent: &str, pick: Option<&str>) -> String {
        let e = self.entry(agent);
        pick.into_iter().chain(e.default.as_deref()).find(|n| e.has(n)).unwrap_or(MAIN).to_string()
    }

    /// The environment that puts `agent` on `name`, its store made ready.
    /// The main login moves nothing; agy's is kept to its file there too, so
    /// a desktop session's keyring on the box does not hide it.
    fn env(&self, agent: &str, name: &str) -> Result<Vec<(String, String)>, String> {
        if name == MAIN {
            return Ok(store::login_companion_env(canon(agent)).iter().map(|(k, v)| (k.to_string(), v.to_string())).collect());
        }
        let dir = self.store_dir(agent, name);
        util::ensure_private_dir(&self.dir.join("logins")).and_then(|()| std::fs::create_dir_all(&dir)).map_err(|e| format!("{}: {e}", dir.display()))?;
        store::wire_store(canon(agent), &util::home(), &main_config(agent), None, &dir, self.entry(agent).share.get(name));
        Ok(store::login_env(canon(agent), &dir))
    }

    /// A signed-in one, by name or label.
    fn pick(&self, agent: &str, name: &str) -> Result<String, Fail> {
        let n = self.find(agent, name).ok_or_else(|| bad(format!("{agent} has no credentials called \"{name}\" on this server")))?;
        if !store::signed_in(agent, &self.config(agent, &n)) {
            return Err(bad(format!("{} is not signed in on this server yet", self.entry(agent).label(&n))));
        }
        Ok(n)
    }

    fn rows(&self, agent: &str) -> Vec<Credential> {
        let e = self.entry(agent);
        e.all()
            .map(|n| {
                let config = self.config(agent, n);
                let (email, plan) = if canon(agent) == "claude" { store::claude_identity(&config, n == MAIN) } else { (None, None) };
                let signed_in = store::signed_in(canon(agent), &config);
                Credential {
                    name: n.into(),
                    label: e.label(n),
                    main: n == MAIN,
                    signed_in,
                    is_default: e.default.as_deref().unwrap_or(MAIN) == n,
                    email: email.filter(|_| signed_in),
                    plan: plan.filter(|_| signed_in),
                    share: if n == MAIN { &[] } else { store::share_items(canon(agent)) }
                        .iter()
                        .filter(|i| i.key != "termic")
                        .map(|i| CredentialShare { key: i.key.into(), shared: store::item_shared(i, e.share.get(n)), locked: i.locked })
                        .collect(),
                }
            })
            .collect()
    }
}

/// For the agents list a phone's New task sheet shows: names, default,
/// labels. Nothing while there is only the main login to pick.
pub fn offer(d: &Daemon, id: &str) -> (Vec<String>, Option<String>, BTreeMap<String, String>) {
    let Some(agent) = agent_of(d, id) else { return Default::default() };
    let e = d.accounts.entry(agent);
    if e.names.is_empty() {
        return Default::default();
    }
    let labels = e.all().map(|n| (n.to_string(), e.label(n))).collect();
    (e.all().map(str::to_string).collect(), Some(d.accounts.current(agent, None)), labels)
}

/// The credentials a new task asked for, by name or label.
pub fn pick(d: &Daemon, id: &str, name: &str) -> Result<String, Fail> {
    let agent = agent_of(d, id).ok_or_else(|| bad(format!("{id} has no credentials to pick from")))?;
    d.accounts.pick(agent, name)
}

/// The agent's ordinary config dir on this box.
fn main_config(agent: &str) -> PathBuf {
    util::home().join(store::state_dirs(canon(agent)).first().copied().unwrap_or_default())
}

/// `env` for a start of `t`'s agent, on the credentials the task uses. Added
/// at the one place every start goes through (Daemon::spawn_pty), whoever
/// asked: a desktop, a phone, the box itself. An agent entry that names its
/// own login place (a clone with CLAUDE_CONFIG_DIR) keeps it.
pub fn start_env(d: &Daemon, claim: &str, env: &mut Vec<(String, String)>) -> Result<(), String> {
    let Some((task, tab)) = claim.split_once(':') else { return Ok(()) };
    let Some(t) = d.st.lock().unwrap().tasks.iter().find(|t| t.id == task).cloned() else { return Ok(()) };
    // Another agent's tab in the task says which it is; a shell's says none.
    let named = env.iter().find(|(k, _)| k == "TERMIC_AGENT").map(|(_, v)| v.clone());
    let Some(agent) = (match (tab, named) {
        ("agent", _) => agent_of(d, &t.agent),
        (_, Some(a)) => known(&a).ok(),
        _ => None,
    }) else {
        return Ok(());
    };
    let own = agent_of(d, &t.agent) == Some(agent);
    let name = d.accounts.current(agent, t.account.as_deref().filter(|_| own));
    let add = d.accounts.env(agent, &name)?;
    let var = store::config_relocation_env(agent);
    if env.iter().any(|(e, _)| Some(e.as_str()) == var || add.iter().any(|(k, _)| k == e)) {
        return Ok(());
    }
    if tab == "agent" {
        d.accounts.running.lock().unwrap().insert(t.id, name);
    }
    env.extend(add);
    Ok(())
}

/// Which of AGENTS `id` runs as: itself, or what it extends. None for any
/// other, and for an entry that names a login place of its own.
fn agent_of(d: &Daemon, id: &str) -> Option<&'static str> {
    let kit = d.kits.get();
    let entry = kit.agents.iter().find(|a| a.id == id);
    let agent = known(entry.map(|a| a.base.as_str()).filter(|b| !b.is_empty()).unwrap_or(id)).ok()?;
    let var = store::config_relocation_env(agent);
    let own = entry.is_some_and(|a| a.env.iter().any(|(k, v)| !v.is_empty() && (k == "HOME" || Some(k.as_str()) == var)));
    (!own).then_some(agent)
}

/// A value an agent entry was given on a computer, as that means here:
/// `~/.next-claude` is in this box's home.
pub fn expand_env(env: &mut [(String, String)]) {
    for (_, v) in env {
        if v == "~" || v.starts_with("~/") || v == "$HOME" || v.starts_with("$HOME/") {
            *v = store::expand_home(v, &util::home()).to_string_lossy().into_owned();
        }
    }
}

// ───────────────────────────── a task's own ──────────────────────────────

/// `account`: what a task runs on, and moving it. `restart`: start a running
/// agent again on the new one (a phone); a desktop does that itself.
pub fn task_account(d: &Arc<Daemon>, t: &TaskRec, op: AccountOp) -> Result<ReplyData, Fail> {
    let agent = agent_of(d, &t.agent);
    let mut restarted = false;
    let mut t = t.clone();
    match op {
        AccountOp::Show => {}
        AccountOp::Auto { .. } => return Err(fail(ErrorCode::Unsupported, "a server does not switch credentials by itself")),
        AccountOp::Use { name, stage } => {
            let agent = agent.ok_or_else(|| bad(format!("{} has no credentials to pick from", t.agent)))?;
            let pick = match (stage, name.is_empty()) {
                // A desktop clearing the task's own pick.
                (true, true) => None,
                (true, false) => Some(d.accounts.find(agent, &name).ok_or_else(|| bad(format!("{agent} has no credentials called \"{name}\" on this server")))?),
                (false, _) => Some(d.accounts.pick(agent, &name)?),
            };
            let was = d.accounts.current(agent, t.account.as_deref());
            t.account = pick.clone();
            {
                let mut st = d.st.lock().unwrap();
                st.tasks.iter_mut().find(|x| x.id == t.id).ok_or_else(|| fail(ErrorCode::NotFound, "the task is gone"))?.account = pick;
                d.save(&st);
            }
            if !stage && d.accounts.current(agent, t.account.as_deref()) != was && d.agent_pty(&t.id).is_some() {
                d.restart_agent(&t).map_err(|e| fail(ErrorCode::Internal, e))?;
                restarted = true;
            }
            d.bump();
        }
    }
    Ok(ReplyData::Account(AccountData {
        task_id: t.id.clone(),
        agent: t.agent.clone(),
        accounts: agent.map(|a| d.accounts.rows(a)).unwrap_or_default().into_iter().map(|c| AccountRow { name: c.name, label: c.label, signed_in: c.signed_in, is_default: c.is_default }).collect(),
        current: agent.map(|a| d.accounts.current(a, t.account.as_deref())),
        running: d.agent_pty(&t.id).and_then(|_| d.accounts.running.lock().unwrap().get(&t.id).cloned()),
        auto_switch: false,
        can_auto: false,
        restarted,
    }))
}

// ───────────────────────────── the box's list ────────────────────────────

/// Only the agents `agent` may name.
fn known(agent: &str) -> Result<&'static str, Fail> {
    AGENTS.into_iter().find(|a| *a == canon(agent)).ok_or_else(|| bad(format!("{agent} cannot hold several credentials on a server")))
}

pub fn run(d: &Arc<Daemon>, op: CredentialOp) -> Result<ReplyData, Fail> {
    let a = &d.accounts;
    let gone = |n: &str| bad(format!("no credentials called \"{n}\" on this server"));
    match op {
        CredentialOp::List => {}
        CredentialOp::Add { agent, name } => {
            let agent = known(&agent)?;
            let name = name.trim().to_string();
            if name.is_empty() || name.chars().count() > MAX_NAME || name.chars().any(char::is_control) {
                return Err(bad("credentials need a name (at most 60 characters)"));
            }
            // Two names with one slug would be one store.
            let slug = store::account_slug(&name);
            a.edit(agent, |e| {
                if e.all().any(|n| store::account_slug(n) == slug || e.label(n).eq_ignore_ascii_case(&name)) {
                    return Err(fail(ErrorCode::Conflict, format!("there is already something like \"{name}\" for this agent")));
                }
                e.names.push(name.clone());
                Ok(())
            })?;
            a.env(agent, &name).map_err(|e| fail(ErrorCode::Internal, e))?;
        }
        CredentialOp::Remove { agent, name } => {
            let agent = known(&agent)?;
            if name == MAIN {
                return Err(bad("the main login is the one the agent has anyway; rename it instead"));
            }
            end_sign_in(d, agent, &name);
            a.edit(agent, |e| {
                let n = e.names.len();
                e.names.retain(|x| *x != name);
                e.labels.remove(&name);
                e.share.remove(&name);
                e.default.take_if(|x| *x == name);
                if e.names.len() == n { Err(gone(&name)) } else { Ok(()) }
            })?;
            // Its store stays, as on a desktop: signing out is the agent's
            // own, and the same name finds its login again.
        }
        CredentialOp::Label { agent, name, label } => a.edit(known(&agent)?, |e| {
            let label = label.trim();
            if !e.has(&name) {
                return Err(gone(&name));
            }
            if label.chars().count() > MAX_NAME || label.chars().any(char::is_control) {
                return Err(bad("that name is too long (60 characters at most)"));
            }
            if e.all().any(|n| n != name && e.label(n).eq_ignore_ascii_case(label)) {
                return Err(fail(ErrorCode::Conflict, format!("there is already a \"{label}\" for this agent")));
            }
            if label.is_empty() || label == name {
                e.labels.remove(&name);
            } else {
                e.labels.insert(name, label.to_string());
            }
            Ok(())
        })?,
        CredentialOp::Default { agent, name } => a.edit(known(&agent)?, |e| {
            if !e.has(&name) {
                return Err(gone(&name));
            }
            e.default = Some(name).filter(|n| n != MAIN);
            Ok(())
        })?,
        CredentialOp::Share { agent, name, item, shared } => {
            let agent = known(&agent)?;
            let it = store::share_items(agent).iter().find(|i| i.key == item && !i.locked).ok_or_else(|| bad(format!("\"{item}\" cannot be changed")))?;
            a.edit(agent, |e| {
                if name == MAIN || !e.has(&name) {
                    return Err(gone(&name));
                }
                let c = e.share.entry(name.clone()).or_default();
                if shared == it.default_on {
                    c.remove(&item);
                } else {
                    c.insert(item.clone(), shared);
                }
                Ok(())
            })?;
            if shared {
                store::reshare_entries(&main_config(agent), &a.config(agent, &name), it.entries);
            }
            a.env(agent, &name).map_err(|e| fail(ErrorCode::Internal, e))?;
        }
        CredentialOp::SignIn { agent, name } => {
            let agent = known(&agent)?;
            if !a.entry(agent).has(&name) {
                return Err(gone(&name));
            }
            sign_in(d, agent, &name)?;
        }
        CredentialOp::SignInCode { agent, name, code } => {
            let code = code.trim();
            if code.is_empty() || code.len() > MAX_CODE || code.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err(bad("paste the code the sign-in page showed"));
            }
            let p = pty_of(d, known(&agent)?, &name).filter(|p| !p.exited()).ok_or_else(|| bad("that sign-in has ended; start it again"))?;
            let send = |b: &[u8]| p.input(b).map_err(|e| fail(ErrorCode::Internal, e));
            a.codes.lock().unwrap().insert(claim(known(&agent)?, &name), code.to_string());
            send(code.as_bytes())?;
            // On its own, as a person presses it: pasted with the code, an
            // agent takes it for part of the text.
            std::thread::sleep(Duration::from_millis(200));
            send(b"\r")?;
        }
        CredentialOp::SignInEnd { agent, name } => end_sign_in(d, known(&agent)?, &name),
    }
    let have = crate::create::on_path(&AGENTS.map(String::from))?;
    let agents = AGENTS.iter().zip(have).map(|(a, installed)| AgentCredentials { agent: a.to_string(), installed, credentials: d.accounts.rows(a) }).collect();
    Ok(ReplyData::Credentials(CredentialsData { agents, sign_ins: sign_ins(d) }))
}

// ───────────────────────────── signing in ────────────────────────────────

fn claim(agent: &str, name: &str) -> String {
    format!("signin:{agent}:{name}")
}

fn pty_of(d: &Daemon, agent: &str, name: &str) -> Option<Arc<Pty>> {
    d.ptys.lock().unwrap().get(&claim(agent, name)).cloned()
}

fn end_sign_in(d: &Daemon, agent: &str, name: &str) {
    let p = d.ptys.lock().unwrap().remove(&claim(agent, name));
    d.accounts.codes.lock().unwrap().remove(&claim(agent, name));
    if let Some(p) = p {
        p.kill();
        p.close_taps("ended");
    }
}

/// Run the agent's own login here, on `name`. What it prints (a link, a
/// one-time code) goes to whoever asked; the login it gets stays on this box.
fn sign_in(d: &Arc<Daemon>, agent: &str, name: &str) -> Result<(), Fail> {
    if !crate::create::on_path(&[agent.to_string()])?[0] {
        return Err(fail(ErrorCode::NotFound, format!("{agent} is not installed on this server")));
    }
    let argv = store::sign_in_argv(agent).ok_or_else(|| bad(format!("{agent} has no sign-in of its own")))?;
    let env = d.accounts.env(agent, name).map_err(|e| fail(ErrorCode::Internal, e))?;
    end_sign_in(d, agent, name);
    let _one = d.opening.lock().unwrap();
    // Wide before it starts, so an agent that fits its text to the terminal
    // does not break its link in two.
    let argv = ["/bin/sh", "-c", "stty rows 50 cols 2000; exec \"$0\" \"$@\""].iter().chain(argv).map(|s| s.to_string()).collect();
    d.spawn_own(&claim(agent, name), &util::home().to_string_lossy(), argv, env).map_err(|e| fail(ErrorCode::Internal, e))?;
    util::log(&format!("signing in to {agent} ({name})"));
    Ok(())
}

fn sign_ins(d: &Daemon) -> Vec<SignIn> {
    let all: Vec<(String, Arc<Pty>)> = d.ptys.lock().unwrap().iter().filter(|(c, _)| c.starts_with("signin:")).map(|(c, p)| (c.clone(), p.clone())).collect();
    all.into_iter()
        .filter_map(|(c, p)| {
            let (agent, name) = c.strip_prefix("signin:")?.split_once(':')?;
            let mut text = plain(&p.tail(crate::pty::RING_BYTES).0);
            if let Some(code) = d.accounts.codes.lock().unwrap().get(&c) {
                text = text.replace(code.as_str(), "");
            }
            let (running, ok) = (!p.exited(), p.exit_ok());
            Some(SignIn {
                agent: agent.into(),
                name: name.into(),
                running,
                done: !running && ok && store::signed_in(agent, &d.accounts.config(agent, name)),
                url: link_in(&text),
                code: if agent == "codex" { code_in(&text) } else { None },
                takes_code: agent != "codex",
                // Why it failed, in its own words. Not while it runs: it
                // may echo what was typed.
                output: if running || ok { String::new() } else { last_lines(&text) },
            })
        })
        .collect()
}

/// Terminal output as text: escape sequences out, `\r` lines kept apart.
fn plain(b: &[u8]) -> String {
    let s = String::from_utf8_lossy(b);
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\x1b' => match it.next() {
                Some('[') => while it.next().is_some_and(|c| !('\x40'..='\x7e').contains(&c)) {},
                // OSC and friends, to BEL or ESC \.
                Some(']' | 'P' | '_' | '^') => {
                    while let Some(c) = it.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' {
                            it.next();
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\r' if it.peek() == Some(&'\n') => {}
            '\r' => out.push('\n'),
            c if c.is_control() && c != '\n' => {}
            c => out.push(c),
        }
    }
    out
}

/// The sign-in page: the last https link printed.
fn link_in(text: &str) -> Option<String> {
    let at = text.rfind("https://")?;
    let u: String = text[at..].chars().take_while(|c| c.is_ascii_graphic() && !matches!(c, '"' | '<' | '>' | '`')).collect();
    // Printed in part so far.
    let whole = text[at + u.len()..].starts_with(char::is_whitespace);
    (whole && u.len() > "https://a.b".len()).then_some(u)
}

/// Codex's one-time code: `ABCD-EFGHI` alone on a line.
fn code_in(text: &str) -> Option<String> {
    let part = |p: &str| (4..=5).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    text.lines().map(str::trim).rev().find(|l| l.split_once('-').is_some_and(|(a, b)| part(a) && part(b))).map(str::to_string)
}

fn last_lines(text: &str) -> String {
    let l: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.contains("https://")).collect();
    l[l.len().saturating_sub(3)..].join("\n").chars().take(600).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sign_in_page_and_code_are_read_from_what_the_agent_prints() {
        // The shape of each login's output, with made-up values.
        let claude = b"Opening browser to sign in\r\nIf the browser didn't open, visit:\r\n\x1b[36mhttps://claude.example/oauth/authorize?a=1&b=2\x1b[0m\r\nPaste code here if prompted > ";
        let t = plain(claude);
        assert_eq!(link_in(&t).as_deref(), Some("https://claude.example/oauth/authorize?a=1&b=2"));
        assert_eq!(link_in("visit https://claude.example/oau"), None, "half a link is no link");
        let codex = plain(b"1. Open this link\r\n   \x1b[94mhttps://auth.example/codex/device\x1b[0m\r\n2. Enter this one-time code\r\n   \x1b[94mAB12-CD34E\x1b[0m\r\n");
        assert_eq!(link_in(&codex).as_deref(), Some("https://auth.example/codex/device"));
        assert_eq!(code_in(&codex).as_deref(), Some("AB12-CD34E"));
        assert_eq!(code_in("device-auth\nONE-TIME"), None);
    }

    fn accounts() -> (PathBuf, Accounts) {
        let dir = std::env::temp_dir().join(format!("termic-acc-{}", util::uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = Accounts::load(&dir);
        (dir, a)
    }

    #[test]
    fn a_task_uses_its_pick_then_the_default_then_the_main_login() {
        let (dir, a) = accounts();
        assert_eq!(a.current("claude", None), MAIN);
        a.edit("claude", |e| { e.names = vec!["Work".into(), "Side".into()]; e.default = Some("Work".into()); Ok(()) }).unwrap();
        assert_eq!(a.current("claude", None), "Work");
        assert_eq!(a.current("claude", Some("Side")), "Side");
        assert_eq!(a.current("claude", Some("Gone")), "Work", "a removed one is not a place to start on");
        assert_eq!(a.current("claude", Some(MAIN)), MAIN);
        assert!(a.env("claude", MAIN).unwrap().is_empty(), "the main login moves nothing");
        // Kept across a restart of the box.
        assert_eq!(Accounts::load(&dir).entry("claude"), a.entry("claude"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_home_in_an_agents_setting_is_this_boxs() {
        let mut env = vec![("CLAUDE_CONFIG_DIR".to_string(), "~/.next-claude".to_string()), ("X".into(), "a~/b".into())];
        expand_env(&mut env);
        assert_eq!(env[0].1, util::home().join(".next-claude").to_string_lossy());
        assert_eq!(env[1].1, "a~/b");
    }
}
