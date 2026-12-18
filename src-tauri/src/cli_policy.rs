//! What a caged agent may ask the CLI for (spec/caged-task-spawn/plan.md).
//!
//! An agent in an Enforce / EnforceFs cage reaches the CLI only through its
//! own per-spawn socket, and only for the verbs `caged_gate` lets through.
//! Every `new` it sends is rewritten by `child_for` before `handle_new` sees
//! it: the child's cage, Keychain block and Secrets role are FORCED from the
//! caller, the shapes that hand out uncaged execution are refused, and the
//! profile's trust boundary and budget decide whether it may create at all.
//!
//! Pure: no IO and no clock (the rate window takes `now`). Everything the
//! policy reads is passed in, so the table tests below pin every rule.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use termic_proto::{Command, ErrorCode, Reply, Request};

use crate::{CreatedBy, Project, SandboxMode, Task};

/// Who is on the other end of a CLI connection. `Full` is the main control
/// socket (token-authenticated, the whole CLI); `Caged` is an agent's
/// per-spawn socket, whose identity is the sandbox path that reaches it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Caller {
    Full,
    Caged { task_id: String },
}

/// Where a caged agent in this profile may create tasks. Per profile, in
/// `Settings`, never `.termic.yaml`, never synced.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustBoundary {
    /// Nowhere: no per-spawn socket exists. Today's behavior.
    #[default]
    Isolated,
    OwnProject,
    /// Any project in the caller's group (`CagedSpawn::groups`); a project in
    /// no group behaves as `OwnProject`.
    Groups,
    /// Any project in the caller's profile. There is no tier above this.
    WholeProfile,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Approval {
    #[default]
    Ask,
    Allow,
}

/// `Settings.caged_spawn`: the trust boundary, approval and budget for caged
/// task creation in one profile.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CagedSpawn {
    pub boundary: TrustBoundary,
    /// Project id -> group name. A map rather than a list of sets, so a
    /// project is in at most one group by construction: membership is a
    /// partition, and a chain of children cannot walk out of the group the
    /// user meant through an overlap.
    pub groups: BTreeMap<String, String>,
    pub approval: Approval,
    /// Live (unarchived) tasks below one human-created root, grandchildren
    /// included.
    pub max_children: u32,
    /// Hops of `created_by` from a human-created task. 2 = a child may
    /// create, a grandchild may not.
    pub max_depth: u32,
    /// Creates per minute, per root.
    pub per_minute: u32,
    /// Whether the three limits above apply at all. Off is the user's call:
    /// every child is still caged and still asks under Ask, but a looping
    /// agent can keep creating tasks.
    pub limits: bool,
    /// Whether a caged agent may archive a task it created. Off by default;
    /// its archive never runs the archive script (agent-written in such a
    /// task, and it would run uncaged) and keeps the branch.
    pub archive: bool,
}

impl Default for CagedSpawn {
    fn default() -> Self {
        CagedSpawn {
            boundary: TrustBoundary::Isolated,
            groups: BTreeMap::new(),
            approval: Approval::Ask,
            max_children: 5,
            max_depth: 2,
            per_minute: 5,
            limits: true,
            archive: false,
        }
    }
}

/// `Project.setup_cage`: whether a task's setup script runs inside that
/// task's cage. Personal (projects.json), never `.termic.yaml`, never synced:
/// only the user widens anything, and a committed file is agent-writable.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupCage {
    /// Setup for a task an agent created runs in that task's cage.
    #[default]
    AgentCreated,
    /// Every Enforce / EnforceFs task's setup runs caged, human ones too.
    Always,
    /// Never caged. An agent's create then always asks, and the user picks
    /// "Skip setup" or "Run setup uncaged".
    Never,
}

/// How a task's setup script runs right now (`setup_run`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SetupRun {
    /// Wrapped in the task's own profile, in this mode.
    Caged(SandboxMode),
    /// As it always has, outside every cage.
    Uncaged,
    /// Agent-written content that no cage holds: it runs only on a person's
    /// explicit "Run setup uncaged" (the Ask prompt's, or the setup tab's
    /// confirm), never on its own.
    NeedsPerson,
}

/// The setup half of the policy. `t` is the task as it is now: a person who
/// widened an agent-created task's cage to Monitor or Off still has to say
/// "uncaged" for its setup, since nothing else holds the agent's code. Docker
/// counts as no cage here: setup runs on the host, not in the container.
pub(crate) fn setup_run(cage: SetupCage, t: &Task) -> SetupRun {
    let mode = if t.docker_sandbox_enabled { SandboxMode::Off } else { t.effective_sandbox_mode() };
    let enforcing = rank(mode) > 0;
    match (cage, t.created_by.is_some()) {
        (SetupCage::Never, true) => SetupRun::NeedsPerson,
        (SetupCage::Never, false) | (SetupCage::AgentCreated, false) => SetupRun::Uncaged,
        (SetupCage::Always, false) if enforcing => SetupRun::Caged(mode),
        (SetupCage::Always, false) => SetupRun::Uncaged,
        (_, true) if enforcing => SetupRun::Caged(mode),
        (_, true) => SetupRun::NeedsPerson,
    }
}

/// Whether a spawn in `mode` gets its own CLI socket (and the per-spawn dir
/// that holds it): only an enforcing cage, and only past Isolated.
pub(crate) fn listener_wanted(settings: &CagedSpawn, mode: SandboxMode) -> bool {
    settings.boundary != TrustBoundary::Isolated
        && matches!(mode, SandboxMode::Enforce | SandboxMode::EnforceFs)
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Refusal {
    pub code: ErrorCode,
    pub message: String,
}

impl Refusal {
    pub(crate) fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Refusal { code, message: message.into() }
    }

    pub fn reply(&self, id: &str) -> Reply {
        Reply::err(id, self.code, self.message.clone())
    }
}

/// What the child task gets regardless of what the request asked for.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ForcedNew {
    /// Enforce or EnforceFs, never anything else.
    pub sandbox: SandboxMode,
    /// Force the Keychain block on (the caller has it). False leaves the
    /// create path's default, which is fine: the caller had no block either.
    pub block_keychain: bool,
    /// The caller's role id, or "" (No secrets). Always set, so the target
    /// project's default role never seeds the child.
    pub role: String,
    pub created_by: CreatedBy,
    pub approval: Approval,
    /// Always "worktree". The dispatch OVERWRITES the request's mode with
    /// it: an omitted mode would otherwise fall back to the GUI's remembered
    /// one in the webview, which can be the main checkout.
    pub mode: &'static str,
    /// The multi-repo members to mount, by their project spelling and in
    /// project order, every one a git member and so cut as a fresh worktree
    /// (`handle_new` links a member only for the main checkout or a plain
    /// folder, both refused here). Empty mounts none: a multi-repo create
    /// without members is the host worktree alone. The dispatch OVERWRITES
    /// the request's members with this.
    pub members: Vec<String>,
    /// The human-created task this lineage hangs off; the rate window is
    /// keyed by it so fan-out shares one budget.
    pub root: String,
    /// What the budget looks like with this child: its depth below `root`,
    /// and the live agent-created tasks under `root` before it. Shown in the
    /// Ask prompt.
    pub depth: u32,
    pub live: u32,
}

fn rank(m: SandboxMode) -> u8 {
    match m {
        SandboxMode::Enforce => 2,
        SandboxMode::EnforceFs => 1,
        SandboxMode::Off | SandboxMode::Monitor => 0,
    }
}

pub(crate) fn mode_name(m: SandboxMode) -> &'static str {
    match m {
        SandboxMode::Off => "off",
        SandboxMode::Monitor => "monitor",
        SandboxMode::Enforce => "enforce",
        SandboxMode::EnforceFs => "enforce-fs",
    }
}

