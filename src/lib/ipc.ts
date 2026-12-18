// Thin Tauri IPC wrappers. Each function maps 1:1 to a #[tauri::command] in
// src-tauri/src/lib.rs. Keep arguments shaped exactly as the Rust signature
// expects (camelCase vs snake_case quirks handled here so call-sites stay clean).

import { sinceLastInput } from "@/lib/userPresence";
import { invoke } from "@tauri-apps/api/core";
import { orderedPerKey } from "@/lib/orderedSend";
import type { AgentUsage, StatusLineOwner } from "@/lib/agentUsage";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  Project, ProjectMember, Task, CreateTaskArgs, CreateMultiArgs, CreateMultiMember, Settings, DiscoveredRepo,
  ImportableWorktree, CliInfo, ChangeFile, Changes, GitStatus, CheckoutResult, UpdateMode, UpdateResult, UpdateInfo, UpdateAllItem, FileEntry, Agent, RepoConfig,
  SandboxMode, TaskDiffSummary, TaskDiffStat, DesktopIntegration, CliInstallStatus, McpStatus, BranchContext, PrPickList, PrScope, BlameFile, GitCommit, GitCompare, GitFile, GitLogPage, GitRef,
  ForgeCliStatus, ForgeProvider, ForgeRateStatus, TaskPrLookup, PeerStatus, PeerGrant, PairingView, PairModeView, PrLookup, MemberPrLookup, PrComment, IssueLookup, IssueScope, AgentHookStatus, HookPlan,
  ProfileView, ProfilesView, ProfileDeletePreview, AgentAccountsView, ExternalAppInfo,
  SyncStatus, SyncConnectInfo, SyncChange, SyncPrefsSnapshot, SyncRunResult,
} from "./types";
import type { CustomThemeFile } from "./customTheme";
import {
  COMPLETION_SOUND_SUPPORTED,
  MACOS_DEFAULT_SOUND,
  completionSoundMacName,
  isCompletionSoundId,
  readCompletionSoundEnabled,
  readCompletionSoundId,
  type CompletionSoundId,
} from "./notificationSounds";

// ───────────────────────── agent accounts ─────────────────────────
// GH #278. All login verbs; none of them takes a path, because where a login
// lives is derived from the account's NAME and never stored.

export const agentAccounts = (agentId: string, docker: boolean) =>
  invoke<AgentAccountsView>("agent_accounts", { agentId, docker });
export const accountAdd = (agentId: string, name: string) =>
  invoke<void>("account_add", { agentId, name });
export const accountRemove = (agentId: string, name: string) =>
  invoke<void>("account_remove", { agentId, name });
/** Relabel an account. The name (its store) never changes; "" clears. */
export const accountSetLabel = (agentId: string, name: string, label: string) =>
  invoke<void>("account_set_label", { agentId, name, label });
/** Share one item of an extra account with the main login, or give it its own. */
export const accountSetShare = (agentId: string, name: string, item: string, shared: boolean) =>
  invoke<void>("account_set_share", { agentId, name, item, shared });
/** Close this window unless it is the last one open (GH #280).
 *
 *  The last-window check is Rust's, deliberately: the difference between
 *  closing a window and quitting the app must not rest on a frontend store
 *  that a just-closed sibling can leave stale. Resolves false when it declined.
 */
export const windowCloseIfNotLast = () => invoke<boolean>("window_close_if_not_last");

/** Turn the automatic switch on or off for one agent (GH #278). Rejected by
 *  Rust for an agent with no usage feed, rather than stored and never fired. */
export const accountSetAutoSwitch = (agentId: string, on: boolean) =>
  invoke<void>("account_set_auto_switch", { agentId, on });
export const accountSetDefault = (agentId: string, name: string | null) =>
  invoke<void>("account_set_default", { agentId, name });
/** Point ONE task at a different account. The running PTY keeps its old login
 *  (a process cannot have its environment changed underneath it); the next
 *  spawn picks the new one up, which is what makes switch-and-resume work. */
export const taskSetAccount = (id: string, agentId: string, name: string | null) =>
  invoke<void>("task_set_account", { id, agentId, name });
export const taskAccount = (id: string, agentId: string) =>
  invoke<string | null>("task_account", { id, agentId });

// ───────────────────────────── profiles ─────────────────────────────
// GH #280. `profilesList` returns the calling WINDOW's view: `current` is
// this window's slug, and `null` means no profiles exist yet (the dormant
// state, in which the sidebar shows no strip at all).

export const profilesList = () => invoke<ProfilesView>("profiles_list");
export const profileCreate = (args: {
  name: string;
  accent: string;
  tasksPath?: string;
  /** Required on the FIRST create: naming the install that already exists,
   *  which becomes a profile in the same operation. */
  existingName?: string;
  existingAccent?: string;
}) => invoke<ProfileView>("profile_create", { args });
export const profileUpdate = (slug: string, name?: string, accent?: string) =>
  invoke<void>("profile_update", { slug, name, accent });
/** Focus the profile's window, or launch it if it is closed. One action from
 *  the user's side, which is why the popover does not distinguish them. */
export const profileOpen = (slug: string) => invoke<void>("profile_open", { slug });
/** Close a profile's window. Deleting is refused while it is open, and "go
 *  find that window" is a poor instruction when it may be on another Space. */
export const profileClose = (slug: string) => invoke<void>("profile_close", { slug });
/** `[slug, tasksPath]` a profile called `name` would be seeded with. Asked
 *  rather than derived: the app dir differs between debug and release builds,
 *  and slugify has to be the one Rust actually applies. */
export const profileSeededTasksPath = (name: string) =>
  invoke<[string, string]>("profile_seeded_tasks_path", { name });
export const profileDeletePreview = (slug: string) =>
  invoke<ProfileDeletePreview>("profile_delete_preview", { slug });
export const profileDelete = (slug: string, deleteWorktrees: boolean) =>
  invoke<void>("profile_delete", { slug, deleteWorktrees });
/** Stop using profiles, keeping every byte of data. NOT a delete: it unlinks
 *  the registry and nothing else. It exists because a delete is refused while
 *  the profile's window is open, and the last remaining profile is always the
 *  one whose window you are in, so backing out of the feature needs its own
 *  door. Refused while more than one profile exists. */
export const profilesDisable = () => invoke<void>("profiles_disable");

// ───────────────────────────── projects ─────────────────────────────

export const projectsList   = () => invoke<Project[]>("projects_list");
/** `nonGit` adds a plain folder (not a git repo) — issue #4. */
export const projectAdd     = (rootPath: string, nonGit?: boolean) => invoke<Project>("project_add", { rootPath, nonGit });
export const projectAddMulti = (rootPath: string, name: string, members: ProjectMember[], nonGit?: boolean) =>
  invoke<Project>("project_add_multi", { rootPath, name, members, nonGit });
export const projectSetMembers = (id: string, members: ProjectMember[]) =>
  invoke<void>("project_set_members", { id, members });
export const projectUpdate  = (p: Project) => invoke<void>("project_update", { p });
export const projectRemove  = (id: string) => invoke<void>("project_remove", { id });
export const projectReorder = (ids: string[]) => invoke<void>("project_reorder", { ids });
export const projectRename  = (id: string, name: string) => invoke<void>("project_rename", { id, name });
/** Set (or clear, with null) the sidebar group label on a batch of
 *  projects in one atomic projects.json write. */
export const projectSetGroup = (ids: string[], group: string | null) =>
  invoke<void>("project_set_group", { ids, group });

// ───────────────────────────── tasks ─────────────────────────────

export const tasksList    = () => invoke<Task[]>("tasks_list");
/** Persist the sidebar order of ONE project's tasks: `ids` is that project's
 *  visible task list top-to-bottom. Each task stores its index, so unlike
 *  `projectReorder` (whose array order IS the order) tasks in other projects
 *  and archived rows are left untouched. */
export const taskReorder  = (ids: string[]) => invoke<void>("task_reorder", { ids });
/** Task groups. `targetId` is any task already in the group to join, or an
 *  ungrouped task that becomes the lead of a new one coloured `color`. */
export const taskGroupJoin = (taskId: string, targetId: string, color?: string | null) =>
  invoke<void>("task_group_join", { taskId, targetId, color: color ?? null });
/** `taskId` was created by `parentId`'s agent: records the link, and joins
 *  the parent's group when both are in one project (Rust `apply_spawn_link`). */
export const taskLinkSpawn = (
  taskId: string,
  parentId: string,
  color?: string | null,
  parentTabId?: string | null,
) =>
  invoke<void>("task_link_spawn", {
    taskId,
    parentId,
    color: color ?? null,
    parentTabId: parentTabId ?? null,
  });
/** A new group holding just this task (Move to group > New group). */
export const taskGroupNew = (taskId: string, color?: string | null) =>
  invoke<void>("task_group_new", { taskId, color: color ?? null });
export const taskGroupLeave = (taskId: string) => invoke<void>("task_group_leave", { taskId });
/** A blank `name` returns the group to following its lead's name. */
export const taskGroupUpdate = (groupId: string, name: string | null, color: string | null) =>
  invoke<void>("task_group_update", { groupId, name, color });
export const taskGroupDissolve = (groupId: string) => invoke<void>("task_group_dissolve", { groupId });
export const taskCreate   = (args: CreateTaskArgs) => invoke<Task>("task_create", { args });
export const taskCreateMulti = (args: CreateMultiArgs) => invoke<Task>("task_create_multi", { args });
/** Add/remove members on an existing multi-repo task. `remove` lists
 *  member dir_names; `add` is the same spec shape as task_create_multi.
 *  Per-member best-effort — resolves with the updated Task on full
 *  success, rejects with every member failure joined. */
export const taskUpdateMembers = (taskId: string, add: CreateMultiMember[], remove: string[]) =>
  invoke<Task>("task_update_members", { taskId, add, remove });
/** Open a task in the repo's main checkout. Sandbox args mirror task_create /
 *  task_import_worktree: when omitted, Rust falls back to sandbox off (the
 *  main checkout's uncaged default). The seatbelt + proxy cage it identically
 *  to a worktree. */
export const taskOpenRepo = (
  projectId: string,
  cli?: string,
  name?: string,
  sandbox?: {
    enabled: boolean; mode?: SandboxMode; rwPaths: string[]; allowedHosts: string[]; docker?: boolean;
    /** Unix-socket bind dirs (GH #508). Unset = the project's defaults. */
    socketPaths?: string[];
    blockKeychain?: boolean;
    /** Secrets role (`Task.role`); Rust keeps it only when the Keychain
     *  block applies. */
    role?: string | null;
    /** `Task.docker_extra_mounts` override; unset falls back to
     *  `Settings.docker_default_extra_mounts` (only meaningful with `docker`). */
    dockerExtraMounts?: string[];
  },
  command?: string,
  /** Externally-started session the agent resumes on first spawn (GH #169). */
  resumeSessionId?: string,
  /** Resume-args override, applied from the first spawn. Same field as the
   *  task menu's "Resume override" (`taskSetResumeOverride`). */
  resumeOverride?: string,
  /** Additional argv pinned to this task's default agent. */
  agentArgs?: string[],
  /** Per-task YOLO from the first spawn. Unset = off (no default in Rust). */
  yolo?: boolean,
  /** Multi-repo only: member root_paths to link in. Unset = every member
   *  (the quick-create shape). */
  memberPaths?: string[],
) =>
  invoke<Task>("task_open_repo", {
    projectId, cli, name, command,
    sandboxEnabled: sandbox?.enabled,
    sandboxMode: sandbox?.mode,
    sandboxRwPaths: sandbox?.rwPaths,
    sandboxAllowedHosts: sandbox?.allowedHosts,
    sandboxSocketPaths: sandbox?.socketPaths,
    sandboxBlockKeychain: sandbox?.blockKeychain,
    role: sandbox?.role,
    dockerSandboxEnabled: sandbox?.docker,
    dockerExtraMounts: sandbox?.dockerExtraMounts,
    resumeSessionId, resumeOverride, agentArgs, yolo,
    members: memberPaths,
  });
/** List a project's git worktrees not yet open as tasks (issue #5). */
export const taskImportableWorktrees = (projectId: string) =>
  invoke<ImportableWorktree[]>("task_importable_worktrees", { projectId });
/** Import an existing worktree as a task (issue #5). Sandbox args
 *  mirror task_create: when omitted, Rust falls back to the
 *  project default + merged default lists. */
export const taskImportWorktree = (
  projectId: string,
  path: string,
  name?: string,
  cli?: string,
  sandbox?: {
    enabled: boolean; mode?: SandboxMode; rwPaths: string[]; allowedHosts: string[]; docker?: boolean;
    /** Unix-socket bind dirs (GH #508). Unset = the project's defaults. */
    socketPaths?: string[];
    blockKeychain?: boolean;
    role?: string | null;
    dockerExtraMounts?: string[];
  },
  /** Externally-started session the agent resumes on first spawn (GH #169). */
  resumeSessionId?: string,
  /** Resume-args override, applied from the first spawn. Same field as the
   *  task menu's "Resume override" (`taskSetResumeOverride`). */
  resumeOverride?: string,
  yolo?: boolean,
  /** Additional argv pinned to this task's default agent. */
  agentArgs?: string[],
) =>
  invoke<Task>("task_import_worktree", {
    projectId, path, name, cli,
    sandboxEnabled: sandbox?.enabled,
    sandboxMode: sandbox?.mode,
    sandboxRwPaths: sandbox?.rwPaths,
    sandboxAllowedHosts: sandbox?.allowedHosts,
    sandboxSocketPaths: sandbox?.socketPaths,
    sandboxBlockKeychain: sandbox?.blockKeychain,
    role: sandbox?.role,
    dockerSandboxEnabled: sandbox?.docker,
    dockerExtraMounts: sandbox?.dockerExtraMounts,
    resumeSessionId, resumeOverride, yolo, agentArgs,
  });
