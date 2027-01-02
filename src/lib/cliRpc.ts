// Production RPC bridge for the `termic` CLI control socket.
//
// The Rust socket server (src-tauri/src/cli_server.rs) reaches UI-side
// orchestration by emitting `cli-rpc://request` with a correlation id;
// this module runs the handler against the SAME store + recipes the GUI
// uses and replies via the `cli_rpc_result` command (streaming handlers
// additionally emit `cli_rpc_progress` payloads along the way). It is
// NEW hardened code that only borrows the dev automation bridge's
// correlation-id pattern (automation.rs) - the debug bridge itself is
// never armed or reused here, and unlike it, this listener runs in
// RELEASE builds (the whole feature is dead otherwise).
//
// Only these typed handlers exist; there is no eval. An unknown method
// replies with an error, and the server ignores replies whose id is not
// waiting, so nothing can be injected into an in-flight request.
//
// Work-state no longer flows through here: src/lib/cliAgentState.ts
// PUSHES it down to the Rust cache instead (one less moving part, and
// `wait` works even while this webview is busy).

import { openTaskTab } from "@/lib/openTab";
import { fetchPrForReview, checkoutPrInMain, prReviewPrompt } from "@/lib/prReview";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { planTaskMove, type MovePlace } from "@/lib/taskMove";
import { useApp, tabFromPersisted, isUserWatching } from "@/store/app";
import { useUI } from "@/store/ui";
import { taskLabel } from "@/lib/taskLabel";
import { notify } from "@/lib/ipc";
import { agentSendDisposition } from "@/lib/agentSendDisposition";
import { usePrefs } from "@/store/prefs";
import { usePromptLibrary } from "@/store/prompts";
import {
  onPtyData,
  projectAdd,
  ptyAlive,
  projectBranchContext,
  projectGitBranches,
  projectRemove,
  settingsLoad,
  taskCreate,
  taskCreateMulti,
  taskImportWorktree,
  taskOpenRepo,
  taskRename,
  taskSetPinned,
  taskReorder,
  taskSetYolo,
  tasksList,
  taskLinkSpawn,
  taskGroupJoin,
  taskGroupNew,
  taskGroupLeave,
  taskGroupUpdate,
} from "@/lib/ipc";
import { groupMemberByName, nextGroupColor } from "@/lib/taskGroups";
import { startArchive } from "@/lib/archiveTask";
import { withCreateLock } from "@/lib/createLock";
import { markUnattendedSpawn, takeUnattendedSpawn } from "@/lib/unattendedSpawns";
import { reportCliPromptDelivery } from "@/lib/cliPromptReports";
import { agentTabFor, defaultAgentTab, deliverPromptWhenReady, waitForAgentPty } from "@/lib/agentDelivery";
import { deliverMessage } from "@/lib/agentSend";
import { sinceLastInput } from "@/lib/userPresence";
import {
  agentDisplayName, cliSupportsResumeById, isTerminalCli, isTerminalEntry, visibleCliIds,
  workDoneCapable,
} from "@/lib/agents";
import { launchSetupTab, runScriptRpc } from "@/lib/runTabs";
import {
  derivedBranch,
  readNewTaskMode,
  sandboxPins,
  uniqueBranch,
  type NewTaskMode,
} from "@/lib/quickTask";
import { slugify } from "@/lib/utils";
import { checkoutTaskName, remoteNames } from "@/lib/existingBranch";
import { padHandler } from "@/lib/scratchCli";
import { restartAgentForAccount } from "@/lib/accountRestart";
import { setTaskAccount } from "@/lib/serverCredentials";
import { scheduleHandler } from "@/lib/scheduleCli";
import type { CreatedBy, CreateMultiMember, CreateTaskArgs, SandboxMode, Task, TerminalTab } from "@/lib/types";
import {
  collectTaskProps, propKeyProblem, propValueProblem, PROP_KEYS_PER_TAB, type CollectedProp,
} from "@/lib/tabProps";

interface RpcRequest {
  id: string;
  method: string;
  params: unknown;
}

type Progress = (value: unknown) => void;
type Handler = (params: unknown, progress: Progress) => Promise<unknown> | unknown;

// Same rhythm as the proven recipes (agentRace / runPrompt): poll for
// the PTY, wait for the TUI to be ready (lib/agentReady), re-read, then
// type; that sequence lives in lib/agentDelivery.ts. Wall-clock timers
// throughout - never rAF (occluded windows freeze rAF, and for the CLI
// this window is always backgrounded).
const POLL_MS = 150;
/** How long the setup-output forwarder waits for the setup tab's PTY. */
const SETUP_PTY_DEADLINE_MS = 10_000;

// ─────────────────────────── open ────────────────────────────────────

/** Select a task in the UI (window raise is done Rust-side). Loads the
 *  task set first if the store has not seen this id yet (a task created
 *  in another way since the last refresh). */
export async function openTaskHandler(params: unknown): Promise<null> {
  const { taskId, tab } = (params ?? {}) as { taskId?: unknown; tab?: unknown };
  if (typeof taskId !== "string" || !taskId) {
    throw new Error("open_task requires a taskId");
  }
  const app = useApp.getState();
  if (!app.tasks.some(t => t.id === taskId)) {
    await app.loadAll();
  }
  const fresh = useApp.getState();
  if (!fresh.tasks.some(t => t.id === taskId)) {
    throw new Error("no such task");
  }
  if (typeof tab === "string" && tab.trim()) {
    const pick = openTaskTab(taskId, tab);
    // Decoded by cli_server.rs `parse_open_tab_error`.
    if (!pick.ok) throw new Error(`cli_open_tab:${pick.code}: ${pick.error}`);
    return null;
  }
  fresh.setActiveTask(taskId);
  return null;
}

// ─────────────────────────── new ─────────────────────────────────────

export interface NewTaskParams {
  name: string;
  projectId: string;
  agent?: string;
  /** Ordered argv elements pinned to the task's default agent. */
  agentArgs?: string[];
  /** "worktree" | "main"; absent = the GUI's remembered mode. */
  mode?: string;
  base?: string;
  /** EXISTING branch to check out into the new worktree (`new --checkout`):
   *  local, `<remote>/<branch>`, or only on the remote. Forces worktree
   *  mode; with it `base` is only the diff baseline and `name` may be
   *  empty. */
  checkout?: string;
  /** Existing worktree to ADOPT instead of creating one (GH #169,
   *  `new --from`). Path already canonicalized and project-matched by
   *  the server; Rust still validates it is a worktree of this repo. */
  from?: string;
  /** Externally-started session id the agent resumes on first spawn
   *  (GH #169, `new --resume`). Valid with or without `from`; the server
   *  already gated it on the agent's `resume_id_args`. */
  resume?: string;
  sandbox?: string;
  yolo?: boolean;
  /** Named agent account (GH #278), already validated by the server. */
  account?: string;
  open?: boolean;
  prompt?: string;
  promptId?: string;
  /** The task whose agent ran `termic new` / MCP `task_new`, already checked
   *  live by the server. The new task joins its sidebar group. */
  parentTaskId?: string;
  /** The tab id inside `parentTaskId` that initiated the spawn. Recorded so
   *  unqualified child replies route back to that tab. */
  parentTabId?: string;
  /** `termic review` / MCP `task_review` (v21): review this PR. Its head is
   *  fetched and becomes the checkout; the prompt (the server already
   *  resolved the review library prompt into it) gets the PR's details in
   *  front. The server derived `name` as review-pr-<n> when none was given,
   *  unless the caller asked for the PR's branch (`name_from_branch`). */
  pr?: number;
  /** `new --member` (v24): members of a multi-repo project, already resolved
   *  from names, ordered and given their mode by the server against the
   *  disk-read project (a plain-folder member, or any in a main checkout, is
   *  `repo_root`). */
  members?: Pick<CreateMultiMember, "root_path" | "mode">[];
  /** A CAGED agent's create (cli_server.rs `caged_new`): the task id the
   *  server minted, and the fields its policy forced. Rust enforces the same
   *  values against that id at `task_create`, so they are passed on, never
   *  derived here. */
  newTaskId?: string;
  role?: string;
  blockKeychain?: boolean;
  createdBy?: CreatedBy;
  /** A caged create: how its setup runs. "skip": the user chose not to run
   *  it, so no setup tab. Rust refuses an unapproved uncaged setup anyway. */
  setup?: "caged" | "uncaged" | "skip";
}

/** The forced fields of a caged create as `task_create` args, or nothing
 *  for any other create. */
export function cagedArgs(p: NewTaskParams): Pick<CreateTaskArgs, "role" | "sandbox_block_keychain" | "created_by"> {
  if (!p.createdBy) return {};
  return { role: p.role ?? "", sandbox_block_keychain: p.blockKeychain === true, created_by: p.createdBy };
}

/** The main checkout stays uncaged unless explicitly opted in, and
 *  task_open_repo takes the allow-lists verbatim (no Rust-side seed
 *  fallback there), so mirror the New Task dialog's merge of global +
 *  project seeds. */
async function mainCheckoutSandbox(
  projectId: string,
  pins: { sandbox_enabled: boolean; sandbox_mode: SandboxMode },
): Promise<{ enabled: boolean; mode?: SandboxMode; rwPaths: string[]; allowedHosts: string[] }> {
  if (!pins.sandbox_enabled) return { enabled: false, rwPaths: [], allowedHosts: [] };
  const settings = await settingsLoad().catch(() => null);
  const proj = useApp.getState().projects.find(p => p.id === projectId);
  const rwPaths = [
    ...new Set([...(settings?.sandbox_default_rw_paths ?? []), ...(proj?.sandbox_rw_paths ?? [])]),
  ];
  const allowedHosts = [
    ...new Set([
      ...(settings?.sandbox_default_allowed_hosts ?? []),
      ...(proj?.sandbox_allowed_hosts ?? []),
    ]),
  ];
  return { enabled: true, mode: pins.sandbox_mode, rwPaths, allowedHosts };
}

/** Create the task (inside the app-wide create lock) the same way the
 *  GUI would: derived + auto-numbered branch for worktrees, the shared
 *  repo checkout for main mode. */
async function createTask(p: NewTaskParams, mode: NewTaskMode, progress: Progress): Promise<Task> {
  // The creation log the desktop shows (worktree add, file copy, member
  // setup) on setup-output://<id>, forwarded so a phone or the CLI sees it.
  const id = typeof p.newTaskId === "string" && p.newTaskId ? p.newTaskId : crypto.randomUUID();
  const unlisten = await listen<{ line: string }>(`setup-output://${id}`, ev => progress({ createLine: ev.payload.line })).catch(() => null);
  try {
    return await createTaskWithId(id, p, mode);
  } finally {
    unlisten?.();
  }
}