/// The Seatbelt mode a new task in `proj` gets when the creator names none,
/// the same resolution `task_create` runs. `yaml_enabled` is the committed
/// `.termic.yaml` `sandbox.enabled_by_default`. A Docker default reads as
/// Off here: for a caged caller it contributes nothing above the floor.
pub(crate) fn project_default_mode(proj: &Project, yaml_enabled: bool) -> SandboxMode {
    if proj.default_docker {
        return SandboxMode::Off;
    }
    proj.default_sandbox_mode.unwrap_or(if proj.default_sandbox || yaml_enabled {
        SandboxMode::Enforce
    } else {
        SandboxMode::Off
    })
}

/// The caller's cage as it is now, or a refusal. Re-read on every request:
/// a live cage edit (`task_set_sandbox` with kill_live off) must not leave
/// the old grant standing, and a caller the user moved out of Seatbelt is
/// no longer a caged caller at all.
fn still_caged(caller: &Task) -> Result<SandboxMode, Refusal> {
    let floor = caller.effective_sandbox_mode();
    if rank(floor) == 0 || caller.docker_sandbox_enabled {
        return Err(Refusal::new(
            ErrorCode::Unsupported,
            "this task is no longer in an enforcing sandbox, so its sandboxed CLI is closed",
        ));
    }
    Ok(floor)
}

/// Whether `t` is a task the phase 2 verbs (`status`, `wait`, `result`,
/// `logs`, `send`) may name for `caller`: a live DIRECT child, in the
/// caller's profile. A grandchild is its own parent's to drive, not the
/// root's: the narrower reading, and the one that keeps every recipient
/// exactly one forced cage below the sender.
pub(crate) fn is_own_child(caller: &Task, t: &Task) -> bool {
    !t.archived && t.profile == caller.profile && t.created_by.as_ref().is_some_and(|cb| cb.task_id == caller.id)
}

/// The shape of a phase 2 verb, before any target is resolved. Nothing
/// here may start a process: `send --resume` / `--fresh` spawn an agent,
/// and `logs --shell` reads the uncaged aux terminal, so both are refused.
pub(crate) fn child_verb(caller: &Task, cmd: &Command, allow_archive: bool) -> Result<(), Refusal> {
    still_caged(caller)?;
    let refuse = |m: &str| Err(Refusal::new(ErrorCode::Unsupported, m));
    match cmd {
        Command::Send { resume, fresh, .. } if *resume || *fresh => {
            refuse("a sandboxed agent cannot start an agent (--resume / --fresh); send reaches one that is running")
        }
        Command::Logs { shell: true, .. } => refuse("a sandboxed agent reads only agent tabs, not the shell (--shell)"),
        Command::Status { .. } | Command::Wait { .. } | Command::LastResult { .. } | Command::Logs { .. } | Command::Send { .. } => Ok(()),
        Command::Archive { .. } if allow_archive => Ok(()),
        Command::Archive { .. } => refuse(
            "archiving is off for sandboxed agents in this profile; ask the user to archive it, or to turn on \"Archive tasks they created\" (Settings > Sandbox > Agents creating tasks)",
        ),
        _ => refuse("not a verb on a task this agent created"),
    }
}

/// Whether `caller` may still reach its `child` at all: text in (`send`),
/// output out (`logs`, `result`), or its tabs and state (`status`, `wait`).
/// Refused once the child is looser than the caller, which a person
/// widening it (the floor cleared, `human_cage_edit`) or tightening the
/// caller both do: the child may be uncaged now, holding what the caller's
/// cage keeps out.
/// `lists` are each task's live sandbox lists (`live_sandbox_lists`), as
/// (caller, child).
pub(crate) fn may_reach(caller: &Task, child: &Task, lists: (&SandboxLists, &SandboxLists)) -> Result<(), Refusal> {
    let caller_now = still_caged(caller)?;
    let child_now = if child.docker_sandbox_enabled { SandboxMode::Off } else { child.effective_sandbox_mode() };
    let widened = child.created_by.as_ref().is_none_or(|cb| cb.floor.is_none()) || below_floor(child).is_some();
    if widened
        || rank(child_now) < rank(caller_now)
        || more_secrets(caller, child)
        || !wider_lists(caller_now, lists.0, lists.1).is_empty()
    {
        return Err(Refusal::new(
            ErrorCode::Unsupported,
            format!(
                "task \"{}\" now runs looser than this one (a person changed its sandbox, its Secrets role or what its project allows), so a sandboxed agent can no longer reach it",
                child.name
            ),
        ));
    }
    Ok(())
}

/// A task's live (writable paths, allowed hosts, unix-socket bind dirs).
pub(crate) type SandboxLists = (Vec<String>, Vec<String>, Vec<String>);

/// The entries `child` may write to or reach that a caller caged in
/// `caller_mode` with `caller` lists may not. Entries compare as written, so
/// one spelled differently counts as wider. Hosts only bound an Enforce
/// caller: EnforceFs leaves the network open, so it has nothing to keep in.
pub(crate) fn wider_lists(caller_mode: SandboxMode, caller: &SandboxLists, child: &SandboxLists) -> Vec<String> {
    let extra = |mine: &[String], theirs: &[String]| theirs.iter().filter(|e| !mine.contains(e)).cloned().collect::<Vec<_>>();
    let mut out = extra(&caller.0, &child.0);
    if caller_mode == SandboxMode::Enforce {
        out.extend(extra(&caller.1, &child.1));
        // socket binds are a network grant too (GH #508): EnforceFs already
        // allows every bind, so only an Enforce caller has one to keep in.
        out.extend(extra(&caller.2, &child.2));
    }
    out
}

/// Whether `child` holds a secret `caller` does not: its Keychain open while
/// the caller's is blocked, or a Secrets role other than the caller's. A
/// person can do either without touching the cage mode, so the mode
/// compare in `may_reach` does not see it.
fn more_secrets(caller: &Task, child: &Task) -> bool {
    if !caller.keychain_blocked() {
        return false;
    }
    let role = |t: &Task| t.role.clone().unwrap_or_default();
    !child.keychain_blocked() || !(role(child).is_empty() || role(child) == role(caller))
}

/// The verbs a caged caller reaches at all. An allowlist, never a denylist:
/// spawning verbs hide inside other verbs (`send --resume`). `owns_profile`
/// is whether `--profile`, when given, resolved to the caller's own profile.
pub(crate) fn caged_gate(req: &Request, owns_profile: Option<bool>) -> Result<(), Refusal> {
    if req.peer.is_some() {
        return Err(Refusal::new(ErrorCode::Unsupported, "--peer is not available to a sandboxed agent"));
    }
    // NotFound whatever the name, so a caged agent cannot learn which other
    // profiles exist.
    if owns_profile == Some(false) {
        return Err(Refusal::new(
            ErrorCode::NotFound,
            format!("no profile named {:?}", req.profile.as_deref().unwrap_or_default()),
        ));
    }
    match req.cmd {
        Command::Hello | Command::Agents | Command::Prompts { .. } | Command::New { .. } => Ok(()),
        // phase 2, on the caller's own children only (`is_own_child`).
        Command::Status { .. } | Command::Wait { .. } | Command::LastResult { .. } | Command::Logs { .. } | Command::Send { .. } => Ok(()),
        // only when the profile opts in, checked by `child_verb`, so the
        // refusal can say what turns it on.
        Command::Archive { .. } => Ok(()),
        _ => {
            let verb = serde_json::to_value(&req.cmd)
                .ok()
                .and_then(|v| v.get("cmd").and_then(|c| c.as_str()).map(str::to_string))
                .unwrap_or_else(|| "this verb".into());
            Err(Refusal::new(
                ErrorCode::Unsupported,
                format!("`{verb}` is not available to a sandboxed agent (it may run: new, agents, prompts, and status, wait, result, logs, send, archive on tasks it created)"),
            ))
        }
    }
}