/** `skipScripts` is the schedule runner's alone: archiving an old run must not
 *  run the project's archive script in the live checkout. */
export const taskArchive  = (id: string, deleteBranch?: boolean, skipScripts?: boolean) =>
  invoke<void>("task_archive", { id, deleteBranch, skipScripts });
export const taskRestore  = (id: string) => invoke<Task>("task_restore", { id });
export const taskDelete   = (id: string) => invoke<void>("task_delete", { id });
export const taskSetPinned = (id: string, pinned: boolean) => invoke<void>("task_set_pinned", { id, pinned });
export const taskSetCli   = (id: string, cli: string) => invoke<Task>("task_set_cli", { id, cli });
/** Update a custom-command task's launch command (multiline bash
 *  script). Only valid for cli==="custom" tasks. Persists and
 *  returns the updated task; live PTYs keep running until the user
 *  restarts the agent tab. */
export const taskSetCustomCommand = (id: string, command: string) =>
  invoke<Task>("task_set_custom_command", { id, command });
/** Set or clear a task's resume-args override. An empty string clears
 *  it (back to default resume logic); otherwise the string is used verbatim
 *  (placeholders expanded) as the resume block on the next agent spawn.
 *  Returns the updated task; live PTYs keep running until restarted. */
export const taskSetResumeOverride = (id: string, command: string) =>
  invoke<Task>("task_set_resume_override", { id, command });
/** Persist the per-task YOLO flag. Applied to every agent launched
 *  in this task (next launch; live agents are flipped separately via
 *  the agent's runtime YOLO command where supported). */
export const taskSetYolo = (id: string, yolo: boolean) =>
  invoke<void>("task_set_yolo", { id, yolo });
/** Update the task's sandbox config. The Rust side SIGKILLs every
 *  live PTY for this task so the next mount picks up the new
 *  profile; the returned number is the count that was terminated -
 *  use it to word the user-facing warning ("This will restart N agents").
 *  The frontend's PTY exit listener fires on each kill; existing
 *  TerminalPane already surfaces the Restart overlay on exit. */
export const taskListFilesForFinder = (id: string) =>
  invoke<string[]>("task_list_files_for_finder", { id });

/** Exact-suffix fallback for cmd-clicked paths the finder list can't
 *  resolve: same segment-boundary rule as resolvePathClick but over the
 *  whole working tree, gitignored files included. Rust does the
 *  filtering; only the (capped) matches cross IPC. */
export const taskMatchIgnoredFiles = (id: string, clicked: string) =>
  invoke<string[]>("task_match_ignored_files", { id, clicked });

// ───────────────────────────── find in files ─────────────────────────────

export interface GrepHit {
  path: string;
  line: number;
  col: number;
  preview: string;
  /** UTF-16 `[start, end)` offsets of every match on the line, straight
   *  from the search engine. ripgrep reports them; `git grep` can't, and
   *  sends `[]` so the frontend re-matches the preview (findMatches.ts). */
  ranges: Array<[number, number]>;
}

/** Which program backs find-in-files. Picks the regex flavor and whether
 *  the dialog offers the install hint. */
export type FindBackend = "ripgrep" | "git-grep";

/** `settled: false` means the answer could still improve: Rust probes the
 *  login-shell PATH off-thread, and until it lands an installed `rg` may
 *  not be visible yet. Don't cache an unsettled answer, or the dialog
 *  keeps offering "install ripgrep" to someone who already has it. */
export interface FindBackendInfo { backend: FindBackend; settled: boolean }

export const taskFindBackend = () => invoke<FindBackendInfo>("task_find_backend");

/** How the query is matched. `regex` is a Rust regex under ripgrep and a
 *  POSIX ERE (git grep -E) on the fallback, never PCRE — git is not always
 *  compiled with libpcre. Kept as one object so the two flags can't be
 *  swapped at a call site, and so the search and its result highlighting
 *  always read the same pair. */
export interface GrepOpts { regex: boolean; case_sensitive: boolean }

/** Start a streaming search in the task (ripgrep, or `git grep` where rg
 *  isn't installed). Results arrive via
 *  `grep-result://<searchId>` events (see `onGrepResult`) and a final
 *  `grep-done://<searchId>` (`onGrepDone`). The caller generates a fresh
 *  `searchId` per keystroke so we can ignore late events from cancelled
 *  searches; Rust auto-SIGKILLs any prior grep for the same task. */
export const taskGrepStart = (id: string, query: string, searchId: string, opts: GrepOpts) =>
  invoke<void>("task_grep_start", { id, query, searchId, opts });

export const taskGrepCancel = (id: string) =>
  invoke<void>("task_grep_cancel", { id });

/** Rust batches hits (~30ms / 50-hit windows) before emitting to keep
 *  the WKWebView main thread from saturating on hot searches. Payload
 *  is `{ hits: GrepHit[] }`; the callback receives each batch as an array. */
export function onGrepResult(searchId: string, cb: (hits: GrepHit[]) => void): Promise<UnlistenFn> {
  return listen<{ hits: GrepHit[] }>(`grep-result://${searchId}`, ev => cb(ev.payload.hits));
}
export function onGrepDone(searchId: string, cb: (d: { truncated: boolean }) => void): Promise<UnlistenFn> {
  return listen<{ truncated: boolean }>(`grep-done://${searchId}`, ev => cb(ev.payload));
}

/** Answer a caged agent's Ask prompt (lib/cagedAsk.ts). Rust accepts it only
 *  from the window the ask was sent to; an unknown or expired id rejects. */
export const cagedSpawnAnswer = (requestId: string, allow: boolean, rebaseline: boolean, setupUncaged = false) =>
  invoke<void>("caged_spawn_answer", { requestId, allow, rebaseline, setupUncaged });

/** "Rerun setup uncaged", after its confirm: the task's next setup spawn
 *  runs outside its cage, once, and only if it runs `script` (the text the
 *  confirm showed). Webview only, never the CLI. */
export const setupRerunUncaged = (taskId: string, script: string) =>
  invoke<void>("setup_rerun_uncaged", { taskId, script });

export const taskSetSandbox = (
  id: string,
  mode: SandboxMode,
  rwPaths: string[],
  allowedHosts: string[],
  /** SIGKILL live PTYs so they relaunch under the new profile.
   *  Pass false ONLY from the explicit "Save without restart" path —
   *  the running agent retains its OLD seatbelt permissions until it
   *  next respawns. The dialog warns the user about this. */
  killLive: boolean = true,
  /** Omit to keep the task's current value. */
  blockKeychain?: boolean,
  /** Unix-socket bind dirs (GH #508). Omit to keep the task's current list. */
  socketPaths?: string[],
) => invoke<number>("task_set_sandbox", {
  id, mode,
  rwPaths, allowedHosts, socketPaths,
  killLive, blockKeychain,
});
/** Whether the OS supports the sandbox at all. Returns false on
 *  Linux / Windows (Seatbelt is macOS-only). Frontend uses this to
 *  grey out the cage toggle + show an "unavailable on your OS"
 *  banner instead of letting the user enable something that would
 *  crash agent spawn. */
export const sandboxAvailable = () => invoke<boolean>("sandbox_available");

/** Subscription usage for one codex account (GH #277).
 *
 *  codex is ASKED, unlike claude, which reports itself through the status line
 *  its hook install writes (`lib/agentUsage.ts`). This spawns
 *  `codex app-server` for one JSON-RPC call, so it is NOT cheap and must never
 *  be put on a short timer: see docs/ideas/usage-footer.md.
 *
 *  Keyed by agent ENTRY id so a clone is asked about its own login. */

/** Who owns claude's statusLine slot for a task, and therefore whether
 *  Termic's usage feed can run at all. A project that ships its own status
 *  line wins, and we report that rather than fighting it. */
export const usageStatusLineOwner = (agentId: string, cwd: string) =>
  invoke<StatusLineOwner>("usage_status_line_owner", { agentId, cwd });

/** `account` is the login to ASK, not a label: codex answers for whichever
 *  `CODEX_HOME` it is pointed at, so omitting it reported the primary
 *  account's quota under every account's name. `null` is the agent's ordinary
 *  login, which is also what the adopted account resolves to. */
export const agentUsageCodex = (agentId: string, docker: boolean, account: string | null) =>
  invoke<AgentUsage & { planType: string | null; accountId: string | null }>(
    "agent_usage_codex", { agentId, docker, account });

/** devin's pull is an HTTPS call, not a spawned process: `GetUserStatus` on
 *  the Connect server named in the account's credentials.toml answers cold,
 *  so `account` picks WHICH credential file asks. */
export const agentUsageDevin = (agentId: string, docker: boolean, account: string | null) =>
  invoke<AgentUsage & { planType: string | null; accountId: string | null }>(
    "agent_usage_devin", { agentId, docker, account });

/** copilot's usage, read from the cache copilot writes on every run
 *  (`copilot-user-cache.json`). No spawn and no token: the CLI already asked
 *  GitHub, and its answer is on disk. Host only. */
export const agentUsageCopilot = (agentId: string, docker: boolean, account: string | null) =>
  invoke<AgentUsage & { planType: string | null; accountId: string | null }>(
    "agent_usage_copilot", { agentId, docker, account });

/** omp's usage, from a cold `omp usage --json` spawn (structured per-provider
 *  limits, measured 18.6.0). `account` picks the `PI_CONFIG_DIR` the CLI is
 *  pointed at, so a clone is asked about its own login. */
export const agentUsageOmp = (agentId: string, docker: boolean, account: string | null) =>
  invoke<AgentUsage & { planType: string | null; accountId: string | null }>(
    "agent_usage_omp", { agentId, docker, account });

/** One devin session's context window, from its session store. devin has no
 *  live source (no status line, no token counts in any hook), so this is read
 *  when a turn ends. `null` when there is nothing to say yet. */
export const agentContextDevin = (agentId: string, account: string | null, sessionId: string) =>
  invoke<{ usedTokens: number; windowTokens: number } | null>(
    "agent_context_devin", { agentId, account, sessionId });

/** Per-task deny counters surfaced in the TerminalPane footer
 *  chip. Currently only `network` (the proxy bumps it on every CONNECT
 *  / HTTP request that fails the host allowlist). Cheap to poll. */
export interface SandboxDenyCounts {
  network: number; path: number;
  /** Not a counter: live agent PTYs of the task that can still reach the
   *  Keychain, nonzero while a saved block waits for a restart. Returned
   *  by both `sandboxDenyCounts` and `sandboxAccessCounts`. */
  keychain_open: number;
}
export const sandboxDenyCounts = (id: string) =>
  invoke<SandboxDenyCounts>("sandbox_deny_counts", { id });

/** Per-host breakdown for the "N blocked" footer chip popover.
 *  Sorted by most-recently-seen first. */
export interface DenyHost { host: string; count: number; last_seen_unix_ms: number }
export const sandboxRecentDeniedHosts = (id: string) =>
  invoke<DenyHost[]>("sandbox_recent_denied_hosts", { id });

/** Per-path filesystem deny breakdown. Parsed from macOS log stream
 *  in the background (one watcher per sandboxed task). */
export interface DenyPath { path: string; count: number; last_seen_unix_ms: number; last_pid: number; last_proc: string }
export const sandboxRecentDeniedPaths = (id: string) =>
  invoke<DenyPath[]>("sandbox_recent_denied_paths", { id });

// ── MONITORING activity: every observed file op + network request,
//    each with a `would_block` flag (= ENFORCING would have denied it).
//    Backs the two-tab (Aggregate / Detailed) activity popover. ──

/** Combined access totals (footer chip in MONITORING mode). */
export const sandboxAccessCounts = (id: string) =>
  invoke<SandboxDenyCounts>("sandbox_access_counts", { id });

/** Set the MONITORING recording filters. These gate RECORDING (not just
 *  display): excludeTask drops task-dir accesses; wbOnly records only
 *  would-block ones. Prunes already-recorded entries the filters exclude. */
export const sandboxSetMonitorFilters = (id: string, excludeTask: boolean, wbOnly: boolean) =>
  invoke<void>("sandbox_set_monitor_filters", { id, excludeTask, wbOnly });

/** One observed network request. `would_block` true = host not on the
 *  allowlist (would be 403'd under ENFORCING). */
export interface AccessHost {
  host: string; port: number; count: number;
  last_seen_unix_ms: number; would_block: boolean;
}
export const sandboxRecentAccessHosts = (id: string) =>
  invoke<AccessHost[]>("sandbox_recent_access_hosts", { id });

