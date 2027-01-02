//! Starting a task here with no desktop around: a phone connected straight
//! to this box asks for one (docs/remote.md, "A phone straight to a server").
//!
//! How an agent is started, a project's settings and the prompt library are
//! the desktop's. It leaves them here (`Command::Kit`, kept in `kit.json`)
//! whenever they change, built by the same code its own starts use, so
//! nothing about an agent is known twice. The worktree is cut by the code the
//! desktop cuts them with (termic_remote::worktree).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use termic_proto::{slugify, AgentEntry, AgentsData, ErrorCode, ExecData, Kit, KitAgent, KitProject, NewData, PromptEntry, PromptsData, ReplyData};
use termic_remote::session_title::{self, TitleSource};
use termic_remote::worktree::{self, Cut, Git};

use crate::daemon::{fail, Daemon, Fail, MAX_PROMPT};
use crate::pty::Pty;
use crate::state::{Project, TaskRec};
use crate::{util, verbs};

const FETCH_TIMEOUT_MS: u64 = 20_000;
/// How long a first prompt waits for the question an agent asks before it
/// takes one ("Trust this folder?").
const ANSWER_WAIT: Duration = Duration::from_secs(30 * 60);

pub struct Kits {
    path: PathBuf,
    kit: Mutex<Kit>,
}

impl Kits {
    pub fn load(dir: &Path) -> Kits {
        let path = dir.join("kit.json");
        let kit = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Kits { path, kit: Mutex::new(kit) }
    }

    pub fn get(&self) -> Kit {
        self.kit.lock().unwrap().clone()
    }

    /// A project added on the box names no agent of its own: the first one
    /// the desktop lists, as its own pickers start on.
    pub fn project(&self, id: &str) -> KitProject {
        let k = self.kit.lock().unwrap();
        let mut p = k.projects.iter().find(|p| p.id == id).cloned().unwrap_or_default();
        if p.default_agent.is_empty() {
            p.default_agent = k.agents.first().map(|a| a.id.clone()).unwrap_or_default();
        }
        p
    }

    /// 0600, like everything in the data dir: an agent's environment can hold
    /// the keys it signs in with.
    pub fn put(&self, kit: Kit) -> Result<(), Fail> {
        let mut k = self.kit.lock().unwrap();
        if *k != kit {
            let b = serde_json::to_vec(&kit).map_err(|e| fail(ErrorCode::Internal, e.to_string()))?;
            util::write_private(&self.path, &b).map_err(|e| fail(ErrorCode::Internal, format!("could not keep the agents' settings: {e}")))?;
            *k = kit;
        }
        Ok(())
    }
}

fn no_kit() -> Fail {
    fail(ErrorCode::NotFound, "this server does not know your agents yet: open Termic on a computer that has it once, and tasks can be started from here after that")
}

/// Run a program in `cwd` as a desktop's `exec` would.
fn run(d: &Arc<Daemon>, cwd: &Path, argv: &[&str], timeout_ms: Option<u64>) -> Result<String, String> {
    let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
    let env = [("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()), ("LC_ALL".into(), "C".into())];
    match verbs::exec(d, &cwd.to_string_lossy(), &argv, &env, None, timeout_ms) {
        Ok(ReplyData::Exec(ExecData { code: 0, stdout, .. })) => Ok(String::from_utf8_lossy(&termic_remote::unb64(&stdout).unwrap_or_default()).into_owned()),
        Ok(ReplyData::Exec(ExecData { code, stderr, .. })) => Err(if stderr.trim().is_empty() { format!("{} exited {code}", argv[0]) } else { stderr.trim().to_string() }),
        Ok(_) => Err("no answer".into()),
        Err((_, e)) => Err(e),
    }
}

struct BoxGit<'a>(&'a Arc<Daemon>);

impl Git for BoxGit<'_> {
    fn git(&self, args: &[&str], cwd: &Path) -> Result<String, String> {
        run(self.0, cwd, &[&["git"], args].concat(), None)
    }
    fn fetch(&self, repo: &Path, remote_ref: &str) -> Result<(), String> {
        // A local branch with a slash in its name is not `<remote>/<ref>`.
        let Some((remote, name)) = remote_ref.split_once('/').filter(|(r, n)| !r.is_empty() && !n.is_empty()) else { return Ok(()) };
        if name.starts_with('-') || !self.git(&["remote"], repo)?.lines().any(|r| r.trim() == remote) {
            return Ok(());
        }
        run(self.0, repo, &["git", "fetch", "--no-tags", "--no-recurse-submodules", remote, name], Some(FETCH_TIMEOUT_MS)).map(|_| ())
    }
}

