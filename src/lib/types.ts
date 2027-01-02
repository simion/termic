// Mirrors the Serde structs in src-tauri/src/lib.rs. Keep in sync.

// The one import here, and type-only so nothing is pulled in at runtime: the
// shape belongs with the policy that reads it, not with the wire structs.
import type { DelegatedWork } from "./delegatedWork";
// Dependency-free (a user-agent check), so this still pulls in nothing.
import { SEATBELT_AVAILABLE } from "./platform";

export type CLI = "claude" | "codex" | "agy" | "grok" | "opencode";

/** Sandbox enforcement level. Mirrors Rust's `SandboxMode` (serialized
 *  lowercase, except `enforce-fs` which is kebab). `off` = no cage;
 *  `monitor` = allow everything but log every file/network access;
 *  `enforce` = the real seatbelt cage (filesystem + network);
 *  `enforce-fs` = the filesystem cage only, network fully unrestricted
 *  (no proxy). */
export type SandboxMode = "off" | "monitor" | "enforce" | "enforce-fs";

/** `Project.setup_cage`, mirrored from `cli_policy::SetupCage`. */
export type SetupCage = "agent_created" | "always" | "never";

/** Resolve a task's effective sandbox mode, bridging the legacy
 *  `sandbox_enabled` bool for records written before monitoring shipped.
 *  `sandbox_mode` wins when present. */
export function effectiveSandboxMode(
  task: { sandbox_mode?: SandboxMode; sandbox_enabled?: boolean } | null | undefined,
): SandboxMode {
  if (!task) return "off";
  // No Seatbelt on this OS: whatever mode was stored reads as off, so
  // nothing (YOLO auto-on above all) treats the task as caged.
  if (!SEATBELT_AVAILABLE) return "off";
  if (task.sandbox_mode) return task.sandbox_mode;
  return task.sandbox_enabled ? "enforce" : "off";
}

/** Whether the Keychain block actually applies to the next spawn. The flag
 *  is kept across mode changes (Monitor / Off / Docker do not clear it), so
 *  every surface that shows it goes through this rather than reading
 *  `sandbox_block_keychain` raw. */
export function keychainBlocked(
  task: { sandbox_mode?: SandboxMode; sandbox_enabled?: boolean; sandbox_block_keychain?: boolean; docker_sandbox_enabled?: boolean } | null | undefined,
): boolean {
  if (!task?.sandbox_block_keychain || task.docker_sandbox_enabled) return false;
  const m = effectiveSandboxMode(task);
  return m === "enforce" || m === "enforce-fs";
}

/** True when the seatbelt FILESYSTEM cage is active (deny-by-default reads
 *  outside the allow-list). Covers both `enforce` and `enforce-fs` — they
 *  share the exact FS profile, so anything keyed off "the cage is the real
 *  boundary" (YOLO auto-on, drag-drop staging, etc.) must treat them alike.
 *  `enforce-fs` only differs in that the NETWORK sandbox is off.
 *
 *  Seatbelt-only. Docker mode is a real filesystem boundary too (same
 *  structural shape as `enforce-fs`: cage the filesystem, leave network
 *  open) but ALWAYS stores `sandbox_mode` as `off` (mutually exclusive with
 *  Seatbelt) — a Docker-sandboxed task reads as `false` here on purpose,
 *  since the drag-drop TMPDIR-staging workaround this also gates is
 *  Seatbelt-specific plumbing with no Docker equivalent. For "is this task
 *  caged AT ALL, whichever mechanism" (YOLO auto-on, etc.), use
 *  `isTaskCaged` instead. */
export function isSandboxEnforced(mode: SandboxMode): boolean {
  return mode === "enforce" || mode === "enforce-fs";
}

/** True when EITHER cage mechanism is actively enforcing the agent's
 *  filesystem access — Seatbelt's `enforce`/`enforce-fs`, or Docker mode.
 *  Both are "the agent's own permission prompts are just friction, the
 *  real boundary is the cage" situations, so YOLO auto-on (and anything
 *  else reasoning about "is this task caged, whichever way") must treat
 *  them alike. Docker never reaches here via `isSandboxEnforced` (see its
 *  doc comment) since `sandbox_mode` is always `off` while Docker is on. */
export function isTaskCaged(
  task: { sandbox_mode?: SandboxMode; sandbox_enabled?: boolean; docker_sandbox_enabled?: boolean } | null | undefined,
): boolean {
  if (!task) return false;
  return isSandboxEnforced(effectiveSandboxMode(task)) || !!task.docker_sandbox_enabled;
}

/** The user-facing sandbox CHOICE: Seatbelt's four modes plus Docker as a
 *  fifth, peer option. NOT a new backend field - a flat view over the two
 *  independent underlying ones (`sandbox_mode` / `docker_sandbox_enabled`),
 *  which stay mutually exclusive at the data level (see docs/sandbox.md).
 *  Docker never gets its own "monitor" - there's nothing at the container
 *  level equivalent to Seatbelt's proxy/FS-op watcher to log. */
export type SandboxSelection = SandboxMode | "docker";

export function selectionFor(mode: SandboxMode, dockerEnabled: boolean): SandboxSelection {
  return dockerEnabled ? "docker" : mode;
}

export function selectionToFields(sel: SandboxSelection): { mode: SandboxMode; docker: boolean } {
  return sel === "docker" ? { mode: "off", docker: true } : { mode: sel, docker: false };
}

export interface Project {
  id: string;
  name: string;
  root_path: string;
  /** Per-project OVERRIDE of the global `Settings.default_tasks_path`. Empty
   *  (the normal case) means "follow the global setting", which the Repository
   *  page surfaces as the field's placeholder. Absolute values are the
   *  project's worktree root verbatim; relative ones resolve against
   *  `root_path`. */
  tasks_path: string;
  /** The ref new worktree tasks are branched from. Written by both the project
   *  `+` menu's "Branch from" picker and Settings → Repository. */
  base_branch: string;
  remote: string;
  preview_url: string;
  /** Per-project override of the global `Settings.preview_browser` (GH #245).
   *  Three states: absent = follow the global setting; `""` = force the OS
   *  default for this project even when the global names a browser; a command
   *  = use that. Personal (projects.json), never `.termic.yaml`, because a
   *  launch command is machine-specific. See `lib/previewBrowser.ts`. */
  preview_browser?: string;
  files_to_copy: string[];
  setup_script: string;
  /** Whether setup scripts run in the new task's cage (spec/caged-task-spawn).
   *  Personal, never `.termic.yaml`. Absent on old rows = "agent_created". */
  setup_cage?: SetupCage;
  run_script: string;
  archive_script: string;
  default_cli: string;
  created: string;
  /** When true, the "New task" dialog pre-checks its sandbox toggle.
   *  Existing tasks aren't re-evaluated - their sandbox pin is
   *  captured at creation and immutable thereafter. */
  default_sandbox?: boolean;
  /** New tasks default to Docker rather than Seatbelt. Mutually exclusive
   *  with the two Seatbelt defaults in effect. */
  default_docker?: boolean;
  /** Whether new tasks of this project start with YOLO on. `null` /
   *  undefined = no opinion, inherit the app-wide `defaultYolo` pref;
   *  `false` keeps this project asking even when the app says YOLO.
   *  Resolved by `projectYoloDefault`, never by Rust. */
  default_yolo?: boolean | null;
  /** Project-level default Docker extra mounts, seeded into new tasks ahead
   *  of the global `Settings.docker_default_extra_mounts`. */
  docker_extra_mounts?: string[];
  /** Default sandbox MODE for new tasks (off / monitor / enforce).
   *  Additive over `default_sandbox`; when undefined the dialog derives
   *  the default from `default_sandbox` (true → enforce). */
  default_sandbox_mode?: SandboxMode;
  /** Secrets role new tasks start with (beats the agent's default). Read only
   *  at creation. null = each agent's default; "" = No secrets. */
  default_role?: string | null;
  /** Extra writable subpaths added to the seatbelt profile, on top of
   *  the task path + agent config dirs + TMPDIR baked into the
   *  default. `$HOME` and `$WORKSPACE` are substituted at render time. */
  sandbox_rw_paths?: string[];
  /** Extra POSIX-regex hostname allowlist entries appended to the
   *  per-CLI defaults the proxy enforces. Format mirrors tinyproxy. */
  sandbox_allowed_hosts?: string[];

  /** Follow the profile default unless this project explicitly overrides it. */
  customization_mode?: "default" | "inherit" | "override" | "none";

  /** Whether Spotlight is enabled for this project. Disabled by default.
   *  All spotlight UI + commands are gated on this flag. */
  spotlight_enabled?: boolean;

  /** Standing instruction to arm code intelligence (GH #174) for this project's
   *  checkouts: "off" (default), "main" (the main checkout only) or "all"
   *  (every worktree too). Three values rather than a boolean because the two
   *  "on"s differ by an order of magnitude: the main checkout is one server
   *  per language ever, while worktrees are one server EACH. Machine-local, in
   *  projects.json, deliberately not in the committed .termic.yaml. */
  code_intel_auto?: "off" | "main" | "all";

  /** Which languages get code intelligence here, by server id ("typescript",
   *  "python", "rust", "go"). Undefined means all of them.
   *
   *  Per language because a repo is usually several: a Django project holds
   *  Python and the JavaScript in its templates, and each server is its own
   *  process with its own memory bill. */
  code_intel_languages?: string[];

  /** Raw LSP settings overrides, keyed by server id (`"typescript"`, `"python"`, etc.).
   *  The "Advanced box" that bypasses the config files and sends a raw block to the server. */
  code_intel_settings?: Record<string, unknown>;
  /** Which server THIS project runs for a language, by the name the catalog
   *  prints ({ python: "ty" }). Overrides the machine-wide pick. */
  code_intel_servers?: Record<string, string>;
  /** A command line to run instead of anything termic knows about
   *  ({ python: "pylsp" }). Beats every other choice, here and machine-wide,
   *  because it is the most explicit thing anybody said. */
  code_intel_commands?: Record<string, string>;

  /** "single" (default) = one git repo, worktrees branched off it.
   *  "multi" = host repo for shared CLAUDE.md / AGENTS.md / .claude/
   *  + a list of member project ids. Tasks under a multi project
   *  are worktrees of the host with each member worktree'd or
   *  symlinked inside named subdirs. */
  type?: "single" | "multi";
  /** True when `root_path` is NOT a git repo — a plain folder that may
   *  group several independent repos (issue #4). Such a project only
   *  spawns repo-root tasks (agent runs at the folder; no worktree,
   *  branch, or diff). For `type === "multi"` it means the HOST is a
   *  plain folder. Missing/false = normal git-backed project. */
  non_git?: boolean;
  /** Multi-repo members with their per-project script overrides.
   *  Each entry pins a member-project id + the scripts to run for
   *  that member when used INSIDE this multi-repo project. Empty
   *  scripts = skip. Only meaningful when `type == "multi"`. */
  members?: ProjectMember[];
  /** UI-only sidebar group label. Projects sharing the same non-empty
   *  value render under one collapsible folder header in the project
   *  list. No effect on paths, git, or workspaces. Missing/empty =
   *  ungrouped. */
  group?: string;
  /** The server (servers.json id) it lives on, over SSH through
   *  termic-server; `root_path` is then a path on that box. Absent for a
   *  project on this machine (docs/remote.md, Servers). */
  server?: string;
  /** Personal (local, projects.json) extra run commands surfaced in the
   *  RunControls dropdown and launched as terminal tabs (GH #124). Separate
   *  from the single primary `run_script` (the Run button). The committed,
   *  team-shared equivalent lives in `.termic.yaml` under
   *  `scripts.run_scripts`; the two lists are merged at read time. */
  run_scripts?: RunCommand[];
  /** What to do when a task's PR/MR merges: "ask" (toast with an
   *  Archive action - the default), "auto" (archive immediately), or
   *  "off". Unknown/missing values are treated as "ask". */
  on_pr_merge?: "ask" | "auto" | "off" | null;
  /** Always watch PR/MR comments: every launched task of this
   *  project with a known PR behaves as if its watcher bell is on. */
  watch_pr_comments?: boolean;
  /** Let the comment watcher act on comments from commenters with no
   *  verified standing on the repo (see `PrComment.trusted`). Off by
   *  default: an untrusted comment gets fed straight into an agent's PTY. */
  watch_untrusted_comments?: boolean;
  /** Personal extra named ports (GH #196): env var names unioned with
   *  the committed `.termic.yaml` list (yaml first, deduped). */
  extra_named_ports?: string[];
}

/** One named extra run command (GH #124). `command` is a freeform shell
 *  line (`./build.sh`, `python run.py`, `npm run build`); `label` names the
 *  menu entry + the run tab. Stored personally on `Project.run_scripts` and
 *  team-shared in `.termic.yaml` `scripts.run_scripts`. */
export interface RunCommand {
  label: string;
  command: string;
  /** Where this command's server answers (#479); same variables as the
   *  project's. Absent or empty: no preview. */
  preview_url?: string;
}

/** Per-member entry on a multi-repo Project. Self-contained: a member is
 *  defined by its own `root_path`, not a reference to a registered Project,
 *  so adding one never leaves a standalone project in the sidebar. The
 *  scripts are multi-repo-project-scoped — different multi-repo projects
 *  can wire the same repo to different commands. `root_path` is the
 *  member's identity within a project (unique). */
export interface ProjectMember {
  root_path: string;
  name: string;
  non_git?: boolean;
  base_branch?: string;
  setup_script: string;
  run_script: string;
  archive_script: string;
  /** Per-member `files_to_copy` globs (GH #264), copied from this member's
   *  repo root into its worktree at create/restore. Empty = fall back to
   *  the member repo's own committed `.termic.yaml` list. */
  files_to_copy?: string[];
  /** Sandbox lists unioned into the task sandbox at create. Only
   *  populated when a member is seeded from an existing project; not
   *  edited in the member dialogs. */
  sandbox_rw_paths?: string[];
  sandbox_allowed_hosts?: string[];
}

export type MemberMode = "worktree" | "repo_root";

/** One entry in a multi-repo task's composition. Frozen at
 *  task creation; the wrapper dir IS the host's worktree and
 *  member entries live at `<wrapper>/<dir_name>`. */
