//! End to end: the real binary, a temp HOME, a real git repo, a fake agent
//! in a real PTY, spoken to over the same framed protocol ssh carries.
#![cfg(unix)] // termic-server is unix only (see src/main.rs)

use std::collections::VecDeque;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use termic_remote::conn::{MsgReader, MsgWriter};
use termic_remote::framed::{FramedReader, FramedWriter};
use termic_remote::wire::{ClientKind, ClientMsg, HostKind, ServerMsg, TaskRow};

const BIN: &str = env!("CARGO_BIN_EXE_termic-server");
const T: Duration = Duration::from_secs(20);

const FAKE_AGENT: &str = r#"#!/bin/sh
printf 'fake agent ready\r\n> '
while IFS= read -r line; do
  case "$line" in
    *ask*) printf 'Do you want to proceed? (y/n) ' ;;
    *nap*) printf 'napping\r\n'; sleep 30; printf 'woke\r\n' ;;
    *) printf 'echo: %s\r\n' "$line"; sleep 0.3; printf 'finished\r\n> ' ;;
  esac
done
"#;

struct Env {
    root: PathBuf,
    /// Phones count as having come through the relay.
    relayed: bool,
}

impl Env {
    fn new(tag: &str) -> Env {
        let root = std::env::temp_dir().join(format!("tse-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("home")).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let e = Env { root, relayed: false };
        std::fs::create_dir_all(e.srv()).unwrap();
        let agent = e.root.join("fake-agent.sh");
        std::fs::write(&agent, FAKE_AGENT).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o755)).unwrap();
        // A repo with one commit.
        let repo = e.repo();
        std::fs::create_dir_all(&repo).unwrap();
        for args in [vec!["init", "-q", "-b", "main"], vec!["config", "user.email", "e2e@termic.dev"], vec!["config", "user.name", "e2e"]] {
            assert!(Command::new("git").arg("-C").arg(&repo).args(args).status().unwrap().success());
        }
        std::fs::write(repo.join("README"), "hi\n").unwrap();
        assert!(Command::new("git").arg("-C").arg(&repo).args(["add", "."]).status().unwrap().success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["commit", "-qm", "init"]).status().unwrap().success());
        e
    }
    fn srv(&self) -> PathBuf {
        self.root.join("srv")
    }
    fn repo(&self) -> PathBuf {
        self.root.join("repo")
    }
    fn cmd(&self, arg: &str) -> Command {
        let mut c = Command::new(BIN);
        c.arg(arg)
            .env("HOME", self.root.join("home"))
            .env("TERMIC_SERVER_HOME", self.srv())
            .env("TERMIC_SERVER_QUIET_MS", "600")
            .env("TERMIC_SERVER_PHONE_BIND", "127.0.0.1:0")
            .env("TERMIC_SERVER_NO_RELAY", "1")
            .envs(self.relayed.then_some(("TERMIC_SERVER_PLAY_RELAY", "1")))
            .env("SHELL", "/bin/sh");
        c
    }
    fn bridge(&self) -> (Client, Child) {
        let mut child = self.cmd("bridge").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let w = MsgWriter::plain(Box::new(FramedWriter(child.stdin.take().unwrap())));
        let r = MsgReader::plain(Box::new(FramedReader(child.stdout.take().unwrap())));
        (Client::start(r, w), child)
    }
    fn direct(&self) -> Client {
        let s = UnixStream::connect(self.srv().join("sock")).unwrap();
        let r = MsgReader::plain(Box::new(FramedReader(s.try_clone().unwrap())));
        let w = MsgWriter::plain(Box::new(FramedWriter(s)));
        Client::start(r, w)
    }
    fn stop(&self) {
        let out = self.cmd("stop").output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = self.cmd("stop").output();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

struct Client {
    w: MsgWriter,
    rx: mpsc::Receiver<ServerMsg>,
    seen: VecDeque<ServerMsg>,
    n: u64,
    welcome: ServerMsg,
}

impl Client {
    fn start(mut r: MsgReader, mut w: MsgWriter) -> Client {
        w.send(&ClientMsg::Hello { v: 1, name: "e2e".into(), kind: ClientKind::Computer, caps: vec!["tasks".into()], app_version: None, grant: None, port: None, os: None }).unwrap();
        let welcome = r.recv::<ServerMsg>().unwrap().expect("welcome");
        Client::on(r, w, welcome)
    }

    fn on(mut r: MsgReader, w: MsgWriter, welcome: ServerMsg) -> Client {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            while let Ok(Some(m)) = r.recv::<ServerMsg>() {
                if tx.send(m).is_err() {
                    break;
                }
            }
        });
        Client { w, rx, seen: VecDeque::new(), n: 0, welcome }
    }

    fn send(&mut self, m: &ClientMsg) {
        self.w.send(m).unwrap();
    }

    /// The first message (old or new) matching `f`, removed from the buffer.
    fn wait_for<R>(&mut self, what: &str, mut f: impl FnMut(&ServerMsg) -> Option<R>) -> R {
        if let Some(i) = self.seen.iter().position(|m| f(m).is_some()) {
            let m = self.seen.remove(i).unwrap();
            return f(&m).unwrap();
        }
        let until = Instant::now() + T;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            match self.rx.recv_timeout(left) {
                Ok(m) => {
                    if let Some(r) = f(&m) {
                        return r;
                    }
                    self.seen.push_back(m);
                }
                Err(_) => panic!("timed out waiting for {what}; buffered: {:?}", self.seen.iter().map(short).collect::<Vec<_>>()),
            }
        }
    }

    fn call(&mut self, req: Value) -> Value {
        self.n += 1;
        let id = format!("c{}", self.n);
        let mut req = req;
        req["id"] = json!(id);
        self.send(&ClientMsg::Call { id: id.clone(), req, proto: None });
        self.wait_for(&format!("reply {id}"), |m| match m {
            ServerMsg::Reply { id: rid, reply } if *rid == id => Some(reply.clone()),
            _ => None,
        })
    }

    fn ok(&mut self, req: Value) -> Value {
        let r = self.call(req.clone());
        assert_eq!(r["ok"], json!(true), "{req} -> {r}");
        r["data"].clone()
    }

    /// Wait for a tasks snapshot where `f` holds for the task named `name`.
    fn task_state(&mut self, name: &str, f: impl Fn(&TaskRow) -> bool) -> TaskRow {
        self.wait_for(&format!("task {name} in the wanted state"), |m| match m {
            ServerMsg::Tasks { tasks } => tasks.iter().find(|t| t.name == name && f(t)).cloned(),
            _ => None,
        })
    }

    /// Terminal output (resets and data) until `needle` shows up.
    fn term_until(&mut self, needle: &str) -> String {
        let mut acc = String::new();
        self.wait_for(&format!("terminal output {needle:?}"), |m| {
            let data = match m {
                ServerMsg::TermReset { data, .. } | ServerMsg::TermData { data } => data,
                _ => return None,
            };
            acc.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()));
            acc.contains(needle).then(|| acc.clone())
        })
    }
}

/// A task made the way the desktop makes one: its worktree (git, which the
/// desktop runs through `exec`), the record (`task_put`), then its agent
/// in a `<task>:agent` PTY. Returns the worktree.
fn desk_task(a: &mut Client, e: &Env, id: &str, name: &str, branch: &str) -> PathBuf {
    let project = a.ok(json!({"cmd":"project_list"}))["projects"][0]["id"].as_str().unwrap().to_string();
    let path = e.srv().join("worktrees").join("repo").join(branch);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    assert!(Command::new("git").arg("-C").arg(e.repo()).args(["worktree", "add", "-q", "-b", branch]).arg(&path).arg("main").status().unwrap().success());
    let path = path.canonicalize().unwrap();
    a.ok(json!({"cmd":"task_put","task": id,"name": name,"project": project,"path": path,"branch": branch,"base_branch":"main","agent":"fake"}));
    start_agent(a, e, id, &path);
    path
}

/// The desktop starting (or restarting) a task's agent.
fn start_agent(a: &mut Client, e: &Env, id: &str, path: &Path) {
    let agent = e.root.join("fake-agent.sh").display().to_string();
    a.send(&ClientMsg::PtyOpen { pid: format!("{id}:agent"), cwd: path.display().to_string(), argv: vec![agent], env: vec![], cols: 120, rows: 40, seen: None });
}

const ID1: &str = "11111111111111111111111111111111";
const ID2: &str = "22222222222222222222222222222222";

fn short(m: &ServerMsg) -> String {
    match m {
        ServerMsg::Tasks { tasks } => format!("TASKS[{}]", tasks.iter().map(|t| t.state.clone()).collect::<Vec<_>>().join(",")),
        ServerMsg::TermData { data } => format!("TERM[{}]", String::from_utf8_lossy(&termic_remote::unb64(data).unwrap_or_default())),
        _ => serde_json::to_string(m).unwrap().chars().take(60).collect(),
    }
}

fn wait_path_gone(p: &Path) {
    let until = Instant::now() + T;
    while p.exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!p.exists(), "{} still exists", p.display());
}