/// The lineage root of `t` and its depth below it, walking `created_by`.
/// A dangling link still counts as a hop, and its id becomes the root, so
/// archiving or deleting a parent does not reset a child's budget. Bounded
/// by the task count against a cycle in hand-edited files.
pub(crate) fn lineage(t: &Task, tasks: &[Task]) -> (String, u32) {
    let mut root = t.id.clone();
    let mut depth = 0u32;
    let mut cur = t.created_by.as_ref();
    while let Some(cb) = cur {
        depth += 1;
        root = cb.task_id.clone();
        if depth as usize > tasks.len() {
            break;
        }
        cur = tasks.iter().find(|x| x.id == cb.task_id).and_then(|x| x.created_by.as_ref());
    }
    (root, depth)
}

/// Rewrite a caged caller's `new` into what the child is allowed to be, or
/// refuse it. `target` is the project the request resolved to (scoped to
/// the caller's profile by the dispatch, and checked again here);
/// `target_default` is `project_default_mode` for it. `in_flight` is caged
/// creates under way by lineage root (an ask open, or the create running):
/// they count as live children, so concurrent asks cannot all pass on the
/// same count.
pub(crate) fn child_for(
    caller: &Task,
    cmd: &Command,
    target: &Project,
    target_default: SandboxMode,
    tasks: &[Task],
    settings: &CagedSpawn,
    in_flight: &HashMap<String, u32>,
) -> Result<ForcedNew, Refusal> {
    let Command::New { mode, from, agent_args, account, open, sandbox, members, .. } = cmd else {
        return Err(Refusal::new(ErrorCode::Unsupported, "only `new` creates a task"));
    };
    let refuse = |m: String| Err(Refusal::new(ErrorCode::Unsupported, m));

    let floor = still_caged(caller)?;

    // the profile wall. NotFound, not a refusal, so a caged agent cannot
    // probe another profile's project names.
    if target.profile != caller.profile {
        return Err(Refusal::new(ErrorCode::NotFound, format!("no project named \"{}\"", target.name)));
    }

    let own = target.id == caller.project_id;
    let allowed = match settings.boundary {
        TrustBoundary::Isolated => {
            return refuse("creating tasks from a sandboxed agent is off in this profile (Settings > Sandbox)".into())
        }
        TrustBoundary::OwnProject => own,
        TrustBoundary::Groups => {
            own || settings
                .groups
                .get(&caller.project_id)
                .is_some_and(|g| settings.groups.get(&target.id) == Some(g))
        }
        TrustBoundary::WholeProfile => true,
    };
    if !allowed {
        return refuse(format!(
            "project \"{}\" is outside what this sandboxed task may create in (Settings > Sandbox)",
            target.name
        ));
    }

    // shapes that hand out more than a fresh caged worktree.
    if mode.as_deref() == Some("main") {
        // the main checkout holds `.termic.yaml`, which drives uncaged scripts.
        return refuse("a sandboxed agent cannot create a task in the main checkout".into());
    }
    if from.is_some() {
        return refuse("a sandboxed agent cannot adopt an existing worktree (--from)".into());
    }
    if !agent_args.is_empty() {
        return refuse("a sandboxed agent cannot set agent arguments".into());
    }
    if account.is_some() {
        return refuse("a sandboxed agent cannot pick an agent account".into());
    }
    if *open {
        return refuse("a sandboxed agent cannot raise the window (--open); the task shows in the sidebar".into());
    }
    if target.server.is_some() {
        return refuse(format!("project \"{}\" is on a server, which a sandboxed agent cannot create in", target.name));
    }
    // a plain-folder project can only be its main checkout.
    if target.non_git {
        return refuse(format!("project \"{}\" is a plain folder, so its task would be the main checkout", target.name));
    }
    // a member mounted as a link would give the child rw on that member's
    // real root, `.termic.yaml` and all, the same escape as the main checkout.
    let named = |m: &crate::ProjectMember| members.iter().any(|n| m.name.eq_ignore_ascii_case(n.trim()));
    if let Some(n) = members.iter().find(|n| !target.members.iter().any(|m| m.name.eq_ignore_ascii_case(n.trim()))) {
        return Err(Refusal::new(ErrorCode::NotFound, format!("project \"{}\" has no member \"{}\"", target.name, n.trim())));
    }
    if let Some(m) = target.members.iter().find(|m| m.non_git && named(m)) {
        return refuse(format!("member \"{}\" is a plain folder, mounted live rather than as a worktree", m.name));
    }
    let members: Vec<String> = target.members.iter().filter(|m| named(m)).map(|m| m.name.clone()).collect();

    // the cage floor: at least the caller's, and at least what the user set
    // for the target. A looser ask is refused, never silently tightened, so
    // the agent learns what happened.
    let least = if rank(target_default) > rank(floor) { target_default } else { floor };
    let child = match sandbox.as_deref() {
        None => least,
        Some(s) => {
            let asked = match s {
                "off" => SandboxMode::Off,
                "monitor" => SandboxMode::Monitor,
                "enforce" => SandboxMode::Enforce,
                "enforce-fs" => SandboxMode::EnforceFs,
                _ => return Err(Refusal::new(ErrorCode::BadRequest, format!("unknown sandbox mode \"{s}\""))),
            };
            if rank(asked) < rank(least) {
                let why = if rank(asked) < rank(floor) {
                    format!("this task runs in {}", mode_name(floor))
                } else {
                    format!("project \"{}\" defaults to {}", target.name, mode_name(target_default))
                };
                return refuse(format!(
                    "--sandbox {s} is looser than allowed ({why}); pass --sandbox {} or omit it",
                    mode_name(least)
                ));
            }
            asked
        }
    };

    // budget, unless the user turned the limits off.
    let (root, depth) = lineage(caller, tasks);
    if settings.limits && depth + 1 > settings.max_depth {
        return refuse(format!(
            "this task is {depth} level(s) below a task a person created, and tasks it creates would pass the limit of {}",
            settings.max_depth
        ));
    }
    let live = tasks
        .iter()
        .filter(|t| !t.archived && t.created_by.is_some() && lineage(t, tasks).0 == root)
        .count() as u32
        + in_flight.get(&root).copied().unwrap_or(0);
    if settings.limits && live >= settings.max_children {
        return refuse(format!(
            "{live} sandboxed-agent tasks are already open under this one; the limit is {}. Archive some first",
            settings.max_children
        ));
    }

    // a role only applies while the Keychain is blocked (secrets.rs), so an
    // unblocked caller effectively has none, and neither does its child.
    let role = if caller.keychain_blocked() { caller.role.clone().unwrap_or_default() } else { String::new() };
    Ok(ForcedNew {
        sandbox: child,
        block_keychain: caller.keychain_blocked(),
        role,
        created_by: CreatedBy { task_id: caller.id.clone(), floor: Some(child) },
        approval: settings.approval,
        mode: "worktree",
        members,
        root,
        depth: depth + 1,
        live,
    })
}