export interface TaskMember {
  /** Legacy reference (tasks created before members went inline).
   *  New records use `repo_path`. */
  project_id?: string;
  /** Source repo path, frozen at create (archive removes the worktree
   *  against it). Empty on legacy records. */
  repo_path?: string;
  dir_name: string;
  mode: MemberMode;
  branch: string;
  path: string;
  /** Per-member port (frozen at create). Exposed as $TERMIC_PORT
   *  when this member's script runs so siblings don't collide on
   *  the same listening port. 0 = legacy task created before
   *  per-member ports existed; falls back to the task's own. */
  port?: number;
  /** Per-member script overrides. Frozen at task creation from
   *  the member project's own defaults; empty = the member skips
   *  that script. */
  setup_script?: string;
  run_script?: string;
  archive_script?: string;
  /** Per-member `files_to_copy` override (GH #264), frozen at creation.
   *  Empty = the member repo's own `.termic.yaml` list is resolved on
   *  restore instead. */
  files_to_copy?: string[];
  pr_number?: number | null;
  pr_provider?: ForgeProvider | null;
  pr_state?: "open" | "draft" | "merged" | "closed" | null;
  pr_head?: string | null;
}

/** One frozen extra named port (GH #196): configured env var name +
 *  the port allocated from the task's block at creation. */
export interface NamedPort {
  name: string;
  port: number;
}

/** A sidebar task group. Founded when an agent in one task creates another
 *  through the CLI or MCP, so `id` is the orchestrator's (the lead's) task id.
 *  Every member carries the same copy. `name` absent = follow the lead's
 *  current name; `color` is an accent KEY (src/lib/accents.ts). */
export interface TaskGroup {
  id: string;
  name?: string;
  color?: string;
}

export interface Task {
  id: string;
  project_id: string;
  name: string;
  /** Still under its placeholder name (`claude-1`): the agent's own session
   *  title names it once there is one (lib/autoName.ts, #512). */
  auto_name?: boolean;
  branch: string;
  base_branch: string;
  path: string;
  cli: string;
  /** Additional argv pinned to this task's default agent. CLI-created tasks
   *  use this for per-task model and reasoning overrides. */
  agent_args?: string[];
  port: number;
  created: string;
  archived: boolean;
  archived_at?: string;
  /** Manual sidebar position within the project, written by drag-to-reorder
   *  (`taskReorder`). Undefined on tasks the user has never dragged, which
   *  sort AFTER any ordered sibling — so untouched projects stay in creation
   *  order and a newly created task appends at the bottom. */
  order?: number;
  /** Pinned in the sidebar (GH #458): the sidebar query and the project's
   *  filter never hide it, and its project and group stay listed with it.
   *  Absent (not false) on a task nobody pinned. Written by `taskSetPinned`. */
  pinned?: boolean;
  /** Sidebar task group (see `TaskGroup`). Absent on ungrouped tasks. */
  group?: TaskGroup;
  /** Id of the task whose agent created this one through the CLI or MCP.
   *  Set with or without a shared group: a task spawned into another project
   *  joins none, and this is its only link back (the sidebar draws it on
   *  hover, src/components/sidebar/SpawnLinks.tsx). */
  spawned_by?: string;
  /** Initiating tab id on `spawned_by` when spawned by an agent tab; lets
   *  unqualified child replies route back to that tab. */
  spawned_by_tab?: string;
  /** Set only when a CAGED agent created this task (cli_policy.rs). `floor`
   *  is the least cage its agent starts in, cleared when a person edits the
   *  cage below it. Absent on every other task. */
  created_by?: CreatedBy;
  /** The recurring schedule this task is the parent of (GH #300). Absent on
   *  every other task. Its runs carry `spawned_by` + this task's group, and
   *  `schedule.history` holds their ids. */
  schedule?: TaskSchedule;
  /** Per-agent account override (GH #278): agent id -> account name. Absent
   *  means "follow the agent's default". Written by `taskSetAccount`. */
  accounts?: Record<string, string>;
  /** True when this task points at the project's main repo checkout
   *  (no git worktree). The UI shows a distinct icon and archive only
   *  removes the entry — the repo on disk is untouched. */
  is_main_checkout?: boolean;
  /** True when the task checked out an EXISTING branch (New Task's
   *  "Existing branch" mode, `termic new --checkout`) instead of cutting
   *  one. Restore brings a branch deleted at archive back from the remote
   *  instead of cutting it from `base_branch`. */
  checkout_existing?: boolean;
  /** Total agent spawns ever recorded for this worktree. Historical
   *  metric only — resume gating uses `has_resumable_history` now. */
  spawn_count?: number;
  /** Persisted: true iff a spawn has survived past the rapid-exit
   *  failure window (~2s). Drives the `--continue`/`--resume` gate so
   *  worktrees with no real conversation don't waste spawns on a
   *  doomed resume attempt. Flipped false on a confirmed failure. */
  has_resumable_history?: boolean;
  /** Per-CLI session UUIDs we own. Lazily minted on first spawn for an
   *  id-capable CLI (e.g. claude). Reused on every subsequent spawn via
   *  `resume_id_args`. Keyed by agent id.
   *  Survives across termic restarts; lets us auto-resume in repo-root
   *  tasks too without cross-pollinating with the user's external
   *  sessions in the same cwd. */
  agent_session_ids?: Record<string, string>;
  /** PINNED at creation. Driven by NewTaskDialog (defaulting to
   *  the project's `default_sandbox`). There is no setter - to flip
   *  it, archive the task and recreate. The UI shows a lock
   *  badge on sandboxed rows. */
  sandbox_enabled?: boolean;
  /** Sandbox enforcement mode (off / monitor / enforce). Additive third
   *  state over `sandbox_enabled`; when undefined (records written before
   *  monitoring shipped) derive via `effectiveSandboxMode`. Unlike the
   *  original immutability promise, the mode IS editable post-create via
   *  the Sandbox dialog (a forced PTY restart applies it). */
  sandbox_mode?: SandboxMode;
  /** Seatbelt cage cannot reach the macOS Keychain (Enforce / Enforce FS). */
  sandbox_block_keychain?: boolean;
  /** Secrets role id, owned by the task: set at creation (seeded from the
   *  project / agent default when the creator picks none). "" = No secrets;
   *  null = never seeded (see `Task::role` in lib.rs), read as No secrets.
   *  Only applies while keychainBlocked(task). */
  role?: string | null;
  /** Allows saved from the Secrets popover with the "this task" scope. */
  secret_allows?: TaskAllow[];
  /** Per-task YOLO (auto-approve) flag, applied to every agent
   *  launched here. Only meaningful when NOT enforce-sandboxed (Enforcing
   *  auto-enables YOLO since the cage is the boundary). Replaces the old
   *  global toggle. */
  yolo?: boolean;
  /** Frozen-at-creation copies of the sandbox lists. The dialog seeds
   *  these from the project's defaults, the user adds/removes before
   *  Create, and from then on the task owns them. Editing the
   *  project's defaults later WILL NOT reach back into existing
   *  tasks - matches the immutability promise of sandbox_enabled. */
  sandbox_rw_paths?: string[];
  sandbox_allowed_hosts?: string[];
  /** Docker sandbox: PINNED at creation like `sandbox_enabled`, editable
   *  post-create via `taskSetDocker` (mirrors the mode edit path). When
   *  true AND the global `Settings.docker_sandbox_enabled` master switch
   *  is also on and an image is built, the agent PTY runs inside
   *  `docker run` instead of the Seatbelt path. See docs/docker-sandbox. */
  docker_sandbox_enabled?: boolean;
  /** User-appended `docker run` args for this task (e.g. `--memory 4g`). */
  docker_extra_args?: string[];
  /** Extra bind mounts for this task's container, one per entry as
   *  `host_path:container_path` (Docker's own `-v` shape). A dedicated
   *  field, NOT part of `sandbox_rw_paths`/"Allowed paths": that list is
   *  shared with Seatbelt and has no concept of a container path. Mainly
   *  for persisting something a fresh container otherwise loses on
   *  restart that the per-agent config dir mount doesn't cover. */
  docker_extra_mounts?: string[];
  /** Multi-repo composition. Empty for single-repo tasks. */
  composition?: TaskMember[];
  /** Extra named ports (GH #196), frozen at creation and topped up at
   *  spawn time from the current config (buffer slots, oldest names
   *  keep their ports). Injected next to TERMIC_PORT everywhere, and
   *  expanded in the preview URL. */
  extra_named_ports?: NamedPort[];
  /** Length of the task's port block, stored at allocation so a top-up
   *  never grows the block into the neighbor task. 0/undefined on
   *  records predating on-the-fly ports. */
  port_block_len?: number;
  /** Pre-set launch command for `cli === "custom"` repo-root tasks.
   *  The default tab runs this through a login shell instead of an agent
   *  binary (e.g. `ssh box`, `npm run dev`). Null/undefined for every
   *  agent / shell task. */
  custom_command?: string | null;
  /** Per-task override for the agent's resume arguments. When set
   *  (non-empty), the spawn uses this verbatim (placeholders like
   *  `{WORKSPACE_NAME}` / `{WORKSPACE_SLUG}` expanded) as the resume block
   *  instead of termic's id-based (`--resume <uuid>`) or cwd-based
   *  (`--continue`) logic. Lets a repo-root task resume a named
   *  session, e.g. `--resume {WORKSPACE_NAME}`. Null/empty = default. */
  resume_override?: string | null;
  /** Durable agent tabs for this task, in display order. Rewritten by
   *  `taskSetTabs` on every tab add / close / reorder / rename, and
   *  read on app launch to restore the full agent-tab set (not just the
   *  primary). Each id-capable tab carries its own `session_id` so several
   *  agents in one task resume independently. Shell / scratch tabs are
   *  never listed here — they have no session to resume. Closing a tab with
   *  its X drops it from this list (forget); quitting the app leaves it
   *  intact (restore). */
  persisted_tabs?: PersistedTab[];
  /** JSON-encoded SplitTree for the active tab's pane layout. Restored on relaunch. */
  split_layout?: string | null;
  /** Cached PR/MR identity (set the first time a status poll or a create
   *  resolves one). Live state (checks / merged / reviews) is NOT here -
   *  it's re-fetched and kept in the pr store. */
  pr_url?: string | null;
  pr_number?: number | null;
  pr_provider?: ForgeProvider | null;
  /** The PR's title and state as the last status poll saw them, and when
   *  that last changed (lib.rs `pr_cache_differs`). Not live: the PR card
   *  re-fetches. What an archived task, which nothing polls, still knows
   *  about its PR, and what the History page shows and searches. */
  pr_title?: string | null;
  pr_state?: "open" | "draft" | "merged" | "closed" | null;
  pr_state_at?: string | null;
  /** Source branch (`PrStatus.head`) of the cached PR/MR. */
  pr_head?: string | null;
  /** Comment-watcher opt-in (the PR card bell). Watching only runs while
   *  the task has a LIVE agent - there's nobody to tell otherwise. */
  pr_watch?: boolean;
  /** Newest comment timestamp (RFC3339 UTC) the watcher already handled. */
  pr_comments_seen_at?: string | null;
  /** RFC3339, when the task was last made active (stamped at most hourly). */
  last_active_at?: string | null;
  /** RFC3339, when the idle cleanup freed its build folders. Cleared on the
   *  next open, which re-runs setup or says so. */
  artifacts_freed_at?: string | null;
}

/** One durable agent tab persisted on a task. Mirror of
 *  `PersistedTab` in src-tauri/src/lib.rs. */
export interface PersistedTab {
  id: string;
  cli: string;
  /** Explicit launch arguments for this tab only, after registry defaults. */
  agent_args?: string[];
  title?: string | null;
  custom_title?: boolean;
  is_default?: boolean;
  /** Launch command for `cli === "custom"` tabs (re-run on restore). */
  command?: string | null;
  /** termic-owned per-tab session uuid for id-capable agents
   *  (claude / gemini). Null for cwd-resume agents (codex) and tabs that
   *  have not minted a session yet. Owned by `taskSetTabSessionId`. */
  session_id?: string | null;
  /** Leaf ID of the split pane this tab belongs to (absent for main panel tabs). */
  pane_leaf_id?: string | null;
  /** Run pop-out tab marker (GH #54): the member dir ("" = host project)
   *  when this tab hosts the run script. Restores as a RunPane. */
  run_member?: string | null;
  /** Pinned state, so a pinned tab comes back pinned and leftmost. */
  pinned?: boolean;
  /** Marked unread from the sidebar menu, so the mark survives a relaunch. */
  marked_unread?: boolean;
  /** Opened by an agent: every launch skips the startup update prompt. */
  by_agent?: boolean;
  /** Scheduled queue messages (GH #300). Absent when there are none (Rust
   *  skips an empty list). Owned by `taskSetTabScheduled`; `taskSetTabs`
   *  never writes it. */
  scheduled?: ScheduledMessage[];
  /** Key/value properties an agent put on this tab (GH #358). Absent when
   *  there are none (Rust skips an empty list). */
  props?: TabProp[];
}

/** One tab property (GH #358). `since` is when its key was FIRST set on
 *  the tab (epoch ms): the task row orders keys by it, and updating a value
 *  keeps it, so a key never moves. Mirror of `TabProp` in lib.rs. */
export interface TabProp {
  key: string;
  value: string;
  since: number;
}

/** A queue message with a "send after" date, as the task file stores it.
 *  Mirror of `ScheduledMessage` in src-tauri/src/lib.rs. */
export interface ScheduledMessage {
  id: string;
  text: string;
  /** Epoch ms. Sent the first time the tab is live and idle on or after it. */
  not_before: number;
  created: number;
}

/** A schedule's cadence (GH #300). Presets, not cron: daily, weekdays
 *  (Mon-Fri) or weekly, each at one local wall-clock time, or `once` at one
 *  local date and time. */
export type CadenceKind = "daily" | "weekdays" | "weekly" | "once";

export interface ScheduleCadence {
  kind: CadenceKind;
  /** Local wall-clock time, `HH:MM`. */
  time: string;
  /** Weekly only: 0 = Sunday .. 6 = Saturday (`Date.getDay()`). */
  weekday?: number;
  /** Once only: the local date, `YYYY-MM-DD`. */
  date?: string;
}

/** What became of one slot. `running` is in flight; `no_report` settled
 *  done without writing its report; `missed` carries a streak in `count`. */
export type RunOutcome = "running" | "fired" | "no_report" | "needs_input" | "missed" | "skipped" | "failed";

/** One history entry. Mirror of `ScheduleRun` in src-tauri/src/schedules.rs. */
export interface ScheduleRun {
  /** The slot (epoch ms); for a Run now, when it was asked for. */
  slot: number;
  outcome: RunOutcome;
  run_task_id?: string;
  /** The report's path relative to the project. */
  report?: string;
  /** The report's first heading or `<title>`, read once when the run ended. */
  title?: string;
  count?: number;
  error?: string;
  manual?: boolean;
  /** Retention deleted the report. */
  report_gone?: boolean;
}

/** `Task.schedule`: the recurring schedule this task is the PARENT of.
 *  Mirror of `TaskSchedule` in src-tauri/src/schedules.rs, written solely by
 *  `taskSetSchedule` with the whole record. */