/** One observed filesystem access, keyed by (path, op). `op` is the
 *  seatbelt operation token (file-read-data, file-write-create, …) —
 *  the "mode" of access. `would_block` true = ENFORCING would deny it. */
export interface AccessPath {
  path: string; op: string; count: number;
  last_seen_unix_ms: number; last_pid: number; last_proc: string;
  would_block: boolean;
}
export const sandboxRecentAccessPaths = (id: string) =>
  invoke<AccessPath[]>("sandbox_recent_access_paths", { id });

/** Append a host to the task's allowed-hosts list AND respawn
 *  any live PTYs so the new profile takes effect. Returns the number
 *  of agents that were killed. Backs the "Allow" button next to each
 *  blocked host in the footer chip popover. */
export const taskSandboxAddAllowedHost = (id: string, host: string) =>
  invoke<number>("task_sandbox_add_allowed_host", { id, host });

/** Mirror for filesystem paths — append to allowed_rw_paths and
 *  respawn the agent. Backs the "Allow" button on path rows. */
export const taskSandboxAddAllowedPath = (id: string, path: string) =>
  invoke<number>("task_sandbox_add_allowed_path", { id, path });

/** "Allow · per agent" — append a path/host to the AGENT registry so
 *  every task running that CLI (across all projects) inherits it.
 *  Picked up at the next agent restart. */
export const agentSandboxAddAllowedPath = (agentId: string, path: string) =>
  invoke<void>("agent_sandbox_add_allowed_path", { agentId, path });
export const agentSandboxAddAllowedHost = (agentId: string, host: string) =>
  invoke<void>("agent_sandbox_add_allowed_host", { agentId, host });

// ───────────────────────────── docker sandbox ─────────────────────────
// Stronger opt-in cage: the agent runs inside `docker run` instead of
// Seatbelt. Global (image-level) config lives in Settings → Docker Sandbox;
// per-task enablement is `taskSetDocker` below. See docs/docker-sandbox.

export interface DockerStatus {
  binary: boolean;
  daemon: boolean;
  version: string | null;
}
export interface DockerImageStatus {
  current_tag: string;
  current_built: boolean;
  last_built_tag: string | null;
  last_built_exists: boolean;
  stale: boolean;
  is_default: boolean;
  available: boolean;
  /** LOCAL calendar date (`YYYY-MM-DD`) of the last successful build, if
   *  any. Drives the rebuild-frequency nudge before an agent launch. */
  last_built_date: string | null;
}

/** Probe for the `docker` binary + a running daemon. Cheap; no build. */
export const dockerCheck = () => invoke<DockerStatus>("docker_check");
/** Current image state: built / stale / available for the task dropdown. */
export const dockerImageStatus = () => invoke<DockerImageStatus>("docker_image_status");
/** Read the user-editable Dockerfile (seeded from the shipped default on
 *  first run). */
export const dockerGetDockerfile = () => invoke<string>("docker_get_dockerfile");
/** The shipped default Dockerfile, for the "Reset to default" action. */
export const dockerDefaultDockerfile = () => invoke<string>("docker_default_dockerfile");
/** Persist an edited Dockerfile. Does not build - the image only updates
 *  on an explicit "Build image" / "Update agents" action. */
export const dockerSetDockerfile = (contents: string) => invoke<void>("docker_set_dockerfile", { contents });
/** Kick off `docker build` on a background thread. Progress streams via
 *  `onDockerBuildLog` / `onDockerBuildDone`; never call this on a hot path -
 *  a multi-GB image build would freeze the webview if it were synchronous. */
export const dockerBuildImage = (noCache: boolean) => invoke<void>("docker_build_image", { noCache });
export function onDockerBuildLog(cb: (line: string) => void): Promise<UnlistenFn> {
  return listen<{ line: string }>("docker-build://log", ev => cb(ev.payload.line));
}
export function onDockerBuildDone(cb: (d: { success: boolean; tag: string; error?: string }) => void): Promise<UnlistenFn> {
  return listen<{ success: boolean; tag: string; error?: string }>("docker-build://done", ev => cb(ev.payload));
}
/** Toggle Docker sandboxing for one task + set its `docker run` extra args.
 *  Mirrors `taskSetSandbox`: pinned per task, SIGKILLs live PTYs so they
 *  relaunch under (or out of) the container. */
export const taskSetDocker = (id: string, enabled: boolean, extraArgs: string[], extraMounts: string[] = []) =>
  invoke<number>("task_set_docker", { id, enabled, extraArgs, extraMounts });

/** One registered agent's Docker config-dir mounts: the confirmed built-in
 *  list (read-only, only non-empty for `is_builtin`) plus whatever extras
 *  the user added. Both `extra` and `persist_enabled` are edited by
 *  patching `Settings.docker_agent_extra_dirs` / `docker_agent_persist_enabled`
 *  directly (settingsSave), no separate write command. */
export interface DockerAgentDirs {
  agent_id: string;
  display_name: string;
  builtin: string[];
  extra: string[];
  /** True for the small set (claude/codex/copilot/agy/opencode) mounted
   *  unconditionally - `persist_enabled` is meaningless for these. */
  is_builtin: boolean;
  /** False only for grok, which can never persist config in Docker mode
   *  regardless of `persist_enabled` (its binary lives inside its own
   *  config dir, so an opt-in mount would shadow it). Hide the toggle
   *  entirely rather than offer one that can't do anything. */
  persist_offerable: boolean;
  /** Opt-in switch for mounting `extra` at all, for anything outside the
   *  known-safe built-in set. Off by default, including for a newly-added
   *  custom agent - see docker.rs's `agent_config` for why. */
  persist_enabled: boolean;
  /** Absolute HOST folder backing this agent's Docker config, shared by
   *  every Docker task running it. Surfaced so Settings can name the real
   *  path rather than leaving a bare `.claude` chip to be guessed at. */
  host_dir?: string;
  /** Container dir the entries mount under (the agent's HOME in the
   *  container). The other half of "relative to what?". */
  container_home?: string;
}
export const dockerAgentDirs = () => invoke<DockerAgentDirs[]>("docker_agent_dirs");

/** One bind mount in a Docker command preview: host -> container, with the
 *  plain-language reason it exists. */
export interface DockerMount {
  host: string;
  container: string;
  read_only: boolean;
  provenance: "implicit" | "user";
  why: string;
  load_bearing: boolean;
}
export interface DockerSpec {
  container_name: string;
  label: string;
  image: string;
  mounts: DockerMount[];
  workdir: string;
  env: [string, string][];
  extra_args: string[];
  /** Values that could not mean what they say inside a container, and what
   *  termic did about them. Shown by the preview, which is the one place a
   *  person can see what a launch will actually do. */
  warnings?: string[];
}
export interface DockerCommandPreview {
  spec: DockerSpec;
  argv: string[];
}
/** Exactly what `docker run ...` a Docker-mode agent launch would build
 *  right now, WITHOUT spawning anything - the same `build_spec` /
 *  `render_argv` the real spawn path uses, so it can't drift from what
 *  actually runs. Works even before the image is built.
 *
 *  Omit `taskId` for the settings-level preview (Settings -> Docker
 *  Sandbox, where no task is selected): Rust renders it against a
 *  placeholder task, so the mounts / env / hardening flags are real and
 *  only the worktree path is a stand-in. Omit `agentId` to preview the
 *  task's own `cli`, or the first enabled agent when there is no task. */
export const dockerCommandPreview = (taskId?: string, agentId?: string) =>
  invoke<DockerCommandPreview>("docker_command_preview", {
    taskId: taskId ?? null,
    agentId: agentId ?? null,
  });

/** "Allow for this repo" — append a host to the repo's committed
 *  `.termic.yaml` (shared with the team, read by the termic CLI).
 *  Comment-preserving; takes effect on the next agent restart.
 *  Counterpart to `taskSandboxAddAllowedHost`, which writes the
 *  personal, uncommitted "allow for me" overrides instead. */
export const repoConfigAddAllowedHost = (id: string, host: string) =>
  invoke<void>("repo_config_add_allowed_host", { id, host });

/** Mirror for filesystem paths — append to the repo's `.termic.yaml`. */
export const repoConfigAddAllowedPath = (id: string, path: string) =>
  invoke<void>("repo_config_add_allowed_path", { id, path });

/** Undo of an Allow from Activity, for any of its scopes: drops `value`
 *  from the list that scope wrote ("project": the task's own and the
 *  project defaults; "agent": the task's agent; "repo": `.termic.yaml`). */
export const sandboxRemoveAllowed = (id: string, scope: "project" | "agent" | "repo", kind: "host" | "path", value: string) =>
  invoke<void>("sandbox_remove_allowed", { id, scope, kind, value });

/** Read a project's committed `.termic.yaml` (at its repo root).
 *  Resolves to null when the repo has no such file; rejects when it
 *  exists but is malformed. */
export const repoConfigLoad = (projectId: string) =>
  invoke<RepoConfig | null>("repo_config_load", { projectId });
export const repoConfigLoadAt = (path: string) =>
  invoke<RepoConfig | null>("repo_config_load_at", { path });

/** Write a project's `.termic.yaml` (full re-serialize — does not
 *  preserve hand-written comments). Backs the Repository settings. */
export const repoConfigSave = (projectId: string, config: RepoConfig) =>
  invoke<void>("repo_config_save", { projectId, config });

/** Write a fresh `.termic.yaml` scaffold to a project's repo if it
 *  has none. Resolves true if a file was created. */
export const repoConfigScaffold = (projectId: string) =>
  invoke<boolean>("repo_config_scaffold", { projectId });

/** Newest-first list of macOS Sandbox denial lines from `log show` for
 *  the given task, last `minutes` minutes (default 10). Surfaces
 *  what got blocked when `npm install` etc. silently failed in a
 *  sandboxed task. */
export const taskRecentDenials = (id: string, minutes?: number) =>
  invoke<string[]>("task_recent_denials", { id, minutes });

// Sandbox status is now returned synchronously by `ptySpawn` (see
// SpawnResult above). The old `sandbox-status://<id>` event was dropped
// because the listener-attach race could make the warning chip silently
// miss the only emission.
export const taskRename   = (id: string, name: string) => invoke<void>("task_rename", { id, name });
/** Name a task still under its placeholder from what its agent wrote (#512); the task when renamed. */
export const taskAutoName = (id: string, follow: boolean) => invoke<Task | null>("task_auto_name", { id, follow });
export const taskRecordSpawn = (id: string) => invoke<number>("task_record_spawn", { id });
export const taskSetHasHistory = (id: string, value: boolean) =>
  invoke<void>("task_set_has_history", { id, value });
/** Stamp last_active_at; returns (and clears) artifacts_freed_at. */
export const taskMarkActive = (id: string) => invoke<string | null>("task_mark_active", { id });
/** Free build folders of idle tasks in this window's profile. */
export const idleBuildDirsFree = (idleDays: number, keep: string[]) =>
  invoke<{ tasks: string[]; bytes: number }>("idle_build_dirs_free", { idleDays, keep });
export const taskSetAgentSessionId = (id: string, cli: string, uuid: string) =>
  invoke<void>("task_set_agent_session_id", { id, cli, uuid });
/** Replace the task's durable agent-tab list (metadata + order). Each
 *  tab's session uuid is preserved across the rewrite (matched by id) so a
 *  layout change never clobbers a minted session; a tab dropped from the
 *  list is forgotten (the X-closes-completely behavior). */
export const taskSetTabs = (id: string, tabs: import("@/lib/types").PersistedTab[]) =>
  invoke<void>("task_set_tabs", { id, tabs });
/** Pin (or clear, via "") the per-tab session uuid for one durable tab.
 *  Keyed by tab id so several agents in a task resume independently. */
export const taskSetTabSessionId = (id: string, tabId: string, uuid: string) =>
  invoke<void>("task_set_tab_session_id", { id, tabId, uuid });

/** Replace one durable tab's scheduled queue messages (GH #300). */
export const taskSetTabScheduled = (id: string, tabId: string, items: import("@/lib/types").ScheduledMessage[]) =>
  invoke<void>("task_set_tab_scheduled", { id, tabId, items });

/** Set (or clear, with null) the recurring schedule a task is the parent of
 *  (GH #300). Always the whole record; an unchanged one writes nothing. The
 *  first set creates the report folder and keeps it out of git. */
export const taskSetSchedule = (id: string, schedule: import("@/lib/types").TaskSchedule | null) =>
  invoke<void>("task_set_schedule", { id, schedule });
/** Delete a schedule's reports dated before `before` (local `YYYY-MM-DD`).
 *  Resolves with the deleted file names. */
export const schedulePruneReports = (projectId: string, slug: string, before: string) =>
  invoke<string[]>("schedule_prune_reports", { projectId, slug, before });
/** Delete every report of a schedule (and its folder, once empty). */
export const scheduleDeleteReports = (projectId: string, slug: string) =>
  invoke<string[]>("schedule_delete_reports", { projectId, slug });
/** Whether the run with report stem `stem` (`YYYY-MM-DD_HHMM`) wrote its report. */
export const scheduleReportStatus = (projectId: string, slug: string, stem: string) =>
  invoke<import("@/lib/types").ReportStatus>("schedule_report_status", { projectId, slug, stem });