/// Which of `programs` a login shell finds here, in order.
pub fn on_path(programs: &[String]) -> Result<Vec<bool>, Fail> {
    let mut c = std::process::Command::new("/bin/sh");
    c.args(["-lc", worktree::WHICH_SH, "sh"]).args(programs);
    let out = c.stdin(std::process::Stdio::null()).output().map_err(|e| fail(ErrorCode::Internal, e.to_string()))?;
    let mut found: Vec<bool> = String::from_utf8_lossy(&out.stdout).lines().map(|l| l.trim() == "1").collect();
    found.resize(programs.len(), false);
    Ok(found)
}

/// The agents the desktop has that are on this box.
pub fn agents(d: &Arc<Daemon>) -> Result<ReplyData, Fail> {
    let kit = d.kits.get();
    if kit.agents.is_empty() {
        return Err(no_kit());
    }
    let found = on_path(&kit.agents.iter().map(|a| a.argv.first().cloned().unwrap_or_default()).collect::<Vec<_>>())?;
    let agents = kit
        .agents
        .iter()
        .enumerate()
        .map(|(i, a)| {
            let here = found.get(i).copied().unwrap_or(false);
            let (accounts, default_account, account_labels) = crate::accounts::offer(d, &a.id);
            AgentEntry { id: a.id.clone(), kind: "agent".into(), enabled: true, installed: Some(here), usable: here, accounts, default_account, account_labels }
        })
        .collect();
    Ok(ReplyData::Agents(AgentsData { agents }))
}

fn prompt_named(kit: &Kit, sel: &str) -> Result<PromptEntry, Fail> {
    kit.prompts
        .iter()
        .find(|p| p.id == sel)
        .or_else(|| kit.prompts.iter().find(|p| p.title.eq_ignore_ascii_case(sel)))
        .cloned()
        .ok_or_else(|| fail(ErrorCode::NotFound, format!("no prompt \"{sel}\" in the library")))
}

/// The prompt library, without the texts (or one prompt with its own).
pub fn prompts(d: &Daemon, selector: Option<&str>) -> Result<ReplyData, Fail> {
    let kit = d.kits.get();
    let prompts = match selector {
        Some(s) => vec![prompt_named(&kit, s)?],
        None => kit.prompts.into_iter().map(|p| PromptEntry { body: None, ..p }).collect(),
    };
    Ok(ReplyData::Prompts(PromptsData { prompts }))
}

/// What a phone asks for (the parts of `Command::New` a box can do).
pub struct Ask {
    pub name: String,
    pub project: String,
    pub agent: Option<String>,
    pub agent_args: Vec<String>,
    pub prompt: Option<String>,
    pub prompt_ref: Option<String>,
    /// In the project's own folder, not a worktree.
    pub main: bool,
    pub base: Option<String>,
    pub checkout: Option<String>,
    pub yolo: bool,
    /// The credentials to run on, by name or label (accounts.rs).
    pub account: Option<String>,
}

/// `{KEY}` in `s`, filled in; anything else in braces stays.
fn fill(s: &str, vars: &[(&str, &str)]) -> String {
    // One pass over the template: a value holding braces is not read again.
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        match vars.iter().find(|(k, _)| rest[1..].strip_prefix(k).is_some_and(|r| r.starts_with('}'))) {
            Some((k, v)) => {
                out.push_str(v);
                rest = &rest[k.len() + 2..];
            }
            None => {
                out.push('{');
                rest = &rest[1..];
            }
        }
    }
    out + rest
}