export interface TaskSchedule {
  enabled: boolean;
  name: string;
  /** The report folder's name, fixed at creation. */
  slug: string;
  prompt?: string;
  /** A prompt-library entry, resolved when the run fires. */
  prompt_id?: string;
  cadence: ScheduleCadence;
  catch_up: boolean;
  keep_runs: number;
  /** Days to keep reports; null is forever (30 when created). */
  report_days: number | null;
  /** The last slot the runner acted on (epoch ms). */
  last_slot: number | null;
  history: ScheduleRun[];
}

/** `schedule_report_status`: whether a run wrote its report. */
export interface ReportStatus {
  /** Relative to the project root; null when there is no report. */
  path: string | null;
  title: string | null;
}

/** Per-member input for `task_create_multi`. `root_path` matches a
 *  member entry on the multi-repo project. */
export interface CreateMultiMember {
  root_path: string;
  dir_name?: string;
  mode: MemberMode;
  branch?: string;
  base_branch?: string;
}

export interface CreateMultiArgs {
  project_id: string;
  name: string;
  cli?: string;
  agent_args?: string[];
  branch?: string;
  base_branch?: string;
  members: CreateMultiMember[];
  id?: string;
  sandbox_enabled?: boolean;
  sandbox_mode?: SandboxMode;
  sandbox_rw_paths?: string[];
  sandbox_allowed_hosts?: string[];
  /** Start with the Keychain blocked (`Task.sandbox_block_keychain`). */
  sandbox_block_keychain?: boolean;
  /** Secrets role (`Task.role`). Unset takes the defaults at creation; a role
   *  id is only kept when the Keychain block applies. */
  role?: string | null;
  /** Set only for a caged agent's create (`Task.created_by`). Rust overwrites
   *  it, and the cage, Keychain block and role, from what the CLI server
   *  forced for this task id, so a create that drops it cannot weaken one. */
  created_by?: CreatedBy;
  /** Run this task's agent in Docker instead of Seatbelt. Mutually
   *  exclusive with sandbox_mode/sandbox_enabled - when true, Rust stores
   *  those as off regardless of what else was sent. */
  docker_sandbox_enabled?: boolean;
  /** See `CreateTaskArgs.docker_extra_mounts`. */
  docker_extra_mounts?: string[];
  /** Resume-args override for the host task, applied from the first spawn.
   *  Same field as the task menu's "Resume override". */
  resume_override?: string;
  /** See `CreateTaskArgs.yolo`. */
  yolo?: boolean;
}

export interface CreateTaskArgs {
  project_id: string;
  name: string;
  cli?: string;
  /** Additional argv pinned to this task's default agent. */
  agent_args?: string[];
  base_branch?: string | null;
  branch?: string | null;
  /** Check out `branch` as it EXISTS (locally, or on the remote, fetched
   *  and tracked) instead of cutting a new branch from `base_branch`, which
   *  then only sets what the diff compares against. An unknown branch is an
   *  error, never a fresh branch. The dialog's "Existing branch" mode and
   *  `termic new --checkout`. */
  checkout_existing?: boolean;
  /** Pre-generated task UUID. Pass this if you want to subscribe to
   *  `setup-output://<id>` / `setup-done://<id>` events BEFORE invoking — the
   *  alternative (using server-generated ID returned from the call) has a
   *  guaranteed race for empty setup scripts. */
  id?: string;
  /** Sandbox pin captured at creation. When undefined the Rust side
   *  falls back to the project's `default_sandbox`. The pin is
   *  permanent - flip via archive + recreate, never via mutation. */
  sandbox_enabled?: boolean;
  /** Sandbox mode pin (off / monitor / enforce). Additive over
   *  `sandbox_enabled`; when present it wins. */
  sandbox_mode?: SandboxMode;
  /** Per-task sandbox lists. The dialog seeds from the project's
   *  defaults, the user edits, the final shape lands here. Unset =
   *  Rust falls back to the project's defaults verbatim. */
  sandbox_rw_paths?: string[];
  sandbox_allowed_hosts?: string[];
  /** Start with the Keychain blocked (`Task.sandbox_block_keychain`). */
  sandbox_block_keychain?: boolean;
  /** Secrets role (`Task.role`). Unset takes the defaults at creation; a role
   *  id is only kept when the Keychain block applies. */
  role?: string | null;
  /** Set only for a caged agent's create (`Task.created_by`). Rust overwrites
   *  it, and the cage, Keychain block and role, from what the CLI server
   *  forced for this task id, so a create that drops it cannot weaken one. */
  created_by?: CreatedBy;
  /** Run this task's agent in Docker instead of Seatbelt. Mutually
   *  exclusive with sandbox_mode/sandbox_enabled - when true, Rust stores
   *  those as off regardless of what else was sent. */
  docker_sandbox_enabled?: boolean;
  /** Override for the task's Docker extra mounts (`host_path:
   *  container_path`). The New task dialog seeds this from
   *  `Settings.docker_default_extra_mounts` and lets the user edit before
   *  Create, same convention as `sandbox_rw_paths`. Unset falls back to
   *  `Settings.docker_default_extra_mounts` verbatim (only meaningful with
   *  `docker_sandbox_enabled`). */
  docker_extra_mounts?: string[];
  /** Pre-set launch command for a `cli === "custom"` worktree task (quick
   *  "Custom command" in worktree mode). The default tab runs this through a
   *  login shell instead of an agent binary. Null/undefined for agent/shell. */
  custom_command?: string | null;
  /** Externally-started session id the agent resumes on its first spawn
   *  (GH #169): seeds `agent_session_ids[cli]`, same as an import. */
  resume_session_id?: string;
  /** Resume-args override, applied from the FIRST spawn. Same field and
   *  semantics as the task menu's "Resume override" (Task.resume_override):
   *  replaces termic's default resume block, placeholders expanded per
   *  launch. Empty / unset leaves the default logic in place. */
  resume_override?: string;
  /** Per-task YOLO, set at create so the FIRST spawn already carries the
   *  agent's `yolo_args`. Unset = off: Rust never applies a default, the
   *  caller resolves it (`projectYoloDefault`) and sends the answer. */
  yolo?: boolean;
}

export interface Agent {
  /** Stable key referenced by Task.cli. */
  id: string;
  /** Secrets role a new task with this primary agent starts with, unless its
   *  project sets one. Read only at creation. */
  default_role?: string | null;
  display_name: string;
  /** Binary or shell command to spawn. Independent of `id` so renames don't
   *  invalidate existing tasks. */
  command: string;
  args: string[];
  /** Icon identifier. Either a brand id ("claude", "codex", "opencode", …) or
   *  a generic key prefixed with "lucide:" (e.g. "lucide:terminal"). */
  icon_id: string;
  /** Hex color string for the icon tint. */
  color: string;
  /** Built-in (the original 3) — user can edit fields but not remove. */
  builtin: boolean;
  /** User toggle: hide this agent from the CLI pickers (worktree popover,
   *  New Task, Review, the + tab menu). Settings → Agent CLIs still
   *  lists it so it can be re-enabled; existing tasks bound to it
   *  keep working. Missing = false. */
  disabled?: boolean;
  /** Named credential sets for this agent (GH #278), in the order they were
   *  added. The first one is `adopted_account`: it NAMES the login the agent
   *  already had and relocates nothing.
   *
   *  User DATA, not configuration. Each name is a real login store on disk,
   *  so anything that rebuilds an Agent from its ship default has to carry
   *  these across or it orphans directories the user signed into. They are
   *  also excluded from the "modified" comparison: naming a credential set is
   *  not a change to how the agent runs.
   *
   *  Declared here because they were NOT, which is exactly how "Reset to
   *  defaults" came to delete them: the reset spreads the default entry, and
   *  a field TypeScript did not know about was not carried over. */
  accounts?: string[];
  /** Which of `accounts` new tasks use. */
  default_account?: string | null;
  /** The account that IS the agent's pre-existing login. Relocates nothing. */
  adopted_account?: string | null;
  /** Move a task to another account on its own when this one is spent. */
  auto_switch_account?: boolean;
  /** Display labels by account name. Written only by `account_set_label`. */
  account_labels?: Record<string, string>;
  /** Optional capabilities the app consumes when present. Missing = "not
   *  supported by this CLI" → the corresponding UI gracefully omits the
   *  feature rather than failing. */
  capabilities?: {
    /** Args appended when YOLO mode is on. Empty/missing → YOLO is a no-op. */
    yolo_args?: string[];
    /** Slash-style command sent to a live PTY to switch it INTO YOLO
     *  mid-session. Empty/missing → the YOLO toggle needs a respawn. */
    runtime_yolo_command?: string;
    /** Slash-style command sent to a live PTY to switch it back to the
     *  default approval mode (YOLO off). Empty/missing → respawn. */
    runtime_default_command?: string;
    /** Args appended after the worktree's first spawn (so the CLI resumes
     *  its own per-directory session). Empty/missing → no auto-resume. */
    resume_args?: string[];
    /** Args used on the FIRST spawn of an id-capable CLI to mint a
     *  termic-owned session. Must contain `{UUID}`, which expands to a
     *  freshly-minted uuid that's then persisted on the task.
     *  Empty/missing → CLI doesn't support deterministic sessions →
     *  fall back to legacy `resume_args` behavior. */
    session_id_args?: string[];
    /** Args used on every subsequent spawn of an id-capable CLI to
     *  resume the termic-owned session. Must contain `{UUID}`, which
     *  expands to the previously-minted uuid. */
    resume_id_args?: string[];
    /** Args that open the agent's own session picker (GH #311). Used when a
     *  stored session id fails to resume, instead of starting a fresh
     *  session in silence. No `{UUID}`: the user picks, and the chosen id
     *  comes back over the hooks. Empty/missing → no picker. */
    resume_picker_args?: string[];
    /** Always-applied args (every spawn). Useful for things like
     *  `--name {WORKSPACE_SLUG}` so claude's /resume picker shows
     *  termic's task name. */
    name_args?: string[];
    /** Custom work-done signal patterns (regex sources) tested against the
     *  agent's OSC 0/2 title, in precedence attention > busy > idle. When any
     *  list is non-empty it drives classification for this agent; empty falls
     *  back to the built-in claude/codex heuristics. Lets a custom CLI teach
     *  termic what its own "done" / "working" / "needs you" title looks like. */
    signals?: {
      busy?: string[];
      idle?: string[];
      attention?: string[];
      /** "Not actually finished" patterns, matched against the BOTTOM ROWS OF
       *  THE SCREEN rather than the title. Not a fourth state — a match means
       *  plain `busy`; it exists as its own list only because patterns are
       *  input-specific (claude's busy title source `^\s*[^A-Za-z0-9\s✳]`
       *  matches almost every line it draws, so the title lists cannot be
       *  reused here).
       *
       *  The case it exists for: claude backgrounds a subagent, its own turn
       *  genuinely ends, and the title goes to the idle glyph while the work
       *  continues. Nothing in the byte stream distinguishes that from a
       *  finished turn — measured over two recordings, the notification, the
       *  title and even screen activity are identical — but the TUI says it in
       *  words ("Waiting for 3 background agents to finish"). Matched against
       *  the last rows only, because those words stay in the scrollback long
       *  after they stop being true. */
      pending?: string[];
    };
    /** Tier 3: also scan stdout LINES against `signals`, not just the title.
     *  Off by default (the title path is cheaper and safer). Turn on for CLIs
     *  that print status to stdout and never set a title. */
    match_output?: boolean;
  };
  /** Per-agent environment variables merged into the spawn env. Useful
   *  for things like `CLAUDE_CODE_NO_FLICKER=1` without wrapping the CLI
   *  in a shell script. UI parses `KEY=VAL` lines and round-trips them. */
  env?: Record<string, string>;
  /** Environment used INSTEAD of `env` when this agent runs in a Docker
   *  container; ignored otherwise. Empty = use `env`. Exists because a value
   *  that is right on the host (a config dir under /Users/...) names a path
   *  that is not mounted in the container, and termic cannot infer which
   *  variables those are for a cloned agent. */
  docker_env?: Record<string, string>;
  /** Kept-out env var names this agent inherits anyway (env_guard.rs).
   *  Names only. */
  pass_env?: string[];
  /** Paths joined into every sandbox built for a task using this
   *  agent. Cannot be removed per-task — to drop one, edit the
   *  agent in Settings → Agents (affects every task using it).
   *  `$HOME` substitution happens at the Rust side. */
  sandbox_allowed_paths?: string[];
  /** Per-agent allowed hosts (network counterpart to the paths above).
   *  "Allow · per agent" appends here so every task using this CLI
   *  inherits the host. */
  sandbox_allowed_hosts?: string[];
  /** Whether work-done detection is active for this agent. Defaults to
   *  true. Flip to false for custom CLIs that emit signals in ways that
   *  cause false positives — disables the entire state machine (no badge,
   *  no bell, no OS notification) for terminals running this agent. */
  work_done?: boolean;
  /** ID of the agent this one was cloned from. Purely informational,
   *  surfaced as "extends: <name>" in the Settings card header. */
  extends?: string;
  /** One-shot session-ID capture after the agent's first user interaction.
   *  For CLIs that create sessions lazily (e.g. opencode): on the first
   *  Enter keypress with no stored session ID, termic waits `delay_ms`,
   *  runs `command` in the task CWD on first PTY exit, and stores
   *  stdout as the tab's resume session ID for subsequent spawns. */
  post_launch_capture?: { command: string };
  /** "agent" (default) or "terminal". Terminal entries live in the same
   *  registry (env, sandbox lists, enable toggle all apply) but spawn with
   *  shell semantics: command + args joined into one line and run through
   *  the user's login shell. No agent machinery: no resume, no work-done
   *  detection, no message queue, broadcast default-unchecked. They appear
   *  under "New terminal" in the + tab menu instead of "New agent" (#27).
   *  Missing = "agent". */
  kind?: "agent" | "terminal";
}

/** Which group an "open with" app sits in. Mirrors `AppKind` in lib.rs
 *  (serialised kebab-case). The frontend keys the menu's separators and the
 *  button's icon off this, so it never has to know app names. */
export type OpenWithKind = "file-manager" | "editor" | "terminal";

/** One app the machine has, as `open_with_apps` reports it. No path and no
 *  argv: the webview is told a KEY and nothing else, so it can never compose
 *  a launcher (it sits outside the sandbox, see docs/sandbox.md). */
export interface ExternalAppInfo {
  key: string;
  label: string;
  kind: OpenWithKind;
}

/** The remembered "open with" pick (`openWithApp` in localStorage).
 *
 *  The LABEL is stored alongside the key on purpose. The title-bar button has
 *  to paint its icon and tooltip before any menu is opened, and running
 *  detection on a render path is docs/performance.md bear trap 5, so this is
 *  what lets the button render from localStorage with zero IPC. It is a cache
 *  of a past pick, not a second copy of the table: the menu rewrites it on
 *  every pick, and an uninstalled app is caught at launch. */