/** Persist the JSON-encoded SplitTree for a task. Pass null to clear. */
export const taskSetSplitLayout = (id: string, layout: string | null) =>
  invoke<void>("task_set_split_layout", { id, layout });
export const agentsDefaults = () => invoke<import("@/lib/types").Agent[]>("agents_defaults");
/** Run a shell command in `cwd` via `sh -lc` and return trimmed stdout.
 *  Used by post_launch_capture to harvest the CLI's session ID after the
 *  agent creates its first session. */
/** `agentId` + `docker` let Rust point the command at the agent state a DOCKER
 *  task actually wrote, which lives in termic's mounted dir rather than the
 *  user's own `~/.local/share`. Without them a Docker capture returns a host
 *  session id the container cannot resume. */
export const runCaptureCommand = (cmd: string, cwd: string, agentId?: string, docker?: boolean) =>
  invoke<string>("run_capture_command", { cmd, cwd, agentId, docker });
export const taskDiff     = (id: string) => invoke<TaskDiffSummary>("task_diff", { id });
/** The numbers only. Use this, not `taskDiff`, when you want a change summary
 *  for MANY tasks: `taskDiff` also ships the whole unified diff and spawns a
 *  git process per untracked file. */
export const taskDiffStat = (id: string) => invoke<TaskDiffStat>("task_diff_stat", { id });
/** Linux AppImage only; answers `available: false` everywhere else rather
 *  than throwing, so the caller asks the same question on every platform. */
/** Whether new versions download in the background (updates.rs). */
export const updateAutoGet = () => invoke<boolean>("update_auto_get");
export const updateAutoSet = (on: boolean) => invoke<void>("update_auto_set", { on });

export const desktopIntegrationStatus = () => invoke<DesktopIntegration>("desktop_integration_status");
export const desktopIntegrationAdd    = () => invoke<DesktopIntegration>("desktop_integration_add");
export const desktopIntegrationRemove = () => invoke<DesktopIntegration>("desktop_integration_remove");
export const taskSendDiffToMain = (id: string) =>
  invoke<{ tracked_files: number; untracked_files: number }>("task_send_diff_to_main", { id });

// ───────────────────────────── spotlight ─────────────────────────────

export const taskSpotlightStart   = (id: string) => invoke<void>("task_spotlight_start",   { id });
export const taskSpotlightStop    = (id: string) => invoke<void>("task_spotlight_stop",    { id });
export const taskSpotlightResync  = (id: string) => invoke<void>("task_spotlight_resync",  { id });
export const taskSpotlightStatus  = ()           => invoke<Record<string, string>>("task_spotlight_status");

/** Copy a dropped file into TMPDIR (sandbox-readable) and return the staged
 *  path. Used when dropping a file onto a sandboxed agent terminal. */
export const terminalStageFile = (taskId: string, src: string) =>
  invoke<string>("terminal_stage_file", { taskId, src });
export const taskFileDiff = (id: string, path: string) => invoke<string>("task_file_diff", { id, path });
/** Both sides of a file diff. `kind` picks the body the diff pane renders:
 *  "text" carries `original`/`modified` for CodeMirror, "image" carries the
 *  base64 of each side (+ `mime`) for an <img>, "binary" carries neither and
 *  only the byte counts are shown. */
export type DiffSides = {
  original: string;
  modified: string;
  original_exists: boolean;
  modified_exists: boolean;
  fp: string;
  kind: "text" | "image" | "binary";
  mime?: string;
  original_data?: string;
  modified_data?: string;
  original_bytes: number;
  modified_bytes: number;
};
export const taskFileDiffSides = (
  id: string,
  path: string,
  scope?: "unstaged" | "staged" | `commit:${string}` | `base:${string}`,
) => invoke<DiffSides>("task_file_diff_sides", { id, path, scope: scope ?? null });
export const taskFileRead = (id: string, path: string) => invoke<string>("task_file_read", { id, path });
/** Read a text file by ABSOLUTE path, outside any task (GH #240). Backs the
 *  read-only tab for a cmd+clicked path that resolves outside the task.
 *  Rejects non-UTF-8, anything over 2 MB, and anything that is not a regular
 *  file, so a binary or a directory surfaces as an error the caller can fall
 *  back on rather than a hung read. There is deliberately NO write twin. */
export const fileReadExternal = (path: string) => invoke<string>("file_read_external", { path });
/** Write an image pasted into a terminal to termic's clipboard dir and get
 *  its absolute path back, to type in the image's place.
 *
 *  The bytes go over as the RAW request body (Tauri sends a Uint8Array as
 *  one), not as a JSON array of numbers, which for a 3 MB screenshot is the
 *  difference between one copy and several million. The backend sniffs the
 *  format from the magic bytes, so there is no extension to pass or to get
 *  wrong. The same directory is mounted read-only into every Docker
 *  container at the identical path, so the path this returns is valid inside
 *  the cage as well as outside it. */
export const clipboardImageSave = (bytes: Uint8Array) => invoke<string>("clipboard_image_save", bytes);
/** Read an image straight off the Mac's clipboard, save it, and get its path.
 *  The ctrl+V twin of `clipboardImageSave`: ctrl+V is not a paste event at
 *  all (it is byte 0x16 down the PTY, and the gesture claude binds its own
 *  image-attach action to), so there are no bytes to hand over and the
 *  pasteboard has to be read natively. Rejects when the clipboard holds no
 *  image, which the caller treats as "forward the keystroke", not an error. */
export const clipboardImageCapture = () => invoke<string>("clipboard_image_capture");
/** Copy a pasted image (a path from clipboardImageCapture/Save) onto a
 *  server; resolves to its path there. */
/** This computer's clipboard image as base64 PNG; rejects when there is none. */
export const clipboardImagePngB64 = () => invoke<string>("clipboard_image_png_b64");
export const serverPasteImage = (server: string, cwd: string, path: string) => invoke<string>("server_paste_image", { server, cwd, path });
/** Read a task image or PDF as base64, for the markdown preview's inline
 *  images or the file-tree preview pane (image/PDF extensions, 20 MB cap).
 *  Member-aware + worktree-contained, same checks as taskFileRead. Pass the
 *  `fp` from a previous successful read as `knownFp` to let the backend skip
 *  the read+encode entirely when the file hasn't changed (`unchanged: true`,
 *  no `mime`/`data`) — the fast path an agent-settle revalidation of every
 *  mounted preview relies on. */
export const taskFileReadBase64 = (id: string, path: string, knownFp?: string) =>
  invoke<{ unchanged: boolean; mime?: string; data?: string; fp: string }>(
    "task_file_read_base64", { id, path, knownFp },
  );
/** The `mtime:len` fingerprint of a previewable file, stat only, no read.
 *  The PDF pane uses it to tell a real rewrite from a routine agent-settle
 *  tick: reloading the `<embed>` costs the reader their page, so the URL only
 *  changes when this string does. `""` means missing or unreadable. */
export const taskFileFp = (id: string, path: string) =>
  invoke<string>("task_file_fp", { id, path });
/** Does a task-relative path exist, and is it a directory? Tolerates a
 *  missing target (returns `{ exists: false, is_dir: false }` rather than
 *  erroring) so the markdown preview's link handler can show a real "not
 *  found" instead of opening a dead tab. */
export const taskPathStat = (id: string, path: string) =>
  invoke<{ exists: boolean; is_dir: boolean }>("task_path_stat", { id, path });
/** A file's addresses on its forge (GH #467): see file_web_links in lib.rs. */
export interface FileWebLinks {
  forge: string;
  branch: string | null;
  branchPushed: boolean;
  defaultBranch: string | null;
  commitPushed: boolean;
  branchUrl: string | null;
  defaultUrl: string | null;
  permalinkUrl: string | null;
}
export const fileWebLinks = (path: string, lines?: [number, number] | null) =>
  invoke<FileWebLinks>("file_web_links", { path, lines: lines ?? null });
export const taskFileWrite = (id: string, path: string, content: string) =>
  invoke<void>("task_file_write", { id, path, content });
/** Would `taskFileWrite` accept this path? False for a file reached through
 *  a link out of the task unless the link lands in a sandbox path the user
 *  granted, always false into the main checkout (its `.claude`) or a member
 *  repo, and false for a missing file. The editor opens a `false` read-only.
 *  Advisory: `taskFileWrite` re-checks. */
export const taskFileWritable = (id: string, path: string) =>
  invoke<boolean>("task_file_writable", { id, path });
export const taskFiles    = (id: string) => invoke<string[]>("task_files", { id });

// ─────────────────────────── scratchpads (GH #244) ───────────────────────────
// Untitled buffers scoped to one task, stored under `<data_dir>/scratch/<taskId>/`
// so nothing ever appears in `git status`. See `ScratchTab` in lib/types.

export type ScratchRecord = {
  id: string;
  title: string;
  syntax?: string;
  order: number;
  created_at: string;
  updated_at: string;
};
/** The task's pads, ordered. Read once when a task's tabs are restored. */
export const scratchList  = (taskId: string) => invoke<ScratchRecord[]>("scratch_list", { taskId });
export const scratchRead  = (taskId: string, id: string) => invoke<string>("scratch_read", { taskId, id });
/** Crash safety, NOT saving: this never clears the tab's dirty dot. Debounced
 *  by the caller and bailed when unchanged (performance.md bear trap 8). */
export const scratchWrite = (taskId: string, id: string, content: string) =>
  invoke<void>("scratch_write", { taskId, id, content });
/** Index-only update. Every field is optional so the debounced title
 *  derivation can't race a syntax pick into a stale value. Pass `syntax: ""`
 *  to clear a manual pick. */
export const scratchSetMeta = (
  taskId: string, id: string,
  meta: { title?: string; syntax?: string; order?: number },
) => invoke<void>("scratch_set_meta", {
  taskId, id,
  title: meta.title ?? null, syntax: meta.syntax ?? null, order: meta.order ?? null,
});
export const scratchDelete = (taskId: string, id: string) =>
  invoke<void>("scratch_delete", { taskId, id });
/** Write the pad's buffer to a task-relative path and drop the pad. ONE
 *  command so promotion resolves its target through the same member-aware
 *  containment checks every other write uses. Rejects an existing target
 *  unless `overwrite`. */
export const scratchPromote = (taskId: string, id: string, relPath: string, overwrite = false) =>
  invoke<void>("scratch_promote", { taskId, id, relPath, overwrite });
export const scratchPromoteTargetExists = (taskId: string, relPath: string) =>
  invoke<boolean>("scratch_promote_target_exists", { taskId, relPath });

// ─────────────────── multi-file scratchpad tree ───────────────────
export const scratchTreeList = (scope: string, projectId?: string | null, rel = "") =>
  invoke<FileEntry[]>("scratch_tree_list", { scope, projectId: projectId ?? null, rel });
export const scratchFileRead = (scope: string, projectId: string | undefined | null, path: string) =>
  invoke<string>("scratch_file_read", { scope, projectId: projectId ?? null, path });
export const scratchFileWrite = (scope: string, projectId: string | undefined | null, path: string, content: string) =>
  invoke<void>("scratch_file_write", { scope, projectId: projectId ?? null, path, content });
export const scratchFileCreate = (scope: string, projectId: string | undefined | null, path: string, isDir: boolean) =>
  invoke<void>("scratch_file_create", { scope, projectId: projectId ?? null, path, isDir });
export const scratchPathRename = (scope: string, projectId: string | undefined | null, path: string, newName: string) =>
  invoke<string>("scratch_path_rename", { scope, projectId: projectId ?? null, path, newName });
export const scratchPathDelete = (scope: string, projectId: string | undefined | null, path: string) =>
  invoke<void>("scratch_path_delete", { scope, projectId: projectId ?? null, path });
export const scratchPathReveal = (scope: string, projectId?: string | null, path = "") =>
  invoke<void>("scratch_path_reveal", { scope, projectId: projectId ?? null, path });
export const scratchCopyToWorkspace = (
  scope: string,
  projectId: string | undefined | null,
  scratchPath: string,
  taskId: string,
  workspaceRel: string,
  overwrite = false,
) =>
  invoke<string>("scratch_copy_to_workspace", {
    scope,
    projectId: projectId ?? null,
    scratchPath,
    taskId,
    workspaceRel,
    overwrite,
  });
export const scratchCopyFromWorkspace = (
  scope: string,
  projectId: string | undefined | null,
  scratchPath: string,
  taskId: string,
  workspaceRel: string,
  overwrite = false,
) =>
  invoke<string>("scratch_copy_from_workspace", {
    scope,
    projectId: projectId ?? null,
    scratchPath,
    taskId,
    workspaceRel,
    overwrite,
  });
// `heal` restores any missing repo-root member symlink while listing the
// root — only worth doing at intentional moments (task launch, manual
// refresh), not on every agent-settle reload, so the caller opts in.
export const taskDirList  = (id: string, rel: string, heal = false) => invoke<FileEntry[]>("task_dir_list", { id, rel, heal });
/** Rename a file/dir in place (new bare name). Returns the new task-relative path. */
export const taskPathRename = (id: string, path: string, newName: string) =>
  invoke<string>("task_path_rename", { id, path, newName });