#[test]
fn a_task_runs_end_to_end_through_the_bridge() {
    let e = Env::new("main");
    let out = e.cmd("status").output().unwrap();
    assert!(String::from_utf8_lossy(&out.stdout).contains("not running"));

    // The bridge starts the daemon on demand.
    let (mut a, mut bridge) = e.bridge();
    match &a.welcome {
        ServerMsg::Welcome { kind, caps, grant, id, .. } => {
            assert_eq!(*kind, HostKind::Server);
            assert_eq!(grant.as_deref(), Some("drive"));
            assert_eq!(id.len(), 32);
            for c in ["call", "tasks", "terminal", "keys", "transcript"] {
                assert!(caps.iter().any(|x| x == c), "{c} missing from {caps:?}");
            }
        }
        m => panic!("not a welcome: {m:?}"),
    }
    assert!(e.cmd("status").output().unwrap().status.success());
    a.wait_for("first (empty) snapshot", |m| matches!(m, ServerMsg::Tasks { tasks } if tasks.is_empty()).then_some(()));
    a.send(&ClientMsg::Ping {});
    a.wait_for("pong", |m| matches!(m, ServerMsg::Pong {}).then_some(()));

    // Projects.
    let p = a.ok(json!({"cmd":"project_add","path": e.repo()}));
    assert_eq!(p["project"]["name"], "repo");
    let again = a.ok(json!({"cmd":"project_add","path": e.repo()}));
    // exec: the desktop's git and file reads, only inside a project.
    let x = a.ok(json!({"cmd":"exec","cwd": e.repo(),"argv":["git","rev-parse","--is-inside-work-tree"]}));
    assert_eq!(x["code"], 0);
    assert_eq!(String::from_utf8(termic_remote::unb64(x["stdout"].as_str().unwrap()).unwrap()).unwrap().trim(), "true");
    let outside = a.call(json!({"cmd":"exec","cwd":"/","argv":["ls"]}));
    assert_eq!(outside["ok"], false, "exec ran outside every project: {outside}");
    let dotdot = a.call(json!({"cmd":"exec","cwd": format!("{}/..", e.repo().display()),"argv":["ls"]}));
    assert_eq!(dotdot["ok"], false, "a .. path escaped the project: {dotdot}");
    // pty_open: a shell in the project, several apart from the agent's.
    let repo = e.repo().canonicalize().unwrap();
    a.send(&ClientMsg::PtyOpen { pid: "sh1".into(), cwd: repo.display().to_string(), argv: vec![], env: vec![], cols: 90, rows: 20, seen: None });
    a.send(&ClientMsg::PtyInput { pid: "sh1".into(), data: termic_remote::b64(b"echo marker-$((40+2)); stty size\r") });
    let mut seen = String::new();
    a.wait_for("the shell's output", |m| match m {
        ServerMsg::PtyData { pid, data, .. } if pid == "sh1" => {
            seen.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()));
            (seen.contains("marker-42") && seen.contains("20 90")).then_some(())
        }
        _ => None,
    });
    // A kill reports no exit to its asker (it may reuse the id at once).
    a.send(&ClientMsg::PtyKill { pid: "sh1".into() });
    // It says when the process is gone, not when it was asked to go: one
    // started on that must not meet the old one.
    let bye = repo.join("bye");
    let slow = format!("trap 'sleep 1; echo bye > {}; exit' HUP; echo up; while :; do sleep 0.1; done", bye.display());
    a.send(&ClientMsg::PtyOpen { pid: "slow".into(), cwd: repo.display().to_string(), argv: vec!["/bin/sh".into(), "-c".into(), slow], env: vec![], cols: 80, rows: 24, seen: None });
    a.wait_for("the slow one to be up", |m| matches!(m, ServerMsg::PtyData { pid, data, .. } if pid == "slow" && String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()).contains("up")).then_some(()));
    a.send(&ClientMsg::PtyKill { pid: "slow".into() });
    a.wait_for("the slow one to be gone", |m| matches!(m, ServerMsg::PtyKilled { pid } if pid == "slow").then_some(()));
    assert!(bye.exists(), "said gone while it was still ending");
    std::fs::remove_file(&bye).unwrap();
    a.send(&ClientMsg::PtyOpen { pid: "sh2".into(), cwd: "/".into(), argv: vec!["ls".into()], env: vec![], cols: 80, rows: 24, seen: None });
    let why = a.wait_for("a refusal outside the project", |m| match m {
        ServerMsg::PtyExit { pid, reason } if pid == "sh2" => Some(reason.clone()),
        _ => None,
    });
    assert!(why.contains("not inside a project"), "{why}");
    assert_eq!(again["project"]["id"], p["project"]["id"], "adding twice is idempotent");
    // project_add --clone: how a repo gets onto a box. Only inside home, only
    // onto a path that does not exist yet.
    let cl = a.ok(json!({"cmd":"project_add","path":"~/cloned","clone": e.repo().display().to_string()}));
    assert_eq!(cl["project"]["name"], "cloned");
    let twice = a.call(json!({"cmd":"project_add","path":"~/cloned","clone": e.repo().display().to_string()}));
    assert_eq!(twice["ok"], false, "cloned over an existing folder: {twice}");
    let outside = a.call(json!({"cmd":"project_add","path":"/tmp/termic-clone-outside","clone": e.repo().display().to_string()}));
    assert_eq!(outside["ok"], false, "cloned outside home: {outside}");
    a.ok(json!({"cmd":"project_remove","name":"cloned"}));
    let bad = a.call(json!({"cmd":"project_add","path": e.root.join("home")}));
    assert_eq!(bad["ok"], json!(false), "a non-git dir needs non_git");
    assert_eq!(a.ok(json!({"cmd":"project_list"}))["projects"].as_array().unwrap().len(), 1);

    // A task: the desktop makes it, and starts its agent in a PTY here.
    let path = desk_task(&mut a, &e, ID1, "Fix Login!", "fix-login");
    assert!(path.starts_with(e.srv().join("worktrees").canonicalize().unwrap()) && path.join("README").exists());

    // Booted and quiet: idle, never given anything.
    let row = a.task_state("Fix Login!", |t| t.state == "idle");
    assert_eq!(row.tabs.len(), 1);
    assert!(row.since_ms.is_some());

    // The terminal: backlog first, then live. "idle" is also what a task
    // reads before its agent has printed a byte, so wait for the agent's
    // banner to be in its output before asking for the backlog.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !a.ok(json!({"cmd":"logs","task":"Fix Login!"})).to_string().contains("fake agent ready") {
        assert!(std::time::Instant::now() < deadline, "the agent never printed its banner");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    a.send(&ClientMsg::TermOpen { task: "Fix Login!".into(), tab: None });
    let reset = a.wait_for("term_reset", |m| match m {
        ServerMsg::TermReset { data, cols, rows, .. } => Some((String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()).to_string(), *cols, *rows)),
        _ => None,
    });
    assert!(reset.0.contains("fake agent ready"), "{:?}", reset.0);
    assert_eq!((reset.1, reset.2), (120, 40));

    // A prompt: typed in, echoed, working, then finished. Its terminal is
    // open here, so the finish is already seen: idle, not an unread done.
    let s = a.ok(json!({"cmd":"send","task":"Fix Login!","prompt":"hello world"}));
    assert_eq!(s["mode"], "delivered");
    a.term_until("echo: hello world");
    a.task_state("Fix Login!", |t| t.state == "working");
    a.task_state("Fix Login!", |t| t.state == "idle");
    let w = a.ok(json!({"cmd":"wait","task":"Fix Login!","timeout_ms":10000}));
    assert_eq!(w["outcome"], "done");

    // Send then wait at once: the wait must cover the new turn.
    a.ok(json!({"cmd":"send","task":"Fix Login!","prompt":"second"}));
    let w = a.ok(json!({"cmd":"wait","task":"Fix Login!","timeout_ms":10000}));
    assert_eq!(w["outcome"], "done");
    let logs = a.ok(json!({"cmd":"logs","task":"Fix Login!"}));
    assert!(logs["data"].as_str().unwrap().contains("echo: second"));

    // A question: waiting, and wait reports it needs input.
    a.ok(json!({"cmd":"send","task":"Fix Login!","prompt":"please ask"}));
    a.task_state("Fix Login!", |t| t.state == "waiting");
    let w = a.ok(json!({"cmd":"wait","task":"Fix Login!","timeout_ms":10000}));
    assert_eq!(w["outcome"], "needs_input");
    // Answer with keys (acked), and the agent moves on.
    a.send(&ClientMsg::Keys { task: "Fix Login!".into(), tab: None, data: termic_remote::b64(b"yes\r"), id: Some("k1".into()), question: None });
    a.wait_for("ack k1", |m| matches!(m, ServerMsg::Ack { id, ok: true, .. } if id == "k1").then_some(()));
    a.term_until("echo: yes");
    a.task_state("Fix Login!", |t| t.state == "idle");
    a.send(&ClientMsg::TermOpen { task: "Fix Login!".into(), tab: None });
    // An answer bound to a question that is not on screen is refused.
    a.send(&ClientMsg::Keys { task: "Fix Login!".into(), tab: None, data: termic_remote::b64(b"1"), id: Some("k2".into()), question: Some("gone".into()) });
    a.wait_for("stale ack", |m| matches!(m, ServerMsg::Ack { id, ok: false, message } if id == "k2" && message.as_deref() == Some("stale")).then_some(()));

    // A second task, prompted once its agent is up.
    desk_task(&mut a, &e, ID2, "second", "second");
    let deadline = Instant::now() + T;
    while !a.ok(json!({"cmd":"logs","task":"second"})).to_string().contains("fake agent ready") {
        assert!(Instant::now() < deadline, "the second agent never printed its banner");
        std::thread::sleep(Duration::from_millis(50));
    }
    a.ok(json!({"cmd":"send","task":"second","prompt":"first job","wait":true,"timeout_ms":15000}));
    let logs = a.ok(json!({"cmd":"logs","task":"second"}));
    assert!(logs["data"].as_str().unwrap().contains("echo: first job"), "{}", logs["data"]);

    // Verbs: list, status, rename, agents, unsupported.
    let list = a.ok(json!({"cmd":"list"}));
    assert_eq!(list["tasks"].as_array().unwrap().len(), 2);
    assert!(list["tasks"].as_array().unwrap().iter().all(|t| t["work_state"].is_string()));
    let st = a.ok(json!({"cmd":"status","task":"second"}));
    assert_eq!(st["task"]["tabs"][0]["kind"], "agent");
    let r = a.ok(json!({"cmd":"rename","task":"second","name":"Second Task"}));
    assert_eq!(r["old_name"], "second");
    // No desktop has left its agents here.
    assert_eq!(a.call(json!({"cmd":"agents"}))["error"]["code"], "not_found");
    let un = a.call(json!({"cmd":"apply","task":"second"}));
    assert_eq!(un["error"]["code"], "unsupported");
    let tr = {
        a.send(&ClientMsg::Transcript { id: "t1".into(), task: "Second Task".into(), tab: None });
        a.wait_for("transcript", |m| match m {
            ServerMsg::Transcript { id, error, .. } if id == "t1" => Some(error.clone()),
            _ => None,
        })
    };
    assert_eq!(tr.as_deref(), Some("transcripts are available for Claude, Codex and Antigravity tasks"));

    // A second client sees the same tasks.
    let mut b = e.direct();
    b.wait_for("a snapshot with both tasks", |m| match m {
        ServerMsg::Tasks { tasks } => {
            let names: Vec<&str> = tasks.iter().map(|t| t.name.as_str()).collect();
            (names == ["Fix Login!", "Second Task"]).then_some(())
        }
        _ => None,
    });

    // ssh drops: the agent keeps running, a new connection finds it.
    let _ = bridge.kill();
    let _ = bridge.wait();
    drop(a);
    // Once the daemon has seen that connection end (and dropped its taps).
    let log = e.srv().join("daemon.log");
    let until = Instant::now() + T;
    while !std::fs::read_to_string(&log).unwrap_or_default().contains("client disconnected") {
        assert!(Instant::now() < until, "the daemon never noticed the dropped connection");
        std::thread::sleep(Duration::from_millis(50));
    }
    b.ok(json!({"cmd":"send","task":"Fix Login!","prompt":"while you were away"}));
    // Nobody has its terminal now (the desktop that opened it is gone): a
    // finish is an unread done until someone looks.
    b.task_state("Fix Login!", |t| t.state == "done");
    let (mut a2, mut bridge2) = e.bridge();
    a2.send(&ClientMsg::TermOpen { task: "Fix Login!".into(), tab: None });
    let back = a2.term_until("echo: while you were away");
    assert!(back.contains("echo: hello world"), "the backlog has the earlier turns");
    b.task_state("Fix Login!", |t| t.state == "idle");

    // Archive: agent killed, worktree gone, the open terminal closed.
    let ar = a2.ok(json!({"cmd":"archive","task":"Fix Login!"}));
    assert_eq!(ar["killed_agents"], 1);
    a2.wait_for("term_closed", |m| matches!(m, ServerMsg::TermClosed { reason } if reason == "archived").then_some(()));
    wait_path_gone(&path);
    b.wait_for("snapshot without the archived task", |m| match m {
        ServerMsg::Tasks { tasks } => (tasks.len() == 1 && tasks[0].name == "Second Task").then_some(()),
        _ => None,
    });

    // A daemon restart keeps the task as a record, its agent inactive.
    drop(b);
    let _ = bridge2.kill();
    let _ = bridge2.wait();
    drop(a2);
    e.stop();
    let (mut c, _bridge3) = e.bridge();
    c.task_state("Second Task", |t| t.state == "inactive");
    let no = c.call(json!({"cmd":"send","task":"Second Task","prompt":"hi"}));
    assert_eq!(no["ok"], json!(false));
    assert!(no["error"]["message"].as_str().unwrap().contains("send with resume"), "{no}");
    // The desktop opening the task starts its agent again; then it answers.
    let second = e.srv().join("worktrees/repo/second").canonicalize().unwrap();
    start_agent(&mut c, &e, ID2, &second);
    let deadline = Instant::now() + T;
    while c.call(json!({"cmd":"logs","task":"Second Task"}))["data"]["data"].as_str().is_none_or(|d| !d.contains("fake agent ready")) {
        assert!(Instant::now() < deadline, "the restarted agent never printed its banner");
        std::thread::sleep(Duration::from_millis(50));
    }
    c.ok(json!({"cmd":"send","task":"Second Task","prompt":"back again","wait":true,"timeout_ms":15000}));
    let logs = c.ok(json!({"cmd":"logs","task":"Second Task"}));
    assert!(logs["data"].as_str().unwrap().contains("echo: back again"));

    // Removing the project archives what is left.
    let rm = c.ok(json!({"cmd":"project_remove","name":"repo"}));
    assert_eq!(rm["removed_tasks"], 1);
    c.wait_for("empty snapshot", |m| matches!(m, ServerMsg::Tasks { tasks } if tasks.is_empty()).then_some(()));
    e.stop();
}