export interface OpenWithPick {
  key: string;
  label: string;
  kind: OpenWithKind;
}

export interface Settings {
  /** Profile-wide default; absent/null means enabled. */
  customizations_enabled?: boolean | null;
  /** Config sync state for this profile (config_sync.rs). Written only by the
   *  sync_* commands; settings_save carries the disk copy across, so a form
   *  holding an old snapshot cannot put an old one back. */
  sync?: SyncLocal;
  repos_dir: string;
  welcomed: boolean;
  /** One-time redesign splash shown (Rust Settings.brand_v5_seen). */
  brand_v5_seen?: boolean;
  agents: Agent[];
  /** Secrets (Keychain pointers, never values) and roles. secrets.rs. */
  secrets?: SecretDef[];
  roles?: Role[];
  /** Kept-out env rules: names the user added or rescoped. env_guard.rs. */
  env_guard?: EnvGuardRule[];
  /** Global sandbox defaults. Merged with the per-project lists when
   *  a task is created with sandbox enabled; pre-filled into the
   *  Edit Sandbox dialog when the user enables the cage from scratch. */
  sandbox_default_rw_paths?: string[];
  sandbox_default_allowed_hosts?: string[];
  /** Master switch for Docker sandbox mode (Settings → Docker Sandbox). While off,
   *  no Docker UI appears anywhere and Docker is never invoked, even if a
   *  task has `docker_sandbox_enabled` set. */
  docker_sandbox_enabled?: boolean;
  /** How often to nudge a Docker sandbox image rebuild before a Docker-mode
   *  task's agent launches, so it doesn't keep running an indefinitely
   *  stale agent CLI baked into an old image. `"off"` is the opt-out.
   *  Defaults to `"daily"` when absent (both the Rust struct's derived
   *  Default AND its serde fallback agree - see `DockerRebuildFrequency`). */
  docker_rebuild_frequency?: "off" | "daily" | "weekly";
  /** Rebuild on schedule without prompting first. Set from the prompt's
   *  "Always rebuild" button; reversible in Settings. No effect when
   *  `docker_rebuild_frequency` is "off". */
  docker_rebuild_auto?: boolean;
  /** Per-agent EXTRA directories mounted into that agent's Docker config
   *  dir, on top of the confirmed built-in list (Settings → Docker
   *  Sandbox). Keyed by agent id; each entry is a path relative to the
   *  agent's home (e.g. `.mytool`, `.config/mytool`) - sanitized on the
   *  Rust side before it can become a mount, so a stray `..` or absolute
   *  path here is inert rather than escaping the container's `/root`. */
  docker_agent_extra_dirs?: Record<string, string[]>;
  /** Opt-in switch (keyed by agent id) for mounting `docker_agent_extra_dirs`
   *  at all for an agent OUTSIDE the small known-safe built-in set
   *  (claude/codex/copilot/agy/opencode). Off by default, including for a
   *  newly-added custom agent: guessing a config dir for an unknown agent
   *  risks silently shadowing a binary the image baked in at that same
   *  path. Meaningless for a built-in agent - it's always mounted. */
  docker_agent_persist_enabled?: Record<string, boolean>;
  /** Default `Task.docker_extra_mounts` entries (same `host_path:
   *  container_path` shape, Settings → Docker Sandbox), unioned into a new
   *  Docker-sandboxed task's mounts at creation time - the New Task
   *  dialog seeds its own "Extra mounts" field from this, same convention
   *  as `sandbox_default_rw_paths` seeding a project's allow-list. Editing
   *  this later only affects NEW tasks; an existing task's own
   *  `docker_extra_mounts` is frozen at creation and edited from then on
   *  via `taskSetDocker`. Global, not per-agent: unlike
   *  `docker_agent_extra_dirs`, an extra mount's use case isn't tied to
   *  which agent is running. */
  docker_default_extra_mounts?: string[];
  /** Config dirs mounted into EVERY Docker container, for every agent, from
   *  one shared host dir each (Settings -> Docker Sandbox -> "Shared config
   *  dirs"). Home-relative names (`.config/gh`) or absolute container paths.
   *  Seeded with `.config/gh` + `.config/glab-cli`: a forge token belongs to
   *  the user, not to an agent vendor, so a per-agent copy would mean logging
   *  in once per agent AND per clone. A list of named dirs rather than all of
   *  `~/.config` on purpose - see `docker::build_spec` step 4b. */
  docker_shared_config_dirs?: string[];
  /** Personal (this-machine) glob patterns hidden from the "All files"
   *  tree across every project. Unioned with each project's committed
   *  `.termic.yaml` `exclude`. `.git` is always hidden regardless. */
  file_tree_exclude?: string[];
  /** GH #271: the port window task blocks are allocated from. 0 or absent on
   *  either field means the default (`PORT_RANGE_DEFAULT`), so read the pair
   *  through `resolvePortRange` rather than raw. Only NEW allocations consult
   *  it: a task's ports are frozen at creation, so narrowing the range never
   *  moves a live task off the port its dev server is bound to. */
  task_port_min?: number;
  task_port_max?: number;
  /** When on (the default), a best-effort `git fetch` of the base ref runs
   *  before a new task's branch is cut, so it starts from the latest remote
   *  commit instead of a stale local `origin/*` (GH #79). Absent = on; set
   *  false to opt out. The fetch is always time-bounded and non-fatal. */
  fetch_before_create?: boolean;
  /** "Enable CLI": gates every authenticated verb of the `termic` control
   *  socket. Default off. The socket always binds and answers hello, so a
   *  disabled CLI fails fast with a clear error rather than a launch
   *  timeout. See docs/plans/cli.md. */
  cli_enabled?: boolean;
  /** One-time marker for the "CLI graduated, turn it on" migration (lib.rs,
   *  `migrate_cli_enabled_default`). Backend-owned: the UI never writes it,
   *  but it has to round-trip through the settings object the UI saves, or
   *  the migration would re-fire and undo a user's opt-out. */
  cli_default_migrated?: boolean;
  /** "Enable MCP endpoint": binds the loopback MCP listener for outside
   *  clients (Claude Desktop, claude mcp add). Default off; unlike the CLI
   *  socket the listener only exists while this is on. See docs/ideas/mcp.md. */
  mcp_enabled?: boolean;
  /** Address the MCP listener binds; empty means 127.0.0.1. */
  mcp_bind_address?: string;
  /** Port the MCP listener binds; 0 means chosen automatically. */
  mcp_port?: number;
  /** "Share on this network" (Settings > Pair computers): advertise this
   *  Termic over mDNS and run the peer listener so another Termic on the
   *  LAN can pair with it. Default off. See docs/peers.md. */
  lan_sharing_enabled?: boolean;
  /** Mobile remote control. Unset: follows lan_sharing_enabled. */
  phones_enabled?: boolean | null;
  /** What the window's close button does. Absent/"ask" = show the close
   *  prompt (whose "Show this every time" checkbox writes the choice back here);
   *  "menubar" = close to the menu bar, agents keep running; "quit" = quit
   *  Termic and kill every agent. */
  close_action?: "ask" | "menubar" | "quit";
  /** Whether the menu-bar item (Show/Quit Termic, the attention dropdown of
   *  tasks that need input or just finished) is shown at all. Absent/true =
   *  shown; only an explicit false turns it off. Applies live on save. */
  tray_enabled?: boolean;
  /** What background GitHub work may spend (forge_rate.rs `BudgetSettings`):
   *  its share of the GraphQL hour, REST calls an hour, and the account level
   *  it pauses at. Each absent one is its default (20%, 300, 15%). */
  forge_budget?: { share_pct?: number; core_cap?: number; floor_pct?: number };
  /** Install agent hooks for every supported agent on PATH, including ones
   *  added later. Owned by the hooks block (`agent_hooks_auto_set`). */
  auto_install_hooks?: boolean;
  /** Canonical repo paths hidden from the Add Project discovery list.
   *  Discovery still finds them; the picker filters them out until restored. */
  discovery_dismissed?: string[];
  /** Repo-root config dirs symlinked into each new worktree task (agent config
   *  like `.claude/` that is commonly gitignored, so a plain worktree checkout
   *  omits it). Pre-filled with the common agent dirs; an empty list disables
   *  the linking. Absent = the pre-filled defaults, not off. */
  worktree_symlink_paths?: string[];
  /** Where new task worktrees are created, for every project that doesn't
   *  override it in Settings → Repository → Tasks path. An absolute value
   *  (`/vol/work`, `~/code/worktrees`) collects every project under it, one
   *  subdir per project folder name; a relative value (`worktrees`,
   *  `../tasks`) resolves against each project's own directory instead.
   *  Required: seeded with `~/termic/tasks` rather than left blank, so the
   *  field shows a real value. Optional here only because older profiles
   *  predate it; the backend fills it in on load. */
  default_tasks_path?: string;
  /** App-wide command that opens preview URLs and terminal links (GH #245).
   *  Empty/absent = the OS default browser, which takes the byte-identical
   *  code path this app used before the setting existed. A command TEMPLATE,
   *  not an app name (`open -a "Google Chrome"`, `firefox -P work`), which is
   *  what lets a user select a browser profile. Projects override it via
   *  `Project.preview_browser`. */
  preview_browser?: string;
  /** Whether, where and how much a caged agent may create tasks through the
   *  CLI (cli_policy.rs). Per profile, never synced. Absent = the defaults
   *  (isolated, ask, 5 children, depth 2, 5 a minute). */
  caged_spawn?: CagedSpawn;
}

/** See `Task.created_by`. */
export interface CreatedBy {
  task_id: string;
  floor?: SandboxMode;
}

/** `Settings.caged_spawn` (src-tauri/src/cli_policy.rs). */
export interface CagedSpawn {
  boundary: "isolated" | "own_project" | "groups" | "whole_profile";
  /** Project id -> group name, so a project is in at most one group. */
  groups: Record<string, string>;
  approval: "ask" | "allow";
  max_children: number;
  max_depth: number;
  per_minute: number;
  /** Whether the three limits above apply at all (default on). */
  limits: boolean;
  /** Whether a caged agent may archive a task it created (default off). */
  archive: boolean;
}

/** Install state of the bundled CLI on PATH (cli_install_status). */
export interface CliInstallStatus {
  /** Absolute path of the installed symlink, or null when not installed. */
  path: string | null;
  /** Command name for this build: `termic` (both release flavors) or `termic-dev`. */
  name: string;
  /** True when the installed location is on the user's login PATH. */
  on_path: boolean;
}

/** The agents Termic can add its MCP server to by a button. */
export type McpClient = "claude" | "codex" | "agy";

/** Live state of the MCP endpoint (mcp_status). */
export interface McpStatus {
  /** The codex config block and the claude registration command, both
   *  rendered by the backend that also writes them, so the page cannot
   *  drift from what the install buttons do. Null when not bound. */
  codex_config: string | null;
  claude_command: string | null;
  agy_command: string | null;
  /** Endpoint URL while the listener is bound, else null. */
  url: string | null;
  /** Path of the mcp-token file the client reads (never the value). */
  token_path: string | null;
  /** The URL another device on the network uses, when LAN access is on. */
  lan_url: string | null;
  /** Why the endpoint is not bound although the setting is on. */
  bind_error: string | null;
  /** Whether a `termic` server is registered with Claude Code (user
   *  scope, in every claude config dir: the default and each named
   *  account's) and with Codex. Pairing is refused until one is. */
  claude_registered: boolean;
  /** Claude accounts still missing it while others have it, by name. */
  claude_missing: string[];
  codex_registered: boolean;
  agy_registered: boolean;
  /** Antigravity's own copy of the token or address is out of date. */
  agy_stale: boolean;
  /** True on macOS/Linux when a registered Termic helper predates X-Termic-Tab
   *  and should be re-added so agents carry tab lineage. */
  claude_needs_update?: boolean;
  codex_needs_update?: boolean;
}

/** What a paired machine may do on THIS computer. "reply": send a prompt
 *  only to a task here that contacted it first. "drive": everything an MCP
 *  client can do, minus quit, attach, project add/remove and the peer verbs. */
export type PeerGrant = "reply" | "drive";

/** One paired machine (peer_status). */
export interface PeerView {
  id: string;
  /** Display name: the local alias when set, else what it calls itself. */
  name: string;
  advertised_name: string;
  alias: string | null;
  online: boolean;
  last_seen_ms: number | null;
  address: string | null;
  version: string | null;
  proto: number | null;
  /** Same CLI wire protocol as this app, so calls can go through. */
  proto_ok: boolean;
  /** What THEY may do HERE. */
  grant: PeerGrant;
  /** What WE may do THERE, learned on exchanges; null until one happened. */
  their_grant: PeerGrant | null;
  /** The other side answered as if it no longer knows us. */
  revoked_by_peer: boolean;
  paired_at_ms: number;
  /** What the user says this machine is for; agents read it too. */
  note: string;
}

/** A Termic seen on the network that is not paired with this one. */
export interface NearbyView {
  id: string;
  name: string;
  address: string;
  port: number;
  version: string;
  proto: number;
  proto_ok: boolean;
  /** In pairing mode: showing a code, ready to be paired with. */
  pairing: boolean;
}

/** A pairing that just completed, on either machine (peer://pairing). */
export interface PairingView {
  /** outgoing: the person here typed the code; incoming: this machine showed it. */
  direction: "outgoing" | "incoming";
  peer_id: string;
  peer_name: string;
  /** It replaced an earlier pairing with the same machine. */
  replaces_existing: boolean;
}

/** This machine in pairing mode: the code its screen shows. */
export interface PairModeView {
  code: string;
  expires_at_ms: number;
  wrong_codes: number;
  /** Who clicked Pair on this machine and opened the mode; null when it
   *  was opened here by hand. */
  requested_by: string | null;
}

/** Live LAN-sharing state (peer_status). */
export interface PeerStatus {
  /** Paired computers may reach this one ("Share on this network"). */
  enabled: boolean;
  /** Paired phones may ("Enable mobile remote control"). */
  phones_enabled: boolean;
  self_id: string;
  self_name: string;
  default_name: string;
  port: number | null;
  addresses: string[];
  discovery_error: string | null;
  /** The OS refuses discovery's sends (macOS Local Network privacy). */
  network_blocked: boolean;
  bind_error: string | null;
  platform: "macos" | "windows" | "linux";
  peers: PeerView[];
  nearby: NearbyView[];
  /** Open while this machine shows a pairing code. */
  pair_mode: PairModeView | null;
}

export interface DiscoveredRepo {
  path: string;
  name: string;
  already_added: boolean;
  /** User hid this repo from discovery. Still returned so the picker can
   *  offer a restore; hidden from the main list by default. */
  dismissed: boolean;
}