/** Permanently delete a file/dir (caller confirms first). */
export const taskPathDelete = (id: string, path: string) =>
  invoke<void>("task_path_delete", { id, path });
/** Reveal a file/dir in the OS file manager ("Show in Finder"). */
export const taskRevealPath = (id: string, path: string) =>
  invoke<void>("task_reveal_path", { id, path });
export const taskChanges  = (id: string) => invoke<Changes>("task_changes", { id });
// Fork-style staging: staged/unstaged split per repo + stage/unstage/commit.
export const taskGitStatus = (id: string) => invoke<GitStatus>("task_git_status", { id });
/** One page of committed history for the Graph section (GH #199). `skip` pages
 *  through it (the panel appends), `allBranches` swaps this branch's history
 *  for `--all`. Newest first, `--topo-order` so a branch stays contiguous. */
/** `allBranches` is `--all`; otherwise `refs` names the ones to walk (the
 *  History scope picker's multi-select), and an empty list means HEAD alone.
 *  Refs are allowlisted against the repo's real refs on the Rust side. */
export const taskGitLog = (
  id: string, dirName: string, skip: number, limit: number, allBranches: boolean,
  refs: string[] = [],
  /** Follow only the first parent of each merge, so a merged side branch
   *  collapses into the merge that brought it in ("what landed here, in
   *  order") instead of opening a lane. Ignored under allBranches. */
  firstParent = false,
  /** Literal, case-insensitive message search (`git log --grep`), run over the
   *  whole history rather than over the page already on screen. */
  grep = "",
) => invoke<GitLogPage>("task_git_log", { id, dirName, skip, limit, allBranches, refs, firstParent, grep });
/** Every ref the scope picker may offer: local branches, remote-tracking
 *  branches and tags, freshest first. */
export const taskGitRefs = (id: string, dirName: string) =>
  invoke<GitRef[]>("task_git_refs", { id, dirName });
/** Push the repo's current branch without committing, for the Push button.
 *  Creates the upstream when the branch has none, same as Commit and Push. */
export const taskGitPush = (id: string, dirName: string) =>
  invoke<void>("task_git_push", { id, dirName });
/** Whole-file blame for one editor tab, in one call. Deduped to a commit
 *  table + a per-line index on the Rust side; blames the working tree so the
 *  line numbers line up with the buffer on screen. Async on the Rust side
 *  (a few hundred ms on a big file), and cached per file by `blameCache`. */
export const taskGitBlame = (id: string, path: string) =>
  invoke<BlameFile>("task_git_blame", { id, path });
/** How many commits sit between HEAD and `sha`, i.e. the page `skip` that lands
 *  on it. Lets "show this commit in History" jump straight there instead of
 *  paging forward: on a monorepo the target can be tens of thousands of rows
 *  down, where paging is not slow so much as hopeless. */
export const taskGitCommitOffset = (id: string, dirName: string, sha: string) =>
  invoke<number>("task_git_commit_offset", { id, dirName, sha });
/** One commit in full (subject + body + author + date), for the blame popup's
 *  hover card. Fetched only when a card opens, and cached per sha: a file's
 *  blame can name a hundred-odd commits and the reader looks at one. */
export const taskGitCommitMeta = (id: string, path: string, sha: string) =>
  invoke<GitCommit>("task_git_commit_meta", { id, path, sha });
/** The files one commit touched (merges report against their first parent). */
export const taskGitCommitFiles = (id: string, dirName: string, sha: string) =>
  invoke<GitFile[]>("task_git_commit_files", { id, dirName, sha });
/** Local branch names for a task's repo (host, or a member via dirName). */
export const taskGitBranches = (id: string, dirName: string) =>
  invoke<string[]>("task_git_branches", { id, dirName });
/** Everything differing between `base` and the working tree — History › Compare
 *  (GH #208). `mergeBase` picks three-dot semantics ("what this branch added",
 *  the default) over a literal tip-to-tree diff. */
export const taskGitCompare = (id: string, dirName: string, base: string, mergeBase: boolean) =>
  invoke<GitCompare>("task_git_compare", { id, dirName, base, mergeBase });
/** Local branch names for a project's repo, before any task exists. Feeds the
 *  New Task dialog's auto-numbering of the proposed branch (issue #129). */
export const projectGitBranches = (projectId: string) =>
  invoke<string[]>("project_git_branches", { projectId });
/** Current branch + local/remote refs for a project's repo. Feeds the `+`
 *  menu's "Branch from" picker, which needs remote-tracking refs too (the
 *  project default is one) and so can't use projectGitBranches. */
export const projectBranchContext = (projectId: string) =>
  invoke<BranchContext>("project_branch_context", { projectId });
/** Current branch in a project's main checkout. Returns null for detached
 *  HEAD; unlike projectBranchContext this does not enumerate local/remote refs. */
export const projectGitCurrentBranch = (projectId: string) =>
  invoke<string | null>("project_git_current_branch", { projectId });
/** Fork-style switch: stash local work, checkout `branch`, re-apply the stash. */
export const taskGitCheckout = (id: string, dirName: string, branch: string) =>
  invoke<CheckoutResult>("task_git_checkout", { id, dirName, branch });
/** Bring the branch up to date: from its upstream (`pull`) or from the task's
 *  base branch (`merge` / `rebase`). Fetches first; auto-stashes local work. */
export const taskGitUpdate = (id: string, dirName: string, mode: UpdateMode) =>
  invoke<UpdateResult>("task_git_update", { id, dirName, mode });
/** Run `task_git_update` across the host and every member repo; never aborts
 *  on one repo's failure — each item carries its own result or error. */
export const taskGitUpdateAll = (id: string, mode: UpdateMode) =>
  invoke<UpdateAllItem[]>("task_git_update_all", { id, mode });
/** Branch + upstream + base for the update menu. Resolved on dropdown-open. */
export const taskGitUpdateInfo = (id: string, dirName: string) =>
  invoke<UpdateInfo>("task_git_update_info", { id, dirName });
export const taskStage   = (id: string, dirName: string, paths: string[]) =>
  invoke<void>("task_stage", { id, dirName, paths });
export const taskUnstage = (id: string, dirName: string, paths: string[]) =>
  invoke<void>("task_unstage", { id, dirName, paths });
export const taskCommit  = (id: string, dirName: string, subject: string, body: string, amend: boolean, push: boolean) =>
  invoke<void>("task_commit", { id, dirName, subject, body, amend, push });
export const taskDiscard = (id: string, dirName: string, paths: string[]) =>
  invoke<void>("task_discard", { id, dirName, paths });
// ── forge (PRs / MRs) ──
/** Install + auth status for the forge CLIs (gh / glab / az). Subprocess
 *  probes only, no network (except az's PAT-only profile lookup). */
export const detectForges = () =>
  invoke<ForgeCliStatus[]>("detect_forges");
/** The GitHub rate ledger per host: limits, what is left, termic's own
 *  spend this hour, and whether background polling is paused. `probe`
 *  first seeds unknown hosts from GET /rate_limit (free). Changes also
 *  arrive as `termic://forge-rate-changed`. */
export const forgeRateStatus = (probe = false) =>
  invoke<ForgeRateStatus[]>("forge_rate_status", { probe });
/** Live PR/MR lookup for the task's branch. Hits the network via
 *  the forge CLI - poll at a slow cadence (the pr store owns this). */
export const taskPrStatus = (id: string) =>
  invoke<PrLookup>("task_pr_status", { id, background: false });
/** `taskPrStatus` for a poller rather than a user: null, with nothing
 *  called, while the task's GitHub host is rate-paused (forge_rate.rs). */
export const taskPrStatusBackground = (id: string) =>
  invoke<PrLookup | null>("task_pr_status", { id, background: true });
/** PR status for many tasks in one call (the background poller, so always
 *  rate-gated). GitHub tasks with a PR url share one GraphQL query per host;
 *  the rest take the per-task path. Tasks on a paused host are absent from
 *  the answer. */
export const taskPrStatusBatch = (ids: string[]) =>
  invoke<TaskPrLookup[]>("task_pr_status_batch", { ids });
/** Per-member PR/MR lookups for a multi-repo task - one entry per on-disk
 *  NON-host composition member (the host is `task_pr_status`'s own lookup;
 *  a member whose checkout vanished produces no entry). Same
 *  per-member cost as a task lookup, so it rides inside the pr store's
 *  refresh rather than polling on its own. */
export const taskMemberPrStatus = (id: string) =>
  invoke<MemberPrLookup[] | null>("task_member_pr_status", { id, background: false }).then(r => r ?? []);
/** `taskMemberPrStatus` for a poller: null, with nothing called, while any
 *  member's GitHub host is rate-paused. */
export const taskMemberPrStatusBackground = (id: string) =>
  invoke<MemberPrLookup[] | null>("task_member_pr_status", { id, background: true });
/** Which forge a project's repo is hosted on, or null. Cached in Rust and
 *  network-free, so callers may treat it as cheap. */
export const projectForgeProvider = (projectId: string) =>
  invoke<{ provider: ForgeProvider | null; remote_url: string }>(
    "project_forge_provider", { projectId });
/** Open issues for a PROJECT's repo (the New Task dialog runs before any
 *  task exists). Network-bound via the forge CLI. */
export const projectForgeIssues = (projectId: string, limit?: number, scope?: IssueScope) =>
  invoke<IssueLookup>("project_forge_issues", { projectId, limit: limit ?? null, scope: scope ?? null });

/** Many project lists in one call, answers in order: every GitHub list on
 *  a host is one GraphQL query, the rest take the per-project CLI path.
 *  Each answer is the IssueLookup / PrPickList its single call returns. */
export const projectForgeLists = (queries: (
  | { projectId: string; kind: "issues"; scope: IssueScope; limit: number }
  | { projectId: string; kind: "prs"; scope: PrScope; limit: number }
)[]) =>
  invoke<(IssueLookup | PrPickList)[]>("project_forge_lists", { queries });

/** YOUR open PRs for a project's repo, or one PR by number. See `ForgePr` for
 *  why that is the default list. `scope: "review"` lists the open PRs waiting
 *  on your review instead (GitHub and GitLab; Azure answers an empty list),
 *  and `scope: "open"` the repo's open PRs, newest first. */
export const projectForgePrs = (projectId: string, opts?: { limit?: number; number?: number; scope?: PrScope }) =>
  invoke<PrPickList>("project_forge_prs", {
    projectId, limit: opts?.limit ?? null, number: opts?.number ?? null, scope: opts?.scope ?? null,
  });

/** Fetch a PR's head into a local branch and get its name back, so the
 *  existing check-out-a-branch worktree path can take it from there. */
export const projectGitCheckout = (projectId: string, branch: string) =>
  invoke<{ branch: string; stashed: boolean; conflicted: boolean }>(
    "project_git_checkout", { projectId, branch });

/** `cagedTaskId`: the task id a caged agent's create was given, so Rust
 *  refuses the fetch once that create's request has ended. */
export const projectFetchPrBranch = (
  projectId: string, number: number, headRef: string, crossRepository: boolean, cagedTaskId?: string,
) => invoke<string>("project_fetch_pr_branch", { projectId, number, headRef, crossRepository, cagedTaskId: cagedTaskId ?? null });
/** Push the branch (sets upstream if needed) + create the PR/MR, then
 *  return the fresh lookup. */
export const taskPrCreate = (id: string, title: string, body: string, base: string, draft: boolean) =>
  invoke<PrLookup>("task_pr_create", { id, title, body, base, draft });
/** Every comment on the task's PR/MR, oldest first. Requires the PR
 *  identity to be cached (a status poll or create already ran). */
export const taskPrComments = (id: string) =>
  invoke<PrComment[]>("task_pr_comments", { id, background: false });
/** The comment watcher's read: null while the task's GitHub host is
 *  rate-paused (forge_rate.rs). */
export const taskPrCommentsBackground = (id: string) =>
  invoke<PrComment[] | null>("task_pr_comments", { id, background: true });
/** Forget a wrongly attached PR for good (lookups skip its number). */
export const prUnlink = (taskId: string) => invoke<void>("pr_unlink", { taskId });
export const taskSetPrWatch = (id: string, watch: boolean) =>
  invoke<void>("task_set_pr_watch", { id, watch });
export const taskSetPrCommentsSeen = (id: string, iso: string) =>
  invoke<void>("task_set_pr_comments_seen", { id, iso });
export const taskRunScript= (id: string, which: "setup" | "run" = "run") =>
  invoke<string>("task_run_script", { id, which });
/** Kick off a streaming run. Subscribe to:
 *    `script-output://<id>:<topic-member>:<kind>`  (per-line stdout/stderr)
 *    `script-done://<id>:<topic-member>:<kind>`    (completion)
 *  where `<member>` is empty for the host (single-repo + multi-host
 *  scripts) or the composition member's `dir_name`, hex-encoded for the
 *  event topic because Tauri rejects dots and other punctuation. */
export const taskRunScriptStream = (id: string, kind: "setup" | "run", member?: string) =>
  invoke<void>("task_run_script_stream", { id, kind, member: member ?? null });
/** GH #196 on-the-fly ports: freeze newly configured names into the task's
 *  buffer and return the fresh record. Called right before spawning a tab. */
export const taskEnsureExtraPorts = (id: string) =>
  invoke<Task>("task_ensure_extra_ports", { id });