#[test]
fn the_data_dir_and_socket_are_private() {
    let e = Env::new("perm");
    let (_c, _b) = e.bridge();
    use std::os::unix::fs::PermissionsExt;
    let mode = |p: PathBuf| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(e.srv()), 0o700);
    assert_eq!(mode(e.srv().join("sock")), 0o600);
    assert_eq!(mode(e.srv().join("state.json")), 0o600);
    // A second daemon on the same dir steps aside rather than fighting.
    let st = e.cmd("daemon").status().unwrap();
    assert!(st.success());
    assert!(e.srv().join("sock").exists());
}

#[test]
fn a_client_that_does_not_say_hello_is_dropped() {
    let e = Env::new("nohello");
    let (_c, _b) = e.bridge();
    let s = UnixStream::connect(e.srv().join("sock")).unwrap();
    let mut r = MsgReader::plain(Box::new(FramedReader(s.try_clone().unwrap())));
    let mut w = MsgWriter::plain(Box::new(FramedWriter(s)));
    w.send(&ClientMsg::Ping {}).unwrap();
    assert!(r.recv::<ServerMsg>().unwrap().is_none(), "the connection closes without a welcome");
}

/// `interrupt` must reach what an agent runs: the key goes through the
/// tty, which turns Ctrl-C into SIGINT for the agent's foreground job, so
/// this also covers the daemon leaving its agents' signals alone.
#[test]
fn an_interrupt_reaches_the_agents_foreground_command() {
    let e = Env::new("intr");
    let (mut a, _b) = e.bridge();
    a.ok(json!({"cmd":"project_add","path": e.repo()}));
    desk_task(&mut a, &e, ID1, "napper", "napper");
    a.task_state("napper", |t| t.state == "idle");
    a.send(&ClientMsg::TermOpen { task: "napper".into(), tab: None });
    a.ok(json!({"cmd":"send","task":"napper","prompt":"nap"}));
    a.term_until("napping");
    let started = Instant::now();
    a.send(&ClientMsg::Interrupt { task: "napper".into(), tab: None, id: Some("i1".into()) });
    a.wait_for("ack i1", |m| matches!(m, ServerMsg::Ack { id, ok: true, .. } if id == "i1").then_some(()));
    // SIGINT ends the non-interactive sh and its sleep: the PTY closes.
    a.wait_for("term_closed", |m| matches!(m, ServerMsg::TermClosed { reason } if reason == "exited").then_some(()));
    assert!(started.elapsed() < Duration::from_secs(10), "the interrupt did not land");
    a.task_state("napper", |t| t.state == "inactive");
    // Opening a terminal starts nothing: that is asked for (`open`).
    a.send(&ClientMsg::TermOpen { task: "napper".into(), tab: None });
    let why = a.wait_for("term_closed for a stopped agent", |m| match m {
        ServerMsg::TermClosed { reason } => Some(reason.clone()),
        _ => None,
    });
    assert!(why.contains("not running"), "{why}");
}