/// The agent's command line and environment for task `t`.
fn start_of(a: &KitAgent, t: &TaskRec) -> (Vec<String>, Vec<(String, String)>) {
    let (uuid, slug) = (util::uuid(), slugify(&t.name));
    // With the lower case spellings Settings also takes (agents.ts `taskVars`).
    let vars = [
        ("UUID", uuid.as_str()), ("uuid", &uuid),
        ("WORKSPACE_ID", &t.id), ("workspace_id", &t.id), ("task_id", &t.id),
        ("WORKSPACE_NAME", &t.name), ("workspace_name", &t.name), ("task_name", &t.name),
        ("WORKSPACE_SLUG", &slug), ("workspace_slug", &slug), ("task_slug", &slug),
        ("WORKSPACE_PATH", &t.path), ("workspace_path", &t.path), ("task_path", &t.path),
        ("BRANCH", &t.branch), ("branch", &t.branch),
    ];
    // A task's own arguments go right after the program, before anything that
    // may be a subcommand.
    let (program, rest) = a.argv.split_first().expect("checked by new()");
    let argv = std::iter::once(program)
        .chain(&t.agent_args)
        .chain(rest)
        // Left unnamed, the agent titles it, and that title names the task.
        .chain(if t.auto_name { &[] } else { a.name.as_slice() })
        .chain(if t.yolo { a.yolo.as_slice() } else { &[] })
        .map(|x| fill(x, &vars))
        .collect();
    (argv, a.env.iter().map(|(k, v)| (k.clone(), fill(v, &vars))).collect())
}