/** A git worktree of a project's repo that isn't yet tracked as a
 *  termic task — offered for import (issue #5). */
export interface ImportableWorktree {
  path: string;
  /** Short branch name, or "" for a detached HEAD. */
  branch: string;
  /** Abbreviated HEAD commit, display only. */
  head: string;
  locked: boolean;
}

/** Branch context for a project's repo, feeding the `+` menu's "Branch from"
 *  picker. `local` and `remote` are separate lists because the project default
 *  is a remote-tracking ref ("origin/main") while the current branch is local,
 *  and the picker has to be able to show either as the selected option. */
export interface BranchContext {
  /** The branch the main checkout is on, or null when its HEAD is detached. */
  head: string | null;
  local: string[];
  /** Remote-tracking refs ("origin/main", …), minus the `origin/HEAD` alias. */
  remote: string[];
}

export interface CliInfo {
  name: string;
  found: boolean;
  path: string;
  version: string;
}

export interface ChangeFile {
  path: string;
  status: string;
}

export interface ChangeGroup {
  name: string;
  branch: string;
  /** "host" | "worktree" | "repo_root" — drives the UI badge + the
   *  click-to-diff gate (repo_root files canonicalize outside the
   *  wrapper, so safe_task_path would reject them). */
  kind: "host" | "worktree" | "repo_root";
  path: string;
  files: ChangeFile[];
}

export interface Changes {
  files: ChangeFile[];
  count: number;
  /** Per-repo groupings. Single-repo tasks have one entry. */
  groups?: ChangeGroup[];
}

// ── Fork-style staging (task_git_status) ──
// Unlike ChangeFile, these keep the index column and worktree column
// separate so the UI can render Staged vs Unstaged panes. Paths are
// relative to their own repo (the frontend re-prefixes member paths with
// `dir_name` only when opening a diff).
export interface GitFile {
  /** Single-char status for this side: M/A/D/R/C (staged), M/D
   *  (unstaged), or "?" (untracked). */
  status: string;
  path: string;
  /** Cheap working-tree fingerprint (`mtime_nanos:len`), empty for a
   *  deletion. Used to auto-clear a file's "viewed" mark once the agent
   *  touches it again. See store/fileViewed.ts. */
  fp: string;
  /** Lines added / removed. Only Compare fills these in; the staging
   *  lists leave them undefined rather than paying for a `--numstat` process
   *  on every status poll. Undefined also covers a binary file, whose churn
   *  git reports as `-`. */
  added?: number;
  removed?: number;
}

/** Everything that differs between some ref and the working tree — the
 *  History › Compare sub-view (issue #208). One flat list: committed, staged, unstaged and
 *  untracked work all land in `files`, because "what does this task look like
 *  next to that branch" doesn't care which of those a change happens to be in. */
export interface GitCompare {
  /** The ref as picked, echoed back for the header. */
  base: string;
  /** The commit every file's left side is read from — the merge base with
   *  HEAD, or the ref's own tip in direct mode. Goes straight into each
   *  diff tab's `base:<sha>` scope. */
  base_sha: string;
  base_short: string;
  /** HEAD's branch, so the header can name both sides. "" when detached. */
  branch: string;
  /** Merge-base mode was asked for but the histories are unrelated, so this
   *  fell back to the ref's tip. */
  no_merge_base: boolean;
  files: GitFile[];
  added: number;
  removed: number;
  /** True when the list was capped at 5 000 entries. */
  truncated: boolean;
}

export interface GitRepo {
  name: string;
  branch: string;
  kind: "host" | "worktree" | "repo_root";
  /** "" for the host repo, the member's dir_name otherwise. */
  dir_name: string;
  staged: GitFile[];
  unstaged: GitFile[];
  /** Unique changed-path count across both lists. */
  changed: number;
  /** `git log -1 --pretty=%B`, for Amend prefill. */
  last_commit_message: string;
  /** True when the file lists were capped at 5 000 entries. */
  truncated?: boolean;
  /** Commits the upstream does not have, i.e. what Push would send. 0 when
   *  there is no upstream: Push then creates one rather than being disabled. */
  ahead?: number;
}

export interface GitStatus {
  repos: GitRepo[];
  total_changed: number;
  repos_changed: number;
}

/** One row of the Commit tab's Graph section (issue #199). */
export interface GitCommit {
  sha: string;
  /** Abbreviation git chose, unambiguous within the repo. */
  short: string;
  /** Parent shas, FIRST PARENT FIRST — lane layout depends on that order. */
  parents: string[];
  subject: string;
  author: string;
  email: string;
  /** Author date, unix SECONDS (not ms). */
  timestamp: number;
  /** Decorations as git prints them: "HEAD -> main", "origin/main", "tag: v1". */
  refs: string[];
  /** Committed locally but not reachable from the upstream — VS Code calls
   *  these outgoing. Always false when the branch has no upstream. */
  unpushed: boolean;
  /** Message below the subject, trailers included. "" for a one-line commit.
   *  Feeds the row's hover card; co-authors are parsed out of it here rather
   *  than in Rust, so the raw message is what crossed the wire. */
  body?: string;
}

/** One page of `task_git_log`. */
/** One selectable ref in the Graph section's scope picker. */
export interface GitRef {
  /** Short name as the user knows it: `main`, `origin/main`, `v1.2.0`. */
  name: string;
  /** Abbreviated sha it points at. */
  sha: string;
  kind: "branch" | "remote" | "tag";
}

export interface GitLogPage {
  commits: GitCommit[];
  has_more: boolean;
  /** "" on a detached HEAD or an unborn branch. */
  branch: string;
  /** "" when the branch has no upstream; the unpushed markers stay hidden
   *  then rather than claiming every commit is outgoing. */
  upstream: string;
}

/** One commit referenced by a `BlameFile`, deduped across the lines it owns. */
export interface BlameCommit {
  sha: string;
  /** Mailmap-resolved author name. */
  author: string;
  author_email: string;
  /** Unix seconds. Formatted on this side so the relative age stays live
   *  without re-blaming the file. */
  author_time: number;
  /** Subject line only. */
  summary: string;
  /** Git's all-zero sha: the line exists in the working tree but in no
   *  commit yet. */
  uncommitted: boolean;
}

/** Whole-file blame, deduped: a commit table plus one index per line.
 *  Deliberately not one record per line, see `BlameFile` in lib.rs for the
 *  payload sizes that forced the shape. */
export interface BlameFile {
  commits: BlameCommit[];
  /** `lines[n]` indexes `commits` for 1-based line `n + 1`. `0xffffffff`
   *  means git attributed nothing to that line. */
  lines: number[];
  /** HEAD at blame time, for cache keying. "" outside a repo. */
  head: string;
  /** File was over the line cap, so `commits`/`lines` are empty. Distinct
   *  from "no blame data" so the UI can stay silent rather than look broken. */
  skipped: boolean;
}

/** Result of a Git-tab branch switch. `stashed` = local work was parked and
 *  re-applied; `conflicted` = the re-apply hit conflicts (markers left in the
 *  tree, stash retained). */
export interface CheckoutResult {
  branch: string;
  stashed: boolean;
  conflicted: boolean;
}

/** How a Git-tab update brings the branch up to date. `pull` takes the
 *  branch's own upstream; `merge` / `rebase` take the task's base branch. */
export type UpdateMode = "pull" | "merge" | "rebase";

/** Result of a Git-tab update. `target` is what we updated FROM (the upstream
 *  for `pull`, the base branch otherwise). `stashed` = local work was
 *  auto-stashed; git re-applies it when the op concludes, so on `conflicted`
 *  it is still pending until the user finishes the merge or rebase. */
export interface UpdateResult {
  branch: string;
  target: string;
  stashed: boolean;
  /** The merge / rebase itself stopped on conflicts and is left in progress. */
  conflicted: boolean;
  /** The update landed, but re-applying the auto-stashed local changes hit
   *  conflicts. The stash is RETAINED - never report this as "restored". */
  stash_conflicted: boolean;
  up_to_date: boolean;
}

/** What the update menu can offer. `upstream` is empty until the branch has
 *  been pushed (task branches are cut with --no-track). `base` is empty when
 *  unresolvable, and equals `branch` for repo-root / adopted tasks whose
 *  original base ref isn't known - both mean "no merge or rebase to offer". */
export interface UpdateInfo {
  branch: string;
  upstream: string;
  base: string;
}

/** Per-repo outcome of `task_git_update_all` — one per host/member repo. */
export interface UpdateAllItem {
  name: string;
  /** Set when the update ran to a verdict (possibly a conflicted one). */
  result: UpdateResult | null;
  /** Set when the update could not start (no upstream, detached HEAD, …). */
  error: string | null;
}

// ───────────────────────────── forge (PRs / MRs) ─────────────────────────────

/** The forges termic talks to. "azure" is Azure DevOps Services (cloud only
 *  - the `az` devops extension has no self-hosted discovery like `gh`/`glab`
 *  host lists). */
export type ForgeProvider = "github" | "gitlab" | "azure";

/** Install + auth status for one forge CLI (gh / glab / az). Mirrors
 *  `ForgeCliStatus` in src-tauri/src/forge.rs. */
export interface ForgeCliStatus {
  id: "gh" | "glab" | "az";
  provider: ForgeProvider;
  found: boolean;
  path: string;
  version: string;
  authed: boolean;
  account: string;
  /** Instances this CLI is signed in to. Teaches termic that an
   *  unrelated hostname is a forge remote (self-hosted GitLab, GHE). */
  hosts: string[];
}

/** One task's answer from `task_pr_status_batch`: its id beside the lookup. */
export type TaskPrLookup = PrLookup & { id: string };

/** GitHub rate ledger for one host. Mirrors `RateStatus` in forge_rate.rs. */
export interface ForgeRateWindow {
  limit: number;
  remaining: number;
  used: number;
  /** Epoch seconds. */
  reset_at: number;
}
export interface ForgeFeatureSpend {
  /** "pr_status" | "lists" | "comments" */
  feature: string;
  cost: number;
  /** The part of `cost` that is a guess (legacy CLI calls report none). */
  estimated: number;
}
export interface ForgeBucketStatus {
  bucket: "graphql" | "core";
  /** GitHub's window as last reported (account-wide, includes agents and
   *  the user's terminal). null when unknown or already reset. */
  window: ForgeRateWindow | null;
  /** Termic's own spend in the last hour. */
  spent: number;
  estimated: number;
  /** Termic's own hourly cap for background work. */
  cap: number;
  by_feature: ForgeFeatureSpend[];
}
export interface ForgeRatePause {
  /** Epoch seconds. */
  until: number;
  kind: "limited" | "floor" | "budget";
}
export interface ForgeRateStatus {
  host: string;
  buckets: ForgeBucketStatus[];
  /** Background polling on this host is paused. */
  paused: ForgeRatePause | null;
}

/** Normalized PR/MR snapshot. Mirrors `PrStatus` in forge.rs. */
export interface PrStatus {
  provider: ForgeProvider;
  number: number;
  url: string;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  checks: "none" | "pending" | "passing" | "failing";
  review: "none" | "commented" | "approved" | "changes_requested" | "review_required";
  base: string;
  head: string;
}

/** One normalized PR/MR comment (discussion / review / inline). Mirrors
 *  `PrComment` in forge.rs. */
export interface PrComment {
  id: string;
  author: string;
  body: string;
  /** RFC3339 UTC - lexicographically comparable. */
  created_at: string;
  kind: "comment" | "review" | "inline";
  path?: string | null;
  /** Whether the author has verified standing on the repo (GitHub: an
   *  authorAssociation of OWNER/MEMBER/COLLABORATOR; GitLab: current
   *  project membership; Azure DevOps: the PR's creator or a reviewer).
   *  False for anyone else - seeing a PR/MR and commenting on it don't
   *  require repo access. */
  trusted: boolean;
}

/** One open issue/work item, normalized across providers. Mirrors
 *  `ForgeIssue` in src-tauri/src/forge.rs. `body` rides along in the list
 *  so picking one in the New Task dialog needs no second round-trip. */
export interface ForgeIssue {
  provider: ForgeProvider;
  number: number;
  title: string;
  url: string;
  body: string;
  author: string;
  /** Comment count only. The agent is told to fetch the thread itself. */
  comments: number;
  labels: string[];
  updated_at: string;
}

/** One issue-list round-trip. Same status vocabulary as `PrLookup`, so the
 *  picker reuses the PR card's explain-yourself copy. Mirrors `IssueLookup`
 *  in src-tauri/src/lib.rs. */
/** Which open issues `project_forge_issues` lists. `assigned` is supported
 *  on GitHub, GitLab, and Azure DevOps; `mentions` is GitHub only (other
 *  forges answer it empty). */
export type IssueScope = "all" | "assigned" | "mentions";

export interface IssueLookup {
  provider: ForgeProvider | null;
  remote_url: string;
  status: "ok" | "no-remote" | "unsupported-remote" | "cli-missing" | "cli-unauthed" | "rate-limited" | "error";
  message: string;
  issues: ForgeIssue[];
  /** "rate-limited" only: epoch seconds termic asks this host again. */
  retry_at?: number | null;
}

/** One pull request offered by the New Task picker. Mirrors `ForgePr` in
 *  src-tauri/src/forge.rs.
 *
 *  The picker lists only YOUR open PRs, and anything else is reached by
 *  number: "every open PR" is unusable on a real repo (1,300 of them at the
 *  maintainer's day job), so a long list would be slower to fetch, slower to
 *  read and rarely what was wanted. */
export interface ForgePr {
  provider: "github" | "gitlab" | "azure";
  number: number;
  title: string;
  url: string;
  body: string;
  author: string;
  /** The PR's source branch, which names the worktree. */
  head_ref: string;
  /** Head lives in a fork, so the local branch is prefixed to avoid claiming
   *  a name that is not ours. */
  cross_repository: boolean;
  draft: boolean;
  updated_at: string;
}

/** Which PRs `project_forge_prs` lists (forge.rs `PrScope`): the user's own,
 *  the ones waiting on their review, or the repo's open PRs, newest first. */
export type PrScope = "mine" | "review" | "open";

/** One PR-picker round-trip. `not-found` is the by-number path's "no such
 *  PR", which is an answer rather than a failure. Mirrors `PrPickList` in
 *  src-tauri/src/lib.rs. */
export interface PrPickList {
  provider: "github" | "gitlab" | "azure" | null;
  remote_url: string;
  status: "ok" | "not-found" | "no-remote" | "unsupported-remote" | "cli-missing" | "cli-unauthed" | "rate-limited" | "error";
  message: string;
  prs: ForgePr[];
  /** "rate-limited" only: epoch seconds termic asks this host again. */
  retry_at?: number | null;
}