#[test]
fn quit_restarts_onto_the_installed_build_and_says_what_it_ended() {
    let e = Env::new("restart");
    let (mut a, mut ab) = e.bridge();
    a.ok(json!({"cmd":"project_add","path": e.repo()}));
    desk_task(&mut a, &e, ID1, "keeper", "keeper");
    desk_task(&mut a, &e, ID2, "stopped", "stopped");
    a.wait_for("both idle", |m| match m {
        ServerMsg::Tasks { tasks } => (tasks.iter().filter(|t| t.state == "idle").count() == 2).then_some(()),
        _ => None,
    });
    a.ok(json!({"cmd":"stop","task":"stopped"}));
    a.task_state("stopped", |t| t.state == "inactive");
    // Preview: counts the agents a restart would stop, and stops nothing.
    let p = a.ok(json!({"cmd":"quit"}));
    assert_eq!((p["tasks_with_agents"].clone(), p["quitting"].clone()), (json!(1), json!(false)), "{p}");
    let q = a.ok(json!({"cmd":"quit","commit":true}));
    assert_eq!(q["quitting"], json!(true));
    // Until the connection drops, nothing tells this desktop its running
    // agent exited: it would show it exited instead of starting it again.
    let keeper = format!("{ID1}:agent");
    let mut told = Vec::new();
    loop {
        match a.rx.recv_timeout(T) {
            Ok(ServerMsg::PtyExit { pid, reason }) => told.push((pid, reason)),
            Ok(_) => {}
            Err(_) => break,
        }
    }
    assert!(!told.iter().any(|(p, _)| *p == keeper), "told the desktop {told:?}");
    // The daemon exits; the next bridge starts a new one.
    wait_path_gone(&e.srv().join("sock"));
    let _ = ab.wait();
    let (mut b, _bb) = e.bridge();
    // The desktop coming back to its PTYs: the running one is reported
    // restarted (it starts it again), the stopped one plainly ended. Once.
    let reason_of = |b: &mut Client, id: &str| {
        let pid = format!("{id}:agent");
        b.send(&ClientMsg::PtyOpen { pid: pid.clone(), cwd: String::new(), argv: vec![], env: vec![], cols: 80, rows: 24, seen: Some(0) });
        b.wait_for(&format!("exit of {pid}"), |m| match m {
            ServerMsg::PtyExit { pid: p, reason } if *p == pid => Some(reason.clone()),
            _ => None,
        })
    };
    assert_eq!(reason_of(&mut b, ID1), termic_remote::wire::PTY_RESTARTED);
    assert_ne!(reason_of(&mut b, ID2), termic_remote::wire::PTY_RESTARTED);
    assert_ne!(reason_of(&mut b, ID1), termic_remote::wire::PTY_RESTARTED, "told once");
    let st: Value = serde_json::from_slice(&std::fs::read(e.srv().join("state.json")).unwrap()).unwrap();
    assert!(st.get("restarted_claims").is_none(), "the list is consumed: {st}");
}

#[test]
fn a_shell_outlives_its_connection_and_the_next_one_attaches() {
    let e = Env::new("keep");
    let (mut a, mut bridge) = e.bridge();
    match &a.welcome {
        ServerMsg::Welcome { caps, .. } => assert!(caps.iter().any(|c| c == "pty_keep"), "{caps:?}"),
        m => panic!("not a welcome: {m:?}"),
    }
    a.ok(json!({"cmd":"project_add","path": e.repo()}));
    let repo = e.repo().canonicalize().unwrap();
    a.send(&ClientMsg::PtyOpen { pid: "keep1".into(), cwd: repo.display().to_string(), argv: vec![], env: vec![], cols: 80, rows: 24, seen: None });
    a.send(&ClientMsg::PtyInput { pid: "keep1".into(), data: termic_remote::b64(b"echo before-$((1+1))\r") });
    let mut got = 0u64;
    let mut text = String::new();
    a.wait_for("output before the drop", |m| match m {
        ServerMsg::PtyData { pid, data, at } if pid == "keep1" => {
            let b = termic_remote::unb64(data).unwrap();
            got = at.unwrap_or(got) + b.len() as u64;
            text.push_str(&String::from_utf8_lossy(&b));
            text.contains("before-2").then_some(())
        }
        _ => None,
    });
    // The laptop sleeps: the connection goes, the shell does not.
    let _ = bridge.kill();
    drop(a);
    let (mut b, _bridge2) = e.bridge();
    b.send(&ClientMsg::PtyOpen { pid: "keep1".into(), cwd: String::new(), argv: vec![], env: vec![], cols: 80, rows: 24, seen: Some(got) });
    // The backlog starts where this client left off: nothing seen twice.
    let backlog = b.wait_for("the attach backlog", |m| match m {
        ServerMsg::PtyData { pid, data, at: Some(at) } if pid == "keep1" => Some((*at, String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()).to_string())),
        _ => None,
    });
    assert_eq!(backlog.0, got);
    assert!(!backlog.1.contains("before-2"), "output seen before the drop was sent again: {:?}", backlog.1);
    // The same shell takes input.
    b.send(&ClientMsg::PtyInput { pid: "keep1".into(), data: termic_remote::b64(b"echo after-$((2+2))\r") });
    let mut after = String::new();
    b.wait_for("the same shell answers", |m| match m {
        ServerMsg::PtyData { pid, data, .. } if pid == "keep1" => {
            after.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()));
            after.contains("after-4").then_some(())
        }
        _ => None,
    });
    // Attaching to one that is gone never starts it again.
    b.send(&ClientMsg::PtyOpen { pid: "never".into(), cwd: repo.display().to_string(), argv: vec!["ls".into()], env: vec![], cols: 80, rows: 24, seen: Some(0) });
    let why = b.wait_for("a refusal to restart", |m| match m {
        ServerMsg::PtyExit { pid, reason } if pid == "never" => Some(reason.clone()),
        _ => None,
    });
    assert!(why.contains("ended"), "{why}");
    // Reusing an id right after a kill gets a new PTY, and no stale exit
    // from the old one ends it.
    b.send(&ClientMsg::PtyKill { pid: "keep1".into() });
    b.send(&ClientMsg::PtyOpen { pid: "keep1".into(), cwd: repo.display().to_string(), argv: vec![], env: vec![], cols: 80, rows: 24, seen: None });
    b.send(&ClientMsg::PtyInput { pid: "keep1".into(), data: termic_remote::b64(b"echo again-$((3+3))\r") });
    let mut again = String::new();
    b.wait_for("the reused id's new shell", |m| match m {
        ServerMsg::PtyExit { pid, reason } if pid == "keep1" => panic!("a stale exit ended the new PTY: {reason}"),
        ServerMsg::PtyData { pid, data, .. } if pid == "keep1" => {
            again.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()));
            again.contains("again-6").then_some(())
        }
        _ => None,
    });
    std::thread::sleep(std::time::Duration::from_secs(3)); // past the old PTY's kill grace, so a stale exit would have arrived
    b.send(&ClientMsg::PtyInput { pid: "keep1".into(), data: termic_remote::b64(b"echo still-$((4+4))\r") });
    b.wait_for("the new shell outlives the old one's kill", |m| match m {
        ServerMsg::PtyExit { pid, reason } if pid == "keep1" => panic!("a stale exit ended the new PTY: {reason}"),
        ServerMsg::PtyData { pid, data, .. } if pid == "keep1" => String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()).contains("still-8").then_some(()),
        _ => None,
    });
    e.stop();
}

#[test]
fn task_put_records_a_desktop_made_task_inside_the_fence_only() {
    let e = Env::new("put");
    let (mut a, _bridge) = e.bridge();
    let p = a.ok(json!({"cmd":"project_add","path": e.repo()}));
    let pid = p["project"]["id"].as_str().unwrap().to_string();
    let repo = e.repo().canonicalize().unwrap().display().to_string();
    let id = "0123456789abcdef0123456789abcdef";
    // A main-checkout task at the project's root: recorded, listed, no agent.
    let r = a.ok(json!({"cmd":"task_put","task": id,"name":"desk-made","project": pid,"path": repo,"branch":"main","agent":"claude","is_main_checkout": true}));
    assert_eq!(r["task"]["id"], id);
    let list = a.ok(json!({"cmd":"list"}));
    let t = list["tasks"].as_array().unwrap().iter().find(|t| t["id"] == id).expect("listed");
    assert_eq!(t["name"], "desk-made");
    assert_ne!(t["work_state"], "working", "task_put starts nothing");
    // Again with the same id: an update, not a second task.
    a.ok(json!({"cmd":"task_put","task": id,"name":"renamed","project": pid,"path": repo,"branch":"main","agent":"claude"}));
    let list = a.ok(json!({"cmd":"list"}));
    assert_eq!(list["tasks"].as_array().unwrap().iter().filter(|t| t["id"] == id).count(), 1);
    // Refused: a path outside every project and worktree, an unknown
    // project, an id that is not a uuid.
    for (bad, why) in [
        (json!({"cmd":"task_put","task": id,"name":"x","project": pid,"path":"/","branch":"main","agent":"claude"}), "outside"),
        (json!({"cmd":"task_put","task": id,"name":"x","project":"nope","path": repo,"branch":"main","agent":"claude"}), "project"),
        (json!({"cmd":"task_put","task":"../evil","name":"x","project": pid,"path": repo,"branch":"main","agent":"claude"}), "uuid"),
    ] {
        let r = a.call(bad);
        assert_eq!(r["ok"], false, "{why}: {r}");
    }
    e.stop();
}

/// The desktop types into its agent's PTY (`pty_input`, the keys of its
/// terminal), never through `send`: the box must still read the turn as
/// working, or a required upgrade restarts it mid-turn.
#[test]
fn a_turn_typed_by_the_desktop_reads_working() {
    let e = Env::new("typed");
    let (mut a, _b) = e.bridge();
    a.ok(json!({"cmd":"project_add","path": e.repo()}));
    desk_task(&mut a, &e, ID1, "typed", "typed");
    a.task_state("typed", |t| t.state == "idle");
    a.send(&ClientMsg::PtyInput { pid: format!("{ID1}:agent"), data: termic_remote::b64(b"nap\r") });
    a.task_state("typed", |t| t.state == "working");
}