/// Make the task, start its agent, and give it its prompt once it takes one.
/// Answers as soon as the agent is running.
pub fn new(d: &Arc<Daemon>, ask: Ask, say: &mut dyn FnMut(String)) -> Result<ReplyData, Fail> {
    let bad = |m: &str| fail(ErrorCode::BadRequest, m);
    let kit = d.kits.get();
    if kit.agents.is_empty() {
        return Err(no_kit());
    }
    let project = verbs::find_project(&d.st.lock().unwrap().projects, &ask.project).cloned().ok_or_else(|| fail(ErrorCode::NotFound, format!("no project named \"{}\"", ask.project)))?;
    let set = d.kits.project(&project.id);
    let wanted = ask.agent.clone().filter(|a| !a.is_empty()).unwrap_or_else(|| set.default_agent.clone());
    let agent = kit.agents.iter().find(|a| a.id == wanted && !a.argv.is_empty()).ok_or_else(|| fail(ErrorCode::NotFound, format!("no agent \"{wanted}\" on this server")))?;
    let account = ask.account.as_deref().filter(|a| !a.is_empty()).map(|a| crate::accounts::pick(d, &agent.id, a)).transpose()?;
    let body = ask.prompt_ref.as_deref().map(|s| prompt_named(&kit, s)).transpose()?.and_then(|p| p.body);
    let prompt = [body, ask.prompt.filter(|p| !p.trim().is_empty())].into_iter().flatten().collect::<Vec<_>>().join("\n\n");
    if prompt.len() > MAX_PROMPT {
        return Err(bad("the prompt is too long (256 KiB at most)"));
    }
    let name = ask.name.trim().to_string();
    let name = if name.is_empty() { ask.checkout.clone().unwrap_or_default() } else { name };
    verbs::check_name(&name)?;
    let main = ask.main || project.non_git;
    if main && ask.checkout.is_some() {
        return Err(bad("another branch needs a worktree of its own"));
    }
    // One at a time: two with one name would cut into the same folder.
    let _one = d.creating.lock().unwrap();
    if d.st.lock().unwrap().tasks.iter().any(|t| !t.archived && t.project_id == project.id && t.name.eq_ignore_ascii_case(&name)) {
        return Err(fail(ErrorCode::Conflict, format!("a task named \"{name}\" already exists")));
    }
    let auto_name = session_title::is_placeholder(&name, &agent.id);
    let mut t = TaskRec {
        id: util::uuid(),
        name,
        project_id: project.id.clone(),
        agent: agent.id.clone(),
        agent_args: ask.agent_args,
        created: util::rfc3339(util::now_secs()),
        yolo: ask.yolo,
        account,
        auto_name,
        ..Default::default()
    };
    if main {
        t.is_main_checkout = true;
        t.path = project.path.clone();
        t.branch = BoxGit(d).git(&["rev-parse", "--abbrev-ref", "HEAD"], Path::new(&project.path)).map(|b| b.trim().to_string()).unwrap_or_default();
        t.base_branch = t.branch.clone();
    } else {
        cut(d, &project, &set, &mut t, ask.base.as_deref(), ask.checkout.as_deref(), say)?;
    }
    {
        let mut st = d.st.lock().unwrap();
        st.tasks.push(t.clone());
        d.save(&st);
    }
    say(format!("Starting {}…", agent.id));
    let (argv, env) = start_of(agent, &t);
    let pty = {
        let _one = d.opening.lock().unwrap();
        d.spawn_pty(&format!("{}:agent", t.id), &t.path, argv, env)
    };
    let pty = match pty {
        Ok(p) => p,
        Err(e) => {
            // Nothing was done in it yet: no task without an agent is left.
            let _ = d.archive(&t.id);
            return Err(fail(ErrorCode::Internal, format!("{} did not start: {e}", agent.id)));
        }
    };
    util::log(&format!("made task {} in {}", t.name, project.name));
    if !main && !set.setup.trim().is_empty() {
        let setup = ["/bin/sh", "-c", "exec \"${SHELL:-/bin/sh}\" -lic \"$1\"", "sh", &set.setup].iter().map(|s| s.to_string()).collect();
        let env = vec![("TERMIC_TASK".to_string(), t.name.clone()), ("TERMIC_TASK_ID".into(), t.id.clone())];
        if let Err(e) = d.spawn_pty(&format!("{}:setup", t.id), &t.path, setup, env) {
            util::log(&format!("{}'s setup script: {e}", t.name));
        }
    }
    if !prompt.is_empty() {
        let d = d.clone();
        std::thread::spawn(move || first_prompt(&d, pty, prompt));
    }
    d.refresh_diff(&t.id);
    d.poke();
    d.bump();
    Ok(ReplyData::New(NewData { task: verbs::summary(d, &t, false), wait: None }))
}

/// The task's own worktree, in the folder a desktop would put it in.
fn cut(d: &Arc<Daemon>, project: &Project, set: &KitProject, t: &mut TaskRec, base: Option<&str>, checkout: Option<&str>, say: &mut dyn FnMut(String)) -> Result<(), Fail> {
    let refuse = |e: String| fail(ErrorCode::BadRequest, e);
    let (g, repo) = (BoxGit(d), Path::new(&project.path));
    let slug = slugify(&t.name);
    // An empty one would name the folder that holds every worktree.
    if slug.is_empty() {
        return Err(refuse("a task name needs at least one letter or number".into()));
    }
    let named = base.map(str::trim).filter(|b| !b.is_empty());
    let base = match named {
        Some(b) => b.to_string(),
        None if !set.base.is_empty() => set.base.clone(),
        None => worktree::default_base(&g, repo),
    };
    let root = d.worktrees_dir().join(worktree::project_folder(&slugify(&project.name), &project.id));
    std::fs::create_dir_all(&root).map_err(|e| refuse(e.to_string()))?;
    let path = root.join(&slug);
    let _ = g.git(&["worktree", "prune"], repo);
    if std::fs::symlink_metadata(&path).is_ok() {
        return Err(fail(ErrorCode::Conflict, format!("{} is already there. Pick another name", path.display())));
    }
    let c = Cut { repo, path: &path, branch: checkout.unwrap_or(&slug), base: &base, base_named: named.is_some(), checkout: checkout.is_some(), fetch: set.fetch, no_checkout: false };
    t.branch = worktree::cut(&g, &c, &mut util::log, say).map_err(refuse)?;
    t.base_branch = base;
    t.path = std::fs::canonicalize(&path).unwrap_or(path.clone()).to_string_lossy().into_owned();
    let (from, to) = (project.path.as_str(), t.path.as_str());
    for (script, names) in [(worktree::COPY_SH, &set.copy), (worktree::LINK_SH, &set.link)] {
        for n in names {
            let _ = run(d, repo, &["/bin/sh", "-c", script, "sh", from, to, n], None);
        }
    }
    Ok(())
}