async function createTaskWithId(id: string, p: NewTaskParams, mode: NewTaskMode): Promise<Task> {
  const checkout = checkoutBranchOf(p);
  let name = (p.name ?? "").trim();
  // `new --checkout` may leave the name to us: the branch minus its remote,
  // the same default the New Task dialog's Existing branch mode shows.
  if (checkout && !name) {
    const ctx = await projectBranchContext(p.projectId).catch(() => null);
    name = checkoutTaskName(checkout, ctx ? remoteNames(ctx) : []);
  }
  const cli = typeof p.agent === "string" && p.agent ? p.agent : undefined;
  const pins = sandboxPins(p.sandbox);
  return withCreateLock(async () => {
    // Re-check inside the lock: a GUI create may have raced us here.
    // Read from DISK, not the store - the previous lock holder's
    // loadAll() runs after its lock section releases, so the store can
    // lag a create that already committed.
    const existing = await tasksList().catch(() => useApp.getState().tasks);
    const dup = existing.find(
      t => !t.archived && t.project_id === p.projectId && t.name.toLowerCase() === name.toLowerCase(),
    );
    if (dup) throw new Error(`task "${dup.name}" already exists in this project`);
    const resume = typeof p.resume === "string" && p.resume ? p.resume : undefined;
    const members = membersOf(p);
    if (mode === "repo_root") {
      const sandbox = pins ? await mainCheckoutSandbox(p.projectId, pins) : undefined;
      // yolo is applied after the create (newTaskHandler); no members links every one.
      return taskOpenRepo(p.projectId, cli, name, sandbox, undefined, resume, undefined, p.agentArgs, undefined, members?.map(m => m.root_path));
    }
    if (slugify(name) === "") {
      throw new Error("Task name must contain at least one letter or number.");
    }
    const base_branch = typeof p.base === "string" && p.base.trim() ? p.base.trim() : null;
    // The branch as asked for, never derived or auto-numbered: Rust checks
    // it out as it exists, and an unknown one is an error, not a new branch.
    if (checkout) {
      return taskCreate({
        id,
        project_id: p.projectId,
        name,
        cli,
        agent_args: p.agentArgs,
        base_branch,
        branch: checkout,
        checkout_existing: true,
        resume_session_id: resume,
        ...(pins ?? {}),
        ...cagedArgs(p),
      });
    }
    let branch = derivedBranch(name, usePrefs.getState().branchPrefix);
    // Auto-number past an existing branch, the dialog's behavior
    // (issue #129). Best-effort: on failure the Rust backstop still
    // turns a real collision into a clean error.
    try {
      branch = uniqueBranch(branch, await projectGitBranches(p.projectId));
    } catch {
      // non-git edge or transient git failure; keep the derived branch
    }
    if (members) {
      // Member branch and base stay unset, so Rust falls back to the task
      // branch and each member's own base, as the dialog does.
      return taskCreateMulti({
        id,
        project_id: p.projectId,
        name,
        cli,
        agent_args: p.agentArgs,
        base_branch: base_branch ?? undefined,
        branch,
        members,
        ...(pins ?? {}),
        ...cagedArgs(p),
      });
    }
    return taskCreate({
      id,
      project_id: p.projectId,
      name,
      cli,
      agent_args: p.agentArgs,
      base_branch,
      branch,
      resume_session_id: resume,
      ...(pins ?? {}),
      ...cagedArgs(p),
    });
  });
}

/** The branch `new --checkout` asked for, or undefined for any other create. */
function checkoutBranchOf(p: NewTaskParams): string | undefined {
  return typeof p.checkout === "string" && p.checkout.trim() ? p.checkout.trim() : undefined;
}

/** The members `new --member` asked for, or undefined for any other create
 *  (the server sends null then). */
function membersOf(p: NewTaskParams): NewTaskParams["members"] {
  return Array.isArray(p.members) && p.members.length ? p.members : undefined;
}

/** Turn a review request into an ordinary create: a worktree checks out the
 *  fetched PR branch, the main checkout is switched onto it (refusing when
 *  the switch conflicts, rather than reviewing the wrong tree), and the
 *  prompt gets the PR's details in front. */
async function reviewParams(p: NewTaskParams, n: number): Promise<NewTaskParams> {
  if (!useApp.getState().projects.some(pr => pr.id === p.projectId)) {
    await useApp.getState().loadAll();
  }
  const { pr, branch } = await fetchPrForReview(p.projectId, n, typeof p.newTaskId === "string" && p.newTaskId ? p.newTaskId : undefined);
  const prompt = typeof p.prompt === "string" && p.prompt ? prReviewPrompt(pr, p.prompt) : p.prompt;
  // No name (`name_from_branch`, Termic Remote): the PR's branch, as the
  // Review a PR dialog names it (prReviewTask.startPrReview).
  const name = (p.name ?? "").trim() || branch;
  if (p.mode === "main") {
    const res = await checkoutPrInMain(p.projectId, branch);
    if (res.conflicted) {
      throw new Error(`checking out ${branch} in the main checkout conflicted with local changes; they are stashed, resolve it in Termic or review in a worktree`);
    }
    return { ...p, name, prompt };
  }
  return { ...p, name, prompt, checkout: branch, mode: "worktree" };
}

/** Rust's import refusals cross the string-only RPC error channel with the
 *  `cli_new:<code>:` sentinel (the sendErr pattern), so `--from` misuse
 *  comes back to the CLI as a typed conflict/bad_request instead of a
 *  generic Internal. The classification lives HERE and not in the Rust
 *  error strings themselves because the GUI shows those strings raw. */
function classifyCreateError(e: unknown): Error {
  const msg = String((e as Error)?.message ?? e);
  const code =
    /already (open as a task|exists)/.test(msg) ? "conflict"
    : /not a worktree of this repo|main checkout|does not exist|not a git repo/.test(msg)
      ? "bad_request"
      : null;
  return code ? new Error(`cli_new:${code}: ${msg}`) : e instanceof Error ? e : new Error(msg);
}

/** Adopt an existing worktree as the task (GH #169, `new --from`): no
 *  branch derivation, no file copy, no setup script. Rust owns ALL the
 *  duplicate checks (path, and name including the branch-derived default)
 *  and the name derivation; `resume` seeds the per-cli session id so the
 *  default tab's first spawn composes `resume_id_args` instead of minting
 *  a fresh session. */
async function importTask(p: NewTaskParams): Promise<Task> {
  const name = (p.name ?? "").trim();
  const cli = typeof p.agent === "string" && p.agent ? p.agent : undefined;
  const pins = sandboxPins(p.sandbox);
  return withCreateLock(async () => {
    // Same global+project seed merge the New Task dialog applies.
    const sandbox = pins ? await mainCheckoutSandbox(p.projectId, pins) : undefined;
    try {
      return await taskImportWorktree(
        p.projectId,
        p.from!,
        name || undefined,
        cli,
        sandbox,
        typeof p.resume === "string" && p.resume ? p.resume : undefined,
        undefined, // resume-args override: dialog-only, no CLI flag for it yet
        p.yolo === true ? true : undefined,
        p.agentArgs,
      );
    } catch (e) {
      throw classifyCreateError(e);
    }
  });
}

/** Forward the setup tab's PTY output to the server as progress events
 *  until stopped. The setup tab spawns asynchronously after
 *  launchSetupTab, so this polls for its ptyId first. */