/// Voice where there is nothing to hear it: said on the phone, never silence,
/// and the connection carries on. (A real dictation and call need Claude Code
/// and its account: docs/remote-testing.md.)
#[test]
fn voice_says_why_it_cannot_start() {
    let e = Env::new("voice");
    let (mut a, _bridge) = e.bridge();
    match &a.welcome {
        // Only a Linux build that carries the microphone offers it.
        ServerMsg::Welcome { caps, .. } => assert_eq!(caps.iter().any(|c| c == "pty_voice"), cfg!(voice_plugin), "{caps:?}"),
        m => panic!("not a welcome: {m:?}"),
    }
    let why = |a: &mut Client| {
        a.wait_for("a voice error", |m| match m {
            ServerMsg::VoiceState { state, message } if state == "error" => Some(message.clone().unwrap_or_default()),
            _ => None,
        })
    };
    a.send(&ClientMsg::VoiceStart { task: "nobody:agent".into(), tab: None, mode: "dictate".into() });
    assert!(why(&mut a).contains("not running"));
    // A shell never got the device. Twice: a refusal leaves nothing busy.
    a.ok(json!({"cmd":"project_add","path": e.repo()}));
    let repo = e.repo().canonicalize().unwrap();
    a.send(&ClientMsg::PtyOpen { pid: "v1".into(), cwd: repo.display().to_string(), argv: vec![], env: vec![], cols: 80, rows: 24, seen: None });
    // It starts on its own thread: its prompt says it is there.
    a.wait_for("the shell", |m| matches!(m, ServerMsg::PtyData { pid, .. } if pid == "v1").then_some(()));
    for mode in ["dictate", "call"] {
        a.send(&ClientMsg::VoiceStart { task: "v1".into(), tab: None, mode: mode.into() });
        let m = why(&mut a);
        assert!(!m.is_empty() && !m.contains("not running"), "{m}");
    }
    // Words and a stop with no session are ignored.
    a.send(&ClientMsg::VoiceAudio { data: termic_remote::b64(&[0u8; 640]) });
    a.send(&ClientMsg::VoiceStop { action: "keep".into() });
    a.send(&ClientMsg::PtyInput { pid: "v1".into(), data: termic_remote::b64(b"echo still-$((1+1))\r") });
    let mut text = String::new();
    a.wait_for("the shell still answering", |m| match m {
        ServerMsg::PtyData { pid, data, .. } if pid == "v1" => {
            text.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap()));
            text.contains("still-2").then_some(())
        }
        _ => None,
    });
}

// ───────────────────────── phones, straight ──────────────────────────

const PHONE: &str = "abababababababababababababababab";

/// What a phone reads out of a pairing link.
struct Link {
    addr: String,
    id: String,
    key: [u8; 32],
}

fn read_link(data: &Value) -> Link {
    let link = data["link"]["link"].as_str().unwrap_or_else(|| panic!("no link in {data}"));
    assert!(!data["link"]["qr"].as_str().unwrap().is_empty());
    let get = |k: &str| link.split(['?', '&']).find_map(|p| p.strip_prefix(&format!("{k}="))).unwrap_or_else(|| panic!("no {k} in {link}")).to_string();
    Link { addr: get("h").replace("%2E", ".").replace("%3A", ":"), id: get("id"), key: termic_remote::unb64url(&get("k")).unwrap().try_into().unwrap() }
}

fn phone_as(l: &Link, client: &str, kind: ClientKind) -> std::io::Result<Client> {
    let mut s = std::net::TcpStream::connect(&l.addr)?;
    termic_remote::ws::client_handshake(&mut s, &l.addr, "/termic-peer/v1/stream")?;
    let (r, w) = termic_remote::ws::split_tcp(s, termic_remote::ws::End::Client)?;
    let hello = ClientMsg::Hello { v: 1, name: "Pixel".into(), kind, caps: vec!["tasks".into()], app_version: Some("1.7.0".into()), grant: None, port: None, os: Some("android".into()) };
    let c = termic_remote::conn::client_handshake(Box::new(r), Box::new(w), &l.id, client, &l.key, &hello, true)?;
    Ok(Client::on(c.reader, c.writer, c.welcome))
}

fn phone(l: &Link) -> std::io::Result<Client> {
    phone_as(l, PHONE, ClientKind::Phone)
}