export const taskStopScript = (id: string, kind: "setup" | "run", member?: string) =>
  invoke<void>("task_stop_script", { id, kind, member: member ?? null });

// ───────────────────────────── ptys ─────────────────────────────

export interface SpawnArgs {
  cwd: string;
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
  rows: number;
  cols: number;
  /** When set, Rust looks up the task and wraps the spawn in its
   *  sandbox (seatbelt + per-task tinyproxy) iff the task
   *  was created with sandbox_enabled. Omit for agent-less PTYs
   *  (e.g. AuxTerminal scratch shell) - those never get sandboxed. */
  task_id?: string;
  /** Agent ID for THIS tab. Can differ from the task's primary
   *  CLI (multi-CLI tabs). Drives which per-agent sandbox allowlist +
   *  host-pattern set the rendered SBPL profile uses. Defaults to the
   *  task's `cli` when omitted. */
  agent_id?: string;
  /** CLI attach/logs targeting (docs/plans/cli.md Phase 2). Deliberately
   *  SEPARATE from `task_id`, which doubles as the sandbox trigger: the
   *  aux shell stays uncaged yet attachable. Omit for setup/run tabs and
   *  ad-hoc shells the CLI cannot address; role-tagged PTYs also retain
   *  an output ring Rust-side for `termic logs`. */
  /** Mirrors Rust's `PtyRole`. `tab_id` is the stable selector `--tab`
   *  resolves to (index and title both move; the tab uuid does not). */
  role?: { task_id: string; tab_id?: string; kind: "agent" | "aux" | "run"; is_default?: boolean };
  /** Mirrors Rust's `PtyOwner`: REPORTING ONLY, read by the Activity
   *  monitor to group rows under their project / task / tab. Set it on
   *  every spawn, including shells and run scripts — unlike `task_id`
   *  (which arms the sandbox) and `role` (which makes the PTY
   *  CLI-addressable and allocates a retention ring), this field has no
   *  behavior attached to it. */
  owner?: { task_id?: string; tab_id?: string; kind: PtyOwnerKind };
  /** A Secrets role for a SHELL spawn (never with `task_id`). Omit for a
   *  plain shell, which then spawns exactly as it always has. */
  shell_secrets?: { task_id: string; tab_id: string; role: string };
  /** This spawn is that task's setup script. Rust decides whether it runs in
   *  the task's cage, uncaged, or not at all (spec/caged-task-spawn). */
  setup_of?: string;
  /** With `setup_of`: the script, unwrapped. An uncaged grant runs only the
   *  script the person approved. */
  setup_script?: string;
}

/** What a PTY is running, for the Activity monitor's icon + fallback label. */
export type PtyOwnerKind = "agent" | "shell" | "aux" | "run" | "setup" | "custom";

/** Sandbox status returned alongside the PTY id - tells the caller
 *  whether the cage actually closed (vs. degraded to "filesystem-only,
 *  no network" because tinyproxy didn't start). Previously surfaced
 *  via a separate event that had a race window between Rust's emit
 *  and the frontend's listener attach. */
export interface SandboxStatus {
  active: boolean;
  proxy_active: boolean;
  warning: string;
}
export interface SpawnResult {
  id: string;
  sandbox: SandboxStatus;
  /** The account this process was actually spawned with, `null` for the
   *  agent's ordinary login (GH #278). Returned by Rust rather than derived
   *  here, because a switch applies on the NEXT spawn and the configured
   *  account therefore names something this process may not be using. */
  account: string | null;
}
export const ptySpawn  = (a: SpawnArgs) => invoke<SpawnResult>("pty_spawn", { args: a });
/** Ordered per PTY: xterm and the IME bridge both write the same PTY, and two
 *  back-to-back `invoke`s are not handled in call order on every platform
 *  (see lib/orderedSend.ts). */
export const ptyWrite  = orderedPerKey((ptyId: string, data: number[]) => invoke<void>("pty_write", { ptyId, data }));
export const ptyResize = (ptyId: string, rows: number, cols: number) => invoke<void>("pty_resize", { ptyId, rows, cols });
export const ptyKill   = (ptyId: string) => invoke<void>("pty_kill", { ptyId });
/** Names of what runs under a PTY's root (macOS; empty elsewhere or when
 *  nothing does), for a restart confirm. */
export const ptyChildren = (ptyId: string) => invoke<string[]>("pty_children", { id: ptyId });

// ── Activity monitor (src-tauri/src/procmon.rs) ────────────────────────
// Sampling is PULL-based: the Activity window's interval is the clock, so
// nothing is measured while the window is closed. Never poll these from
// the main window.

/** One process in a row's subtree. */
export interface ProcChild {
  pid: number;
  label: string;
  cpu_pct: number | null;
  mem_bytes: number;
}

/** One monitored subtree: a PTY we spawned, Termic itself, or one of our
 *  WebKit sidecars. */
export interface ProcRow {
  /** Stable across samples, so sparkline history lines up. */
  key: string;
  kind: PtyOwnerKind | "app" | `webkit-${string}` | string;
  ptyId: string | null;
  taskId: string | null;
  tabId: string | null;
  pid: number;
  /** Process name of the real workload (`sandbox-exec` wrappers skipped). */
  label: string;
  /** null on the first sample of a session: CPU% is a delta and there is
   *  no previous snapshot to diff against yet. Render a dash, never a 0. */
  cpuPct: number | null;
  /** Sum of `phys_footprint` over the subtree (what Activity Monitor calls
   *  "Memory"), NOT an RSS sum, which double-counts shared pages. */
  memBytes: number;
  rssBytes: number;
  procCount: number;
  threads: number;
  cpuMs: number;
  uptimeMs: number;
  /** PTY output bytes/sec: the "who is repainting the screen" signal. */
  outBps: number | null;
  alive: boolean;
  cpuHistory: number[];
  children: ProcChild[];
  /** True once the Rust side overwrote this row with a `docker stats`
   *  query — the host pid it also tracks (the `docker run` client) sits
   *  nearly idle regardless of what the agent inside the container is
   *  doing, so these numbers come from the daemon instead. `children` is
   *  always empty for these rows: the container's real process tree lives
   *  in the daemon's VM, not under the host pid sampled. */
  isDocker: boolean;
}

export interface ProcSnapshot {
  session: number;
  unixMs: number;
  rows: ProcRow[];
  /** What this snapshot cost to take, surfaced in the UI so the monitor's
   *  own overhead is visible rather than assumed. */
  sampleMs: number;
  /** True when the WebKit sidecars could not be attributed to us (the
   *  private responsibility symbol is gone on this macOS). */
  webkitUnavailable: boolean;
}

export const procmonStart  = () => invoke<ProcSnapshot>("procmon_start");
export const procmonSample = (session: number) =>
  invoke<ProcSnapshot>("procmon_sample", { session });
export const procmonStop   = (session: number) => invoke<void>("procmon_stop", { session });
/** Signals are restricted Rust-side to pids inside one of our PTY subtrees. */
export const procmonSignal = (pid: number, signal: "TERM" | "KILL" | "INT" | "STOP" | "CONT") =>
  invoke<void>("procmon_signal", { pid, signal });
/** Open or re-focus the Activity window (a real window, not a modal, so it
 *  keeps updating while you drive the agent it is measuring). */
export const procmonOpenWindow = () => invoke<void>("procmon_open_window");

// The user's login shell ($SHELL, falling back to zsh/bash/fish/sh).
// See lib/loginShell.ts for the cached wrapper used by the terminals.
export const defaultShell = () => invoke<string>("default_shell");
// The bash that runs POSIX command tabs and `.termic.yaml` scripts: plain
// `bash` off Windows, Git for Windows' own bash on Windows.
export const scriptShell = () => invoke<string>("script_shell");

/** Base64 to bytes: the engine's own decoder where it has one (WebKit 18.2+,
 *  Chromium 140+), else atob. */
const fromB64: (s: string) => Uint8Array =
  typeof (Uint8Array as unknown as { fromBase64?: unknown }).fromBase64 === "function"
    ? s => (Uint8Array as unknown as { fromBase64: (s: string) => Uint8Array }).fromBase64(s)
    : s => { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };

/**
 * Listen for PTY output chunks. Rust's `PtyChunk` serializes its bytes as one
 * base64 string, `{ b64 }`: the default `Vec<u8>` encoding was a JSON number
 * per byte, ~3.6x the output and the slowest thing on this path (lib.rs).
 */
export function onPtyData(ptyId: string, cb: (data: Uint8Array) => void): Promise<UnlistenFn> {
  return listen<{ b64: string }>(`pty://${ptyId}`, ev => cb(fromB64(ev.payload.b64)));
}
/** Touch ID for sudo offer (sudo_touchid.rs): `show` flips true when the PTY
 *  sits at a sudo password prompt on a Mac that could use Touch ID for it,
 *  and false once sudo is no longer the foreground job. */
export function onPtySudoTouchId(ptyId: string, cb: (show: boolean) => void): Promise<UnlistenFn> {
  return listen<{ show: boolean }>(`pty-sudo-touchid://${ptyId}`, ev => cb(ev.payload.show));
}
/** Mirror the "offer Touch ID for sudo" pref to Rust. */
export const sudoTouchIdSetOffer = (enabled: boolean) => invoke<void>("sudo_touchid_set_offer", { enabled });
/** Write the bundled enable script and return its path, plus the
 *  `sudo '<path>'` line "Copy command" puts on the clipboard. */
export const sudoTouchIdScript = () => invoke<{ path: string; command: string }>("sudo_touchid_script");
/** Tell Rust this PTY has a listener, so its output may start flowing.
 *  MUST be called right after `onPtyData` resolves: a Tauri event emitted
 *  before `listen()` registers reaches nobody, so a CLI that prints a banner
 *  and one OSC title at startup can lose both and leave a blank terminal.
 *  Rust holds the output until this lands (bounded by a 3s grace). */
export const ptyAttached = (ptyId: string) => invoke<void>("pty_attached", { id: ptyId });
/** Whether a PTY slot is still live (pty_write silently no-ops on a
 *  dead id, so delivery confirmation re-checks with this). */
export const ptyAlive = (ptyId: string) => invoke<boolean>("pty_alive", { id: ptyId });
/** Listen for PTY exit. Rust emits `PtyExit { code: Option<i32> }`. */
/** `restarted`: a server PTY its box ended on a restart onto a new build. */
export function onPtyExit(ptyId: string, cb: (code: number | null, restarted: boolean) => void): Promise<UnlistenFn> {
  return listen<{ code: number | null; restarted?: boolean }>(`pty-exit://${ptyId}`, ev => cb(ev.payload.code, !!ev.payload.restarted));
}

// ───────────────────────────── settings & discovery ─────────────────────────────

export const settingsLoad  = () => invoke<Settings>("settings_load");
export const customizationsOpen = () => invoke<string>("customizations_open");
export const customizationsSetEnabled = (enabled: boolean) =>
  invoke<void>("customizations_set_enabled", { enabled });
/** Where a project's worktrees land with no per-project override, i.e. purely
 *  from the global default tasks path. Placeholder for Repository → Tasks path. */
export const projectTasksPathDefault = (projectId: string) =>
  invoke<string>("project_tasks_path_default", { projectId });
/** Names of the projects a candidate tasks path would break (it resolves onto
 *  or above their repo, so task creation there would be refused). Empty = safe.
 *  Omit `projectId` to check the value as the global default across every
 *  project; pass one to check it as that project's override. */
export const tasksPathConflicts = (path: string, projectId?: string) =>
  invoke<string[]>("tasks_path_conflicts", { path, projectId: projectId ?? null });
/** Raw custom theme files from `~/.config/termic/themes/*.json`. Unvalidated —
 *  run each through customTheme.ts's sanitizeTheme before use. */
export const themesList = () => invoke<CustomThemeFile[]>("themes_list");
/** Ensure + return the custom themes directory (absolute path), for the
 *  picker's "Open themes folder" row. */
export const themesDir  = () => invoke<string>("themes_dir");
/** Ghostty / Warp themes on this machine, translated but unvalidated: run
 *  each through customTheme.ts's sanitizeImport. For the palette's theme list. */
export const themesImports = () => invoke<CustomThemeFile[]>("themes_imports");
/** Save a picked import as a native theme file; resolves to its file stem. */
export const themesSaveImport = (theme: CustomThemeFile) => invoke<string>("themes_save_import", { theme });
export const settingsSave  = (s: Settings) => invoke<void>("settings_save", { s });
export const agentsSave    = (agents: Agent[]) => invoke<void>("agents_save", { agents });
export const discoverRepos = (dir: string) => invoke<DiscoveredRepo[]>("discover_repos", { dir });
/** Hide (`dismissed=true`) or restore (`false`) a discovered repo from the
 *  Add Project picker. Persists to settings; discovery keeps finding it. */
export const discoveryDismiss = (path: string, dismissed: boolean) =>
  invoke<void>("discovery_dismiss", { path, dismissed });
export const detectClis    = () => invoke<CliInfo[]>("detect_clis");