function streamSetupOutput(taskId: string, progress: Progress): () => void {
  let stopped = false;
  let unlisten: UnlistenFn | null = null;
  const decoder = new TextDecoder();
  const deadline = Date.now() + SETUP_PTY_DEADLINE_MS;
  const tick = () => {
    if (stopped) return;
    const tab = (useApp.getState().tabs[taskId] ?? []).find(
      (t): t is TerminalTab => t.type === "terminal" && t.runTab?.kind === "setup",
    );
    if (tab?.ptyId) {
      onPtyData(tab.ptyId, data => {
        if (!stopped) progress({ setupOutput: decoder.decode(data, { stream: true }) });
      })
        .then(u => {
          if (stopped) u();
          else unlisten = u;
        })
        .catch(() => {});
      return;
    }
    if (Date.now() < deadline) window.setTimeout(tick, POLL_MS);
  };
  tick();
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/** Inject the prompt with CONFIRMED delivery reporting. Unlike the
 *  race path's seedPromptWhenReady (which gives up silently), every
 *  exit reports to `cli_prompt_report`, because `new --wait` exit 0
 *  must mean delivered + settled (docs/plans/cli.md, Phase 1). Runs in
 *  the background AFTER the RPC returns; a webview reload kills it,
 *  which the server surfaces as "prompt never delivered". The delivery
 *  itself is lib/agentDelivery.ts, shared with the schedule runner. */
async function injectPromptTracked(
  taskId: string,
  prompt: string,
  promptId: string,
  spawned: boolean,
  tabId?: string,
): Promise<void> {
  const r = await deliverPromptWhenReady(taskId, prompt, spawned, tabId);
  await reportCliPromptDelivery(promptId, r.ok, r.ok ? undefined : r.error);
}

/** The CLI's `termic new`: the GUI's create recipe end to end, plus
 *  setup-output streaming and tracked prompt injection. Returns at
 *  spawn; the server owns all waiting. */
async function newTaskHandler(raw: unknown, progress: Progress): Promise<{ taskId: string; spawned: boolean }> {
  let p = raw as NewTaskParams;
  if (typeof p?.projectId !== "string" || !p.projectId) throw new Error("new_task requires a projectId");
  // A review: the same task the Review a PR dialog makes (lib/prReviewTask),
  // reached through the ordinary create below. Fetched first, so a PR the
  // forge does not know fails before anything exists.
  if (typeof p.pr === "number" && p.pr > 0) p = await reviewParams(p, p.pr);
  const importing = typeof p.from === "string" && !!p.from;
  const checkout = checkoutBranchOf(p);
  // Importing and checking out derive a missing name from the branch.
  if (!importing && !checkout && (typeof p?.name !== "string" || !p.name.trim())) {
    throw new Error("new_task requires a name");
  }
  // Cold launch: the RPC ready-latch can beat loadAll, and an
  // unhydrated store would silently drop the project's sandbox seeds
  // from the merge below. Mirror openTaskHandler's guard.
  if (!useApp.getState().projects.some(pr => pr.id === p.projectId)) {
    await useApp.getState().loadAll();
  }
  // Same live-registry re-check the tab path does: the server gated
  // --resume on its own settings snapshot, and hydration can drift; a
  // seed the spawn would silently ignore must refuse instead.
  if (typeof p.resume === "string" && p.resume) {
    const effective = (typeof p.agent === "string" && p.agent)
      ? p.agent
      : useApp.getState().projects.find(pr => pr.id === p.projectId)?.default_cli ?? "";
    if (!cliSupportsResumeById(effective)) {
      throw new Error(
        `cli_new:unsupported: agent ${effective || "(project default)"} cannot resume a session by id`,
      );
    }
  }
  // Non-git projects cannot host worktrees; the GUI forces the main
  // checkout for them and so do we (the server already rejected an
  // EXPLICIT --worktree with a clear error).
  const nonGit = useApp.getState().projects.find(pr => pr.id === p.projectId)?.non_git === true;
  // The server refuses this first; the store is re-checked because a
  // checkout on a plain folder would otherwise quietly open the main
  // checkout instead.
  if (checkout && nonGit) throw new Error("checkout needs a git repository; this project is a plain folder");
  const members = membersOf(p);
  // A checkout is always a worktree: the branch goes into its own folder.
  // With members the server already settled the mode, and a plain-folder
  // multi-repo host still worktrees its members, so no pin there.
  const mode: NewTaskMode = members
    ? p.mode === "main" ? "repo_root" : "worktree"
    : nonGit
      ? "repo_root"
      : checkout || p.mode === "worktree" ? "worktree" : p.mode === "main" ? "repo_root" : readNewTaskMode();

  const task = importing ? await importTask(p) : await createTask(p, mode, progress);
  // Before anything mounts, so the first spawn composes the flags in.
  // (The import path carried yolo in the create payload itself.)
  if (!importing && p.yolo) await taskSetYolo(task.id, true).catch(() => {});
  // Not swallowed: a task on the wrong account spends the wrong budget.
  if (p.account) await setTaskAccount(task.id, task.cli, p.account, useApp.getState().projects.find(x => x.id === task.project_id)?.server ?? null);
  if (typeof p.prompt === "string" && p.prompt) markUnattendedSpawn(task.id);
  // Before loadAll, so the row appears already inside its group rather than
  // popping into it a beat later. Cosmetic, so a failure (the parent was
  // archived in between, another profile) never fails the create. A parent
  // in another project is linked, not grouped.
  if (typeof p.parentTaskId === "string" && p.parentTaskId) {
    await taskLinkSpawn(
      task.id,
      p.parentTaskId,
      nextGroupColor(useApp.getState().tasks),
      typeof p.parentTabId === "string" && p.parentTabId ? p.parentTabId : null,
    ).catch(() => {});
  }

  await useApp.getState().loadAll();
  useApp.getState().mountTasks([task.id]);
  if (p.open) useApp.getState().setActiveTask(task.id);

  let stopSetupStream: (() => void) | null = null;
  // A multi-repo create runs its members' setup scripts from Rust, never the
  // host's, so it gets no setup tab (the dialog's rule).
  if (!importing && !members && mode === "worktree" && p.setup !== "skip") {
    const launched = await launchSetupTab(task.id, { focus: false }).catch(() => false);
    if (launched) stopSetupStream = streamSetupOutput(task.id, progress);
  }

  const spawned = await waitForAgentPty(task.id);
  stopSetupStream?.();

  if (typeof p.prompt === "string" && p.prompt && typeof p.promptId === "string" && p.promptId) {
    // Deliberately NOT awaited: the RPC replies at spawn; delivery is
    // confirmed through cli_prompt_report, which the server waits on.
    void injectPromptTracked(task.id, p.prompt, p.promptId, spawned);
  }
  return { taskId: task.id, spawned };
}

// ─────────────────────────── send ────────────────────────────────────

interface SendPromptParams {
  taskId: string;
  prompt: string;
  promptId: string;
  resume?: boolean;
  fresh?: boolean;
  wait?: boolean;
  /** Skip the queue (`send --now`): deliver into a busy agent at once. */
  now?: boolean;
  /** Explicit target (GH #138 part 2): a tab ID, already resolved from
   *  the user's `--tab` selector by the server's resolver. The store is
   *  re-checked here because it is ground truth and the server's cache
   *  can trail a just-closed tab. */
  tabId?: string;
  /** Soft tab preference from `spawned_by_tab`: used only when `tabId` is
   *  absent and that tab currently holds a live PTY; falls back to the
   *  default/sole-live rules otherwise. */
  preferredTabId?: string;
  /** With tabId: the tab was created moments ago (`tab -p`) and its
   *  PTY may still be spawning, so a missing PTY means WAIT for it, not
   *  refuse. Never set for plain `send --tab`, where a dead target must
   *  be an error rather than a 20s stall into a lost prompt. */
  spawnPending?: boolean;
}

/** Typed domain failures cross the string-only RPC error channel with a
 *  sentinel prefix ("cli_send:<code>: <message>") the server maps back
 *  onto wire error codes (cli_server.rs parse_send_error). */
function sendErr(code: string, msg: string): Error {
  return new Error(`cli_send:${code}: ${msg}`);
}

function isAgentCliId(cli: string): boolean {
  return cli !== "shell" && cli !== "custom" && !isTerminalCli(cli);
}

/** The task's agent tabs: terminal tabs that actually host an agent CLI
 *  (not the shell, custom-command, registry-terminal, or run/setup
 *  variants the CLI cannot prompt). */
function sendableAgentTabs(taskId: string): TerminalTab[] {
  return (useApp.getState().tabs[taskId] ?? []).filter(
    (t): t is TerminalTab =>
      t.type === "terminal"
      && !t.runTab
      && isAgentCliId(t.cli),
  );
}

/** Prompt a LIVE agent tab. Mid-turn (or behind a queued backlog):
 *  QUEUE, delivered by TerminalPane's drain when the turn ends
 *  (runPrompt.ts's rule); only capable agents queue, since without
 *  detection there is no "turn ended" edge to drain on and the prompt
 *  would sit forever. Idle: deliver now, tracked (injectPromptTracked's
 *  rules, minus the boot settle a fresh spawn needs). Shared by the
 *  default-target and `--tab` targeted paths. */
async function deliverOrQueue(
  p: SendPromptParams,
  tab: TerminalTab,
  capable: boolean,
): Promise<{ mode: string; capable: boolean; tabId: string }> {
  const ptyId = tab.ptyId;
  if (!ptyId) throw new Error("the agent tab lost its PTY before the prompt could be typed");
  // An agent stalled on delegated work (its own loop stopped, subagents or
  // shells still running) takes the prompt now rather than queueing it.
  // And whatever the agent is doing: a user mid-draft in its prompt. Typing
  // now would land inside their unsubmitted text and Enter would send both
  // as one message, so the prompt queues and follows their draft instead.
  // The rule itself is `agentSendDisposition`, pure and unit-tested: it is
  // four flags and the failure mode is a deadlock nobody notices until an
  // agent has been silent for ten minutes.
  const how = agentSendDisposition({
    capable,
    workState: tab.workState,
    delegatedIdle: !!tab.delegatedIdle,
    queued: tab.queue?.length ?? 0,
    composing: !!tab.composing,
    now: !!p.now,
  });
  if (how !== "deliver") {
    useApp.getState().enqueueAgentMessage(p.taskId, tab.id, p.prompt, 1, p.promptId);
    // Delegated-idle with a backlog: nothing is coming to drain it, so release
    // the whole queue back to back, oldest first. Enqueue-then-flush rather
    // than delivering ahead of what was already waiting, which would reorder
    // the conversation to fix a liveness bug.
    if (how === "queue-flush") useApp.getState().flushAgentQueue(p.taskId, tab.id);
    return { mode: how === "queue-flush" ? "queued-flushed" : "queued", capable, tabId: tab.id };
  }
  // A message typed INTO a running turn (`--now`) leaves the turn's state
  // alone: the agent is still working, and calling it idle here would drop
  // its spinner and let the next queued message drain into the same turn.
  // Only that case: a delegated-idle agent is also "working" in the store and
  // has always been reset here, since its own loop has stopped.
  const intoLiveTurn = !!p.now && tab.workState === "working" && !tab.delegatedIdle;
  if (!intoLiveTurn) {
    useApp.getState().patchTab(p.taskId, tab.id, { workState: "idle", unread: null });
  }
  await deliverMessage(ptyId, p.prompt);
  const still = agentTabFor(p.taskId, tab.id);
  const samePty = still?.id === tab.id && still.ptyId === ptyId;
  const alive = samePty && (await ptyAlive(ptyId).catch(() => false));
  if (!alive) {
    throw new Error("the agent PTY exited while the prompt was being typed");
  }
  useApp.getState().patchTab(p.taskId, tab.id, { lastInputAt: Date.now() });
  await reportCliPromptDelivery(p.promptId, true);
  return { mode: "delivered", capable, tabId: tab.id };
}

/** The CLI's `termic send`: prompt the RUNNING agent (queue when it is
 *  mid-turn), or respawn one under --resume/--fresh. Delivery to a
 *  running agent is awaited HERE (mode "delivered" means it landed);
 *  queued and spawned deliveries confirm later via cli_prompt_report,
 *  which the server's --wait blocks on.
 *
 *  Exported for the targeted-send integration test (the newTabHandler
 *  rule): the `--tab` rules interact with the real store's tab set, so
 *  the test must drive the REAL handler, not a re-implementation. */
export async function sendPromptHandler(raw: unknown): Promise<{ mode: string; capable: boolean; tabId: string }> {
  const p = raw as SendPromptParams;
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("send_prompt requires a taskId");
  if (typeof p?.prompt !== "string" || !p.prompt) throw new Error("send_prompt requires a prompt");
  if (typeof p?.promptId !== "string" || !p.promptId) throw new Error("send_prompt requires a promptId");
  const app = useApp.getState();
  if (!app.tasks.some(t => t.id === p.taskId)) await app.loadAll();
  const task = useApp.getState().tasks.find(t => t.id === p.taskId);
  if (!task) throw new Error("no such task");

  const agentTabs = sendableAgentTabs(p.taskId);

  // Explicit target: the id was resolved from a `--tab` selector by the
  // server, but the STORE decides what it is now. Three refusals, each
  // named: the tab is gone, it is not an agent tab (shell/terminal/run
  // tabs are write-only from the CLI by design), or its agent exited.
  if (typeof p.tabId === "string" && p.tabId) {
    if (p.resume || p.fresh) {
      throw sendErr("flags_useless", "--tab targets a tab that is already open; drop --resume/--fresh");
    }
    const targeted = agentTabs.find(t => t.id === p.tabId);
    if (!targeted) {
      const exists = (useApp.getState().tabs[p.taskId] ?? []).some(t => t.id === p.tabId);
      if (exists) {
        throw sendErr(
          "not_sendable",
          "that tab is not an agent tab; only agent tabs are reachable, the rest are write-only from the CLI",
        );
      }
      throw sendErr("unknown_tab", "that tab no longer exists; see `termic status` for the open tabs");
    }
    const capable = workDoneCapable(targeted.cli);
    if (!capable && p.wait) {
      throw sendErr(
        "not_capable",
        `agent "${targeted.cli}" has work-done detection disabled, so --wait has no settle signal. Resend without --wait.`,
      );
    }
    if (p.spawnPending) {
      // `tab -p`: the tab was created moments ago. ALWAYS the tracked
      // spawn route, even when the PTY won the race and is already up:
      // the agent behind it is still booting, and typing now would land
      // in the splash screen instead of the input box (the settle beat
      // injectPromptTracked exists for), i.e. the silently-dropped
      // prompt Phase 1 prevents. waitForAgentPty returns immediately on
      // a live PTY, and the mode is a deterministic "spawned" rather
      // than whichever side of the race this dispatch landed on.
      const spawned = await waitForAgentPty(p.taskId, targeted.id);
      void injectPromptTracked(p.taskId, p.prompt, p.promptId, spawned, targeted.id);
      return { mode: "spawned", capable, tabId: targeted.id };
    }
    if (!targeted.ptyId) {
      throw sendErr(
        "tab_not_live",
        "that tab's agent is not running; open a new tab with `termic tab`, or resend without --tab using --resume",
      );
    }
    return deliverOrQueue(p, targeted, capable);
  }

  const live = agentTabs.filter(t => !!t.ptyId);
  const preferred = typeof p.preferredTabId === "string" && p.preferredTabId
    ? live.find(t => t.id === p.preferredTabId)
    : undefined;
  const target = preferred ?? live.find(t => t.is_default) ?? (live.length === 1 ? live[0] : undefined);
  if (live.length > 1 && !target) {
    throw sendErr(
      "ambiguous",
      "more than one agent is running in this task and none is the default; there is no unambiguous target",
    );
  }

  if (target?.ptyId) {
    if (p.resume || p.fresh) {
      throw sendErr("flags_useless", "an agent is already running in this task; drop --resume/--fresh");
    }
    const capable = workDoneCapable(target.cli);
    if (!capable && p.wait) {
      throw sendErr(
        "not_capable",
        `agent "${target.cli}" has work-done detection disabled, so --wait has no settle signal. Resend without --wait.`,
      );
    }
    return deliverOrQueue(p, target, capable);
  }

  // No running agent: --resume / --fresh are the outs.
  if (!p.resume && !p.fresh) {
    throw sendErr(
      "no_agent",
      "no agent is running in this task. Rerun with --resume to restore the last session, or --fresh to start a new agent without context.",
    );
  }
  // The cli whose capability gates --wait: the actual respawn target's
  // when an exited tab exists (its cli may differ from the persisted
  // default), the persisted default's otherwise.
  // Whether any earlier session exists. With none, a fresh agent and a
  // restarted default tab are the same thing (no context either way), so
  // --fresh restarts the task's own tab instead of adding a second agent
  // beside it (a phone's message to a stopped task did that).
  const hasSession =
    !!task.has_resumable_history
    || (task.persisted_tabs ?? []).some(pt => pt.session_id);
  const freshInPlace = p.fresh && !hasSession;
  const exited = p.resume || freshInPlace
    ? (agentTabs.find(t => t.is_default && !t.ptyId) ?? agentTabs.find(t => !t.ptyId))
    : undefined;
  const mainPersistedAgents = (task.persisted_tabs ?? []).filter(
    pt => !pt.pane_leaf_id && isAgentCliId(pt.cli),
  );
  const durableAgent =
    (typeof p.preferredTabId === "string" && p.preferredTabId
      ? mainPersistedAgents.find(pt => pt.id === p.preferredTabId)
      : undefined)
    ?? mainPersistedAgents.find(pt => pt.is_default)
    ?? mainPersistedAgents[0];
  const spawnCli =
    exited?.cli
    ?? (p.fresh && !freshInPlace
      ? ((task.persisted_tabs ?? []).find(pt => !pt.pane_leaf_id && pt.is_default)?.cli ?? task.cli)
      : (durableAgent?.cli ?? task.cli));
  if (p.wait && !workDoneCapable(spawnCli)) {
    throw sendErr(
      "not_capable",
      `agent "${spawnCli}" has work-done detection disabled, so --wait has no settle signal. Resend without --wait.`,
    );
  }

  let tabId: string | undefined;
  if (p.fresh && !freshInPlace) {
    // A NEW secondary agent tab starts fresh by design (no resume
    // machinery touches it); unattended so a startup update menu can't
    // swallow the injection; focus:false so it never yanks the
    // keyboard from a user mid-typing. Restore the persisted set FIRST
    // (ensureDefaultTab): pre-adding alone would make syncDurableTabs
    // treat every unrestored secondary as closed-and-forgotten, wiping
    // their session ids from disk. "Fresh" is about the NEW agent's
    // context, not about discarding the task's other sessions.
    const s = useApp.getState();
    if ((task.persisted_tabs ?? []).length) {
      s.ensureDefaultTab(p.taskId, task.cli);
    }
    s.mountTasks([p.taskId]);
    const newTabId = crypto.randomUUID();
    s.addTab(
      p.taskId,
      {
        id: newTabId,
        type: "terminal",
        title: agentDisplayName(spawnCli),
        cli: spawnCli,
        unattended: true,
        byAgent: true,
      },
      { focus: false },
    );
    tabId = newTabId;
  } else {
    // --resume: a prior session must exist, else --fresh is the answer.
    if (!hasSession && !freshInPlace) {
      throw sendErr(
        "no_session",
        "this task has no agent session to resume; use --fresh to start a new agent without context",
      );
    }
    if (exited) {
      // The tab is open but its PTY died: programmatic Restart (the
      // exited banner's button). The respawn re-runs the tab's own
      // resume decision; unattended for the injection that follows.
      // Mount too: a STOPPED task keeps its tabs in the store with
      // ptyId cleared, but no TerminalPane is rendered to see the kick
      // until the task is mounted again.
      useApp.getState().mountTasks([p.taskId]);
      useApp.getState().patchTab(p.taskId, exited.id, {
        respawnKick: (exited.respawnKick ?? 0) + 1,
        unattended: true,
      });
      tabId = exited.id;
    } else {
      // No agent tabs at all (task closed, or its main tab X-ed): mark
      // unattended BEFORE hydrating (the new_task rule), then restore
      // or seed the default tab EXPLICITLY. TaskView's own
      // ensureDefaultTab effect only runs on mount, so a task that is
      // already mounted with zero agent tabs would otherwise dead-end
      // (the Sidebar wake path calls it explicitly for the same
      // reason).
      markUnattendedSpawn(p.taskId);
      const s = useApp.getState();
      s.mountTasks([p.taskId]);
      s.ensureDefaultTab(p.taskId, task.cli);
      // Clear any remaining mark when ensureDefaultTab bails (for example on a
      // non-agent strip) so a later manual wake never inherits unattended flags.
      takeUnattendedSpawn(p.taskId);
      let ensured = sendableAgentTabs(p.taskId);
      if (ensured.length === 0) {
        // ensureDefaultTab bails when any main strip tab (e.g. an editor, diff,
        // or shell) is already open; restore the closed durable agent with its
        // original ID/CLI/session/settings if present, and only mint a new
        // UUID when no durable main agent is being restored.
        const hasDefault = (useApp.getState().tabs[p.taskId] ?? []).some(
          t => t.type === "terminal" && (t as TerminalTab).is_default,
        );
        if (durableAgent) {
          const restored = tabFromPersisted(durableAgent, s.agents, true);
          if (p.fresh) delete restored.sessionId;
          if (hasDefault) restored.is_default = false;
          s.addTab(p.taskId, restored, { focus: false });
        } else {
          if (!isAgentCliId(spawnCli)) {
            throw sendErr(
              "no_agent",
              "no agent tab could be created for this task (the configured CLI is not an agent).",
            );
          }
          const legacySession = !p.fresh ? task.agent_session_ids?.[spawnCli] : undefined;
          s.addTab(
            p.taskId,
            {
              id: crypto.randomUUID(),
              type: "terminal",
              title: agentDisplayName(spawnCli),
              cli: spawnCli,
              ...(!hasDefault ? { is_default: true } : {}),
              ...(legacySession ? { sessionId: legacySession } : {}),
              unattended: true,
            },
            { focus: false },
          );
        }
        ensured = sendableAgentTabs(p.taskId);
      }
      const preferredTarget = typeof p.preferredTabId === "string" && p.preferredTabId
        ? ensured.find(t => t.id === p.preferredTabId)
        : undefined;
      const chosen =
        preferredTarget
        ?? (durableAgent ? ensured.find(t => t.id === durableAgent.id) : undefined)
        ?? ensured.find(t => t.is_default)
        ?? ensured[0];
      if (!chosen) {
        throw sendErr("no_agent", "no agent tab could be created for this task.");
      }
      tabId = chosen.id;
    }
  }

  const targetTabId = tabId;
  const spawned = await waitForAgentPty(p.taskId, targetTabId);
  // Deliberately NOT awaited (the new_task rule): the RPC replies at
  // spawn; delivery confirms through cli_prompt_report.
  void injectPromptTracked(p.taskId, p.prompt, p.promptId, spawned, targetTabId);
  return { mode: "spawned", capable: workDoneCapable(spawnCli), tabId: targetTabId };
}

// ─────────────────────────── wake ────────────────────────────────────

/** Start a task's stopped agent in its last session, with no prompt: what
 *  a paired computer needs when it opens that agent's terminal (the host
 *  answered "not running" and Reopen could only ask again). The respawn
 *  steps `send --resume` takes, minus the injection; a task with no
 *  session gets its default tab's own decision (a fresh agent). */
export async function wakeAgentHandler(params: unknown): Promise<{ running: boolean }> {
  const taskId = (params as { taskId?: unknown })?.taskId;
  if (typeof taskId !== "string" || !taskId) throw new Error("wake_agent requires a taskId");
  const task = useApp.getState().tasks.find(t => t.id === taskId);
  if (!task || task.archived) throw new Error("no such task");
  const agentTabs = sendableAgentTabs(taskId);
  const running = agentTabs.find(t => t.ptyId);
  if (running) return { running: true };
  const exited = agentTabs.find(t => t.is_default && !t.ptyId) ?? agentTabs.find(t => !t.ptyId);
  // Unattended, as `send --resume` starts it: a phone or another computer
  // woke it, and nobody at this Mac answers a startup update prompt, which
  // would leave the phone on "Starting" with the agent never at its prompt.
  useApp.getState().mountTasks([taskId]);
  if (exited) {
    useApp.getState().patchTab(taskId, exited.id, { respawnKick: (exited.respawnKick ?? 0) + 1, unattended: true });
  } else {
    markUnattendedSpawn(taskId);
    useApp.getState().ensureDefaultTab(taskId, task.cli);
    takeUnattendedSpawn(taskId);
  }
  return { running: await waitForAgentPty(taskId, exited?.id) };
}

// ─────────────────────────── stop ────────────────────────────────────

/** Stop a task as the sidebar's Stop does: leave its view, unmount it, clear
 *  its tabs' live fields. `termic stop` (and a phone's or another computer's
 *  Stop) only killed the PTYs, so a task open here kept its tab on the
 *  exited banner and read as running; a Reopen then added a second tab. */
async function stopTaskHandler(params: unknown): Promise<null> {
  const taskId = (params as { taskId?: unknown })?.taskId;
  if (typeof taskId !== "string" || !taskId) throw new Error("stop_task requires a taskId");
  useApp.getState().stopTask(taskId);
  return null;
}

// ─────────────────────────── archive ─────────────────────────────────

/** The GUI's archive flow minus its confirm dialog (the CLI confirms on
 *  its own tty). PTY kill already happened Rust-side. */
async function archiveTaskHandler(params: unknown): Promise<null> {
  const taskId = (params as { taskId?: unknown })?.taskId;
  if (typeof taskId !== "string" || !taskId) throw new Error("archive_task requires a taskId");
  const app = useApp.getState();
  if (!app.tasks.some(t => t.id === taskId)) await app.loadAll();
  if (!useApp.getState().tasks.some(t => t.id === taskId)) throw new Error("no such task");
  // skipScripts: a sandboxed agent's archive (its task's archive script is
  // agent-written and would run uncaged).
  await startArchive(taskId, false, (params as { skipScripts?: unknown }).skipScripts === true);
  return null;
}

// ─────────────────────────── projects ────────────────────────────────

async function projectAddHandler(params: unknown): Promise<{ projectId: string }> {
  const p = params as { path?: unknown; nonGit?: unknown };
  if (typeof p?.path !== "string" || !p.path) throw new Error("project_add requires a path");
  const project = await projectAdd(p.path, p.nonGit === true);
  await useApp.getState().loadAll();
  return { projectId: project.id };
}

async function projectRemoveHandler(params: unknown): Promise<null> {
  const projectId = (params as { projectId?: unknown })?.projectId;
  if (typeof projectId !== "string" || !projectId) throw new Error("project_remove requires a projectId");
  const app = useApp.getState();
  // The active task is about to be archived with its project.
  const active = app.tasks.find(t => t.id === app.activeTaskId);
  if (active?.project_id === projectId) app.setActiveTask(null);
  await projectRemove(projectId);
  await useApp.getState().loadAll();
  return null;
}

// ─────────────────────────── rename ──────────────────────────────────

/** Rename a task's label and refresh the store so the sidebar shows it
 *  immediately. Duplicate/empty validation lives in the Rust task_rename
 *  command (shared with the GUI flow); its error message propagates back
 *  over the RPC as-is. Serialized behind the create lock: task_rename's
 *  duplicate check is load-then-save, and a create landing inside that
 *  window could mint the same-name twin the check exists to refuse. */
async function renameTaskHandler(params: unknown): Promise<null> {
  const p = params as { taskId?: unknown; name?: unknown };
  const taskId = p?.taskId;
  const name = p?.name;
  if (typeof taskId !== "string" || !taskId) throw new Error("rename_task requires a taskId");
  if (typeof name !== "string" || !name.trim()) throw new Error("rename_task requires a name");
  await withCreateLock(async () => {
    await taskRename(taskId, name);
    await useApp.getState().loadAll();
  });
  return null;
}

/** `termic pin` (and MCP `task_pin`, and a remote client's Pin): the row's
 *  Pin, store first so the row moves at once, then the file. */
async function pinTaskHandler(params: unknown): Promise<null> {
  const p = params as { taskId?: unknown; pinned?: unknown };
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("pin_task requires a taskId");
  if (typeof p?.pinned !== "boolean") throw new Error("pin_task requires pinned");
  const { taskId, pinned } = p as { taskId: string; pinned: boolean };
  useApp.getState().setTaskPinned(taskId, pinned);
  try {
    await taskSetPinned(taskId, pinned);
  } catch (e) {
    useApp.getState().setTaskPinned(taskId, !pinned);
    throw e;
  }
  return null;
}

/** `termic move` (and MCP `task_move`): reorder a task in its project's
 *  sidebar list, the way a drop does: the store first (the row moves now),
 *  then `task_reorder` with the project's ids in display order. The server
 *  resolved both tasks and checked they share a project. */
export async function moveTaskHandler(params: unknown): Promise<{ position: number; of: number }> {
  const p = params as { taskId?: unknown; before?: unknown; after?: unknown; edge?: unknown };
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("move_task requires a taskId");
  const place: MovePlace | null =
    typeof p.before === "string" ? { before: p.before }
    : typeof p.after === "string" ? { after: p.after }
    : p.edge === "top" || p.edge === "bottom" ? { edge: p.edge }
    : null;
  if (!place) throw new Error("move_task requires before, after or edge");
  const all = useApp.getState().tasks;
  const me = all.find(t => t.id === p.taskId);
  if (!me || me.archived) throw new Error("cli_move:not_found: that task is not in the sidebar");
  const rows = all.filter(t => t.project_id === me.project_id && !t.archived);
  const plan = planTaskMove(rows, me.id, place);
  if ("error" in plan) throw new Error(`cli_move:refused: ${plan.error}`);
  const byId = new Map(rows.map(t => [t.id, t]));
  let k = 0;
  const next = all.map(t => (t.project_id === me.project_id && !t.archived ? byId.get(plan.ids[k++])! : t));
  if (next.some((t, i) => t !== all[i])) {
    useApp.setState({ tasks: next });
    try {
      await taskReorder(plan.ids);
    } catch (e) {
      void useApp.getState().loadAll();
      throw e;
    }
  }
  return { position: plan.ids.indexOf(me.id) + 1, of: plan.ids.length };
}

/** `termic group --name/--color` (and MCP `task_group`). A key that is ABSENT
 *  leaves that property as it is; `name: ""` returns the group to following
 *  its lead's name. A task in no group founds a group of one around itself
 *  first, coloured like any founding, so an orchestrator can name its group
 *  before it spawns anyone. The server validated the colour key.
 *
 *  Unless `joinByName` is set AND the project already has a group with that
 *  name: then the ungrouped task joins it (`groupMemberByName`). The server
 *  sets it only for a caller OUTSIDE any task, which has no parent for its
 *  tasks to group under, so the name is how it says "these belong together"
 *  (founding per call gave it two groups with one name and two colours).
 *
 *  An agent inside a task never joins by name. It used to: two orchestrators
 *  in one project that both called their batch "Review", or one whose name
 *  matched a group still following a lead task of that name, were merged, and
 *  every task the second one launched afterwards landed in the first one's
 *  group. Absent means false, so a caller that does not say is not merged.
 *  A task already in a group is renamed, never moved by a name.
 *
 *  `join` (another task's id) and `leave` are the explicit moves, the CLI's
 *  `group --join` / `--leave`: the same calls as the sidebar's Move to group
 *  and Remove from group. The server has already checked the two tasks share
 *  a project and that nothing else rides along. */
export async function setTaskGroupHandler(params: unknown): Promise<null> {
  const p = params as { taskId?: unknown; name?: unknown; color?: unknown; joinByName?: unknown; join?: unknown; leave?: unknown };
  const taskId = p?.taskId;
  const joinByName = p?.joinByName === true;
  if (typeof taskId !== "string" || !taskId) throw new Error("set_task_group requires a taskId");
  if (typeof p.join === "string" && p.join) {
    const target = p.join;
    await withCreateLock(async () => {
      // A target in no group leads a new one: give it a colour of its own,
      // as founding one any other way does.
      const all = useApp.getState().tasks;
      const fresh = !all.find(t => t.id === target)?.group;
      await taskGroupJoin(taskId, target, fresh ? nextGroupColor(all) : null);
      await useApp.getState().loadAll();
    });
    return null;
  }
  if (p.leave === true) {
    await withCreateLock(async () => {
      await taskGroupLeave(taskId);
      await useApp.getState().loadAll();
    });
    return null;
  }
  const name = typeof p.name === "string" ? p.name.trim() : undefined;
  const color = typeof p.color === "string" && p.color ? p.color : undefined;
  if (name === undefined && color === undefined) return null;
  await withCreateLock(async () => {
    const app = useApp.getState();
    if (!app.tasks.some(t => t.id === taskId)) await app.loadAll();
    const all = useApp.getState().tasks;
    const task = all.find(t => t.id === taskId);
    if (!task) throw new Error("no such task");
    if (!task.group) {
      const peer = name && joinByName ? groupMemberByName(all, task.project_id, name, taskId) : undefined;
      if (peer) {
        await taskGroupJoin(taskId, peer.id);
        await useApp.getState().loadAll();
        // Joined a group that already has this name and a colour of its
        // own. Only an explicit colour is still something to apply.
        if (color === undefined) return;
      } else {
        await taskGroupNew(taskId, color ?? nextGroupColor(all));
        await useApp.getState().loadAll();
      }
    }
    const g = useApp.getState().tasks.find(t => t.id === taskId)?.group;
    if (!g) throw new Error("the task's group could not be read back");
    await taskGroupUpdate(
      g.id,
      name !== undefined ? name || null : g.name ?? null,
      color ?? g.color ?? null,
    );
    await useApp.getState().loadAll();
  });
  return null;
}

// ─────────────────── registry view shared by tab + agents ────────────
//
// ONE definition of "can I open a tab with this?", so `termic agents` cannot
// advertise something `termic tab` then refuses. Both read the same cached
// registry + detection the "+" menu does; detection is a login-shell probe per
// agent, so re-running it per call would put hundreds of ms on a hot path.

interface RegistryEntry {
  id: string;
  kind: string;
  enabled: boolean;
  installed: boolean | null;
  usable: boolean;
  accounts: string[];
  default_account: string | null;
  /** The name each account is shown by, where it was renamed (the account
   *  itself keeps its name: config and `--account` are keyed by it). */
  account_labels?: Record<string, string>;
}

function registryView(): RegistryEntry[] {
  const app = useApp.getState();
  const detected = app.detectedClis;
  const detectionRan = Object.keys(detected).length > 0;
  const usableAgents = visibleCliIds(app.agents.map(a => a.id), app.agents, detected);
  return app.agents.map(a => {
    const terminal = isTerminalEntry(a);
    const enabled = !a.disabled;
    // `null` means detection has not run, which is NOT "not installed" and
    // must not be rendered as a cross.
    const installed = !detectionRan || terminal ? null : (detected[a.id]?.found ?? null);
    return {
      id: a.id,
      kind: terminal ? "terminal" : "agent",
      enabled,
      installed,
      // Terminal entries have nothing to detect; agents defer to the same
      // visibleCliIds the "+" menu filters on.
      usable: terminal ? enabled : usableAgents.has(a.id),
      accounts: a.accounts ?? [],
      default_account: a.default_account ?? null,
      ...(a.account_labels && Object.keys(a.account_labels).length ? { account_labels: a.account_labels } : {}),
    };
  });
}

/** Hydrate what `registryView` reads, for callers that can arrive before the
 *  app has finished booting.
 *
 *  BOTH maps matter, and they fail differently. An empty `agents` makes
 *  `termic agents` answer "No agents configured." with exit 0, a lie a script
 *  cannot tell from a genuinely empty registry. An empty `detectedClis` is
 *  worse for `tab`: `visibleCliIds` treats "detection has not run" as "assume
 *  everything is present" (agents.ts), so every enabled agent reports
 *  `usable: true, installed: null` and `--agent <uninstalled>` is ACCEPTED,
 *  failing later when the PTY dies on exec. `refreshClis` normally fires from
 *  App.tsx, but `termic tab` auto-launches the app and can win that race. */
async function ensureRegistryHydrated(): Promise<void> {
  const s = useApp.getState();
  await Promise.all([
    s.agents.length === 0 ? s.loadAll() : Promise.resolve(),
    // Best-effort: a detection failure must not take down the verb. Falling
    // back to the permissive view is the pre-existing behavior.
    Object.keys(s.detectedClis).length === 0
      ? s.refreshClis().catch(() => {})
      : Promise.resolve(),
  ]);
}

async function listAgentsHandler(): Promise<{ agents: RegistryEntry[] }> {
  await ensureRegistryHydrated();
  return { agents: registryView() };
}

// ─────────────────────────── prompt library (Phase 4) ────────────────

/** The prompt library, live: what `-P/--library` and `termic prompts`
 *  resolve against. Bodies ride along so the server's selector resolver
 *  can substitute them without a second round-trip; the LIST path asks
 *  for `bodies: false` (it discards them, and the builtins alone are
 *  ~16 KB per call) and gets empty strings in the field, keeping the
 *  shape stable. Reading the store at request time is the whole design:
 *  user overrides/renames/deletions are always current, deleted
 *  builtins do not exist, and unedited builtins keep tracking the
 *  shipped defaults (docs/plans/cli.md, Phase 4). The store hydrates
 *  from localStorage at module import, so there is no cold-launch race
 *  to guard. */
// Exported for the vitest spec: the shape below is what the Rust
// resolver deserializes, so a drift here must go red in a test.
export function listPromptsHandler(params?: unknown): {
  prompts: {
    id: string; title: string; body: string;
    builtin: boolean; enabled: boolean; modified: boolean;
    /** Labelled "Code review": what `termic review` picks without -P. */
    review: boolean;
    /** Every label, the built-in one as `code-review`. */
    labels: string[];
  }[];
} {
  const bodies = (params as { bodies?: unknown })?.bodies !== false;
  return {
    prompts: usePromptLibrary.getState().prompts.map(p => ({
      id: p.id,
      title: p.title,
      body: bodies ? p.body : "",
      builtin: p.builtin,
      enabled: p.enabled,
      modified: p.modified,
      review: p.forReview,
      labels: p.labels,
    })),
  };
}

// ─────────────────────────── new_tab (GH #138) ───────────────────────

interface NewTabParams {
  agentArgs?: string[];
  taskId: string;
  /** "agent" | "terminal" | "shell" | "default" */
  kind: string;
  /** Registry id, for the agent and terminal kinds. */
  id?: string;
  /** Externally-started session id the new tab's agent resumes (GH #169,
   *  `tab --resume`). Agent kind only. */
  resume?: string;
  /** `tab --title` (GH #331): set as a user rename. Already trimmed and
   *  vetted for shape by the server; uniqueness is checked here. */
  title?: string | null;
}

/** Typed tab-title failures (GH #331), same sentinel scheme as
 *  `closeTabErr` (decoded by cli_server.rs `parse_tab_title_error`). */
function tabTitleErr(code: string, msg: string): Error {
  return new Error(`cli_tab_title:${code}: ${msg}`);
}

/** Refuse a title that another strip tab of the task already answers to
 *  as a `--tab` selector. Mirrors cli_server.rs `resolve_tab_selector_with`
 *  exactly: strip = terminal tabs outside split panes, each matched by its
 *  title (`title || cli`, as computeTabState reports it) OR its cli id,
 *  case-insensitive. A looser check here would let a title through that
 *  the selector then calls ambiguous. */
function assertTabTitleFree(taskId: string, title: string, selfId?: string): void {
  const needle = title.toLowerCase();
  const strip = (useApp.getState().tabs[taskId] ?? [])
    .filter((t): t is TerminalTab => t.type === "terminal" && !t.paneId);
  const clash = strip.findIndex(t =>
    t.id !== selfId
    && ((t.title || t.cli).toLowerCase() === needle || t.cli.toLowerCase() === needle));
  if (clash >= 0) {
    const t = strip[clash];
    throw tabTitleErr(
      "conflict",
      `tab [${clash + 1}] (${t.title || t.cli}, ${t.cli}) already answers to "${title}" as a --tab selector; pick another title`,
    );
  }
}

/**
 * Open a tab inside a running task: the "+" menu as an RPC.
 *
 * Validation is the part with no GUI equivalent. The menu simply HIDES a
 * disabled or uninstalled agent (visibleCliIds), but a CLI caller has no menu
 * to look at, so an unusable id has to come back as an error naming the ids
 * that would work, rather than a tab whose PTY dies on exec.
 *
 * Deliberately does NOT focus the new tab. A shell command should not yank the
 * user's view mid-work, the same reasoning that keeps `--headless` from
 * stealing a window; the GUI's "+" focuses because a human just clicked it.
 */
// Exported for the store-sequence test: the ordering rules below are
// invisible in this function's own code (they are properties of addTab /
// syncDurableTabs), so the test has to drive the REAL handler. A test that
// re-implements the sequence passes against a copy of the bug.
export async function newTabHandler(raw: unknown): Promise<{
  taskId: string; tabId: string; cli: string; title: string;
}> {
  const p = raw as NewTabParams;
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("new_tab requires a taskId");
  const app0 = useApp.getState();
  if (!app0.tasks.some(t => t.id === p.taskId)) await app0.loadAll();
  // Same cold-launch race as `agents`, and it decides an ACCEPT/REJECT here
  // rather than a display value: without detection every enabled agent looks
  // usable, so an uninstalled --agent slips through and dies at exec.
  //
  // Skipped for `shell`, which validates nothing against the registry.
  // Hydration runs a login-shell PATH probe per agent, so doing it there
  // would race App.tsx's own refreshClis to no purpose.
  if (p.kind !== "shell") await ensureRegistryHydrated();
  const app = useApp.getState();
  const task = app.tasks.find(t => t.id === p.taskId);
  if (!task) throw new Error(`unknown task ${p.taskId}`);
  if (task.archived) throw new Error(`task ${task.name} is archived`);

  if (p.agentArgs !== undefined && (!Array.isArray(p.agentArgs)
    || p.agentArgs.some(arg => typeof arg !== "string"))) {
    throw new Error("agentArgs must be an array of argv strings");
  }
  if (p.agentArgs?.length && p.kind !== "agent") {
    throw new Error("tab launch arguments require an explicit agent");
  }
  const registry = app.agents;
  let cli: string;
  // Extra tab fields a kind may need (a custom task's launch command).
  let extra: Record<string, unknown> = {};
  switch (p.kind) {
    case "shell":
      cli = "shell";
      break;
    case "default": {
      cli = task.cli;
      // A custom-command task's tab carries its launch command; without it
      // TerminalPane spawns a bare login shell that STILL gets task_id, i.e.
      // a caged terminal the user types into. That is the exact shape #32
      // removed, and the "+" menu cannot produce it because it never offers
      // `custom`.
      if (cli === "custom") {
        const cmd = (task as { custom_command?: string | null }).custom_command;
        if (!cmd) throw new Error("this task has no launch command to reuse; pass --agent or --shell");
        extra = { command: cmd };
        break;
      }
      // Validated like an explicit --agent: otherwise `termic tab <task>`
      // happily opens a disabled or uninstalled agent whose PTY dies on exec,
      // while `--agent <same id>` refuses it. One verb, two answers.
      //
      // The shell short-circuit is live, not defensive: shell TASKS exist
      // (NewTaskDialog's no-agent "Terminal" fallback persists cli="shell"),
      // and the registry has no shell entry, so validating it like an agent
      // would refuse every shell task's default tab as "not usable".
      if (cli !== "shell" && !registryView().some(e => e.id === cli && e.usable)) {
        throw new Error(
          `the task's agent is not usable: ${cli}. Enable or install it, or pass `
          + "--agent/--shell (see `termic agents`)",
        );
      }
      break;
    }
    case "agent": {
      if (!p.id) throw new Error("new_tab agent kind requires an id");
      const view = registryView();
      if (!view.some(e => e.id === p.id && e.kind === "agent" && e.usable)) {
        const known = registry.find(a => a.id === p.id);
        const why = !known ? "unknown agent"
          : known.disabled ? "agent is disabled in Settings"
          : isTerminalEntry(known) ? "that is a custom terminal, use --terminal"
          : "agent is not installed (not found on PATH)";
        const usable = view.filter(e => e.kind === "agent" && e.usable).map(e => e.id).sort();
        throw new Error(
          `${why}: ${p.id}. Available: ${usable.join(", ") || "none"} (see \`termic agents\`)`,
        );
      }
      cli = p.id;
      // The server already gated --resume on the registry's resume_id_args;
      // re-check against the LIVE registry (settings can drift between the
      // Rust snapshot and hydration) so a seed the spawn would silently
      // ignore comes back as an error instead of a fresh session.
      if (typeof p.resume === "string" && p.resume && !cliSupportsResumeById(cli)) {
        throw new Error(`agent ${cli} cannot resume a session by id`);
      }
      break;
    }
    case "terminal": {
      if (!p.id) throw new Error("new_tab terminal kind requires an id");
      const view = registryView();
      if (!view.some(e => e.id === p.id && e.kind === "terminal" && e.usable)) {
        const usable = view.filter(e => e.kind === "terminal" && e.usable).map(e => e.id).sort();
        throw new Error(
          `unknown or disabled custom terminal: ${p.id}. Available: ${usable.join(", ") || "none"} (see \`termic agents\`)`,
        );
      }
      cli = p.id;
      break;
    }
    default:
      throw new Error(`unknown tab kind: ${p.kind}`);
  }

  // A custom-command task's tab is titled with the TASK NAME, matching the
  // store's own restore and seed paths (app.ts); agentDisplayName("custom")
  // would render the generic "Command" instead and drift from the GUI.
  const auto = cli === "shell" ? "Terminal"
    : cli === "custom" ? (task.name || "Command")
    : agentDisplayName(cli, registry);
  const wanted = typeof p.title === "string" ? p.title.trim() : "";
  const title = wanted || auto;
  const tabId = crypto.randomUUID();
  const s = useApp.getState();
  // Mounting a STOPPED task (GH #119 evicts it from mountedTasks but keeps
  // its tabs) respawns every agent in it. Asking for one tab should not undo
  // an explicit "stop this task", so say what would happen instead of doing
  // it. `send --resume` takes the other choice deliberately; there the user
  // asked to talk to the agent, here they asked for a new tab.
  //
  // This MUST be read before the restore below. ensureDefaultTab REPOPULATES
  // tabs[taskId] from persisted_tabs, so a post-restore read cannot tell a
  // stopped task from one that was simply never opened this session, and
  // refuses both. Nothing is mounted until setActiveTask/mountTasks runs, so
  // that mistake refuses every task on a cold start, which is exactly the
  // path `termic tab` auto-launches into.
  const stopped = !s.mountedTasks.has(p.taskId) && (s.tabs[p.taskId]?.length ?? 0) > 0;
  if (stopped) {
    throw new Error(
      `task ${task.name} is stopped; open it in Termic (or \`termic open\`) before adding a tab, `
      + "so its other agents are not respawned as a side effect",
    );
  }
  // RESTORE THE PERSISTED SET FIRST, exactly as sendPromptHandler does.
  // addTab runs syncDurableTabs, which treats whatever is in the store as the
  // live set: on a task that has not been mounted this session (the CLI's
  // whole use case) that set is EMPTY, so pre-adding would rewrite
  // persisted_tabs to just the new tab and forget every secondary agent's
  // session id, permanently. It would also make the new tab the task's first
  // tab of its cli, i.e. is_default, hijacking what attach/logs/send resolve
  // to and handing it the main session's cwd-resume.
  //
  // Unconditional, like sendPromptHandler. ensureDefaultTab already no-ops
  // when live main tabs exist, so guarding on persisted_tabs.length buys
  // nothing and skips the SEED path, which is precisely what a task with an
  // empty durable set needs (main tab X-ed, or a legacy pre-persistence
  // record). Skipping it leaves the task holding only this new tab, and
  // TaskView's mount effect then early-returns because a main tab exists.
  s.ensureDefaultTab(p.taskId, task.cli);
  s.mountTasks([p.taskId]);
  // Checked AFTER the restore: before it, a task not yet opened this
  // session has an empty strip and every title would look free.
  if (wanted) assertTabTitleFree(p.taskId, wanted);
  // A --resume seed rides in as the tab's own sessionId: TerminalPane's
  // spawn then composes the agent's `resume_id_args` around it exactly as
  // it would for a uuid termic minted itself (agent kind only; the server
  // rejects the other kinds before the RPC).
  const seed = p.kind === "agent" && typeof p.resume === "string" && p.resume
    ? { sessionId: p.resume } : {};
  // A --title lands exactly as a double-click rename does: customTitle
  // locks it against the agent's OSC title and persists it (custom_title).
  const named = wanted ? { customTitle: true } : {};
  s.addTab(
    p.taskId,
    { id: tabId, type: "terminal", title, cli, agentArgs: p.agentArgs, byAgent: true, ...named, ...seed, ...extra },
    { focus: false },
  );
  return { taskId: p.taskId, tabId, cli, title };
}

/** `termic tab --tab X --title Y` (GH #331): the tab strip's rename as an
 *  RPC. "" clears the rename and the tab follows its agent's title again.
 *  Same stopped-task and pane guards as `close_tab`, for the same reasons. */
export async function renameTabHandler(params: unknown): Promise<{ title: string }> {
  const p = params as { taskId?: unknown; tabId?: unknown; title?: unknown };
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("rename_tab requires a taskId");
  if (typeof p?.tabId !== "string" || !p.tabId) throw new Error("rename_tab requires a tabId");
  if (typeof p?.title !== "string") throw new Error("rename_tab requires a title");
  const app = useApp.getState();
  if (!app.tasks.some(t => t.id === p.taskId)) await app.loadAll();
  const s = useApp.getState();
  const task = s.tasks.find(t => t.id === p.taskId);
  if (!task) throw new Error("no such task");
  if (!s.mountedTasks.has(p.taskId)) {
    throw tabTitleErr(
      "task_stopped",
      `task ${task.name} is not open in Termic, so it has no tabs to rename (open it with \`termic open\`)`,
    );
  }
  const tab = (s.tabs[p.taskId] ?? []).find(t => t.id === p.tabId);
  if (!tab || tab.type !== "terminal") {
    throw tabTitleErr("unknown_tab", "that tab no longer exists; see `termic status` for the open tabs");
  }
  if ((tab as TerminalTab).paneId) {
    throw tabTitleErr("not_renamable", "that tab lives in a split pane; rename it in the window");
  }
  const title = p.title.trim();
  if (!title) {
    if ((tab as TerminalTab).customTitle) s.clearTabCustomTitle(p.taskId, p.tabId);
  } else {
    assertTabTitleFree(p.taskId, title, p.tabId);
    // Renaming to what it is already called changes nothing, and writing
    // it anyway would re-sync the durable set for no reason.
    const t = tab as TerminalTab;
    if (!(t.customTitle && t.title === title)) s.renameTab(p.taskId, p.tabId, title);
  }
  const after = (useApp.getState().tabs[p.taskId] ?? []).find(t => t.id === p.tabId);
  return { title: after?.title ?? title };
}

/** Typed tab-property failures (GH #358), same sentinel scheme as
 *  `closeTabErr` (decoded by cli_server.rs `parse_tab_prop_error`). */
function tabPropErr(code: string, msg: string): Error {
  return new Error(`cli_tab_prop:${code}: ${msg}`);
}

interface TabPropsReply {
  tabs: { tab_id: string; cli: string; title: string; props: { key: string; value: string }[] }[];
  collected: CollectedProp[];
}

/** `termic prop` (GH #358): read a task's tab properties, after setting one
 *  when `set` is given. The store is the only writer of tab properties (it
 *  persists them with the tab), and it applies one write at a time, which
 *  is what makes setting one key atomic while two agents write at once.
 *
 *  A read works on a task nobody has opened this session, from its durable
 *  tabs; a write does not, for the `close_tab` reason: the strip of an
 *  unmounted task is empty, and syncing it would rewrite `persisted_tabs`
 *  from nothing. */
export async function tabPropsHandler(params: unknown): Promise<TabPropsReply> {
  const p = params as { taskId?: unknown; set?: { tabId?: unknown; key?: unknown; value?: unknown } };
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("tab_props requires a taskId");
  const app = useApp.getState();
  if (!app.tasks.some(t => t.id === p.taskId)) await app.loadAll();
  const s = useApp.getState();
  const task = s.tasks.find(t => t.id === p.taskId);
  if (!task) throw new Error("no such task");

  if (p.set) {
    const { tabId, key, value } = p.set;
    if (typeof tabId !== "string" || typeof key !== "string" || typeof value !== "string") {
      throw new Error("tab_props set requires a tabId, a key and a value");
    }
    const why = propKeyProblem(key) ?? propValueProblem(value);
    if (why) throw tabPropErr("invalid", why);
    if (!s.mountedTasks.has(p.taskId)) {
      throw tabPropErr(
        "task_stopped",
        `task ${task.name} is not open in Termic, so its tabs cannot take properties (open it with \`termic open\`)`,
      );
    }
    const r = s.setTabProp(p.taskId, tabId, key, value);
    if (r === "unknown_tab") {
      throw tabPropErr("unknown_tab", "that tab no longer exists; see `termic status` for the open tabs");
    }
    if (r === "too_many") {
      throw tabPropErr(
        "too_many",
        `a tab holds at most ${PROP_KEYS_PER_TAB} properties; clear one first (\`termic prop <key> ""\`)`,
      );
    }
  }

  const live = useApp.getState().tabs[p.taskId];
  const terms: TerminalTab[] = live
    ? live.filter((t): t is TerminalTab => t.type === "terminal")
    // Not loaded this session: the durable tabs carry their properties.
    : (task.persisted_tabs ?? []).map(pt => ({
      id: pt.id, type: "terminal", cli: pt.cli,
      title: pt.custom_title && pt.title ? pt.title : agentDisplayName(pt.cli),
      props: pt.props,
    } as TerminalTab));
  return {
    tabs: terms
      .filter(t => t.props?.length)
      .map(t => ({
        tab_id: t.id,
        cli: t.cli,
        title: t.title || t.cli,
        props: t.props!.map(x => ({ key: x.key, value: x.value })),
      })),
    collected: collectTaskProps(terms),
  };
}

/** Typed domain failures for `tab close`, same sentinel scheme as
 *  `sendErr` (decoded by cli_server.rs `parse_tab_close_error`). */
function closeTabErr(code: string, msg: string): Error {
  return new Error(`cli_tab_close:${code}: ${msg}`);
}

/** `termic tab close` (GH #185): the GUI's × as an RPC.
 *
 *  Deliberately `closeTab`, not `requestCloseTab`: the latter is the
 *  confirm gate (lib/closeTab.ts), and a modal in a windowless app driven
 *  by a script would hang the socket until the read timeout. The server
 *  has already run the only confirmation this path gets (the default-tab
 *  `--yes` guard) and already stopped the PTY, so what is left is exactly
 *  the store mutation the × performs. */
export async function closeTabHandler(
  params: unknown,
): Promise<{ taskId: string; tabId: string; killedPty: boolean }> {
  const p = params as { taskId?: unknown; tabId?: unknown };
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("close_tab requires a taskId");
  if (typeof p?.tabId !== "string" || !p.tabId) throw new Error("close_tab requires a tabId");
  const app = useApp.getState();
  if (!app.tasks.some(t => t.id === p.taskId)) await app.loadAll();
  const s = useApp.getState();
  const task = s.tasks.find(t => t.id === p.taskId);
  if (!task) throw new Error("no such task");
  // A task that is not mounted has no open strip to close a tab out of,
  // and mounting one to make it would respawn every agent in it (the
  // newTabHandler rule). Symmetric with `termic tab`, which refuses a
  // stopped task for that reason.
  //
  // It is also the outermost of three layers over a real way to lose
  // data, found while building this verb: closeTab used to re-sync the
  // durable set even when it matched no tab, and that sync rebuilds
  // persisted_tabs from the store's tab list, which on a task never
  // opened this session is EMPTY. It wrote back the default tab alone
  // and dropped every other agent's session id from disk, having closed
  // nothing. Fixed at the source (app.ts only syncs when a tab actually
  // went, pinned by an app.test.ts case), so the store is safe whoever
  // calls. The unknown-tab refusal below is the second layer, and this
  // check is the third: it exists for the MESSAGE, so a caller hears
  // "the task is not open" rather than a baffling "that tab no longer
  // exists" about a tab `termic status` is listing.
  if (!s.mountedTasks.has(p.taskId)) {
    throw closeTabErr(
      "task_stopped",
      `task ${task.name} is not open in Termic, so it has no tabs to close (open it with \`termic open\`)`,
    );
  }
  const tab = (s.tabs[p.taskId] ?? []).find(t => t.id === p.tabId);
  if (!tab) {
    throw closeTabErr(
      "unknown_tab",
      "that tab no longer exists; see `termic status` for the open tabs",
    );
  }
  // Unreachable today: both resolver paths exclude pane tabs (tab_states
  // filters `!paneId`, the persisted fallback filters `pane_leaf_id`).
  // Guarded anyway because closeTab is the WRONG action for one, and this
  // is the seam where that would stop being obvious.
  if (tab.type === "terminal" && (tab as TerminalTab).paneId) {
    throw closeTabErr(
      "not_closable",
      "that tab lives in a split pane; close it in the window",
    );
  }
  // Read the pty id BEFORE closing: only agent tabs carry a PtyRole, so
  // for a shell or custom-terminal tab the store is the ONLY side that
  // knows a process was running. closeTab kills it; the server cannot
  // see that happen, so report it back.
  const killedPty = tab.type === "terminal" && !!(tab as TerminalTab).ptyId;
  s.closeTab(p.taskId, p.tabId);
  return { taskId: p.taskId, tabId: p.tabId, killedPty };
}

/** `termic mark` / MCP `task_mark` (GH #473): a tab's sidebar status by
 *  hand, for when a person asks. The same store writes the automatic paths
 *  make, so the badge draws, aggregates and clears on the next visit exactly
 *  like theirs. `repeat` keeps it badge-only: nobody needs a banner for a
 *  status they just asked for. */
export async function markTabHandler(params: unknown): Promise<{ taskId: string; tabId: string; state: string }> {
  const p = params as { taskId?: unknown; tabId?: unknown; state?: unknown };
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("mark_tab requires a taskId");
  if (typeof p?.tabId !== "string" || !p.tabId) throw new Error("mark_tab requires a tabId");
  const state = p.state;
  if (state !== "done" && state !== "attention" && state !== "unread" && state !== "clear") {
    throw new Error("mark_tab state must be done, attention, unread or clear");
  }
  const s = useApp.getState();
  const tab = (s.tabs[p.taskId] ?? []).find(t => t.id === p.tabId);
  if (!tab || tab.type !== "terminal") {
    throw new Error("cli_mark:unknown_tab: that tab is not an open terminal tab; see `termic status` for the open tabs");
  }
  const t = tab as TerminalTab;
  if (state === "done" || state === "attention") {
    s.setWorkState(p.taskId, p.tabId, "done", `termic mark ${state}`);
    s.markAttention(p.taskId, p.tabId, state, undefined, true);
  } else if (state === "unread") {
    s.markTabUnread(p.taskId, p.tabId);
  } else {
    if (t.unread) s.clearAttention(p.taskId, p.tabId);
    if (t.workState === "done") s.setWorkState(p.taskId, p.tabId, "idle", "termic mark clear");
    if (t.markedUnread) {
      s.patchTab(p.taskId, p.tabId, { markedUnread: false });
      s.syncDurableTabs(p.taskId);
    }
  }
  return { taskId: p.taskId, tabId: p.tabId, state };
}

/** `termic notify` / MCP `notify_user`: the desktop half (Rust does phones).
 *  No message: report only. The banner follows the same rules as the automatic
 *  one: the desktop setting, and nothing over a task being looked at, except
 *  that there it is a toast, since the user was meant to read it. */
export async function notifyUserHandler(params: unknown): Promise<{ title: string; desktop: string; appIdleMs: number }> {
  const p = params as { taskId?: unknown; message?: unknown };
  const taskId = typeof p?.taskId === "string" && p.taskId ? p.taskId : null;
  const s = useApp.getState();
  const prefs = usePrefs.getState();
  const w = taskId ? s.tasks.find(t => t.id === taskId) : undefined;
  const proj = w ? s.projects.find(x => x.id === w.project_id) : undefined;
  const label = w ? taskLabel(w, prefs.useBranchAsTaskName) : "";
  const title = [proj?.name, label].filter(Boolean).join(" · ") || "Termic";
  const out = (desktop: string) => ({ title, desktop, appIdleMs: sinceLastInput() });
  if (typeof p?.message !== "string" || !p.message) return out(prefs.desktopNotifications ? "on" : "off");
  if (taskId && isUserWatching(taskId)) {
    useUI.getState().pushToast(`${title}: ${p.message}`, "info");
    return out("watching");
  }
  if (!prefs.desktopNotifications) return out("off");
  await notify(title, p.message, taskId ? { taskId, tabId: "" } : undefined, { attention: true });
  return out("shown");
}

/** `termic account use` and the phone's switcher: the account is written, so
 *  restart the task's running agent onto it (it resumes the conversation). */
export function accountRestartHandler(params: unknown): { restarted: boolean } {
  const p = params as { taskId?: unknown; agentId?: unknown };
  if (typeof p?.taskId !== "string" || typeof p?.agentId !== "string") throw new Error("account_restart requires a taskId and an agentId");
  return { restarted: restartAgentForAccount(p.taskId, p.agentId) };
}

// ─────────────────────────── dispatch ────────────────────────────────

const handlers: Record<string, Handler> = {
  open_task: openTaskHandler,
  new_task: newTaskHandler,
  new_tab: newTabHandler,
  close_tab: closeTabHandler,
  rename_tab: renameTabHandler,
  tab_props: tabPropsHandler,
  mark_tab: markTabHandler,
  notify_user: notifyUserHandler,
  account_restart: accountRestartHandler,
  list_agents: listAgentsHandler,
  list_prompts: listPromptsHandler,
  send_prompt: sendPromptHandler,
  wake_agent: wakeAgentHandler,
  stop_task: stopTaskHandler,
  archive_task: archiveTaskHandler,
  rename_task: renameTaskHandler,
  pin_task: pinTaskHandler,
  move_task: moveTaskHandler,
  set_task_group: setTaskGroupHandler,
  pad: padHandler,
  schedule: scheduleHandler,
  run_script: runScriptRpc,
  project_add: projectAddHandler,
  project_remove: projectRemoveHandler,
};

async function dispatch(req: RpcRequest): Promise<void> {
  const progress: Progress = value => {
    // Fire-and-forget, same as the result: a server that timed out and
    // dropped the id discards these harmlessly.
    invoke("cli_rpc_progress", { id: req.id, payload: JSON.stringify(value ?? null) }).catch(
      () => {},
    );
  };
  let payload: string;
  try {
    const handler = handlers[req.method];
    if (!handler) throw new Error(`unknown method "${req.method}"`);
    const value = await handler(req.params, progress);
    payload = JSON.stringify({ ok: true, value: value ?? null });
  } catch (e) {
    payload = JSON.stringify({ ok: false, error: String((e as Error)?.message ?? e) });
  }
  invoke("cli_rpc_result", { id: req.id, payload }).catch(() => {});
}

let started = false;

/** Register the control-socket RPC listener. Idempotent; safe to call on
 *  every mount. Returns an unlisten for teardown. The returned unlisten
 *  clears the latch, so a teardown-then-remount (or a re-run mount effect)
 *  re-registers instead of silently leaving the RPC channel dead. */
export function initCliRpc(): Promise<UnlistenFn> {
  if (started) return Promise.resolve(() => {});
  started = true;
  // THIS window's listener, never the global `listen`: Tauri 2's global
  // listen defaults to target Any, which also receives what Rust `emit_to`s
  // at ANOTHER window. With a second profile window open, every request ran
  // in both webviews: one `new` created the task in the right window while
  // the other re-ran git against the same repo and failed on the branch the
  // first had just made, and that fast failure was the reply the caller got.
  // Measured: profiles.e2e.ts "serves a CLI/MCP request in exactly one
  // window", which reproduces the report without this scoping.
  return getCurrentWebviewWindow().listen<RpcRequest>("cli-rpc://request", ev => {
    void dispatch(ev.payload);
  })
    .then(unlisten => {
      // Tell the server the listener exists: RPCs wait on this latch,
      // because an event emitted before registration is dropped, not
      // queued (the cold-launch `termic new` case).
      invoke("cli_rpc_ready").catch(() => {});
      return () => {
        started = false;
        unlisten();
      };
    })
    .catch(err => {
      // A failed registration must not wedge the latch on forever.
      started = false;
      throw err;
    });
}