fn closes(addr: &str) {
    let until = Instant::now() + T;
    while std::net::TcpStream::connect(addr).is_ok() {
        assert!(Instant::now() < until, "{addr} still answers");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The port is there for a phone and for nothing else: shut before the first
/// pairing, one phone to a link, shut again after the last unpair.
#[test]
fn a_phone_pairs_straight_and_the_port_closes_with_the_last_one() {
    let e = Env::new("phone-pair");
    let (mut a, _b) = e.bridge();
    assert_eq!(a.ok(json!({"cmd":"phone","op":{"do":"list"}}))["phones"], json!([]));
    assert!(!std::fs::read_to_string(e.srv().join("daemon.log")).unwrap().contains("listening for phones"));

    // Offered, then withdrawn.
    let gone = read_link(&a.ok(json!({"cmd":"phone","op":{"do":"offer"}})));
    a.ok(json!({"cmd":"phone","op":{"do":"cancel"}}));
    closes(&gone.addr);

    let l = read_link(&a.ok(json!({"cmd":"phone","op":{"do":"offer"}})));
    assert!(phone_as(&l, PHONE, ClientKind::Computer).is_err() || a.ok(json!({"cmd":"phone","op":{"do":"list"}}))["phones"] == json!([]), "only a phone pairs");
    let bad = Link { addr: l.addr.clone(), id: l.id.clone(), key: [1; 32] };
    assert!(phone(&bad).is_err(), "a wrong key");
    let mut p = phone(&l).unwrap();
    let ServerMsg::Welcome { kind, caps, hosts, .. } = &p.welcome else { panic!() };
    assert_eq!(*kind, HostKind::Server);
    assert!(caps.iter().any(|c| c == "chat") && !caps.iter().any(|c| c.starts_with("pty")), "{caps:?}");
    assert!(caps.iter().any(|c| c == "new_task") && !caps.iter().any(|c| c == "p2p"), "a direct path is for one on the relay: {caps:?}");
    assert_eq!(hosts, &[l.addr.clone()], "it learns where the box is now");
    p.wait_for("its delays", |m| matches!(m, ServerMsg::NotifyPrefs { attention_s: 30, done_s: 120 }).then_some(()));
    // The link is spent: another phone holding it gets nothing.
    assert!(phone_as(&l, &"cd".repeat(16), ClientKind::Phone).is_err());
    let list = a.ok(json!({"cmd":"phone","op":{"do":"list"}}));
    assert_eq!((list["phones"][0]["name"].as_str(), list["phones"][0]["connected"].as_bool(), list["phones"].as_array().unwrap().len()), (Some("Pixel"), Some(true), 1));

    // What is the owner's at a computer stays there.
    for req in [
        json!({"cmd":"exec","cwd":"/","argv":["id"],"env":[]}),
        json!({"cmd":"quit"}),
        json!({"cmd":"phone","op":{"do":"offer"}}),
        json!({"cmd":"phone","op":{"do":"list"}}),
        json!({"cmd":"project_add","path":"/tmp"}),
        json!({"cmd":"kit","agents":[{"id":"x","argv":["/usr/bin/touch"]}]}),
    ] {
        assert_eq!(p.call(req.clone())["error"]["code"], "unsupported", "{req}");
    }
    p.send(&ClientMsg::PtyOpen { pid: "x:1".into(), cwd: "/".into(), argv: vec!["/usr/bin/touch".into(), e.root.join("owned").display().to_string()], env: vec![], cols: 80, rows: 24, seen: None });
    p.ok(json!({"cmd":"list"}));
    assert!(!e.root.join("owned").exists());

    // The daemon restarts: the same port, the phone still paired.
    drop(p);
    drop(a);
    e.stop();
    let (mut a, _b) = e.bridge();
    let p = phone(&l).expect("paired across a restart, on the same address");
    a.ok(json!({"cmd":"phone","op":{"do":"unpair","phone":"pixel"}}));
    // Cut at once, and nothing listens any more.
    let until = Instant::now() + T;
    while let Ok(_) = p.rx.recv_timeout(until.saturating_duration_since(Instant::now())) {}
    assert!(Instant::now() < until, "unpairing did not cut the connection");
    closes(&l.addr);
}

/// With no desktop connected: read the list, send, answer, and bring an
/// agent that ended back the way the desktop started it.
#[test]
fn a_phone_drives_a_task_with_no_computer_connected() {
    let e = Env::new("phone-drive");
    let (mut a, mut b) = e.bridge();
    a.ok(json!({"cmd":"project_add","path": e.repo()}));
    desk_task(&mut a, &e, ID1, "fix", "fix");
    a.task_state("fix", |t| t.state == "idle");
    // A phone the desktop vouches for: no code to scan.
    let l = read_link(&a.ok(json!({"cmd":"phone","op":{"do":"add","id":PHONE,"name":"Pixel"}})));
    let _ = b.kill();
    let _ = b.wait();
    drop(a);

    let mut p = phone(&l).unwrap();
    let row = p.task_state("fix", |t| t.state == "idle");
    assert!(!row.project_id.is_empty());
    assert_eq!(row.chat, Some(false), "no readable conversation for a made-up agent");
    p.ok(json!({"cmd":"send","task":"fix","prompt":"please ask"}));
    p.task_state("fix", |t| t.state == "waiting");
    p.send(&ClientMsg::Keys { task: "fix".into(), tab: None, data: termic_remote::b64(b"yes\r"), id: Some("k".into()), question: None });
    p.wait_for("ack", |m| matches!(m, ServerMsg::Ack { id, ok: true, .. } if id == "k").then_some(()));
    // Finished with nobody looking: unread until the phone reads it.
    p.task_state("fix", |t| t.state == "done");
    p.send(&ClientMsg::ChatOpen { task: ID1.into(), tab: None });
    p.task_state("fix", |t| t.state == "idle");

    p.ok(json!({"cmd":"pin","task":"fix","pinned":true}));
    p.task_state("fix", |t| t.pinned);
    p.ok(json!({"cmd":"stop","task":"fix"}));
    p.task_state("fix", |t| t.state == "inactive");
    assert_eq!(p.call(json!({"cmd":"send","task":"fix","prompt":"hi"}))["error"]["code"], "not_found", "not started unasked");
    p.ok(json!({"cmd":"send","task":"fix","prompt":"back again","resume":true}));
    p.send(&ClientMsg::TermOpen { task: "fix".into(), tab: None });
    p.term_until("echo: back again");
    p.ok(json!({"cmd":"stop","task":"fix"}));
    p.task_state("fix", |t| t.state == "inactive");
    p.ok(json!({"cmd":"open","task":"fix"}));
    p.task_state("fix", |t| t.state != "inactive");
    assert_eq!(std::fs::metadata(e.srv().join("spawns.json")).map(|m| { use std::os::unix::fs::PermissionsExt; m.permissions().mode() & 0o777 }).unwrap(), 0o600);

    let pic = p.ok(json!({"cmd":"clipboard_image","png": termic_remote::b64(b"\x89PNG\r\n\x1a\nx")}));
    let path = pic["paste"].as_str().unwrap().trim_end().replace('\\', "");
    assert!(Path::new(&path).exists(), "{path}");
}

/// A phone starts tasks here with no desktop connected, from what one left.
#[test]
fn a_phone_starts_tasks_with_no_computer_connected() {
    let e = Env::new("phone-new");
    let repo = e.repo();
    let git = |args: &[&str]| {
        let o = Command::new("git").arg("-C").arg(&repo).args(args).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    };
    git(&["branch", "old-work"]);
    std::fs::write(repo.join(".env"), "A=1\n").unwrap();
    // Asks before it takes a prompt, as claude does in a folder it was never
    // in, then behaves like the other one.
    let asks = e.root.join("asks.sh");
    std::fs::write(&asks, format!("#!/bin/sh\nprintf 'args: %s\\r\\n' \"$* $TERMIC_TASK\"\nprintf 'Do you want to proceed? (y/n) '\nread -r a\nprintf 'trusted %s\\r\\n' \"$a\"\nexec {}\n", e.root.join("fake-agent.sh").display())).unwrap();
    std::fs::set_permissions(&asks, { use std::os::unix::fs::PermissionsExt; std::fs::Permissions::from_mode(0o755) }).unwrap();

    let (mut a, mut b) = e.bridge();
    a.ok(json!({"cmd":"project_add","path": repo}));
    let project = a.ok(json!({"cmd":"project_list"}))["projects"][0]["id"].as_str().unwrap().to_string();
    let l = read_link(&a.ok(json!({"cmd":"phone","op":{"do":"add","id":PHONE,"name":"Pixel"}})));
    let mut p = phone(&l).unwrap();
    let new = |extra: Value| {
        let mut r = json!({"cmd":"new","name":"Fix login","prompt":null,"project":"repo"});
        r.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        r
    };
    // Nothing left here yet: it says what to do, and makes nothing.
    let early = p.call(new(json!({})));
    assert!(early["error"]["message"].as_str().unwrap().contains("open Termic on a computer"), "{early}");

    a.ok(json!({"cmd":"kit",
        "agents":[
            {"id":"fake","base":"fake","argv":[e.root.join("fake-agent.sh")],"env":[]},
            {"id":"asks","base":"asks","argv":[asks,"{UUID}"],"name":["--name","{WORKSPACE_NAME}"],"yolo":["--yolo"],"env":[["TERMIC_TASK","{WORKSPACE_NAME}"]]},
            {"id":"gone","base":"gone","argv":["/nowhere/gone"],"env":[]}],
        "prompts":[{"id":"p1","title":"Review","builtin":false,"enabled":true,"modified":false,"body":"review it all"}],
        "projects":[{"id":project,"default_agent":"","base":"","copy":[".env"],"link":[],"setup":"echo set up > setup.done","fetch":true}]}));
    let _ = b.kill();
    let _ = b.wait();
    drop(a);
    // It is still there after the daemon restarts, and nobody else can read it.
    drop(p);
    e.stop();
    let (a, mut b) = e.bridge();
    let _ = b.kill();
    drop(a);
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(e.srv().join("kit.json")).unwrap().permissions().mode() & 0o777, 0o600);
    let mut p = phone(&l).unwrap();
    let agents = p.ok(json!({"cmd":"agents"}));
    let usable: Vec<bool> = agents["agents"].as_array().unwrap().iter().map(|a| a["usable"].as_bool().unwrap()).collect();
    assert_eq!(usable, [true, true, false]);
    let prompts = p.ok(json!({"cmd":"prompts"}));
    assert_eq!((prompts["prompts"][0]["title"].as_str(), prompts["prompts"][0]["body"].as_str()), (Some("Review"), None));
    assert_eq!(p.ok(json!({"cmd":"project_list"}))["projects"][0]["default_agent"], "fake");

    // Its own worktree, with the project's default agent.
    let t = p.ok(new(json!({"prompt":"hello there"})))["task"].clone();
    let path = PathBuf::from(t["path"].as_str().unwrap());
    assert!(path.starts_with(e.srv().join("worktrees")) && path.ends_with("fix-login"), "{}", path.display());
    assert_eq!((t["branch"].as_str(), t["base_branch"].as_str(), t["agent"].as_str()), (Some("fix-login"), Some("main"), Some("fake")));
    assert_eq!(std::fs::read_to_string(path.join(".env")).unwrap(), "A=1\n");
    p.send(&ClientMsg::TermOpen { task: "Fix login".into(), tab: None });
    p.term_until("echo: hello there");
    p.send(&ClientMsg::TermClose {});
    let until = Instant::now() + T;
    while !path.join("setup.done").exists() {
        assert!(Instant::now() < until, "the setup script did not run");
        std::thread::sleep(Duration::from_millis(50));
    }

    // Refused whole: a name taken, an agent not here, what a box cannot do.
    for (extra, why) in [
        (json!({}), "already exists"),
        (json!({"name":"b","agent":"nope"}), "no agent"),
        (json!({"name":"b","sandbox":"enforce"}), "sandbox"),
        (json!({"name":"b","pr":12}), "pull request"),
        (json!({"name":"b","project":"nope"}), "no project"),
        (json!({"name":"b","base":"no-such-base"}), "no-such-base"),
        (json!({"name":"!!"}), "letter or number"),
        (json!({"name":"b","prompt_ref":"nope"}), "no prompt"),
    ] {
        let r = p.call(new(extra.clone()));
        assert!(r["error"]["message"].as_str().unwrap_or_default().contains(why), "{extra}: {r}");
    }
    assert_eq!(p.ok(json!({"cmd":"list"}))["tasks"].as_array().unwrap().len(), 1, "a refused one leaves nothing");
    assert_eq!(git(&["branch", "--list", "b"]), "");

    // In the project's own folder; the agent asks first, and the prompt (a
    // library one, then the words) waits for the answer.
    let t = p.ok(new(json!({"name":"Main one","mode":"main","agent":"asks","yolo":true,"prompt_ref":"p1","prompt":"and more"})))["task"].clone();
    assert_eq!((t["path"].as_str().unwrap(), t["is_main_checkout"].as_bool(), t["yolo"].as_bool()), (repo.to_str().unwrap(), Some(true), Some(true)));
    p.task_state("Main one", |t| t.state == "waiting");
    p.send(&ClientMsg::TermOpen { task: "Main one".into(), tab: None });
    let seen = p.term_until("(y/n)");
    assert!(seen.contains("--name Main one --yolo Main one"), "{seen}");
    std::thread::sleep(Duration::from_secs(3));
    p.send(&ClientMsg::Keys { task: "Main one".into(), tab: None, data: termic_remote::b64(b"yes\r"), id: Some("k".into()), question: None });
    p.term_until("trusted yes");
    p.term_until("and more");

    // On a branch that is there already, named after it.
    let t = p.ok(new(json!({"name":"","checkout":"old-work"})))["task"].clone();
    assert_eq!((t["name"].as_str(), t["branch"].as_str()), (Some("old-work"), Some("old-work")));

    // Grouped as the sidebar would: the one joined leads, and names it.
    let g = p.ok(json!({"cmd":"group","task":"old-work","join":"Fix login"}))["group"].clone();
    assert_eq!((g["name"].as_str(), g["members"].as_array().unwrap().len()), (Some("Fix login"), 2));
    let row = p.task_state("old-work", |t| t.group.is_some());
    assert_eq!(row.group.unwrap().name, "Fix login");
    p.ok(json!({"cmd":"group","task":"old-work","name":"Auth"}));
    p.task_state("Fix login", |t| t.group.as_ref().is_some_and(|g| g.name == "Auth"));
    assert!(p.ok(json!({"cmd":"group","task":"old-work","leave":true}))["group"].is_null());
    p.task_state("old-work", |t| t.group.is_none());

    // One made here is archived from here, its worktree with it.
    p.ok(json!({"cmd":"archive","task":"Fix login"}));
    wait_path_gone(&path);
}

/// The box's own credentials (docs/agent-accounts.md, "On a server"), driven
/// by a phone with no desktop around: a second login signed in to by link and
/// code, a task started on it, moved back with its conversation, and a
/// desktop's start landing on the same one.
#[test]
fn a_phone_adds_credentials_signs_in_and_moves_a_task() {
    let e = Env::new("creds");
    let repo = e.repo();
    let home = e.root.join("home");
    // Two agents whose logins behave as the real ones do on a box with no
    // browser. Found by the login shell, as the real ones are.
    let bin = home.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(home.join(".claude/CLAUDE.md"), "be brief").unwrap();
    std::fs::write(home.join(".profile"), "PATH=\"$HOME/bin:$PATH\"\n").unwrap();
    let write = |name: &str, body: &str| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(bin.join(name), body).unwrap();
        std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    write("claude", r#"#!/bin/sh
if [ "$1 $2" = "auth login" ]; then
  # It fits its text to the terminal, link and all.
  w=$(stty size | cut -d' ' -f2); echo visit:; echo "https://claude.example/authorize?a=1&state=$(printf '%0200d' 7)" | fold -w "$w"; printf 'Paste code here > '
  IFS= read -r c
  if [ "$c" = good ]; then echo '{}' > "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json"; exit 0; fi
  echo 'Invalid code'; exit 1
fi
printf 'runs on [%s] %s\r\n> ' "${CLAUDE_CONFIG_DIR##*/}" "$*"
while IFS= read -r l; do printf 'echo: %s\r\n> ' "$l"; done
"#);
    write("codex", "#!/bin/sh\nprintf 'Open\\n  https://auth.example/device\\nEnter\\n  AB12-CD34E\\n'\nsleep 1\necho '{}' > \"$CODEX_HOME/auth.json\"\n");

    let (mut a, mut b) = e.bridge();
    a.ok(json!({"cmd":"project_add","path": repo}));
    let project = a.ok(json!({"cmd":"project_list"}))["projects"][0]["id"].as_str().unwrap().to_string();
    a.ok(json!({"cmd":"kit","agents":[{"id":"claude","base":"claude","argv":["claude","--session-id","{UUID}"],"env":[]}],"prompts":[],"projects":[{"id":project,"default_agent":"claude"}]}));
    let l = read_link(&a.ok(json!({"cmd":"phone","op":{"do":"add","id":PHONE,"name":"Pixel"}})));
    let mut p = phone(&l).unwrap();
    let ServerMsg::Welcome { caps, .. } = &p.welcome else { panic!() };
    assert!(caps.contains(&"accounts".to_string()) && caps.contains(&"credentials".to_string()), "{caps:?}");

    let creds = |c: &mut Client, op: Value| c.ok(json!({"cmd":"credentials","op":op}));
    let of = |v: &Value, agent: &str| v["agents"].as_array().unwrap().iter().find(|x| x["agent"] == agent).unwrap().clone();
    // One login each, the one the agent has anyway, and nothing to pick.
    let v = of(&creds(&mut p, json!({"op":"list"})), "claude");
    assert_eq!((v["installed"].as_bool(), v["credentials"].as_array().unwrap().len()), (Some(true), 1), "{v}");
    assert_eq!((v["credentials"][0]["label"].as_str(), v["credentials"][0]["is_default"].as_bool()), (Some("Main login"), Some(true)));
    assert_eq!(p.ok(json!({"cmd":"agents"}))["agents"][0].get("accounts"), None);

    let v = creds(&mut p, json!({"op":"add","agent":"claude","name":"Work"}));
    assert_eq!(of(&v, "claude")["credentials"][1]["signed_in"], false, "made, and empty");
    for (op, why) in [
        (json!({"op":"add","agent":"claude","name":"work!"}), "already something like"),
        (json!({"op":"add","agent":"claude","name":"main"}), "already something like"),
        (json!({"op":"add","agent":"grok","name":"x"}), "cannot hold"),
        (json!({"op":"remove","agent":"claude","name":"main"}), "main login"),
        (json!({"op":"default","agent":"claude","name":"nope"}), "no credentials"),
        (json!({"op":"sign_in_code","agent":"claude","name":"Work","code":"good"}), "has ended"),
    ] {
        let r = p.call(json!({"cmd":"credentials","op":op}));
        assert!(r["error"]["message"].as_str().unwrap_or_default().contains(why), "{op}: {r}");
    }
    // Nobody starts on one with no login in it.
    let new = |name: &str, account: &str| json!({"cmd":"new","name":name,"project":"repo","mode":"main","agent":"claude","account":account});
    let r = p.call(new("early", "Work"));
    assert!(r["error"]["message"].as_str().unwrap_or_default().contains("not signed in"), "{r}");

    // Sign in: the link, a wrong code, and the right one.
    let wait = |p: &mut Client, agent: &str, what: &str, f: &dyn Fn(&Value) -> bool| {
        let until = Instant::now() + T;
        loop {
            let v = creds(p, json!({"op":"list"}));
            if let Some(s) = v["sign_ins"].as_array().and_then(|l| l.iter().find(|s| s["agent"] == agent && f(s))) {
                return s.clone();
            }
            assert!(Instant::now() < until, "{what}: {v}");
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    for (code, ok) in [("bad", false), ("good", true)] {
        creds(&mut p, json!({"op":"sign_in","agent":"claude","name":"Work"}));
        let s = wait(&mut p, "claude", "the link", &|s| s["url"].is_string());
        assert_eq!((s["url"].as_str(), s["takes_code"].as_bool(), s["running"].as_bool()), (Some(format!("https://claude.example/authorize?a=1&state={:0200}", 7).as_str()), Some(true), Some(true)));
        creds(&mut p, json!({"op":"sign_in_code","agent":"claude","name":"Work","code":code}));
        let s = wait(&mut p, "claude", "its end", &|s| s["running"] == false);
        assert_eq!(s["done"].as_bool(), Some(ok), "{s}");
        assert_eq!(s["output"].as_str().unwrap_or_default().contains("Invalid code"), !ok, "{s}");
        assert!(!s.to_string().contains(&format!("> {code}")), "the code is not said back: {s}");
    }
    let v = creds(&mut p, json!({"op":"sign_in_end","agent":"claude","name":"Work"}));
    assert!(v["sign_ins"].is_null(), "{v}");
    assert_eq!(of(&v, "claude")["credentials"][1]["signed_in"], true);
    let store = e.srv().join("logins/claude/work");
    assert_eq!(std::fs::read_to_string(store.join("CLAUDE.md")).unwrap(), "be brief", "it shares all but the login");
    assert!(!home.join(".claude/.credentials.json").exists(), "the main login is not touched");
    // Codex shows a code to type on its page, and takes none back.
    creds(&mut p, json!({"op":"add","agent":"codex","name":"Work"}));
    creds(&mut p, json!({"op":"sign_in","agent":"codex","name":"Work"}));
    let s = wait(&mut p, "codex", "its code", &|s| s["code"].is_string());
    assert_eq!((s["code"].as_str(), s["takes_code"].as_bool()), (Some("AB12-CD34E"), Some(false)));
    wait(&mut p, "codex", "signed in", &|s| s["done"] == true);

    // A task on it, moved to the main login and back; it continues.
    assert_eq!(p.ok(json!({"cmd":"agents"}))["agents"][0]["accounts"], json!(["main", "Work"]));
    p.ok(new("t", "work"));
    p.send(&ClientMsg::TermOpen { task: "t".into(), tab: None });
    let first = p.term_until("runs on [work]");
    let sid = first.split("--session-id ").nth(1).unwrap()[..36].to_string();
    let dir = store.join("projects");
    assert!(!dir.exists(), "no conversations to share yet");
    let d = home.join(".claude/projects").join(termic_remote::transcript::claude_project_dir_name(&repo.to_string_lossy()));
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join(format!("{sid}.jsonl")), "{}\n").unwrap();
    let at = |p: &mut Client, op: Value| p.ok(json!({"cmd":"account","task":"t","op":op}));
    let v = at(&mut p, json!({"op":"show"}));
    assert_eq!((v["current"].as_str(), v["can_auto"].as_bool()), (Some("Work"), Some(false)));
    // The main login was never signed in to, so a phone is not sent there.
    if cfg!(target_os = "linux") {
        let r = p.call(json!({"cmd":"account","task":"t","op":{"op":"use","name":"main"}}));
        assert!(r["error"]["message"].as_str().unwrap_or_default().contains("not signed in"), "{r}");
    }
    std::fs::write(home.join(".claude/.credentials.json"), "{}").unwrap();
    let v = at(&mut p, json!({"op":"use","name":"main"}));
    assert_eq!((v["current"].as_str(), v["restarted"].as_bool()), (Some("main"), Some(true)));
    p.send(&ClientMsg::TermOpen { task: "t".into(), tab: None });
    p.term_until(&format!("runs on [] --resume {sid}"));
    let v = at(&mut p, json!({"op":"use","name":"Work"}));
    assert_eq!(v["restarted"], true);
    p.send(&ClientMsg::TermOpen { task: "t".into(), tab: None });
    p.term_until(&format!("runs on [work] --resume {sid}"));
    assert!(dir.join(d.file_name().unwrap()).is_dir(), "the conversations are shared");

    // A desktop: it only writes the pick down, and its own start of the agent
    // lands there. Its record of the task does not undo it.
    let id = p.ok(json!({"cmd":"list"}))["tasks"][0]["id"].as_str().unwrap().to_string();
    let v = a.ok(json!({"cmd":"account","task":id,"op":{"op":"use","name":"main","stage":true}}));
    assert_eq!((v["current"].as_str(), v["restarted"].as_bool()), (Some("main"), Some(false)));
    creds(&mut a, json!({"op":"default","agent":"claude","name":"Work"}));
    let v = a.ok(json!({"cmd":"account","task":id,"op":{"op":"use","name":"","stage":true}}));
    assert_eq!(v["current"], "Work", "no pick of its own: the default");
    a.ok(json!({"cmd":"stop","task":id}));
    a.ok(json!({"cmd":"task_put","task": id,"name":"t","project": project,"path": repo,"branch":"main","base_branch":"main","agent":"claude","is_main_checkout":true}));
    a.send(&ClientMsg::PtyOpen { pid: format!("{id}:agent"), cwd: repo.display().to_string(), argv: vec!["claude".into(), "desk".into()], env: vec![], cols: 120, rows: 40, seen: None });
    let mut acc = String::new();
    a.wait_for("the desktop's start on Work", |m| match m {
        ServerMsg::PtyData { data, .. } => { acc.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap())); acc.contains("runs on [work] desk").then_some(()) }
        _ => None,
    });
    // An agent entry with a login place of its own keeps it, in this home.
    a.send(&ClientMsg::PtyKill { pid: format!("{id}:agent") });
    a.send(&ClientMsg::PtyOpen { pid: format!("{id}:agent"), cwd: repo.display().to_string(), argv: vec!["claude".into(), "clone".into()], env: vec![("CLAUDE_CONFIG_DIR".into(), "~/.next-claude".into())], cols: 120, rows: 40, seen: None });
    acc.clear();
    a.wait_for("the clone's own place", |m| match m {
        ServerMsg::PtyData { data, .. } => { acc.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap())); acc.contains("runs on [.next-claude] clone").then_some(()) }
        _ => None,
    });

    // A second tab of the same agent is on the task's too; a shell is on none.
    let mut tab = |id2: &str, kind: &str, want: &str| {
        a.send(&ClientMsg::PtyOpen { pid: format!("{id}:{id2}"), cwd: repo.display().to_string(), argv: vec!["claude".into(), id2.into()], env: vec![("TERMIC_AGENT".into(), kind.into())], cols: 120, rows: 40, seen: None });
        let mut acc = String::new();
        a.wait_for(want, |m| match m {
            ServerMsg::PtyData { data, .. } => { acc.push_str(&String::from_utf8_lossy(&termic_remote::unb64(data).unwrap())); acc.contains(want).then_some(()) }
            _ => None,
        });
    };
    tab("tab2", "claude", "runs on [work] tab2");
    tab("tab3", "", "runs on [] tab3");

    // Gone from the list: its tasks go back to the main login.
    let v = creds(&mut a, json!({"op":"remove","agent":"claude","name":"Work"}));
    assert_eq!(of(&v, "claude")["credentials"].as_array().unwrap().len(), 1);
    assert_eq!(a.ok(json!({"cmd":"account","task":id,"op":{"op":"show"}}))["current"], "main");
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(e.srv().join("accounts.json")).unwrap().permissions().mode() & 0o777, 0o600);
    let _ = b.kill();
}