// ───────────────────────────── CLI control plane ─────────────────────
/** Symlink the bundled CLI onto PATH. `system=false` (the on-enable path)
 *  installs into ~/.local/bin with no prompt; `system=true` installs into
 *  /usr/local/bin via an admin prompt, falling back to ~/.local/bin.
 *  Returns a human-readable result line; rejects with an error string. */
export const cliInstallSymlink = (system: boolean) =>
  invoke<string>("cli_install_symlink", { system });

/** Append `~/.local/bin` to PATH in the user's shell startup file.
 *
 *  Offered when the CLI is installed somewhere the shell cannot find it,
 *  which on a stock Mac is the NORMAL case: `/etc/paths` ships
 *  `/usr/local/bin` and not `~/.local/bin`. The alternative route is the
 *  system-wide install, which needs an admin password; this one does not. */
export const cliAddToPath = () => invoke<string>("cli_add_to_path");
/** Where the CLI is installed for this build, the command name
 *  (termic, or termic-dev in a debug build), and whether that location is on
 *  the user's login PATH. */
export const cliInstallStatus  = () => invoke<CliInstallStatus>("cli_install_status");
/** Live MCP endpoint state: the bound URL and the token file's path.
 *  Whether the feature is on comes from `settings.mcp_enabled`, not here. */
export const mcpStatus         = () => invoke<McpStatus>("mcp_status");
/** The endpoint's credential, for the Settings copy affordance ONLY. Fetch
 *  it on click and hand it straight to the clipboard; never put it in
 *  component state or render it. Null when the endpoint is not bound. */
export const mcpToken          = () => invoke<string | null>("mcp_token");
/** Replace the MCP token. Every client holding the old one stops working. */
export const mcpRegenerateToken = () => invoke<void>("mcp_regenerate_token");
/** Register the running endpoint with a client ("claude" | "codex"), so
 *  setup is a button rather than a config block pasted by hand. Resolves
 *  to a human-readable confirmation; rejects with the reason. */
export const mcpInstallClient  = (client: "claude" | "codex") =>
  invoke<string>("mcp_install_client", { client });
// ───────────────────────── LAN peers ─────────────────────────
// Settings > Remote control and the global pairing dialog (docs/peers.md).
// Whether sharing is on comes from `settings.lan_sharing_enabled`.
export const peerStatus        = () => invoke<PeerStatus>("peer_status");
/** Rename this machine as others see it. Empty goes back to the default. */
export const peerSetName       = (name: string) => invoke<void>("peer_set_name", { name });
/** Pair with a nearby id, or an "ip" / "ip:port", in pairing mode, using the
 *  code its screen shows. Resolves once both hold the pair; rejects with a
 *  readable reason (wrong code, not in pairing mode, unreachable). */
export const peerPair          = (target: string, code: string) => invoke<PairingView>("peer_pair", { target, code });
/** Open pairing mode (a fresh code, for 5 minutes) or close it. */
export const peerPairMode      = (open: boolean) => invoke<PairModeView | null>("peer_pair_mode", { open });
/** Ask another machine to show a pairing code; resolves to its name. */
export const peerPairRequest   = (target: string) => invoke<string>("peer_pair_request", { target });
/** Local alias for a paired machine. Empty clears it. */
export const peerRename        = (peer: string, name: string) => invoke<void>("peer_rename", { peer, name });
export const peerSetGrant      = (peer: string, grant: PeerGrant) => invoke<void>("peer_set_grant", { peer, grant });
/** What a paired machine is for, in the user's words; agents read it. */
export const peerSetNote       = (peer: string, note: string) => invoke<void>("peer_set_note", { peer, note });
/** Forget a pairing here and tell the other machine to forget it too. */
export const peerUnpair        = (peer: string) => invoke<void>("peer_unpair", { peer });
/** Ask discovery to look for other machines now. */
export const peerRefresh       = () => invoke<void>("peer_refresh");
export const PEER_CHANGED_EVENT = "peer://changed";
export const PEER_PAIRING_EVENT = "peer://pairing";

export const listMonospaceFonts = () => invoke<string[]>("list_monospace_fonts");
/** Every installed font family, unfiltered — for hiding curated picker
 *  entries whose font isn't installed. See list_font_families in lib.rs
 *  for why this can't reuse the monospace-filtered list. */
export const listFontFamilies = () => invoke<string[]>("list_font_families");
/** True when this debug instance is driven by the e2e automation bridge
 *  (TERMIC_AUTOMATION=1). Always false in release builds. */
export const automationArmed = () => invoke<boolean>("automation_armed");

// ───────────────────────────── misc ─────────────────────────────

import {
  isPermissionGranted as notifIsGranted,
  requestPermission as notifRequest,
  sendNotification as notifSend,
  onAction as notifOnAction,
} from "@tauri-apps/plugin-notification";

// Cached permission state so we don't hit the IPC bridge on every notify.
let notifPermission: "granted" | "denied" | "default" | null = null;

/** Route target carried on a notification's `extra` payload so a click
 *  can jump straight to the originating (task, tab). */
export interface NotifyRoute { taskId: string; tabId: string; }

/** Register a handler for notification clicks. NOTE: tauri-plugin-notification
 *  fires `onAction` ONLY on mobile — the desktop (macOS/Win/Linux) backend has
 *  no click handler at all. So on macOS this never fires; click routing falls
 *  back entirely to the focus-edge heuristic in useAttentionNotifier (app
 *  activation on click). Kept for mobile/future-plugin support; harmless no-op
 *  on desktop. Receives the {taskId, tabId} we stamped into `extra` at send time. */
export async function onNotifyClick(cb: (route: NotifyRoute) => void): Promise<() => void> {
  try {
    const listener = await notifOnAction((n) => {
      const extra = (n as { extra?: Record<string, unknown> }).extra;
      const taskId = extra?.taskId, tabId = extra?.tabId;
      if (typeof taskId === "string" && typeof tabId === "string") cb({ taskId, tabId });
    });
    return () => { try { listener.unregister(); } catch {} };
  } catch {
    return () => {};
  }
}

/** Ask macOS for notification permission. Safe to call repeatedly — once
 *  granted/denied the OS won't re-prompt. Call from a sensible moment
 *  (e.g. when the user enables Desktop notifications in Settings) so the
 *  system dialog appears in context rather than mid-task. */
export async function ensureNotifyPermission(): Promise<boolean> {
  // The e2e build never notifies. On macOS it never could (the unbundled
  // binary has no permission, so this returned false anyway), but Windows
  // needs no permission: every fake agent finishing in a suite run raised a
  // real toast, attributed to "Windows PowerShell", on the desktop of whoever
  // was running it. The specs assert on the unread mark, which is the last
  // decision before this (agent.e2e.ts, "one turn raises one notification").
  if (import.meta.env.VITE_E2E) return false;
  try {
    if (notifPermission === "granted") return true;
    if (await notifIsGranted()) { notifPermission = "granted"; return true; }
    const res = await notifRequest();
    notifPermission = res;
    return res === "granted";
  } catch {
    return false;
  }
}

/** Post an OS notification via tauri-plugin-notification (NOT osascript —
 *  that attributes to "Script Editor" and is silently dropped on modern
 *  macOS). Requests permission on first use. No-op if denied. Pass `route`
 *  so a click jumps to the originating (task, tab) via onNotifyClick. */
export async function notify(
  title: string,
  body: string,
  route?: NotifyRoute,
  opts?: { sound?: boolean | string; attention?: boolean },
): Promise<void> {
  try {
    if (!(await ensureNotifyPermission())) return;
    // Play the completion sound DIRECTLY (afplay) rather than through the
    // notification's `sound` field: mac-notification-sys rides the deprecated
    // NSUserNotification API, which drops the banner sound on modern macOS.
    // The banner stays silent; the sound is decoupled and reliable.
    if (opts?.sound) void playCompletionSound(opts.sound, true);
    notifSend({ title, body, extra: route ? { taskId: route.taskId, tabId: route.tabId } : undefined });
  } catch {
    // Plugin unavailable (e.g. headless) — silently skip.
  }
}

/** The same line to paired phones that are away, sealed to each phone
 *  (src-tauri/src/push.rs). Rust holds back until this computer has gone the
 *  delay for this kind without input (Settings > Notifications, "Notify
 *  paired phones", also settable from a phone). Independent of desktop
 *  notifications. `attention`: a needs-you, not a finished turn. */
export function pushPhones(title: string, body: string, task: string | null, attention: boolean): void {
  if (import.meta.env.VITE_E2E) return;
  invoke("phones_push", { title, body, task, attention, appIdleMs: sinceLastInput() }).catch(() => {});
}

/** The phone-notification delays, [needs you, finished] in seconds (0 right
 *  away, -1 never). One pair per computer, shared with paired phones. */
export const phonesNotifyPrefs = () => invoke<[number, number]>("phones_notify_prefs");
export const phonesSetNotifyPrefs = (attentionS: number, doneS: number) => invoke<void>("phones_set_notify_prefs", { attentionS, doneS });

/** Fire a sample notification with the given sound. Mirrors the shape of a
 *  real agent-finished notification (title "project · task", body
 *  "agent finished") so the preview shows exactly what users will get.
 *  Note: in dev the banner carries the Terminal icon — the notification
 *  plugin attributes unbundled dev binaries to com.apple.Terminal; release
 *  builds show the termic app icon. */
export async function previewCompletionSound(
  soundId?: CompletionSoundId,
  example?: { title?: string; body?: string },
): Promise<void> {
  try {
    // Play directly (afplay) so Preview works regardless of macOS
    // notification-sound settings. respectToggle=false: Preview always plays.
    await playCompletionSound(soundId ?? readCompletionSoundId(), false);
    // Still show a silent sample banner so the user sees the notification
    // shape, but only if notifications are permitted — never block the sound.
    if (await ensureNotifyPermission()) {
      notifSend({
        title: example?.title ?? "project · task",
        body: example?.body ?? "agent finished",
      });
    }
  } catch {
    // Plugin unavailable (e.g. headless) — silently skip.
  }
}

/** Resolve a completion sound and play it directly via afplay (Rust side).
 *  Decoupled from the notification banner because mac-notification-sys drops
 *  the banner sound on modern macOS. No-op off macOS / when the toggle gates
 *  it out / when nothing resolves. */
async function playCompletionSound(sound: boolean | string, respectToggle: boolean): Promise<void> {
  const name = await resolveCompletionSoundValue(sound, respectToggle);
  if (!name) return;
  try { await invoke<void>("play_completion_sound", { name }); } catch {}
}

// macOS resolves notification sounds by NAME via the Library/Sounds search
// path; it never finds our bundled Tauri resources (nested dir in release,
// no .app bundle in dev) and can't decode mp3 anyway. So custom sounds ship
// in the bundle as .caf and get copied into ~/Library/Sounds on first use,
// then referenced by their installed (extension-less) name.
let chooChooInstall: Promise<boolean> | null = null;
function ensureChooChooInstalled(): Promise<boolean> {
  chooChooInstall ??= invoke<void>("install_notification_sound", {
    resource: "resources/sounds/choo_choo.caf",
    fileName: "termic_choo_choo.caf",
  }).then(
    () => true,
    () => { chooChooInstall = null; return false; },  // retry on next use
  );
  return chooChooInstall;
}

async function resolveCompletionSoundValue(
  sound: boolean | string,
  respectToggle: boolean = true,
): Promise<string | undefined> {
  if (!sound) return undefined;
  // The catalog is macOS sound names — on Linux/Windows none resolve, so
  // send no sound key at all and let the platform default apply.
  if (!COMPLETION_SOUND_SUPPORTED) return undefined;
  if (respectToggle && !readCompletionSoundEnabled()) return undefined;
  const selected = typeof sound === "string" ? sound : readCompletionSoundId();
  if (!isCompletionSoundId(selected)) return selected; // explicit macOS name passed through
  // Bundled sound: must be copied into ~/Library/Sounds before its name
  // resolves; fall back to the stock default sound if that fails.
  if (selected === "choo_choo" && !(await ensureChooChooInstalled())) {
    return MACOS_DEFAULT_SOUND;
  }
  return completionSoundMacName(selected);
}

/** An agent's plan for its task (plans.rs, `termic plan`). */
export interface PlanItem { text: string; status: "pending" | "in_progress" | "completed" }
export const plansAll = () => invoke<Record<string, PlanItem[]>>("plans_all");
export const planClear = (taskId: string) => invoke<PlanItem[]>("plans_clear", { taskId });
export const planClearDone = (taskId: string) => invoke<PlanItem[]>("plans_clear_done", { taskId });

/** Files an agent showed the user (shown.rs), by id. */
export interface ShownItem { id: string; name: string; mime: string; size: number; caption: string; at: string }
export interface ShownListing { items: ShownItem[]; hidden: boolean }
export const shownList = (taskId: string) => invoke<ShownListing>("shown_list", { taskId });
export const shownRead = (taskId: string, id: string) => invoke<string>("shown_read", { taskId, id });
export const shownRemove = (taskId: string, id: string) => invoke<void>("shown_remove", { taskId, id });
export const shownHide = (taskId: string, hidden: boolean) => invoke<void>("shown_hide", { taskId, hidden });
/** A copy under its own name, for another app. Resolves to its path. */
export const shownExport = (taskId: string, id: string) => invoke<string>("shown_export", { taskId, id });