/** One PR poll round-trip: provider resolution + snapshot, or the exact
 *  reason there isn't one (drives the PR card's hint copy). Mirrors
 *  `PrLookup` in src-tauri/src/lib.rs. */
export interface PrLookup {
  provider: ForgeProvider | null;
  remote_url: string;
  status: "ok" | "no-remote" | "unsupported-remote" | "cli-missing" | "cli-unauthed" | "rate-limited" | "error";
  message: string;
  pr: PrStatus | null;
  /** "rate-limited" only: epoch seconds termic asks this host again. */
  retry_at?: number | null;
}

/** A multi-repo task member's PR poll: the `PrLookup` payload plus which
 *  member it belongs to. Only NON-host members are returned - the host's
 *  worktree is the task's own `path`, covered by `task_pr_status`. Mirrors
 *  `MemberPrLookup` in src-tauri/src/lib.rs. */
export interface MemberPrLookup extends PrLookup {
  dir_name: string;
  branch: string;
}

export interface FileEntry {
  name: string;
  is_dir: boolean;
}

// ───────────────────────── split-pane tree (frontend only) ──────────────────────────
// Re-exported from splitTree.ts so consumers only need one import.
export type { SplitDir, SplitNode, PaneLeaf, SplitTree } from "@/lib/splitTree";

// ───────────────────────────── tab model (frontend only) ─────────────────────────────

export type TabType = "terminal" | "diff" | "edit" | "dir" | "scratch" | "external" | "shown";

export interface BaseTab {
  id: string;
  type: TabType;
  preview?: boolean;
  /** Default static label (cli name / file basename / "shell N").
   *  When `customTitle` is true this is what the user typed; otherwise
   *  it's the auto-derived fallback shown when the agent hasn't set a
   *  live title yet. */
  title: string;
  /** True iff the user manually renamed this tab (double-click flow).
   *  Locks `title` against overrides from PTY-driven `OSC 0/2` title
   *  changes — otherwise the agent's next "Action Required (...)" would
   *  steamroll the user's intent within a few seconds. */
  customTitle?: boolean;
  /** Last `OSC 0/2` title the running program emitted. Rendered in
   *  place of `title` for unrenamed tabs so users see what the agent
   *  is doing ("Action Required", "Ready", "thinking...") without
   *  parsing stdout. */
  liveTitle?: string;
  /** True when the program explicitly requested attention via
   *  `OSC 1337;RequestAttention=yes|fireworks`. Cleared when the tab
   *  becomes active. Renders as a small dot independent of unread. */
  needsAttention?: boolean;
  /** The user marked this tab unread from its sidebar menu. Draws an orange
   *  dot on the tab row and the task row until the tab is next shown.
   *  Not `unread`: that is agent news and drives the OS notification. */
  markedUnread?: boolean;
  /** Triggered when the tab requires user attention (BEL, idle, exit,
   *  agent-emitted "done" or explicit "attention" — agent is blocked
   *  waiting for the user to approve/answer). */
  unread?: {
    reason: "bell" | "idle" | "exit" | "done" | "attention";
    /** Verbatim text from the agent when it asked for attention itself (an
     *  OSC 9 / OSC 777 body, e.g. "Claude needs your permission"). Used as the
     *  OS notification body in place of the generic "agent needs your input".
     *  Carrying it here keeps ONE notification path: the alternative was
     *  forwarding the body directly from the terminal AND marking unread,
     *  which fires two banners for one event. */
    message?: string;
    /** True when this is a RE-ASSERTION of something the user was already
     *  told about in the same turn, rather than news.
     *
     *  It exists because a long turn legitimately produces several dones. A
     *  premature done is taken back when the agent goes back to work (the
     *  `working` branch of `setWorkState` clears a `done` unread on purpose,
     *  since leaving "this finished" on a visibly working tab would be a lie),
     *  and the turn's real ending then sets it again. Both marks are correct
     *  for the SIDEBAR DOT and only the first is news for the OS banner, which
     *  is the distinction this flag carries. Without it every stage boundary in
     *  a long turn cost one notification (GH #276).
     *
     *  Set by the producer, not the notifier, because only the producer knows
     *  where the turn began: `TerminalPane` resets its latch on a real submit.
     *  Missing = news, so nothing that predates this flag goes quiet. */
    repeat?: boolean;
    /** Termic's own guess (a quiet screen, a clock), not the agent's report:
     *  marked here, never pushed to a phone. */
    guess?: boolean;
    /** When the agent became blocked on the user, epoch ms. "attention" only,
     *  and kept when the same wait is marked again. */
    since?: number;
  } | null;
  /** Only meaningful for `edit` tabs, and for a `diff` tab whose right side
   *  (the file on disk) was edited: true when the buffer has
   *  unsaved changes. Drives the dirty-dot on the tab and the
   *  close-without-saving confirm. termic never auto-saves — this is
   *  cleared only by an explicit ⌘S. */
  dirty?: boolean;
  /** When set, this tab lives inside a split pane (leaf node id). Absent =
   *  main pane tab (shown in the task tab bar). Split-pane tabs are
   *  ephemeral — they are not persisted across launches. */
  paneId?: string;
  /** Pinned tabs sort before every unpinned tab in their strip, and
   *  "Close others" / "Close to the right" skip them. `pinTab` / `unpinTab`
   *  own both the flag and the move that keeps that order true. */
  pinned?: boolean;
}

export interface TerminalTab extends BaseTab {
  type: "terminal";
  /** The account this tab's PROCESS was spawned with (GH #278), straight from
   *  `pty_spawn`. `null`/absent is the agent's ordinary login.
   *
   *  Runtime state, like `ptyId` and `liveTitle`, and it exists because the
   *  configured account and the running one are legitimately different: a
   *  switch applies on the next spawn. Usage readings are filed under THIS,
   *  never under the setting, or the old account's spending lands under the
   *  new account's name. */
  liveAccount?: string | null;
  /** Agent id (claude / gemini / codex / agy) the tab runs, OR the
   *  sentinel `"shell"` for a plain login-shell tab, OR `"custom"` for a
   *  task launched with a user-supplied command (see `command`). */
  cli: string;
  /** A `cli: "shell"` tab's Secrets role, set by the user when starting or
   *  restarting that shell (docs/sandbox.md "Shells"). Session-only: never
   *  persisted, never seeded from a project or agent default. */
  secretsRole?: string;
  /** Explicit launch arguments for this tab only, after registry defaults. */
  agentArgs?: string[];
  /** Key/value properties an agent set on this tab via `termic prop`
   *  (GH #358), in the order they were set. Durable for durable tabs. */
  props?: TabProp[];
  /** Launch command for `cli === "custom"` tabs — run through a login
   *  shell (`zsh -lc`). Seeded from the task's `custom_command`
   *  when the default tab is created. Unset for agent / shell tabs. */
  command?: string;
  /** Set on Run pop-out tabs (GH #54): the tab hosts the project/member run
   *  (or setup) script with pill controls (play / restart / stop). `member`
   *  is the composition dir name ("" = host project); `previewUrl` resolved
   *  at launch. kind "setup" tabs are one-shot and never persisted; "run"
   *  (default) tabs persist with their pane position. */
  runTab?: {
    member: string;
    kind?: "run" | "setup";
    previewUrl?: string | null;
    /** Restored-from-persistence marker: the tab comes back in its pane but
     *  does NOT auto-run the script — the user hits play. */
    idle?: boolean;
    /** Set when the script last exited non-zero (a manual Stop, code null,
     *  is NOT a failure). Cleared on restart. Drives the tab pill's red
     *  failed indicator. */
    failed?: boolean;
    /** Setup tabs: the last run was in the task's cage ("caged"), or was
     *  not let run at all ("refused"). Drives the failure banner. */
    cage?: "caged" | "refused";
  };
  ptyId?: string;
  /** Wall-clock timestamps used for the idle heuristic. */
  lastInputAt?: number | null;
  /** Coalesced UI snapshot; query-only traffic does not rewrite it. Raw
   * liveness for readiness/queue checks is in lib/ptyOutputActivity. */
  lastOutputAt?: number | null;
  /** When the CURRENT PTY first produced output, i.e. when the agent
   *  started painting. Null until it does, and distinct from
   *  `lastOutputAt`, which is stamped at spawn as well. See
   *  `lib/agentReady` for why prompt injection needs the difference. */
  firstOutputAt?: number | null;
  /** When the agent's own hook reported the session ready for typed input
   *  (`Signal::Ready`, claude's `SessionStart`). Null when hooks are not
   *  installed for this agent, so it is EVIDENCE and never a requirement:
   *  absence means "unknown", not "not ready", and callers must have a path
   *  that works without it.
   *
   *  It is the only readiness signal that is not a guess. A blocking startup
   *  dialog paints and then goes quiet, which is what a waiting input box
   *  looks like from the terminal, so `lib/agentReady`'s heuristic cannot
   *  tell them apart and typed a first message into claude's trust picker,
   *  submitting its highlighted default (`No, exit`) and killing the agent. */
  agentReadyAt?: number | null;
  /** True for the auto-created default tab when entering a task.
   *  Drives the resume-on-spawn decision: default tab resumes the agent's
   *  prior conversation (if any), user-added tabs always start fresh
   *  (otherwise multi-tab parallelism collapses into "every new tab tries
   *  to resume the same session"). */
  is_default?: boolean;
  /** termic-owned session uuid for THIS tab (id-capable agents only:
   *  claude / gemini). Restored from the task's `persisted_tabs` on
   *  launch and minted on first spawn otherwise. Distinct per tab so two
   *  agents in one task resume independently — the primary tab is no
   *  longer the only resumable one. Cleared (undefined) when a resume
   *  attempt rapid-exits (the stored session no longer resolves; the agent's
   *  own picker is the way back to it). */
  sessionId?: string;
  /** iTerm2-style work-progress state. Authoritative signals: OSC 9;4
   *  (Claude progress), OSC 133;C/D (FinalTerm semantic prompts), OSC 0
   *  title classifier (gemini/codex). `working` → spinner; `done` →
   *  blue bullet; cleared on next user keystroke (NOT on tab view). */
  workState?: "idle" | "working" | "done";
  /** When this tab last went into "working": the start of the turn, so a
   *  phone that connects mid-turn shows how long it has really run rather
   *  than counting from when it joined (remote_server.rs). Runtime-only. */
  workStartedAt?: number;
  /** Work the agent DELEGATED and had not finished as of its last done hook:
   *  a subagent it is waiting on, a shell it left running. Reported by the
   *  hook (`lib/agentHooks.ts` `HOOK_OSC_DELEGATED_PREFIX`), decided by
   *  `lib/delegatedWork.ts`, cleared by the first done that reports none.
   *
   *  Deliberately NOT a fourth `workState`. It qualifies the three that exist
   *  rather than replacing them, and reads differently against each:
   *  `working` + delegated is the agent waiting on its own subagent (the
   *  spinner is honest, but it is not thinking); `idle`/`done` + delegated is
   *  a finished turn that left a shell running. A fourth enum member would
   *  have to be understood by `taskWorkState`, `waitingAgents`,
   *  `cliAgentState` (whose `work_state` is a published CLI contract), the
   *  sidebar, the tab bar and the dashboard, none of which have an opinion
   *  about it. Runtime-only, like `workState` itself. */
  delegatedWork?: DelegatedWork | null;
  /** When `delegatedWork` was first reported for the CURRENT hold, so the
   *  detached-work grace can be measured without a timer per tab. Cleared with
   *  it. */
  delegatedSince?: number;
  /** The agent's OWN loop has stopped with delegated work outstanding (the
   *  delegated / partially-done states), so it can take input: another
   *  agent's message (`termic send`, MCP task_send) is delivered at once
   *  instead of queueing until all of that work finishes. The user's message
   *  queue ignores it. Set by the hook that reports the held work, cleared by
   *  ANY sign the agent is working again (one being a subagent's report
   *  making it resume). Not the same as `delegatedWork`, which stays on the
   *  tab while the model works. Session-only. */
  delegatedIdle?: boolean;
  /** The user has text typed into the agent's input that they have not
   *  submitted. Nothing may be typed into the prompt meanwhile, or it lands
   *  in the middle of their draft and Enter submits both: the message queue
   *  holds its next send, and another agent's message (`termic send`, MCP
   *  task_send) queues instead of being typed. Tracked from the user's own
   *  keystrokes in TerminalPane (Enter, Ctrl-C / Ctrl-U or backspacing to
   *  nothing ends it); written only when it flips. Session-only. */
  composing?: boolean;
  /** Set while a library prompt (target "new-agent") is waiting for this
   *  freshly spawned agent to come up before its prompt is injected. Drives
   *  the "starting agent" loader overlay in TerminalPane; cleared once the
   *  prompt is sent (or the spawn times out). The string is the prompt title,
   *  shown in the overlay. */
  promptPendingTitle?: string | null;
  /** True when this tab was created to receive an injected prompt with no
   *  human at the keyboard (run-prompt "new agent" today; agent races later).
   *  Spawns compose the CLI's unattended args (lib/agents UNATTENDED_SPAWN_ARGS)
   *  so a startup update menu can't swallow the injected prompt. Attended
   *  tabs keep the CLI's normal startup behavior. */
  unattended?: boolean;
  /** Opened by an agent (persisted as `by_agent`): unlike `unattended`,
   *  which lasts one spawn, every launch of it is unattended. */
  byAgent?: boolean;
  /** Optional 0..100 progress percentage from ConEmu OSC 9;4;1|2|4;<pct>.
   *  Null/undefined means "indeterminate" — render the spinner without
   *  a bar. Drives the slim progress strip on the tab pill. */
  workProgress?: number | null;
  /** ConEmu OSC 9;4 state kind. 1=normal 2=error 3=indeterminate 4=warning.
   *  Used to tint the progress bar (red for error, yellow for warning). */
  workProgressKind?: 1 | 2 | 3 | 4 | null;
  /** Wall-clock when the user last manually cleared workState via
   *  focus (clicking the tab / task). Setting workState to
   *  "working" inside the grace window after this timestamp is
   *  silenced so a stuck spinner the user just dismissed doesn't
   *  instantly re-arm. */
  workClearedAt?: number;
  /** Wall-clock when `workState` last became "done". A busy signal arriving
   *  within STICKY_DONE_MS of it is the agent's post-response glyph flicker
   *  and is ignored; a later one means the done was premature and the tab
   *  goes back to "working". Runtime-only, like `workState` itself (never
   *  written to `persisted_tabs`). */
  workDoneAt?: number;
  /** Per-agent message queue (the "ralph loop"). The head item is sent
   *  next; on every work-done the next message is auto-submitted. Only
   *  meaningful for work-done-capable agent tabs. Edited via the message
   *  queue dialog; drained in TerminalPane. */
  queue?: QueueItem[];
  /** Whether the queue is actively draining. Reset on PTY (re)spawn so a
   *  manual Restart doesn't keep firing into a fresh process. */
  queueActive?: boolean;
  /** Bumped each time a message is added. The draining kick in TerminalPane
   *  watches this so adding a message to an idle agent sends immediately even
   *  when `queueActive` is already true (no false→true edge to rely on). */
  queueKick?: number;
  /** Bumped by the "Send now" button to drain the head message immediately,
   *  bypassing the work-done wait (and the queueKick effect's mid-turn guard).
   *  Watched by a dedicated TerminalPane effect that sends regardless of
   *  `workState` AND bypasses the queue send-interval throttle. */
  queueForceKick?: number;
  /** Bumped by "Send all now" to empty the queue in one go, each message
   *  awaited before the next is written. A plain loop over `queueForceKick`
   *  would interleave: every send is text, then the submit CR 450ms later
   *  (agentSend's SUBMIT_DELAY_MS), so a second message written inside that
   *  window lands in the first one's input box and the CR submits the pair. */
  queueFlushKick?: number;
  /** Bumped to respawn an EXITED agent tab programmatically (the CLI's
   *  `send --resume`), exactly like clicking the exited banner's Restart.
   *  Watched by a TerminalPane effect; no-op while the PTY is live. */
  respawnKick?: number;
  /** Set on the tab "Enable Touch ID for sudo" opens (SudoTouchIdBanner):
   *  the line typed at the shell's first prompt, then "" once it is sent so
   *  a respawn never types it twice. Present at all means this tab never
   *  shows the offer, since it is where the user is answering it. Runtime
   *  only, never persisted. */
  sudoTouchIdInstall?: string;
  /** Text typed at the shell's first prompt (e.g. a command run from the
   *  new-tab palette), then "" once sent so a respawn never retypes it.
   *  Ending with `\r` runs it. Runtime only, never persisted. */
  initialInput?: string;
}