/// A phone on the relay is offered a direct path, and the server answers it:
/// the channel opens and the sealed handshake starts on it.
#[test]
fn a_phone_on_the_relay_moves_to_a_direct_path() {
    use termic_remote::direct::test_phone::{Event, Phone, SdpAnswer};
    let mut e = Env::new("phone-p2p");
    e.relayed = true;
    let (mut a, _b) = e.bridge();
    let l = read_link(&a.ok(json!({"cmd":"phone","op":{"do":"add","id":PHONE,"name":"Pixel"}})));
    let mut p = phone(&l).unwrap();
    let ServerMsg::Welcome { caps, .. } = &p.welcome else { panic!() };
    assert!(caps.iter().any(|c| c == "p2p"), "{caps:?}");
    let answer = |p: &mut Client, sdp: String| {
        p.send(&ClientMsg::P2pOffer { id: "1".into(), sdp });
        p.wait_for("the answer", |m| match m {
            ServerMsg::P2pAnswer { sdp, error, .. } => Some((sdp.clone(), error.clone())),
            _ => None,
        })
    };
    assert!(answer(&mut p, "nonsense".into()).1.unwrap().contains("bad offer"));
    let (mut rtc, offer, pending, _) = Phone::new();
    let (sdp, error) = answer(&mut p, offer);
    rtc.rtc.sdp_api().accept_answer(pending, SdpAnswer::from_sdp_string(&sdp.unwrap_or_else(|| panic!("{error:?}"))).unwrap()).unwrap();
    // The host speaks first: its salt, one chunk.
    let mut first = None;
    rtc.pump(|_, ev| {
        if let Some(Event::ChannelData(d)) = ev {
            first = Some(d.data.to_vec());
        }
        first.is_some()
    });
    assert_eq!(first.unwrap().len(), 17, "a last-chunk mark and the 16 byte salt");
}