/// Err naming what differs when `fresh` (the policy run again after the ask)
/// would create something other than what `asked` showed the user.
pub(crate) fn same_outcome(asked: &ForcedNew, fresh: &ForcedNew) -> Result<(), Refusal> {
    let mut moved = Vec::new();
    if asked.sandbox != fresh.sandbox {
        moved.push("sandbox");
    }
    if asked.block_keychain != fresh.block_keychain {
        moved.push("Keychain block");
    }
    if asked.role != fresh.role {
        moved.push("Secrets role");
    }
    if asked.created_by != fresh.created_by {
        moved.push("creator");
    }
    if asked.mode != fresh.mode || asked.members != fresh.members {
        moved.push("checkout");
    }
    if moved.is_empty() {
        return Ok(());
    }
    Err(Refusal::new(
        ErrorCode::Unsupported,
        format!(
            "refused: this task's {} changed while the user was deciding, so what they approved is not what would be created. Nothing was created; you may ask again.",
            moved.join(", ")
        ),
    ))
}

/// How long the Ask prompt waits for the user before the create is refused.
pub(crate) const ASK_TIMEOUT: Duration = Duration::from_secs(120);

/// Whether a person has to answer before this create runs: always under Ask,
/// and under Allow whenever the git config tripwire fired or the target's
/// setup never runs caged (only the prompt can say "run it uncaged"). Allow
/// cannot skip either.
pub(crate) fn needs_ask(f: &ForcedNew, tripwire_fired: bool, setup: SetupCage) -> bool {
    f.approval == Approval::Ask || tripwire_fired || setup == SetupCage::Never
}

/// The agent reads these, so they say what happened and what to do next,
/// and keep "nobody answered" apart from "the user said no".
pub(crate) fn ask_timed_out() -> Refusal {
    Refusal::new(
        ErrorCode::Unsupported,
        "refused: the user did not answer in time. Nobody saw this request, so you may retry later, but not right away. Tell the user what you wanted to create.",
    )
}

pub(crate) fn ask_denied() -> Refusal {
    Refusal::new(
        ErrorCode::Unsupported,
        "refused: the user denied this request in Termic. Do not retry it; ask the user what they want instead.",
    )
}

/// Whether the task the create path stored is what `child_for` forced. The
/// webview builds the create, so this is checked against what landed on
/// disk, never against what was sent.
pub(crate) fn matches_forced(t: &Task, project_id: &str, f: &ForcedNew) -> Result<(), String> {
    let mut wrong = Vec::new();
    if t.project_id != project_id {
        wrong.push("project");
    }
    if t.created_by.as_ref() != Some(&f.created_by) {
        wrong.push("creator");
    }
    if t.docker_sandbox_enabled || t.effective_sandbox_mode() != f.sandbox {
        wrong.push("sandbox");
    }
    if f.block_keychain && !t.keychain_blocked() {
        wrong.push("Keychain block");
    }
    if t.role.as_deref().unwrap_or_default() != f.role {
        wrong.push("Secrets role");
    }
    if wrong.is_empty() {
        return Ok(());
    }
    Err(format!("the task was stored with a different {} than a sandboxed agent's task must have", wrong.join(", ")))
}

/// Why an agent spawn of `t` would run looser than the cage the agent that
/// created it was held to, or None. Defense in depth behind `child_for`: the
/// webview's create path applies defaults of its own, and this is what
/// `pty_spawn` checks before it starts anything.
pub(crate) fn below_floor(t: &Task) -> Option<String> {
    let floor = t.created_by.as_ref()?.floor?;
    let now = if t.docker_sandbox_enabled { SandboxMode::Off } else { t.effective_sandbox_mode() };
    (rank(now) < rank(floor)).then(|| {
        format!(
            "A sandboxed agent created this task, so its agent only starts in {} or tighter. Edit the task's sandbox to change that.",
            mode_name(floor)
        )
    })
}

/// A person edited the task's cage. Landing below the floor, or saving lists
/// wider than its creator's (`wider`, from `wider_lists`), is the user
/// widening it on purpose, so the floor goes; an edit that keeps to it
/// leaves the floor standing.
pub(crate) fn human_cage_edit(t: &mut Task, wider: bool) {
    if wider || below_floor(t).is_some() {
        if let Some(cb) = t.created_by.as_mut() {
            cb.floor = None;
        }
    }
}

/// Drop entries older than `window`, then whether `max` are left. The
/// sliding window `notify` and caged `new` both count against.
pub(crate) fn window_full(sent: &mut VecDeque<Instant>, now: Instant, window: Duration, max: usize) -> bool {
    while sent.front().is_some_and(|t| now.duration_since(*t) > window) {
        sent.pop_front();
    }
    sent.len() >= max
}