export const openPath  = (path: string) => invoke<void>("open_path", { path });
/** The built-in apps this machine has, in menu order, for the title bar's
 *  "open with" picker. Called lazily when the menu opens, never on a render
 *  path: on Linux it walks the login shell's PATH and can block. */
export const openWithApps = () => invoke<ExternalAppInfo[]>("open_with_apps");
/** Open a task's worktree root in one of those apps.
 *
 *  Sends the task ID, never a path: the directory is resolved in Rust from the
 *  task record, so the webview never composes a launcher argument. `taskId` is
 *  camelCase because Tauri camelCases the Rust `task_id` parameter (same as
 *  `scratch_write` below). Rejects when the app has been uninstalled since the
 *  menu last listed it, which is what lets the caller revert the pick. */
export const openWithApp = (key: string, taskId: string) =>
  invoke<void>("open_with_app", { key, taskId });
/** What `openExternalUrl` did: "default" (nothing configured, OS default took
 *  it), "browser" (the configured command took it) or "fallback" (it failed
 *  and the OS default took it). `reason` is set only for "fallback". */
export interface BrowserOpen { used: "default" | "browser" | "fallback"; reason: string | null }
/** Open a web URL, honouring the user's configured browser command (GH #245).
 *  Pass "" for the OS default, which is the pre-#245 code path exactly.
 *  Prefer `openWebUrl` in `lib/previewBrowser.ts`: it adds the fallback toast
 *  so a misconfigured command can never leave a link silently dead. */
export const openExternalUrl = (url: string, browser: string) =>
  invoke<BrowserOpen>("open_external_url", { url, browser });
/** Validate a browser command template for the Settings UI. Rejects an
 *  unparseable template and a launcher that is not on PATH. */
export const browserCommandCheck = (command: string) =>
  invoke<void>("browser_command_check", { command });
/** Reveal an absolute path in the OS file manager (select it on macOS/Windows,
 *  open its parent on Linux). For task-relative paths use taskRevealPath. */
export const revealPath = (path: string) => invoke<void>("reveal_path", { path });
export const bugReportInfo = () =>
  invoke<{ version: string; os: string; crashLog: string | null }>("bug_report_info");
/** Hand an absolute FILE path to the OS default app, falling back to revealing
 *  it when nothing is registered for the extension. Resolves to which of the
 *  two happened; rejects only when neither worked. Unlike openPath it inspects
 *  the launcher's exit status, so it is for files, not URLs. */
export const openFileExternal = (path: string) =>
  invoke<"opened" | "revealed">("open_file_external", { path });
export const homeDir   = () => invoke<string>("home_dir");
/** `$HOME`, fetched at most once per process. The cmd-click path resolver
 *  needs it on every `~/…` click (GH #240) and a home dir cannot change
 *  mid-session, so the round trip is memoized. Resolves to "" if the command
 *  fails, which callers must read as "unknown", never as a real path. */
let homeDirOnce: Promise<string> | null = null;
export const cachedHomeDir = () => (homeDirOnce ??= homeDir().catch(() => ""));
export const pathExists= (path: string) => invoke<boolean>("path_exists", { path });
export const pathIsGitRepo = (path: string) => invoke<boolean>("path_is_git_repo", { path });
/** `git init` + an empty first commit, so a plain folder can host tasks (GH #443). */
export const gitInitRepo = (path: string) => invoke<void>("git_init_repo", { path });
export const logLine   = (msg: string) => invoke<void>("log_line", { msg });
/** Append a line to a named file in the OS temp dir. Used by the ptyDebug
 *  logger in TerminalPane when `localStorage.ptyDebug = "1"`. */
export const ptyDebugAppend = (file: string, line: string) =>
  invoke<void>("pty_debug_append", { file, line });

export type { ChangeFile };

// ─────────────────────────── agent hooks ─────────────────────────────
// One hook in the agent's own global config that reports the moment it is
// blocked on the user. Install and remove each cover BOTH the host config and
// that agent's Docker config dir, so the two can never disagree.
// See docs/agent-hooks.md.

export const agentHooksStatus  = (agentId: string) => invoke<AgentHookStatus>("agent_hooks_status", { agentId });
/** Exactly what an install would write, for the "show me first" disclosure. */
export const agentHooksPlan    = (agentId: string) => invoke<HookPlan>("agent_hooks_plan", { agentId });
export const agentHooksInstall = (agentId: string) => invoke<AgentHookStatus>("agent_hooks_install", { agentId });
export const agentHooksRemove  = (agentId: string) => invoke<AgentHookStatus>("agent_hooks_remove", { agentId });

/** Bring already-installed hooks up to this build's set. Safe to call on every
 *  startup: a no-op unless something we generate actually changed. */
export const agentHooksSync = () => invoke<string[]>("agent_hooks_sync");
/** "Install all hooks": persisted in settings.json. Turning it on installs
 *  for every supported agent on PATH right away and returns those it wired;
 *  every later sync (boot, the Agents page) keeps new agents covered. */
export const agentHooksAutoGet = () => invoke<boolean>("agent_hooks_auto_get");
export const agentHooksAutoSet = (on: boolean) => invoke<string[]>("agent_hooks_auto_set", { on });

// ───────────────────────── config sync ─────────────────────────
// src-tauri/src/config_sync.rs. Every run command takes the window's prefs
// snapshot (src/lib/configSync.ts), because Rust cannot read localStorage.

export const syncStatus = () => invoke<SyncStatus>("sync_status");
export const syncConnect = (url: string) => invoke<SyncConnectInfo>("sync_connect", { url });
export const syncPreview = (folder: string | null, prefs: SyncPrefsSnapshot) =>
  invoke<SyncChange[]>("sync_preview", { folder, prefs });
export const syncBind = (folder: string | null, prefs: SyncPrefsSnapshot) =>
  invoke<SyncRunResult>("sync_bind", { folder, prefs });
export const syncNow = (prefs: SyncPrefsSnapshot) => invoke<SyncRunResult>("sync_now", { prefs });
export const syncLaunchPull = (prefs: SyncPrefsSnapshot) => invoke<SyncRunResult>("sync_launch_pull", { prefs });
/** Sync (pull and push) when the window regains focus, if Rust says one is due.
 *  Several windows can call it; only one sync runs. */
export const syncFocusPull = (prefs: SyncPrefsSnapshot) => invoke<SyncRunResult>("sync_focus_pull", { prefs });
export const syncResolve = (path: string, choice: "local" | "remote", prefs: SyncPrefsSnapshot) =>
  invoke<SyncRunResult>("sync_resolve", { path, choice, prefs });
export const syncLocate = (projectId: string, path: string) => invoke<void>("sync_locate", { projectId, path });
export const syncSkip = (projectId: string, skip: boolean) => invoke<void>("sync_skip", { projectId, skip });
export const syncKeep = (projectId: string) => invoke<void>("sync_keep", { projectId });
export const syncDismissNotices = () => invoke<void>("sync_dismiss_notices");
export const syncDisconnect = () => invoke<void>("sync_disconnect");
export const syncRestoreFolder = (folder: string, prefs: SyncPrefsSnapshot) =>
  invoke<SyncRunResult>("sync_restore_folder", { folder, prefs });

// ───────────── Secrets + broker (lib.rs secrets_* / broker_* commands) ─────────────
// Secrets and roles themselves are Settings fields (settingsSave); project and
// agent defaults ride on projectUpdate / agentsSave. No command returns a
// secret's value.
export const secretProbe = (id: string) =>
  invoke<import("./types").SecretStatus>("secret_probe", { id });
/** Save a pasted value as the Termic-owned Keychain item for `id`, labelled
 *  with the secret's `name`. Write-only. Resolves to the kind it wrote:
 *  "protected" on a signed build, "generic" (login keychain) where the
 *  protected keychain is unavailable. */
export const secretStore = (id: string, name: string, value: string) =>
  invoke<"protected" | "generic">("secret_store", { id, name, value });
/** Whether this build can write the protected (data protection) keychain. */
export const secretsProtectedAvailable = () =>
  invoke<boolean>("secrets_protected_available");
/** The add dialog's cleanup: deletes the Termic-owned item for `id` only
 *  when no SAVED secret has that id (a no-op otherwise, by design). Not a
 *  way to delete a saved secret's item: removing the secret does that. */
export const secretForgetUnsaved = (id: string) =>
  invoke<void>("secret_forget", { id });
export const secretsExposed = () =>
  invoke<import("./types").SecretExposure[]>("secrets_exposed");
/** Env vars agent tabs do not inherit (Settings > Secrets). Names only. */
export const envGuardList = () =>
  invoke<import("./types").KeptOutVar[]>("env_guard_list");
/** Replace the kept-out rules; resolves to the fresh list. */
export const envGuardSave = (rules: import("./types").EnvGuardRule[]) =>
  invoke<import("./types").KeptOutVar[]>("env_guard_save", { rules });
/** One agent's pass-through names (read-modify-write on disk). */
export const agentSetPassEnv = (agentId: string, names: string[]) =>
  invoke<void>("agent_set_pass_env", { agentId, names });
/** role: role id, or "" / null for No secrets (stored as ""). */
export const taskSetRole = (id: string, role: string | null) =>
  invoke<void>("task_set_role", { id, role });
export const brokerCounts = (id: string) =>
  invoke<import("./types").BrokerCounts>("broker_counts", { id });
/** What switching task `id` to `role` (an id, "" for No secrets) would do
 *  to its running agents. Counts only agents that already block the
 *  Keychain, whatever the draft does to the cage: the role reaches exactly
 *  those from their next request. */
export const brokerRolePreview = (id: string, role: string) =>
  invoke<import("./types").RolePreview>("broker_role_preview", { id, role });
export const brokerEvents = (id: string) =>
  invoke<import("./types").BrokerEvents>("broker_events", { id });
export const brokerAllEvents = () =>
  invoke<[string, import("./types").BrokerEvents][]>("broker_all_events");
export const brokerSetPaused = (id: string, paused: boolean) =>
  invoke<void>("broker_set_paused", { id, paused });
/** Save an allow from the popover. `id` is the broker key the row came from
 *  (the task id, or a shell's `shellBrokerKey`, which only takes scope
 *  "role"). scope "task" -> Task.secret_allows, "role" -> `role`'s rule set
 *  for (secret, host), prepended. `role` is the blocked entry's role (what the
 *  spawn ran), required for scope "role" and ignored for "task". Rust also
 *  clears the matching blocked rows. */
export const brokerAllow = (id: string, scope: "task" | "role", secret: string, host: string, rule: import("./types").Rule, role: string | null) =>
  invoke<void>("broker_allow", { id, scope, secret, host, rule, role });
/** Undo of `brokerAllow`: drops that exact rule again. */
export const brokerUnallow = (id: string, scope: "task" | "role", secret: string, host: string, rule: import("./types").Rule, role: string | null) =>
  invoke<void>("broker_unallow", { id, scope, secret, host, rule, role });
/** The broker key of a shell running a role, mirroring Rust's
 *  `broker::shell_key`. Events, counts and pause for that shell live here. */
export const shellBrokerKey = (taskId: string, tabId: string) => `shell:${taskId}:${tabId}`;
/** (task id, tab id) of a shell broker key, null for an agent's (a task id). */
export const parseShellBrokerKey = (key: string): { taskId: string; tabId: string } | null => {
  if (!key.startsWith("shell:")) return null;
  const rest = key.slice("shell:".length);
  const i = rest.indexOf(":");
  return i < 0 ? null : { taskId: rest.slice(0, i), tabId: rest.slice(i + 1) };
};
/** Judge a typed request on `role` (unsaved is fine) with the broker's own
 *  rule walk. `method` is an HTTP verb (`target` a path) or QUERY /
 *  MUTATION name / fetch owner/repo / push owner/repo. Rejects on a request
 *  it cannot parse. */
export interface TestRequestResult { effect: import("./types").RuleEffect; rule_index: number | null; from_fallback: boolean; detail: string }
export const secretsTestRequest = (role: import("./types").Role, secret: string, host: string, method: string, target: string) =>
  invoke<TestRequestResult>("secrets_test_request", { role, secret, host, method, target });
/** gh's logged-in accounts per host, from its non-secret hosts.yml, for the
 *  "Add GitHub secret" preset. Never a token. */
export const secretsGhAccounts = () =>
  invoke<{ host: string; user: string; active: boolean }[]>("secrets_gh_accounts");

/** Whether another app has asked for the accessibility tree (accessibility.rs). */
export const accessibilityRequested = () => invoke<boolean>("accessibility_requested");

// ───────────────────────────── token usage ─────────────────────────────

/** One task (or folder no task owns), agent and model in `token_usage_report`. */
export interface TokenUsageRow {
  /** null: a session no task can be matched to. */
  taskId: string | null;
  taskName: string | null;
  projectName: string | null;
  archived: boolean;
  folder: string;
  agent: string;
  account: string | null;
  model: string;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  sessions: number;
  lastAt: string;
  /** For a session no task owns: the agent's own name for it. */
  sessionTitle: string | null;
}
/** Token spend of the last `hours`, read from the agents' session logs. */
export const tokenUsageReport = (hours: number) => invoke<TokenUsageRow[]>("token_usage_report", { hours });