/** One entry in a terminal tab's message queue. `repeat` is the total
 *  number of times to send `text` (each send waits for its own work-done);
 *  `remaining` counts down as it drains. A classic ralph loop is a single
 *  item with a high repeat. */
export interface QueueItem {
  id: string;
  text: string;
  repeat: number;
  remaining: number;
  /** "Send after" date, epoch ms (GH #300). Present = a scheduled item:
   *  one-shot, persisted with the tab, sent once due whether or not the
   *  queue is active. Absent = an ordinary runtime-only item. */
  notBefore?: number;
  /** When a scheduled item was created, epoch ms. */
  created?: number;
  /** CLI delivery-confirmation id (`termic send` to a busy agent): the
   *  drain reports delivered/failed to `cli_prompt_report` on the FIRST
   *  send, then clears this so repeats never re-report. */
  promptId?: string;
}

export interface DiffTab extends BaseTab {
  type: "diff";
  path: string;
  /** Which pane the diff was opened from (GH #122):
   *  "staged" diffs HEAD→index, "unstaged" diffs index→worktree.
   *  `commit:<sha>` diffs that commit against its parent — the Graph section
   *  (GH #199), where BOTH sides come out of the object store.
   *  `base:<sha>` diffs that commit against the WORKING TREE — the Compare
   *  tab (GH #208). Its right side is the live file, so unlike `commit:` it
   *  keeps the review affordances (viewed marks, inline comments).
   *  Absent → HEAD→worktree (the full uncommitted delta). */
  scope?: "unstaged" | "staged" | `commit:${string}` | `base:${string}`;
  /** Bumped to force an open diff to re-read from disk (GH #266). The pane
   *  deliberately does NOT live-update: the content shifting mid-review is
   *  worse than it being stale, so a change surfaces as a banner and the
   *  re-read happens when the reader asks. Clicking the file again in the
   *  Git panel is the other way to ask, which is why this lives on the tab
   *  rather than inside the pane. Transient. */
  reloadNonce?: number;
}

/** The complete delta a task produced vs its base (`task_diff`). `diff` folds
 *  tracked changes plus new untracked files into one unified-diff string. */
export interface TaskDiffSummary {
  commits: string;
  diff: string;
  files_changed: number;
  insertions: number;
  deletions: number;
  untracked: number;
}

/** `desktop_integration_*`: the Linux AppImage's launcher entry.
 *
 *  `available` is false on macOS and Windows (the bundle and the installer
 *  register the scheme there) and on any Linux build that is not an AppImage,
 *  so the UI hides the row rather than offering something that would fail.
 *  `integrated` is read from the filesystem on every call, never remembered:
 *  the user can delete the entry and another tool can write one. */
export interface DesktopIntegration {
  available: boolean;
  integrated: boolean;
  appimage_path: string;
  desktop_path: string;
}

/** `task_diff_stat`: the numbers from a task's diff, without the diff. Cheap
 *  enough to poll for every card on the board (two git processes per repo).
 *  `insertions` folds in an ESTIMATE for untracked files: newlines counted by
 *  reading them, with binaries and anything over 2MB skipped. `files_changed`
 *  and `untracked` are exact. */
export interface TaskDiffStat {
  files_changed: number;
  insertions: number;
  deletions: number;
  untracked: number;
}

export interface EditTab extends BaseTab {
  type: "edit";
  path: string;
  /** Optional 1-based line + column to scroll to and select on (re)mount.
   *  Set when opening a tab via Find-in-Files; the EditorPane consumes it
   *  and clears it via `consumeReveal` so subsequent re-renders don't
   *  re-jump the cursor every time. */
  revealAt?: { line: number; col?: number };
  /** Heading fragment (`file.md#heading` link target) to scroll the markdown
   *  preview to once it renders. Set when a preview link with a fragment
   *  opens another file; MarkdownPane consumes and clears it (like
   *  `revealAt`) so re-renders don't re-jump the scroll. */
  revealHeading?: string;
  /** View mode for files with a rendered form: markdown (.md/.markdown/.mdx),
   *  SVG and HTML. "source" is the raw CodeMirror editor, "preview" the
   *  rendered form, "split" both side-by-side. Undefined → that kind's
   *  default-view pref. Ignored for every other file. */
  mdView?: "source" | "preview" | "split";
  /** Manual "Set syntax" pick (a CodeMirror registry NAME, e.g. "JSON" — see
   *  lib/languages) — beats the extension, so a `.txt` full of JSON can be
   *  highlighted as JSON. Session-only, like `mdView`: it does not survive a
   *  relaunch, and it is cleared when a preview tab slot recycles to a
   *  different file. */
  syntax?: string;
  /** Whether it gets the Markdown source / split / preview shell, when a
   *  "Set syntax" pick says otherwise than the path does (GH #517). Absent:
   *  the path decides. */
  mdDoc?: boolean;
  /** The syntax worked out AUTOMATICALLY, written by the editor pane: the
   *  language the path resolves to, or, when the path matches nothing (an
   *  extension-less file, a `.txt` that is really YAML), a guess from the
   *  content. Lower precedence than `syntax`; see `effectiveLanguageId` for
   *  why the pane owns this rather than the main chunk re-deriving it. */
  syntaxAuto?: string;
  /** Per-tab override: true unblocks remote (http/https) images in this
   *  document's markdown or HTML preview for the current session, without
   *  touching the global `loadRemoteImages` pref. Undefined falls back to
   *  the pref (see docs/sandbox.md, "Known gap: the webview is outside
   *  the cage", and MarkdownPreview.tsx). Session-only, like mdView. */
  remoteImagesUnblocked?: boolean;
  /** The file resolves outside the task through a link `task_file_write`
   *  refuses (`task_file_writable`), so the buffer is read-only. Set by the
   *  editor pane on load when it changes; drives the breadcrumb badge and the
   *  preview's edit affordances. Session-only. */
  readOnly?: boolean;
}

/** GitHub-style folder view (issue #151): the file/folder listing a
 *  directory link in a markdown preview opens, plus that folder's README
 *  rendered underneath. Has no buffer and is never dirty, so it needs
 *  none of EditTab's save/reveal machinery. */
export interface DirTab extends BaseTab {
  type: "dir";
  /** Task-root-relative directory path. "" is the task root itself. */
  path: string;
  /** Folders visited in THIS tab, oldest first, driving ⌘[ / ⌘]. Browser
   *  semantics: navigating after going back truncates everything ahead.
   *  Reset when the preview slot recycles to a different target, so a
   *  previous occupant's trail is never walkable from the new one. */
  dirHistory?: string[];
  /** Cursor into `dirHistory`. At either end the shortcut declines the key
   *  and lets it fall through to previous/next task, so ⌘[ only diverts
   *  from task switching when it actually has somewhere to go. */
  dirHistoryIndex?: number;
  /** Per-document remote-image unblock for the rendered README, exactly
   *  as on EditTab (issue #69). Session-only; cleared when the preview
   *  tab slot recycles to another target. */
  remoteImagesUnblocked?: boolean;
}

/** A Sublime-style untitled buffer (GH #244): an unsaved scratchpad that
 *  happens to survive a relaunch. Scoped to ONE TASK, stored outside the
 *  worktree under `<data_dir>/scratch/<taskId>/`.
 *
 *  A distinct type rather than an `EditTab` with an empty `path`, because
 *  `EditTab.path` is load-bearing in places a pad must opt out of: inline
 *  blame, review comments, the changed-on-disk banner, "locate in file tree",
 *  the breadcrumb. A separate type makes every one of those a compiler error
 *  to answer rather than a runtime surprise.
 *
 *  A pad is DIRTY for its whole life. Nothing has been saved anywhere the user
 *  chose; the debounced write to the scratch store is crash safety, not saving,
 *  and must not clear the dot. ⌘S does not write to the store either: it
 *  PROMOTES the buffer to a real file in the task (see `scratchPromote`), after
 *  which this is an ordinary `edit` tab and the pad record is gone. */
export interface ScratchTab extends BaseTab {
  type: "scratch";
  /** Record id under `<data_dir>/scratch/<taskId>/`. */
  scratchId: string;
  /** Manual "Set syntax" pick. PERSISTED (in the scratch index), unlike
   *  EditTab's session-only one: a pad has no extension to re-derive from.
   *  Being persisted, it is the ONE field that can still hold a pre-registry
   *  id from an older build — `normalizeLanguageId` translates those. */
  syntax?: string;
  /** Syntax guessed from the CONTENT, exactly as on EditTab. Session-only:
   *  it is re-sniffed from the buffer on every load. */
  syntaxAuto?: string;
  /** Source / preview / split, exactly as on EditTab, and offered on the same
   *  terms: a pad whose syntax resolves to markdown gets the same shell a
   *  `.md` file does. Session-only (the SYNTAX is what persists, and the view
   *  follows from it plus the global default). */
  mdView?: "source" | "preview" | "split";
  /** Per-document remote-image unblock for the rendered preview, as on
   *  EditTab (issue #69). Session-only. */
  remoteImagesUnblocked?: boolean;
  /** Someone else (an agent, over the CLI or MCP) created or wrote this pad
   *  while it was not on screen in a focused window, and the user has not
   *  looked since. Draws a ring on the tab in place of the dirty dot; cleared
   *  by showing the tab. Deliberately NOT `unread`: that field is agent news,
   *  read by the OS notifier and the sidebar's work badges, and a pad edit is
   *  neither. Session-only. */
  unseen?: boolean;
  /** Scope of this scratchpad: "task" (default), "project", "profile", or "global". */
  scope?: "task" | "project" | "profile" | "global";
  /** Project id when scope is "project". */
  projectId?: string;
  /** Custom/derived target id (e.g. "global", "project_<id>", or taskId). */
  targetId?: string;
  /** Relative path within the scratchpad root when this tab represents a file in the multi-file scratchpad tree. */
  path?: string;
}

/** A file OUTSIDE the task, opened READ-ONLY from a cmd+clicked absolute
 *  path in terminal output (GH #240).
 *
 *  A distinct type for the same reason `ScratchTab` is one: `EditTab.path` is
 *  task-relative and load-bearing in places this must opt out of. Every one
 *  of them is task-scoped and would be meaningless or wrong here: saving
 *  (`task_file_write` refuses absolute paths by design), inline blame, review
 *  comments, the changed-on-disk watcher, "locate in file tree", and the
 *  breadcrumb's clickable trail. A separate type makes each one a compiler
 *  error to answer rather than a runtime surprise, which is exactly the trap
 *  a boolean flag on `EditTab` would have set.
 *
 *  READ-ONLY is not a UI nicety, it is the containment story. The backing
 *  read (`file_read_external`) is the only uncontained one in the app; there
 *  is no uncontained write to pair with it, so this tab has no save path at
 *  all. */
export interface ExternalTab extends BaseTab {
  type: "external";
  /** ABSOLUTE path on disk, outside every root of the owning task. */
  path: string;
  /** 1-based line + column to scroll to on mount, from a clicked
   *  `path:line:col`. Consumed via `consumeReveal` exactly like EditTab's. */
  revealAt?: { line: number; col?: number };
  /** Manual "Set syntax" pick, session-only, as on EditTab. */
  syntax?: string;
  /** As on EditTab. */
  mdDoc?: boolean;
  /** Syntax resolved from the path (content sniff second), as on EditTab. */
  syntaxAuto?: string;
  /** Markdown source / split / preview, as on EditTab. Session-only. */
  mdView?: "source" | "preview" | "split";
  /** Per-document remote-image override, as on EditTab. Session-only. */
  remoteImagesUnblocked?: boolean;
}

/** What the task's agents showed the user (lib/shownTabs.ts). One per task. */
export interface ShownTab extends BaseTab {
  type: "shown";
  /** Something new since it was last on screen, as on a ScratchTab. */
  unseen?: boolean;
}
export type Tab = TerminalTab | DiffTab | EditTab | DirTab | ScratchTab | ExternalTab | ShownTab;

/** Mirror of `repo_config::RepoConfig` (src-tauri/src/repo_config.rs).
 *  Parsed from the repo-root `.termic.yaml` — committed, team-shared
 *  behavior config (scripts, preview, sandbox allow-lists), also read
 *  by the standalone `termic` CLI. */
export interface RepoConfig {
  version: number;
  scripts: { setup: string; run: string; archive: string; preview_url: string; files_to_copy: string[]; run_scripts: RunCommand[] };
  sandbox: {
    enabled_by_default: boolean;
    allowed_hosts: string[];
    allowed_paths: string[];
  };
  /** Glob patterns hidden from the "All files" tree (committed, team-shared).
   *  Unioned with the user's personal `Settings.file_tree_exclude`. */
  exclude: string[];
  /** Extra named ports (GH #196), team-shared: env var NAMES only.
   *  Every new task gets a unique port per name, frozen at create. */
  extra_named_ports: string[];
}

/** One install target's state. `settings_path` / `script_dir` are shown in the
 *  UI BEFORE writing, so a user always knows what is about to change. */