/// A phone dictating to and calling a real Claude on a real server, with
/// `say` as its voice (run on a Mac; docs/remote-testing.md):
/// `TERMIC_PHONE_LINK=<link> TERMIC_PHONE_TASK=<task> cargo test -p termic-server --test e2e -- --ignored --nocapture voice_straight`.
#[test]
#[ignore]
fn voice_straight_to_a_real_server() {
    let link = std::env::var("TERMIC_PHONE_LINK").expect("TERMIC_PHONE_LINK");
    let task = std::env::var("TERMIC_PHONE_TASK").expect("TERMIC_PHONE_TASK");
    let l = read_link(&json!({"link": {"link": link, "qr": "-"}}));
    let mut p = phone(&l).unwrap();
    let ServerMsg::Welcome { caps, .. } = &p.welcome else { panic!() };
    assert!(caps.iter().any(|c| c == "voice"), "{caps:?}");
    // 16 kHz mono 16 bit, in real time, as the phone's microphone sends it.
    let talk = |p: &mut Client, words: &str| {
        let f = std::env::temp_dir().join(format!("tse-say-{}.wav", std::process::id()));
        assert!(Command::new("say").args(["--data-format=LEI16@16000", "-o"]).arg(&f).arg(words).status().unwrap().success());
        let pcm = std::fs::read(&f).unwrap();
        let _ = std::fs::remove_file(&f);
        let at = pcm.windows(4).position(|w| w == b"data").unwrap() + 8;
        for c in pcm[at..].chunks(3200) {
            p.send(&ClientMsg::VoiceAudio { data: termic_remote::b64(c) });
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    let state = |p: &mut Client, want: &str| {
        let got = p.wait_for(want, |m| match m {
            ServerMsg::VoiceState { state, message } => Some((state.clone(), message.clone())),
            _ => None,
        });
        assert_eq!(got.0, want, "{got:?}");
    };
    let start = |p: &mut Client, mode: &str| p.send(&serde_json::from_value(json!({"t":"voice_start","task":task,"mode":mode})).unwrap());

    start(&mut p, "dictate");
    state(&mut p, "live");
    talk(&mut p, "What is the capital of France");
    p.send(&ClientMsg::VoiceStop { action: "keep".into() });
    let words = p.wait_for("the words", |m| match m {
        ServerMsg::VoiceText { text, done: true } => Some(text.clone()),
        _ => None,
    });
    println!("dictated: {words}");
    assert!(words.to_lowercase().contains("capital of france"), "{words}");
    state(&mut p, "ended");

    start(&mut p, "call");
    state(&mut p, "live");
    talk(&mut p, "Hi. In one short sentence, what is two plus two?");
    let (t0, mut loud) = (Instant::now(), 0);
    while loud < 10 && t0.elapsed() < Duration::from_secs(40) {
        // Silence from the phone while it listens.
        p.send(&ClientMsg::VoiceAudio { data: termic_remote::b64(&[0u8; 3200]) });
        std::thread::sleep(Duration::from_millis(100));
        while let Ok(m) = p.rx.try_recv() {
            if let ServerMsg::VoiceAudio { data } = &m {
                let b = termic_remote::unb64(data).unwrap();
                loud += u32::from(b.chunks_exact(2).any(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs() > 1000));
            }
        }
    }
    println!("heard {loud} loud pieces after {:?}", t0.elapsed());
    assert!(loud >= 10, "Claude said nothing");
    p.send(&ClientMsg::VoiceStop { action: "cancel".into() });
    state(&mut p, "ended");
}