/// Type the first prompt once the agent takes one. An agent that asks first
/// ("Trust this folder?") is answered by the person, and gets it after that.
fn first_prompt(d: &Arc<Daemon>, pty: Arc<Pty>, prompt: String) {
    let until = std::time::Instant::now() + ANSWER_WAIT;
    while d.wait_ready(&pty).is_ok() {
        if !d.asking(&pty) {
            return d.type_prompt(pty, prompt);
        }
        let mut seen = d.seq();
        while d.asking(&pty) {
            if std::time::Instant::now() > until || pty.exited() {
                return util::log("a new task's first prompt was not sent: its agent is still asking something");
            }
            seen = d.wait_seq(seen, Some(std::time::Instant::now() + Duration::from_secs(2)), &|| false);
        }
    }
}

/// A task still under its placeholder name takes the title its agent gave the
/// conversation, as it does on the desktop.
pub fn take_title(d: &Arc<Daemon>, id: &str) {
    let Some(t) = d.st.lock().unwrap().tasks.iter().find(|t| t.id == id && t.auto_name && !t.archived).cloned() else { return };
    let base = d.kits.get().agents.iter().find(|a| a.id == t.agent).map(|a| a.base.clone()).unwrap_or_else(|| t.agent.clone());
    let title = match session_title::title_source(&base) {
        Some(TitleSource::ClaudeTranscript) => verbs::claude_transcript(d, &t).and_then(|f| std::fs::read_to_string(f).ok()).and_then(|s| session_title::claude_title(&s)),
        // A shared folder's latest conversation may be another task's.
        Some(_) if t.is_main_checkout => None,
        Some(_) => session_title::local_title(&base, &util::home(), &t.path, None, util::parse_rfc3339(&t.created).map(|s| std::time::UNIX_EPOCH + Duration::from_secs(s))),
        None => None,
    };
    if let Some(title) = title.and_then(|s| session_title::tidy(&s)).filter(|s| !session_title::is_placeholder(s, &t.agent)) {
        let _ = verbs::rename(d, &t, &title);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_is_filled_in_once_and_yolo_goes_last() {
        let a = KitAgent {
            id: "claude".into(),
            base: "claude".into(),
            argv: ["claude", "--session-id", "{UUID}", "--x={nope}"].map(String::from).to_vec(),
            name: vec!["--name".into(), "{task_name}".into()],
            yolo: vec!["--yolo".into()],
            env: vec![("TERMIC_TASK".into(), "{WORKSPACE_NAME}".into()), ("P".into(), "{WORKSPACE_PATH}/{BRANCH}".into())],
        };
        let mut t = TaskRec { id: "1".into(), name: "a {BRANCH} b".into(), path: "/w".into(), branch: "fix".into(), agent_args: vec!["--model".into(), "haiku".into()], ..Default::default() };
        let (argv, env) = start_of(&a, &t);
        assert_eq!(argv[..4], ["claude", "--model", "haiku", "--session-id"]);
        assert!(util::valid_task_id(&argv[4]), "{argv:?}");
        assert_eq!(argv[5..], ["--x={nope}", "--name", "a {BRANCH} b"]);
        assert_eq!(env[0].1, "a {BRANCH} b", "a name is not a template");
        assert_eq!(env[1].1, "/w/fix");
        t.yolo = true;
        t.auto_name = true;
        assert!(!start_of(&a, &t).0.contains(&"--name".to_string()), "the agent titles it");
        assert_eq!(start_of(&a, &t).0.last().unwrap(), "--yolo");
    }
}