export interface HookTargetStatus {
  installed: boolean;
  settings_path: string;
  script_dir: string;
  /** The user set `disableAllHooks`, so an install would never fire. Say so
   *  rather than reporting success. */
  disabled_all: boolean;
  /** Config unreadable or malformed. Install is refused rather than clobbering
   *  a file we could not parse. */
  error: string | null;
  schema_version: number | null;
  /** Installed, but from an older termic whose hook set differs. Kept up to
   *  date automatically by `agentHooksSync` (called from `App.tsx` at startup
   *  via `syncAgentHooks`); a value that stays true means the update was
   *  refused (unreadable config, or disableAllHooks). */
  stale: boolean;
  /** At least one entry of ours is present, i.e. the user opted in and has not
   *  removed it. Distinct from `installed`, which demands every event in
   *  TODAY's set: an install predating a newly added event is incomplete, not
   *  absent, and it is what the sync must act on. Gating the sync on
   *  `installed` meant adding an event could never reach an existing install. */
  ours_present: boolean;
}

/** Per-agent hook state. One toggle governs both targets (see
 *  docs/agent-hooks.md): a user who declines for an agent must not find
 *  hooks installed for that agent inside Docker. */
export interface AgentHookStatus {
  agent_id: string;
  /** False for agents this build cannot wire yet. The row says "not supported
   *  yet" instead of offering a button that fails. */
  supported: boolean;
  host: HookTargetStatus;
  docker: HookTargetStatus;
}

/** One event an install would register, with the exact script it runs. Shown
 *  in full BEFORE anything is written: these users read shell. */
export interface HookPlanEntry {
  event: string;
  /** attention | working | done */
  reports: string;
  script_path: string;
  script_body: string;
}

/** Everything installing hooks for one agent would change. */
export interface HookPlan {
  agent_id: string;
  supported: boolean;
  config_path: string;
  /** True when the config also holds the user's own settings, so termic is
   *  merging rather than owning the file. */
  config_is_shared: boolean;
  config_fragment: string;
  entries: HookPlanEntry[];
  notes: string[];
}

// ─────────────────────────── profiles (GH #280) ───────────────────────────

/** One profile as every window needs to see it. The DATA lives in the
 *  profile's own directory; this is only the registry entry. */
export interface ProfileView {
  /** Frozen at creation. Keys both the data dir and the worktrees base, and
   *  is the window label, so a rename never touches it. */
  slug: string;
  name: string;
  /** `#rrggbb`. Tints the sidebar strip, the largest surface it gets. */
  accent: string;
  order: number;
  /** True when this profile's window exists right now. */
  open: boolean;
  /** The profile whose data is the app data dir itself. At most one. */
  is_root: boolean;
}

export interface ProfilesView {
  profiles: ProfileView[];
  /** The calling window's slug. `null` in the dormant state (no profiles
   *  created), which is what the sidebar keys "show no strip" off. */
  current: string | null;
}

/** The counts that make deleting a profile a decision rather than a leap. */
export interface ProfileDeletePreview {
  slug: string;
  name: string;
  tasks: number;
  dirty: number;
  unpushed: number;
  mainCheckouts: number;
  worktreesHint: string;
  windowOpen: boolean;
}

// ─────────────────── agent accounts (GH #278) ───────────────────

export interface AccountView {
  /** The identity: the store path, and what every account IPC takes. */
  name: string;
  /** What to SHOW: the user's label, or the name when there is none. Optional
   *  only so test fixtures can omit it; the backend always sends it. */
  label?: string;
  /** True once the agent has actually written into this account's store.
   *  "Named but never signed in" is legitimate: it is what a second machine
   *  looks like, and what Docker looks like before its first login there. */
  signedIn: boolean;
  isDefault: boolean;
  /** What this account shares with the main login; empty for the main login
   *  itself and agents with nothing to share. Optional for test fixtures. */
  share?: AccountShare[];
  /** Who it is signed in as and on what plan (claude), when known. */
  email?: string | null;
  plan?: string | null;
}

export interface AccountShare {
  /** conversations | settings | instructions | skills | plugins | mcp | config */
  key: string;
  shared: boolean;
  /** Always shared (conversations): switching a task resumes its session. */
  locked: boolean;
}

export interface AgentAccountsView {
  agentId: string;
  accounts: AccountView[];
  /** False when this agent cannot hold a second login. The UI must not offer
   *  one then, rather than offer one that silently shares a credential. */
  supported: boolean;
  /** Why, when somebody has actually looked into it. Says what is true of the
   *  AGENT, not what termic did not get round to. */
  unsupportedReason: string | null;
  /** The variable that gets set, surfaced because for opencode and muse it is
   *  a GENERIC root other tools read. */
  envVar: string | null;
  envIsSharedRoot: boolean;
  /** Can this agent report how much of its plan is spent? The automatic
   *  switch is offered only where it can, because "nearly out" is a number
   *  somebody has to tell us. */
  reportsUsage: boolean;
  /** Is the automatic switch on for this agent? Always false when
   *  `reportsUsage` is false, whatever is stored. */
  autoSwitch: boolean;
  /** Which account NAMES the agent's pre-existing login. It relocates
   *  nothing, so a process running on the ordinary login IS running on this
   *  account, and the footer needs it to say so instead of falling back to
   *  whatever is merely configured. */
  adoptedAccount: string | null;
  /** The server that keeps these (lib/serverCredentials.ts); absent for this
   *  computer's own. */
  server?: string;
}

// ───────────────────────── config sync ─────────────────────────
// src-tauri/src/config_sync.rs. See docs/ipc.md "Config sync".

export interface SyncLocal {
  sync_id?: string;
  skipped?: string[];
  removed?: { id: string; name: string; machine: string; at: string }[];
  kept?: string[];
  aliases?: Record<string, string>;
}

/** One line of a first-connect preview or a sync report. */
export interface SyncChange {
  kind: "project" | "agent" | "settings" | "pref" | "theme" | "profile" | "scratchpad";
  /** A project, agent or profile name, a pref key, a theme file. */
  target: string;
  /** "upload" is a profile's only: a local profile sent to the repo. */
  action: "update" | "add" | "remove" | "wait" | "upload";
  field?: string;
  from?: unknown;
  to?: unknown;
  /** A YOLO or sandbox default: shown highlighted, before or as it applies. */
  safety: boolean;
  /** The profile's sync id; absent for machine-wide prefs and themes. */
  profile?: string;
}

export interface SyncPrefChange { key: string; value: string | null }

/** The registry's "sync" keys, read from localStorage. `scoped` is keyed by a
 *  profile's localStorage namespace ("" for the root profile). */
export interface SyncPrefsSnapshot {
  shared: Record<string, string>;
  scoped: Record<string, Record<string, string>>;
}

export interface SyncPrefsChanges {
  shared: SyncPrefChange[];
  scoped: Record<string, SyncPrefChange[]>;
}

export interface SyncRunResult {
  ok: boolean;
  skipped: boolean;
  pushed: boolean;
  /** Namespaces of the profiles whose projects or settings changed. */
  changed_profiles: string[];
  prefs: SyncPrefsChanges;
  themes_changed: boolean;
  scratchpad_changed?: boolean;
  changes: SyncChange[];
  conflicts: string[];
  error: string | null;
  /** A profile was created here from the repo. */
  profiles_changed: boolean;
}

export interface SyncFolder { sync_id: string; name: string; accent?: string | null }
export interface SyncConnectInfo { url: string; empty: boolean; folders: SyncFolder[] }
export interface SyncWaiting { id: string; name: string; remote_url: string | null; subdir: string; non_git: boolean }
export interface SyncRemoval { id: string; name: string; machine: string; at: string }
export interface SyncConflict { path: string; label: string; choice: "local" | "remote" | null }

export interface SyncStatus {
  connected: boolean;
  repo_url: string | null;
  machine: string;
  last_sync_at: string | null;
  last_error: string | null;
  /** This window's localStorage namespace. */
  ns: string;
  sync_id: string | null;
  folder_name: string | null;
  /** Every bound profile on this machine, for the prefs snapshot. */
  bound: { ns: string; sync_id: string }[];
  conflicts: SyncConflict[];
  waiting: SyncWaiting[];
  skipped: SyncWaiting[];
  removals: SyncRemoval[];
  notices: SyncChange[];
  /** This profile was told to stop syncing while the machine stays connected. */
  opted_out: boolean;
  /** For an unlinked profile: the repo folder that shares its name. */
  suggested_folder: string | null;
  /** Repo profiles deleted on this machine, which a sync will not recreate. */
  ignored: SyncFolder[];
}

// ───────────── Secrets + roles (src-tauri/src/secrets.rs, broker/) ─────────────

/** Where an item IS. "protected" is the data protection keychain (only
 *  Termic's signed build reads it, owned items only); "generic" / "internet"
 *  are the file-based login keychain. */
export type KeychainKind = "protected" | "generic" | "internet";
export type SecretRecipe = "github" | "api_key";
/** How an API key secret reaches tools (secrets.rs `ApiKeyCfg`). */
export interface ApiKeyCfg {
  /** The one header the real value goes into: `authorization`, `x-api-key`. */
  header: string;
  /** Prefix before the value (`Bearer`), empty for none. */
  scheme: string;
  /** Env var holding the placeholder (`OPENAI_API_KEY`). */
  env: string;
  /** Env var aimed at the broker's local endpoint (`OPENAI_BASE_URL`), or empty. */
  base_url_env: string;
  /** The real base URL that env var would otherwise hold. */
  base_url: string;
}
export interface SecretDef {
  id: string;
  name: string;
  kind: KeychainKind;
  /** Keychain service, e.g. `gh:github.com`. */
  service: string;
  /** Keychain account, always explicit. */
  account: string;
  recipe: SecretRecipe;
  hosts: string[];
  /** Read when `recipe` is `api_key`. */
  api?: ApiKeyCfg;
}
export type RuleEffect = "allow" | "deny";
/** methods: HTTP verbs, "*", "QUERY"/"MUTATION" (pattern = mutation name
 *  glob), or "fetch"/"push" (pattern = owner/repo glob). HTTP pattern is a
 *  path glob, `*` one segment, `**` any. */
/** `disabled`: kept in the list, skipped when judging. Absent means on. */
export interface Rule { effect: RuleEffect; methods: string[]; pattern: string; note: string; disabled?: boolean }
export interface RuleSet { secret: string; host: string; rules: Rule[]; fallback: RuleEffect }
export type RoleColour = "blue" | "purple" | "teal" | "amber" | "pink";
export interface Role {
  id: string;
  name: string;
  colour: RoleColour | string;
  description: string;
  /** Secret ids. */
  secrets: string[];
  rule_sets: RuleSet[];
  /** Settings' checkbox ("Simple") state per secret id. Opaque to the
   *  backend, which reads only `rule_sets` (compiled from this by
   *  secretsSettings/simpleRole.ts). A secret with no entry is edited in Rules. */
  simple?: Record<string, SimpleCfg>;
}
/** What a GitHub secret may do on a role, as checkboxes. `other` holds a level
 *  per host the compile has no capability rules for (every host of an API key,
 *  hosts added to a GitHub secret beyond its three). */
export interface SimpleCfg {
  /** Which compile tables wrote it (simpleRole.ts `compileVersion`). Absent
   *  is 1. */
  v?: number;
  /** Repo scope: "" all, "acme" (acme/*), "acme/widget". */
  scope: string;
  fallback: RuleEffect;
  /** Deny calls that hand out access outlasting the task. */
  guard: boolean;
  caps: string[];
  other: Record<string, "all" | "read" | "deny">;
}
export interface TaskAllow { secret: string; host: string; rule: Rule }

/** The role a task's agent runs with: its own pick, never a default (those
 *  only seed a new task). Mirrors secrets.rs `resolve_role`. */
export function resolveRole(
  task: (Parameters<typeof keychainBlocked>[0] & { role?: string | null }) | null | undefined,
  roles: Role[] | undefined,
): Role | null {
  if (!keychainBlocked(task) || !task?.role) return null;
  return roles?.find((r) => r.id === task.role) ?? null;
}

export type SecretStatus =
  | { status: "readable" }
  | { status: "locked" }
  | { status: "missing" }
  | { status: "denied" }
  | { status: "error"; detail: string };

/** `role`: the role id of the spawn that saw it, which can differ from the
 *  task's saved role after a switch, until the agent restarts. */
export interface BrokerUsed { secret: string; host: string; role: string; methods: [string, number][]; last_seen_unix_ms: number }
export interface BrokerBlocked { secret: string; host: string; role: string; method: string; path: string; rule: string; count: number; last_seen_unix_ms: number }
export interface BrokerNoSecret { host: string; count: number; last_seen_unix_ms: number }
export interface BrokerSuspicious {
  kind: "placeholder_unbound_host" | "keychain_denied" | "wrong_peer" | string;
  host: string; detail: string; count: number; last_seen_unix_ms: number;
}
export interface BrokerEvents { used: BrokerUsed[]; blocked: BrokerBlocked[]; no_secret: BrokerNoSecret[]; suspicious: BrokerSuspicious[] }
/** `broker_counts`: one broker key's event counts, and what its running
 *  agents can and cannot use of the role they follow now. */
export interface BrokerCounts { blocked: number; suspicious: number; /** the part of `suspicious` that is `foreign_token` */ foreign_token: number; no_secret: number; used: number; paused: boolean; /** running agents of the task that block the Keychain, brokered or not */ live: number; /** secret ids of the role some running agent has no slot for: they wait for a restart */ pending: string[]; /** secret ids of the role some running agent uses on at least one host now; empty while `pending` is not = the agents have no secrets */ serving: string[]; /** the role id `pending` and `serving` describe, `""` for No secrets or no running agent: a reply just after a save can still describe the old role */ role: string }
/** `broker_role_preview`: what switching the task to a role would do to its
 *  running agents, as sorted secret ids. `now`: every agent on every host.
 *  `some`: not `now`, but some agent on some host (also in `restart`).
 *  `restart`: everything not `now`. All empty when no agent runs or for No
 *  secrets. */
export interface RolePreview { live: number; now: string[]; some: string[]; restart: string[] }
/** A real-looking token typed into an agent's configured env. */
export interface SecretExposure { agent_id: string; var_name: string; prefix: string }
/** `all`: kept from uncaged agents too, not just caged ones. */
export interface EnvGuardRule { name: string; all: boolean }
/** One kept-out env var (env_guard.rs `KeptOut`). Names only, never a value.
 *  `preset`: the Add secret preset a detected token fits. `own_login_of`:
 *  agent ids that read it for their own login, so always get it. */
export interface KeptOutVar {
  name: string;
  reason: "builtin" | "detected" | "added";
  set: boolean;
  all: boolean;
  preset: "github" | "openai" | "anthropic" | null;
  own_login_of: string[];
}