/// Count one caged create against its root's window, or refuse it. Called
/// only once `child_for` accepted, so a refused request costs nothing.
pub(crate) fn rate_limit(sent: &mut VecDeque<Instant>, now: Instant, per_minute: u32) -> Result<(), Refusal> {
    if window_full(sent, now, Duration::from_secs(60), per_minute as usize) {
        return Err(Refusal::new(
            ErrorCode::Unsupported,
            format!("tasks under this one were created {per_minute} times in the last minute; wait and retry"),
        ));
    }
    sent.push_back(now);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::ProfileId;
    use crate::ProjectMember;

    fn work() -> ProfileId {
        ProfileId::Slug("work".into())
    }

    fn caller(mode: SandboxMode) -> Task {
        Task {
            id: "caller".into(),
            project_id: "web".into(),
            sandbox_mode: Some(mode),
            sandbox_enabled: true,
            sandbox_block_keychain: true,
            role: Some("gh-push".into()),
            ..Default::default()
        }
    }

    fn project(id: &str, name: &str) -> Project {
        Project { id: id.into(), name: name.into(), ..Default::default() }
    }

    fn new_cmd() -> Command {
        Command::New {
            name: "child".into(),
            prompt: None,
            prompt_ref: None,
            agent: None,
            agent_args: vec![],
            mode: None,
            base: None,
            checkout: None,
            from: None,
            resume: None,
            sandbox: None,
            yolo: false,
            account: None,
            project: None,
            open: false,
            wait: false,
            timeout_ms: None,
            cwd: None,
            parent_task: None,
            parent_tab: None,
            pr: None,
            name_from_branch: false,
            members: vec![],
        }
    }

    fn with(f: impl FnOnce(&mut Command)) -> Command {
        let mut c = new_cmd();
        f(&mut c);
        c
    }

    fn open_to(boundary: TrustBoundary) -> CagedSpawn {
        CagedSpawn { boundary, ..Default::default() }
    }

    fn run(c: &Task, cmd: &Command, target: &Project, tasks: &[Task], s: &CagedSpawn) -> Result<ForcedNew, Refusal> {
        child_for(c, cmd, target, SandboxMode::Off, tasks, s, &HashMap::new())
    }

    #[test]
    fn settings_default_is_isolated_and_old_files_load() {
        let d = CagedSpawn::default();
        assert_eq!((d.boundary, d.approval, d.max_children, d.max_depth, d.per_minute, d.limits), (TrustBoundary::Isolated, Approval::Ask, 5, 2, 5, true));
        let s: crate::Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(s.caged_spawn, d);
        let partial: CagedSpawn = serde_json::from_str(r#"{"boundary":"own_project"}"#).unwrap();
        assert_eq!((partial.boundary, partial.max_children), (TrustBoundary::OwnProject, 5));
    }

    #[test]
    fn forced_fields_come_from_the_caller() {
        if !crate::sandbox::available() { return; }
        let c = caller(SandboxMode::EnforceFs);
        let mut target = project("web", "web");
        target.default_role = Some("other-role".into());
        let f = run(&c, &new_cmd(), &target, &[c.clone()], &open_to(TrustBoundary::OwnProject)).unwrap();
        assert_eq!(f.sandbox, SandboxMode::EnforceFs);
        assert!(f.block_keychain);
        assert_eq!(f.role, "gh-push", "the caller's role, never the target's default");
        assert_eq!(f.created_by, CreatedBy { task_id: "caller".into(), floor: Some(SandboxMode::EnforceFs) });
        assert_eq!(f.approval, Approval::Ask);
        assert_eq!(f.root, "caller");
        // an omitted mode is forced to a worktree, never left to the GUI's
        // remembered mode (which can be the main checkout).
        assert_eq!(f.mode, "worktree");
        assert!(f.members.is_empty());

        // no block on the caller: no role either, even one left on the record.
        let mut unblocked = c.clone();
        unblocked.sandbox_block_keychain = false;
        let f = run(&unblocked, &new_cmd(), &target, &[], &open_to(TrustBoundary::OwnProject)).unwrap();
        assert_eq!((f.block_keychain, f.role.as_str()), (false, ""));

        // a caller with no role passes on No secrets.
        let mut none = c.clone();
        none.role = None;
        assert_eq!(run(&none, &new_cmd(), &target, &[], &open_to(TrustBoundary::OwnProject)).unwrap().role, "");

        let allow = CagedSpawn { approval: Approval::Allow, ..open_to(TrustBoundary::OwnProject) };
        assert_eq!(run(&c, &new_cmd(), &target, &[], &allow).unwrap().approval, Approval::Allow);
    }

    #[test]
    fn cage_floor() {
        if !crate::sandbox::available() { return; }
        let s = open_to(TrustBoundary::OwnProject);
        let target = project("web", "web");
        let ask = |c: &Task, m: Option<&str>, default| {
            let cmd = with(|c| if let Command::New { sandbox, .. } = c { *sandbox = m.map(str::to_string) });
            child_for(c, &cmd, &target, default, &[], &s, &HashMap::new()).map(|f| f.sandbox)
        };
        let fs = caller(SandboxMode::EnforceFs);
        let en = caller(SandboxMode::Enforce);
        let off = SandboxMode::Off;
        // omitted: the floor, or the target's stricter default.
        assert_eq!(ask(&fs, None, off), Ok(SandboxMode::EnforceFs));
        assert_eq!(ask(&fs, None, SandboxMode::Monitor), Ok(SandboxMode::EnforceFs));
        assert_eq!(ask(&fs, None, SandboxMode::Enforce), Ok(SandboxMode::Enforce));
        assert_eq!(ask(&en, None, SandboxMode::EnforceFs), Ok(SandboxMode::Enforce));
        // tighter is fine.
        assert_eq!(ask(&fs, Some("enforce"), off), Ok(SandboxMode::Enforce));
        assert_eq!(ask(&en, Some("enforce"), off), Ok(SandboxMode::Enforce));
        // looser is refused, not tightened.
        for (c, m) in [(&fs, "off"), (&fs, "monitor"), (&en, "off"), (&en, "monitor"), (&en, "enforce-fs")] {
            let e = ask(c, Some(m), off).unwrap_err();
            assert_eq!(e.code, ErrorCode::Unsupported, "{m}");
            assert!(e.message.contains("looser"), "{m}: {}", e.message);
        }
        // below the target's own default, at the caller's floor: refused too.
        let e = ask(&fs, Some("enforce-fs"), SandboxMode::Enforce).unwrap_err();
        assert!(e.message.contains("defaults to enforce"), "{}", e.message);
        assert_eq!(ask(&fs, Some("bogus"), off).unwrap_err().code, ErrorCode::BadRequest);
    }

    #[test]
    fn a_caller_out_of_seatbelt_is_refused() {
        if !crate::sandbox::available() { return; }
        let target = project("web", "web");
        let s = open_to(TrustBoundary::WholeProfile);
        for m in [SandboxMode::Off, SandboxMode::Monitor] {
            assert!(run(&caller(m), &new_cmd(), &target, &[], &s).is_err(), "{m:?}");
        }
        let mut docker = caller(SandboxMode::Enforce);
        docker.docker_sandbox_enabled = true;
        assert!(run(&docker, &new_cmd(), &target, &[], &s).is_err());
    }

    #[test]
    fn refused_flags_and_shapes() {
        if !crate::sandbox::available() { return; }
        let c = caller(SandboxMode::Enforce);
        let s = open_to(TrustBoundary::WholeProfile);
        let web = project("web", "web");
        let cases: Vec<(&str, Command)> = vec![
            ("main", with(|c| if let Command::New { mode, .. } = c { *mode = Some("main".into()) })),
            ("--from", with(|c| if let Command::New { from, .. } = c { *from = Some("/Users/u/wt".into()) })),
            ("agent arguments", with(|c| if let Command::New { agent_args, .. } = c { *agent_args = vec!["--x".into()] })),
            ("account", with(|c| if let Command::New { account, .. } = c { *account = Some("alice".into()) })),
            ("--open", with(|c| if let Command::New { open, .. } = c { *open = true })),
        ];
        for (needle, cmd) in cases {
            let e = run(&c, &cmd, &web, &[], &s).unwrap_err();
            assert_eq!(e.code, ErrorCode::Unsupported, "{needle}");
            assert!(e.message.contains(needle), "{needle}: {}", e.message);
        }
        let server = Project { server: Some("box".into()), ..project("srv", "srv") };
        assert!(run(&c, &new_cmd(), &server, &[], &s).unwrap_err().message.contains("server"));
        let plain = Project { non_git: true, ..project("notes", "notes") };
        assert!(run(&c, &new_cmd(), &plain, &[], &s).unwrap_err().message.contains("plain folder"));
        let multi = Project {
            members: vec![
                ProjectMember { name: "api".into(), ..Default::default() },
                ProjectMember { name: "docs".into(), non_git: true, ..Default::default() },
            ],
            ..project("multi", "multi")
        };
        let pick = |names: &[&str]| with(|c| if let Command::New { members, .. } = c { *members = names.iter().map(|n| n.to_string()).collect() });
        // named git members come back in the project's spelling, to be cut as worktrees.
        let f = run(&c, &pick(&[" API "]), &multi, &[], &s).unwrap();
        assert_eq!((f.members, f.mode), (vec!["api".to_string()], "worktree"));
        // a named plain member is refused, alone or beside a git one.
        assert!(run(&c, &pick(&["api", "DOCS"]), &multi, &[], &s).unwrap_err().message.contains("docs"));
        assert!(run(&c, &pick(&["docs"]), &multi, &[], &s).is_err());
        // omitted, with a plain member in the project: an explicit empty list,
        // so nothing is mounted, the plain member least of all.
        assert_eq!(run(&c, &new_cmd(), &multi, &[], &s).unwrap().members, Vec::<String>::new());
        assert_eq!(run(&c, &pick(&["nope"]), &multi, &[], &s).unwrap_err().code, ErrorCode::NotFound);
        // a git member becomes a link only through the main checkout, and
        // that is refused; omitted, the mode is forced to a worktree.
        let main_with_member = with(|c| if let Command::New { mode, members, .. } = c {
            *mode = Some("main".into());
            *members = vec!["api".into()];
        });
        assert!(run(&c, &main_with_member, &multi, &[], &s).is_err());
        // everything the plan allows passes through untouched.
        let fine = with(|c| if let Command::New { base, checkout, resume, wait, prompt_ref, agent, .. } = c {
            *base = Some("main".into());
            *checkout = Some("feature".into());
            *resume = Some("s".into());
            *wait = true;
            *prompt_ref = Some("builtin:review".into());
            *agent = Some("claude".into());
        });
        assert!(run(&c, &fine, &web, &[], &s).is_ok());
        let review = with(|c| if let Command::New { pr, .. } = c { *pr = Some(7) });
        assert!(run(&c, &review, &web, &[], &s).is_ok());
    }

    #[test]
    fn trust_boundary_modes() {
        if !crate::sandbox::available() { return; }
        let c = caller(SandboxMode::Enforce);
        let web = project("web", "web");
        let api = project("api", "api");
        let ops = project("ops", "ops");
        let groups = BTreeMap::from([
            ("web".to_string(), "frontend".to_string()),
            ("api".to_string(), "frontend".to_string()),
            ("ops".to_string(), "infra".to_string()),
        ]);
        let ok = |b, g: &BTreeMap<String, String>, t: &Project, who: &Task| {
            run(who, &new_cmd(), t, &[], &CagedSpawn { boundary: b, groups: g.clone(), ..Default::default() }).is_ok()
        };
        let none = BTreeMap::new();
        assert!(!ok(TrustBoundary::Isolated, &none, &web, &c));
        assert!(ok(TrustBoundary::OwnProject, &none, &web, &c));
        assert!(!ok(TrustBoundary::OwnProject, &groups, &api, &c));
        assert!(ok(TrustBoundary::Groups, &groups, &api, &c));
        assert!(!ok(TrustBoundary::Groups, &groups, &ops, &c));
        // a project in no group behaves as own project.
        let loner = Task { project_id: "solo".into(), ..c.clone() };
        assert!(ok(TrustBoundary::Groups, &groups, &project("solo", "solo"), &loner));
        assert!(!ok(TrustBoundary::Groups, &groups, &web, &loner));
        // two ungrouped projects are not a group of their own.
        assert!(!ok(TrustBoundary::Groups, &none, &api, &c));
        assert!(ok(TrustBoundary::WholeProfile, &none, &ops, &c));
        let e = run(&c, &new_cmd(), &web, &[], &open_to(TrustBoundary::Isolated)).unwrap_err();
        assert!(e.message.contains("off in this profile"), "{}", e.message);
    }

    #[test]
    fn profile_wall_answers_not_found_even_for_a_same_named_project() {
        if !crate::sandbox::available() { return; }
        let c = caller(SandboxMode::Enforce); // root profile, project "web"
        // the same name AND the same id, in another profile: still a wall.
        let twin = Project { profile: work(), ..project("web", "web") };
        for b in [TrustBoundary::OwnProject, TrustBoundary::Groups, TrustBoundary::WholeProfile] {
            let e = run(&c, &new_cmd(), &twin, &[], &open_to(b)).unwrap_err();
            assert_eq!(e.code, ErrorCode::NotFound, "{b:?}");
            assert_eq!(e.message, "no project named \"web\"");
        }
        // and the wall holds in the other direction.
        let worker = Task { profile: work(), ..c.clone() };
        assert_eq!(run(&worker, &new_cmd(), &project("web", "web"), &[], &open_to(TrustBoundary::WholeProfile)).unwrap_err().code, ErrorCode::NotFound);
        assert!(run(&worker, &new_cmd(), &twin, &[], &open_to(TrustBoundary::WholeProfile)).is_ok());
    }

    #[test]
    fn budget_depth_and_live_children() {
        if !crate::sandbox::available() { return; }
        let s = CagedSpawn { max_children: 3, max_depth: 2, ..open_to(TrustBoundary::OwnProject) };
        let web = project("web", "web");
        let root = Task { id: "root".into(), ..caller(SandboxMode::Enforce) };
        let kid = |id: &str, parent: &str| Task {
            id: id.into(),
            created_by: Some(CreatedBy { task_id: parent.into(), floor: Some(SandboxMode::Enforce) }),
            ..caller(SandboxMode::Enforce)
        };
        let a = kid("a", "root");
        let aa = kid("aa", "a");
        let mut tasks = vec![root.clone(), a.clone(), aa.clone()];
        assert_eq!(lineage(&aa, &tasks), ("root".into(), 2));
        assert!(run(&root, &new_cmd(), &web, &tasks, &s).is_ok());
        assert!(run(&a, &new_cmd(), &web, &tasks, &s).is_ok());
        let e = run(&aa, &new_cmd(), &web, &tasks, &s).unwrap_err();
        assert!(e.message.contains("limit of 2"), "{}", e.message);

        // grandchildren count against the root; archived ones do not.
        tasks.push(kid("b", "root"));
        let e = run(&a, &new_cmd(), &web, &tasks, &s).unwrap_err();
        assert!(e.message.contains("limit is 3"), "{}", e.message);
        tasks.last_mut().unwrap().archived = true;
        assert!(run(&a, &new_cmd(), &web, &tasks, &s).is_ok());

        // another root's children are its own budget.
        let other = Task { id: "other".into(), ..caller(SandboxMode::Enforce) };
        tasks.extend([kid("x", "root"), kid("y", "root")]);
        assert!(run(&other, &new_cmd(), &web, &tasks, &s).is_ok());

        // with the limits off, neither the depth nor the live count refuses.
        let off = CagedSpawn { limits: false, ..s.clone() };
        assert!(run(&aa, &new_cmd(), &web, &tasks, &off).is_ok(), "depth past the limit");
        tasks.extend([kid("p", "root"), kid("q", "root")]);
        assert!(run(&root, &new_cmd(), &web, &tasks, &s).is_err());
        assert!(run(&root, &new_cmd(), &web, &tasks, &off).is_ok(), "live count past the limit");

        // a dangling parent still counts as a hop, and its id stays the root.
        let orphan = kid("o", "gone");
        assert_eq!(lineage(&orphan, &[]), ("gone".into(), 1));
        // a cycle in hand-edited files terminates.
        let (p, q) = (kid("p", "q"), kid("q", "p"));
        let _ = lineage(&p, &[p.clone(), q]);
    }

    #[test]
    fn floor_refuses_a_looser_spawn_until_a_person_widens_it() {
        if !crate::sandbox::available() { return; }
        let child = |mode, docker| Task {
            sandbox_mode: Some(mode),
            docker_sandbox_enabled: docker,
            created_by: Some(CreatedBy { task_id: "p".into(), floor: Some(SandboxMode::Enforce) }),
            ..Default::default()
        };
        assert_eq!(below_floor(&child(SandboxMode::Enforce, false)), None);
        for (mode, docker) in [(SandboxMode::EnforceFs, false), (SandboxMode::Monitor, false), (SandboxMode::Off, false), (SandboxMode::Enforce, true)] {
            assert!(below_floor(&child(mode, docker)).unwrap().contains("enforce or tighter"), "{mode:?} docker={docker}");
        }
        let fs_floor = Task { created_by: Some(CreatedBy { task_id: "p".into(), floor: Some(SandboxMode::EnforceFs) }), ..child(SandboxMode::Enforce, false) };
        assert_eq!(below_floor(&fs_floor), None, "tighter than the floor is fine");
        // no floor, or not agent-created: nothing to check.
        assert_eq!(below_floor(&Task::default()), None);
        assert_eq!(below_floor(&Task { created_by: Some(CreatedBy { task_id: "p".into(), floor: None }), ..Default::default() }), None);

        // an edit that keeps to the floor leaves it; one below clears it, and the lineage stays.
        let mut t = child(SandboxMode::Enforce, false);
        human_cage_edit(&mut t, false);
        assert_eq!(t.created_by.as_ref().unwrap().floor, Some(SandboxMode::Enforce));
        // saved with wider lists than its creator: the person accepted them.
        let mut wide = t.clone();
        human_cage_edit(&mut wide, true);
        assert_eq!(wide.created_by.as_ref().unwrap().floor, None);
        t.sandbox_mode = Some(SandboxMode::Off);
        human_cage_edit(&mut t, false);
        assert_eq!(t.created_by, Some(CreatedBy { task_id: "p".into(), floor: None }));
        assert_eq!(below_floor(&t), None);
    }

    #[test]
    fn reach_ends_when_a_child_holds_a_secret_the_caller_lacks() {
        if !crate::sandbox::available() { return; }
        let parent = caller(SandboxMode::Enforce);
        let kid = Task {
            id: "kid".into(),
            name: "kid".into(),
            created_by: Some(CreatedBy { task_id: "caller".into(), floor: Some(SandboxMode::Enforce) }),
            ..caller(SandboxMode::Enforce)
        };
        let same = (Vec::new(), Vec::new(), Vec::new());
        let reach = |c: &Task, k: &Task| may_reach(c, k, (&same, &same));
        assert!(reach(&parent, &kid).is_ok());
        assert!(reach(&parent, &Task { role: Some(String::new()), ..kid.clone() }).is_ok(), "No secrets is fewer");
        // the mode stays Enforce in both, so only the secrets compare sees it.
        let unblocked = Task { sandbox_block_keychain: false, ..kid.clone() };
        assert!(reach(&parent, &unblocked).unwrap_err().message.contains("Secrets role"));
        assert!(reach(&parent, &Task { role: Some("deploy".into()), ..kid.clone() }).is_err());
        // a caller with its Keychain open already holds everything.
        let open = Task { sandbox_block_keychain: false, ..parent.clone() };
        assert!(reach(&open, &unblocked).is_ok());
        // a host its project allows and the caller does not.
        let narrow = (vec![], vec!["api\\.acme\\.com".to_string()], vec![]);
        let broad = (vec![], vec!["api\\.acme\\.com".to_string(), "internal\\.acme\\.com".to_string()], vec![]);
        assert!(may_reach(&parent, &kid, (&narrow, &broad)).unwrap_err().message.contains("what its project allows"));
        assert!(may_reach(&parent, &kid, (&broad, &narrow)).is_ok(), "narrower is fine");
        // a socket bind dir its project allows and the caller does not (GH #508).
        let binds = (vec![], vec!["api\\.acme\\.com".to_string()], vec!["/private/tmp".to_string()]);
        assert!(may_reach(&parent, &kid, (&narrow, &binds)).is_err(), "a wider socket list is looser too");
    }

    #[test]
    fn wider_lists_names_what_the_caller_lacks() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let caller = (s(&["$HOME/.cache/x"]), s(&["api\\.acme\\.com"]), s(&["/Users/u/.sock"]));
        let child = (
            s(&["$HOME/.cache/x", "/Users/u/secrets"]),
            s(&["api\\.acme\\.com", "internal\\.acme\\.com"]),
            s(&["/Users/u/.sock", "/private/tmp"]),
        );
        assert_eq!(
            wider_lists(SandboxMode::Enforce, &caller, &child),
            s(&["/Users/u/secrets", "internal\\.acme\\.com", "/private/tmp"])
        );
        // an EnforceFs caller's network is open: only paths bound its child.
        assert_eq!(wider_lists(SandboxMode::EnforceFs, &caller, &child), s(&["/Users/u/secrets"]));
        assert!(wider_lists(SandboxMode::Enforce, &child, &caller).is_empty());
    }

    #[test]
    fn created_by_is_optional_on_disk() {
        let t: Task = serde_json::from_str(r#"{"id":"x"}"#).unwrap();
        assert_eq!(t.created_by, None);
        let v = serde_json::to_value(&t).unwrap();
        assert!(v.get("created_by").is_none(), "absent stays absent, so old files are byte-identical");
        let t: Task = serde_json::from_str(r#"{"id":"x","created_by":{"task_id":"p","floor":"enforce-fs"}}"#).unwrap();
        assert_eq!(t.created_by, Some(CreatedBy { task_id: "p".into(), floor: Some(SandboxMode::EnforceFs) }));
    }

    #[test]
    fn rate_window() {
        let mut sent = VecDeque::new();
        let t = Instant::now();
        for i in 0..5 {
            assert!(rate_limit(&mut sent, t + Duration::from_secs(i), 5).is_ok(), "{i}");
        }
        assert!(rate_limit(&mut sent, t + Duration::from_secs(10), 5).is_err());
        assert!(rate_limit(&mut sent, t + Duration::from_secs(61), 5).is_ok(), "the first slid out");
        assert!(rate_limit(&mut VecDeque::new(), t, 0).is_err());
    }

    #[test]
    fn gate_allowlists_verbs_and_walls_profiles() {
        let req = |cmd: Command| Request { id: "1".into(), token: None, profile: None, peer: None, from_task: None, cmd };
        for cmd in [Command::Hello, Command::Agents, new_cmd()] {
            assert!(caged_gate(&req(cmd), None).is_ok());
        }
        assert!(caged_gate(&req(serde_json::from_str(r#"{"cmd":"prompts"}"#).unwrap()), None).is_ok());
        // archive passes the gate; `child_verb` holds it to the profile's opt-in.
        assert!(caged_gate(&req(serde_json::from_str(r#"{"cmd":"archive","task":"t"}"#).unwrap()), None).is_ok());
        for raw in [r#"{"cmd":"list"}"#, r#"{"cmd":"attach","task":"t"}"#, r#"{"cmd":"open"}"#] {
            let cmd: Command = serde_json::from_str(raw).unwrap();
            let e = caged_gate(&req(cmd), None).unwrap_err();
            assert_eq!(e.code, ErrorCode::Unsupported, "{raw}");
            assert!(e.message.contains("not available"), "{raw}: {}", e.message);
        }
        let mut peer = req(new_cmd());
        peer.peer = Some("laptop".into());
        assert!(caged_gate(&peer, None).unwrap_err().message.contains("--peer"));
        let mut other = req(Command::Agents);
        other.profile = Some("work".into());
        assert_eq!(caged_gate(&other, Some(false)).unwrap_err().code, ErrorCode::NotFound);
        assert!(caged_gate(&other, Some(true)).is_ok());
    }

    #[test]
    fn only_an_enforcing_cage_past_isolated_gets_a_socket() {
        let wide = open_to(TrustBoundary::WholeProfile);
        for m in [SandboxMode::Enforce, SandboxMode::EnforceFs] {
            assert!(listener_wanted(&wide, m), "{m:?}");
            assert!(!listener_wanted(&open_to(TrustBoundary::Isolated), m), "{m:?}: Isolated gets no socket");
        }
        for m in [SandboxMode::Off, SandboxMode::Monitor] {
            assert!(!listener_wanted(&wide, m), "{m:?}: only an enforcing cage needs one");
        }
    }

    #[test]
    fn ask_runs_under_ask_and_under_allow_only_when_the_tripwire_fired() {
        if !crate::sandbox::available() { return; }
        let c = caller(SandboxMode::Enforce);
        let web = project("web", "web");
        let ask = run(&c, &new_cmd(), &web, &[], &open_to(TrustBoundary::OwnProject)).unwrap();
        let cage = SetupCage::AgentCreated;
        assert!(needs_ask(&ask, false, cage) && needs_ask(&ask, true, cage));
        let allow = CagedSpawn { approval: Approval::Allow, ..open_to(TrustBoundary::OwnProject) };
        let allow = run(&c, &new_cmd(), &web, &[], &allow).unwrap();
        assert!(!needs_ask(&allow, false, cage), "Allow with a clean config creates directly");
        assert!(!needs_ask(&allow, false, SetupCage::Always));
        assert!(needs_ask(&allow, true, cage), "Allow cannot skip the tripwire");
        assert!(needs_ask(&allow, false, SetupCage::Never), "Allow cannot skip the setup choice either");
        // the agent can tell a timeout from a deny.
        let (t, d) = (ask_timed_out().message, ask_denied().message);
        assert!(t.contains("did not answer in time") && t.contains("retry later"), "{t}");
        assert!(d.contains("denied") && d.contains("Do not retry"), "{d}");
    }

    #[test]
    fn setup_cage_table() {
        if !crate::sandbox::available() { return; }
        use SetupCage::*;
        use SetupRun::*;
        use SandboxMode::{Enforce as E, EnforceFs as Fs, Monitor as M, Off as O};
        let task = |mode: SandboxMode, agent: bool| Task {
            sandbox_mode: Some(mode),
            sandbox_enabled: mode != O,
            created_by: agent.then(|| CreatedBy { task_id: "parent".into(), floor: Some(mode) }),
            ..Default::default()
        };
        // (setting, agent-created, cage) -> how setup runs
        let table = [
            (AgentCreated, false, E, Uncaged), (AgentCreated, false, Fs, Uncaged),
            (AgentCreated, false, M, Uncaged), (AgentCreated, false, O, Uncaged),
            (AgentCreated, true, E, Caged(E)), (AgentCreated, true, Fs, Caged(Fs)),
            // a person widened the agent's task: nothing holds its code any more.
            (AgentCreated, true, M, NeedsPerson), (AgentCreated, true, O, NeedsPerson),
            (Always, false, E, Caged(E)), (Always, false, Fs, Caged(Fs)),
            (Always, false, M, Uncaged), (Always, false, O, Uncaged),
            (Always, true, E, Caged(E)), (Always, true, Fs, Caged(Fs)),
            (Always, true, M, NeedsPerson), (Always, true, O, NeedsPerson),
            (Never, false, E, Uncaged), (Never, false, Fs, Uncaged),
            (Never, false, M, Uncaged), (Never, false, O, Uncaged),
            (Never, true, E, NeedsPerson), (Never, true, Fs, NeedsPerson),
            (Never, true, M, NeedsPerson), (Never, true, O, NeedsPerson),
        ];
        for (cage, agent, mode, want) in table {
            assert_eq!(setup_run(cage, &task(mode, agent)), want, "{cage:?} agent={agent} {mode:?}");
        }
        // Docker is not a cage setup runs in: setup runs on the host.
        let docker = Task { docker_sandbox_enabled: true, ..task(E, false) };
        assert_eq!(setup_run(Always, &docker), Uncaged);
        assert_eq!(setup_run(AgentCreated, &Task { docker_sandbox_enabled: true, ..task(E, true) }), NeedsPerson);
        // old projects.json rows load as the default, and the names are wire.
        let p: Project = serde_json::from_str(r#"{"id":"x"}"#).unwrap();
        assert_eq!(p.setup_cage, AgentCreated);
        for (c, s) in [(AgentCreated, "\"agent_created\""), (Always, "\"always\""), (Never, "\"never\"")] {
            assert_eq!(serde_json::to_string(&c).unwrap(), s);
        }
    }

    #[test]
    fn creates_in_flight_count_against_the_budget() {
        if !crate::sandbox::available() { return; }
        let root = Task { id: "root".into(), ..caller(SandboxMode::Enforce) };
        let s = CagedSpawn { max_children: 2, ..open_to(TrustBoundary::OwnProject) };
        let web = project("web", "web");
        let flying = |n: u32| HashMap::from([("root".to_string(), n)]);
        let f = child_for(&root, &new_cmd(), &web, SandboxMode::Off, &[], &s, &flying(1)).unwrap();
        assert_eq!(f.live, 1, "an open ask is a live child");
        let e = child_for(&root, &new_cmd(), &web, SandboxMode::Off, &[], &s, &flying(2)).unwrap_err();
        assert!(e.message.contains("limit is 2"), "{}", e.message);
        // another root's flights are not this one's.
        let other = HashMap::from([("elsewhere".to_string(), 9)]);
        assert!(child_for(&root, &new_cmd(), &web, SandboxMode::Off, &[], &s, &other).is_ok());
    }

    #[test]
    fn a_changed_outcome_is_named() {
        if !crate::sandbox::available() { return; }
        let c = caller(SandboxMode::Enforce);
        let s = open_to(TrustBoundary::OwnProject);
        let web = project("web", "web");
        let a = run(&c, &new_cmd(), &web, &[], &s).unwrap();
        assert!(same_outcome(&a, &a.clone()).is_ok());
        let budget_only = ForcedNew { live: 3, depth: 2, approval: Approval::Allow, ..a.clone() };
        assert!(same_outcome(&a, &budget_only).is_ok(), "the budget and the approval are not the outcome");
        let other = ForcedNew { role: "deploy".into(), sandbox: SandboxMode::EnforceFs, ..a.clone() };
        let e = same_outcome(&a, &other).unwrap_err().message;
        assert!(e.contains("sandbox, Secrets role") && e.contains("Nothing was created"), "{e}");
    }

    #[test]
    fn the_budget_rides_along_for_the_prompt() {
        if !crate::sandbox::available() { return; }
        let root = Task { id: "root".into(), ..caller(SandboxMode::Enforce) };
        let kid = Task { id: "a".into(), created_by: Some(CreatedBy { task_id: "root".into(), floor: None }), ..caller(SandboxMode::Enforce) };
        let tasks = vec![root.clone(), kid.clone()];
        let s = open_to(TrustBoundary::OwnProject);
        let f = run(&root, &new_cmd(), &project("web", "web"), &tasks, &s).unwrap();
        assert_eq!((f.depth, f.live), (1, 1));
        let f = run(&kid, &new_cmd(), &project("web", "web"), &tasks, &s).unwrap();
        assert_eq!((f.depth, f.live), (2, 1));
    }

    #[test]
    fn the_stored_task_must_be_what_was_forced() {
        if !crate::sandbox::available() { return; }
        let c = caller(SandboxMode::EnforceFs);
        let f = run(&c, &new_cmd(), &project("web", "web"), &[], &open_to(TrustBoundary::OwnProject)).unwrap();
        let good = Task {
            id: "kid".into(),
            project_id: "web".into(),
            sandbox_mode: Some(SandboxMode::EnforceFs),
            sandbox_enabled: true,
            sandbox_block_keychain: true,
            role: Some("gh-push".into()),
            created_by: Some(f.created_by.clone()),
            ..Default::default()
        };
        assert_eq!(matches_forced(&good, "web", &f), Ok(()));
        let bad = |g: fn(&mut Task), what: &str| {
            let mut t = good.clone();
            g(&mut t);
            let e = matches_forced(&t, "web", &f).unwrap_err();
            assert!(e.contains(what), "{what}: {e}");
        };
        bad(|t| t.created_by = None, "creator");
        bad(|t| t.sandbox_mode = Some(SandboxMode::Off), "sandbox");
        bad(|t| t.sandbox_mode = Some(SandboxMode::Enforce), "sandbox");
        bad(|t| t.docker_sandbox_enabled = true, "sandbox");
        bad(|t| t.sandbox_block_keychain = false, "Keychain");
        bad(|t| t.role = Some("other-role".into()), "role");
        bad(|t| t.role = None, "role");
        assert!(matches_forced(&good, "api", &f).unwrap_err().contains("project"));
    }

    #[test]
    fn project_default_mode_matches_task_create() {
        let p = |f: fn(&mut Project)| {
            let mut x = Project::default();
            f(&mut x);
            x
        };
        assert_eq!(project_default_mode(&p(|_| {}), false), SandboxMode::Off);
        assert_eq!(project_default_mode(&p(|_| {}), true), SandboxMode::Enforce);
        assert_eq!(project_default_mode(&p(|x| x.default_sandbox = true), false), SandboxMode::Enforce);
        assert_eq!(project_default_mode(&p(|x| x.default_sandbox_mode = Some(SandboxMode::EnforceFs)), true), SandboxMode::EnforceFs);
        assert_eq!(project_default_mode(&p(|x| { x.default_docker = true; x.default_sandbox = true }), true), SandboxMode::Off);
    }
}
