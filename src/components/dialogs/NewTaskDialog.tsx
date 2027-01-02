// New task dialog: name + CLI segmented pills + branch name +
// branch-from. Calls task_create on submit.

import { useServerDetectedClis } from "@/lib/remote";
import { flushSync } from "react-dom";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation, Trans } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { useUI } from "@/store/ui";
import { useApp } from "@/store/app";
import { refreshMainCheckoutBranches } from "@/lib/mainCheckoutBranches";
import { usePrefs } from "@/store/prefs";
import { parsePrRef } from "@/lib/prReview";
import { usePr } from "@/store/pr";
import { lookupMessage } from "@/store/forgeRate";
import { AppDialog, dialogTitleAction } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { CliIcon, CLI_BRAND_COLOR } from "@/icons/cli";
import { AgentPills } from "./AgentPills";
import { defaultCliFirst, visibleCliIds, isTerminalCli, agentDisplayName, tokenizeArgs, cliSupportsResumeById } from "@/lib/agents";
import { taskCreate, taskCreateMulti, settingsLoad, taskImportableWorktrees, taskImportWorktree, sandboxAvailable, taskOpenRepo, projectGitBranches, projectBranchContext, dockerImageStatus, type DockerImageStatus, projectForgePrs, projectFetchPrBranch, projectGitCheckout} from "@/lib/ipc";
import { accountsView, setTaskAccount } from "@/lib/serverCredentials";
import { useMachine } from "@/lib/remote";
import { launchSetupTab } from "@/lib/runTabs";
import { seedPromptWhenReady, SETUP_SPAWN_DEADLINE_MS } from "@/lib/seedPrompt";
import { MAX_PROMPT_CHARS } from "@/lib/deepLink";
import { withCreateLock } from "@/lib/createLock";
import { usePendingTasks } from "@/store/pendingTasks";
import { applyPlacement, uniqueBranch, derivedBranch } from "@/lib/quickTask";
import { cn } from "@/lib/utils";
import { yoloModeName } from "@/lib/yoloModeName";
import { Check, Loader2, AlertTriangle, GitBranch, Link2, FolderGit2, Plus, CircleDot, Zap, X, GitPullRequest, KeyRound } from "lucide-react";
import { SandboxPicker, DockerEngineNote, KeychainBlockField, SandboxPresetRow } from "@/components/SandboxPicker";
import { SandboxIcon, DockerSandboxIcon, sandboxModeText, SANDBOX_VISUALS, DOCKER_SANDBOX_COLOR } from "@/components/SandboxIcon";
import { InfoTip } from "@/components/ui/InfoTip";
import { Tip } from "@/components/ui/Tooltip";
import { RolePicker, SecretsForTask, roleCageNote, roleDisabledReason, withRoleCage } from "@/components/secretsUi/RolePicker";
import { useSecrets, ensureSecretsSync } from "@/store/secrets";
import { roleColour, roleDefault } from "@/lib/secretsUi";
import { ListField } from "@/components/settings/Controls";
import { memberSandboxUnion, newTaskSandbox, projectYoloDefault, yoloForCreate } from "@/lib/projectSandboxDefault";
import { LS_LAST_SANDBOX, readLastSandbox } from "@/lib/lastSandbox";
import { reachOf, withDefaults } from "@/lib/cagedSpawn";
import { type AccountView, selectionToFields, isTaskCaged, type MemberMode, type ImportableWorktree, type SandboxSelection, type ForgeIssue, type IssueLookup, type IssueScope, type BranchContext, type Settings, type PrPickList, type ForgePr } from "@/lib/types";
import { BRANCH_CHOICES_MAX, branchChoices, checkoutTaskName, isKnownBranch, remoteNames } from "@/lib/existingBranch";
import { afterRevalidate, cachedForgeList, fetchForgeList } from "@/store/forgeLists";
import { buildIssuesPrompt, issueBranch, issueRef, issueTaskName } from "@/lib/issuePrompt";
import { azurePatLoginCmd, forgeCli, forgeInstallCmd, forgeLoginCmd, forgeName, issueNoun, prRef } from "@/lib/forge";
import { readMemberModes, persistMemberMode, seedMemberMode, readMemberSets, saveMemberSet, deleteMemberSet, type MemberSet } from "@/components/dialogs/memberModes";
import { scoped } from "@/lib/profileScope";


const CLIS = ["claude", "codex", "agy", "grok", "opencode"] as const;

// One page of the repo's open PRs for "All open", the same size as the issue
// list. A repo with more says so under the list and points at the number box.
const PR_OPEN_LIMIT = 50;
// The first worktree row in the import column: where entering import puts
// focus, and where a Create blocked on "pick a worktree" sends it.
const IMPORT_ROW = '[data-testid="import-list"] button';

// Remember the user's last-used task type + sandbox mode across opens —
// most people always work one way (always worktree, always enforce), so
// re-deriving from project defaults every time fights their habit. Stored
// globally (not per-project): the choice is about how the user works, not the
// repo. Hard constraints still override at open time (non-git forces repo_root;
// an unsupported OS forces sandbox off).
const LS_LAST_MODE    = scoped("newTaskLastMode");
function readLastMode(): "worktree" | "repo_root" | null {
  try { const v = localStorage.getItem(LS_LAST_MODE); return v === "worktree" || v === "repo_root" ? v : null; } catch { return null; }
}
function persistLast(key: string, val: string) { try { localStorage.setItem(key, val); } catch {} }
// Branch names auto-fill as `<prefix>/<name>` where the prefix comes from
// the customizable `branchPrefix` pref (Settings → Tasks, default
// "feature"). The user edits the resulting field freely from there.

/** Fit a textarea to its content, capped by its CSS max-height (then it
 *  scrolls). Module scope: it touches no component state, so the callback
 *  ref that calls it needs no dependencies. */
function growPrompt(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

export function NewTaskDialog() {
  const { t } = useTranslation("dialogs");
  const { t: tc } = useTranslation("chrome");
  ensureSecretsSync();
  const projectId = useUI(s => s.newTaskProjectId);
  // Subscribed, not read imperatively: this is what makes a re-open (a second
  // deep link) re-run the reset effect below. Scalar, so an unrelated store
  // write can't re-render the dialog through it.
  const seedNonce = useUI(s => s.newTaskSeed?.nonce ?? 0);
  const close = useUI(s => s.closeNewTask);
  const pendingAdd = usePendingTasks(s => s.add);
  const pendingAppendLine = usePendingTasks(s => s.appendLine);
  const pendingFail = usePendingTasks(s => s.fail);
  const pendingRemove = usePendingTasks(s => s.remove);
  const project = useApp(s => projectId ? s.projects.find(p => p.id === projectId) : null);
  const setActive = useApp(s => s.setActiveTask);
  const loadAll = useApp(s => s.loadAll);
  const agents = useApp(s => s.agents);
  // A server project (docs/remote.md, Servers): the same dialog; its
  // agents are the ones installed ON THE BOX, and what acts only on this
  // Mac (the sandbox, Secrets, importing local worktrees) is left out.
  const isServer = !!project?.server;
  const localClis = useApp(s => s.detectedClis);
  const serverClis = useServerDetectedClis(projectId ?? undefined, isServer, agents);
  const detectedClis = isServer ? serverClis : localClis;
  const branchPrefix = usePrefs(s => s.branchPrefix);
  // CLI choices: the registry (custom agents included), or the built-in
  // list before it loads — minus any disabled / not-installed agents.
  // Build the picker options. Always APPEND a synthetic "Terminal"
  // (cli = "shell") entry so the user has a fallback when zero agents
  // are installed — without it the picker would be either empty or
  // populated with uninstalled agents that spawn-fail at create time.
  // The TerminalPane / ensureDefaultTab paths already treat cli="shell"
  // as a login zsh, so this is a complete task shape, not a stub.
  const SHELL_CHOICE = { id: "shell", display_name: "Terminal", color: "" } as any;
  const cliChoices = (() => {
    const list = agents.length
      ? agents
      : CLIS.map(id => ({ id, display_name: id, color: "" } as any));
    const visible = visibleCliIds(list.map(a => a.id), agents, detectedClis);
    // Project default first, same rule (and same reason) as the + menu's
    // launcher rows: the pill that is already selected on open should be the
    // one your eye lands on, wherever that agent sits in the registry.
    return defaultCliFirst(
      [...list.filter(a => visible.has(a.id)), SHELL_CHOICE],
      project?.default_cli,
    );
  })();

  const [name, setName] = useState("");
  const [cli, setCli] = useState<string>("claude");
  const [branch, setBranch] = useState("");
  const [branchEdited, setBranchEdited] = useState(false);
  const [base, setBase] = useState("");
  /** A deep-link `base=` this repo has no ref for; shown under the field. */
  const [baseUnknown, setBaseUnknown] = useState<string | null>(null);
  /** A deep-link `agent=` this install doesn't offer; shown under the picker. */
  const [agentUnknown, setAgentUnknown] = useState<string | null>(null);
  // Single-repo task shape: "worktree" (branch a fresh working dir) or
  // "repo_root" (no worktree — launch the agent in the repo's live checkout,
  // the same shape as the sidebar's "Run in repo with <agent>"). Main checkout
  // (repo_root) is the default (most people start there, reach for worktrees
  // later); repo_root hides the branch fields + sandbox panel and creates via
  // task_open_repo. Multi-repo honours it at the HOST level: repo_root opens
  // the host's live checkout with every member linked in (task_open_repo's
  // multi branch, the same shape the sidebar quick menu creates), while
  // worktree builds the wrapper + per-member toggles. Non-git projects force
  // repo_root (no branches).
  const [mode, setMode] = useState<"worktree" | "repo_root">("repo_root");
  // Flipping the toggle writes through to the shared `newTaskLastMode` key
  // right away (not just on submit), so the sidebar quick menu and this modal
  // always agree on the last choice. Opening the dialog (which also calls
  // setMode) must NOT persist, so that path uses setMode directly.
  const chooseMode = (m: "worktree" | "repo_root") => { setMode(m); persistLast(LS_LAST_MODE, m); };
  // Sandbox pin captured at creation. Defaults from project, can be
  // overridden for this one task, then is permanent post-create. One flat
  // SandboxSelection (off / Seatbelt's 3 modes / docker) rather than a
  // separate mode + engine - see SandboxPicker.tsx.
  const [selection, setSelection] = useState<SandboxSelection>("off");
  // The macOS sandbox and Docker cage agents on this Mac only.
  useEffect(() => { if (isServer) setSelection("off"); }, [isServer, selection]);
  // Keychain block for THIS task. Not remembered across opens and off on
  // every open, same as the Sandbox dialog's default.
  const [blockKc, setBlockKc] = useState(false);
  // Secrets role pick ("" = No secrets). Only sent while the Keychain block
  // applies: a role without it protects nothing (plan, "No Keychain block,
  // no secrets"). Picking a role turns the block on; clearing the block or
  // leaving Enforce / Enforce FS clears the role.
  const [rolePick, setRolePick] = useState("");
  // YOLO for THIS task, seeded on open from the project's default, then the
  // app-wide one (Settings → Sandbox). Unlike the sandbox picker it does NOT
  // remember the last pick: that habit is not scoped to a project, so ticking
  // it once in a trusted repo would pre-tick it in the next untrusted one.
  // What gets SENT is `yoloForCreate` (off for a caged task or a non-agent).
  const [yolo, setYolo] = useState(false);
  // Set when the default said YOLO but the first message was written by
  // someone else (a deep link's `prompt`, or a picked issue), so the box
  // starts unticked and the hint says why. docs/ipc.md's deep-link model is
  // that a human reads the form before Create because whoever can edit the
  // ticket controls that text; skipping the agent's prompts on it would turn
  // "reads the form" into "approves every command the text talks it into".
  // Cleared the moment the user ticks or unticks the box themselves.
  const [yoloHeld, setYoloHeld] = useState<"link" | "issue" | null>(null);
  // The resolved default at open, for "blank task instead": once the issue's
  // text is cleared out of the box, nothing foreign is left and it applies.
  const yoloDefaultRef = useRef(false);
  // Sandbox is macOS-only. On unsupported platforms, disable every
  // Seatbelt card except Off so we never save a mode that would only fail
  // later at spawn.
  const [osSandboxOk, setOsSandboxOk] = useState<boolean | null>(null);
  useEffect(() => { sandboxAvailable().then(setOsSandboxOk).catch(() => setOsSandboxOk(false)); }, []);
  useEffect(() => {
    if (osSandboxOk === false && selection !== "off" && selection !== "docker") setSelection("off");
  }, [osSandboxOk, selection]);
  const [dockerSettingsForNew, setDockerSettingsForNew] = useState<Pick<Settings, "docker_sandbox_enabled" | "caged_spawn"> | null>(null);
  const [dockerImageForNew, setDockerImageForNew] = useState<DockerImageStatus | null>(null);
  // Keyed on the OPEN signal, not mount-only. This dialog is rendered
  // unconditionally (Dialogs.tsx) and so never unmounts, so a mount-only
  // probe answered once per app launch: enable Docker and build the image in
  // Settings, come back here, and the Docker card stayed disabled for the
  // rest of the session with no way to refresh it. TaskSandboxDialog keys
  // the identical fetch on its own open signal for exactly this reason.
  useEffect(() => {
    if (!projectId) return;
    settingsLoad().then(setDockerSettingsForNew).catch(() => {});
    dockerImageStatus().then(setDockerImageForNew).catch(() => {});
  }, [projectId]);
  const dockerOffered = !!dockerSettingsForNew?.docker_sandbox_enabled && !!dockerImageForNew?.available;
  // Docker became unavailable (image rebuilt away, global switch flipped
  // off) while it was the picked selection - fall back rather than
  // silently creating a task pinned to a cage that can't actually launch.
  useEffect(() => {
    if (selection === "docker" && !dockerOffered) setSelection("off");
  }, [dockerOffered, selection]);
  const { mode: sandboxMode, docker: dockerWanted } = selectionToFields(selection);
  // The sandbox lists. Initialized from the
  // project's defaults whenever projectId changes; the user edits
  // freely until Create. Stored as multi-line text - we convert to
  // arrays at submit time. Using raw text in state lets the textareas
  // behave normally (blank lines while typing don't fight the split).
  const [sbRw,    setSbRw]    = useState("");
  const [sbHosts, setSbHosts] = useState("");
  // Docker's own per-task extra mounts (host_path:container_path). Seeded
  // from Settings.docker_default_extra_mounts, same lifecycle as sbRw/
  // sbHosts above; no per-project default exists for this one (Docker has
  // no project-level sandbox config the way Seatbelt does).
  const [dockerMounts, setDockerMounts] = useState("");
  // Multi-repo: per-member spec, keyed by member root_path. Seeded when
  // the dialog opens for a multi project from project.members (which are
  // self-contained — no project lookup). Scripts are not per-task —
  // they live on the multi-repo project itself. The dialog only collects
  // mode + branch overrides here. name / non_git are carried for display.
  type MemberSpec = {
    root_path: string;
    name: string;
    non_git: boolean;
    // Unchecked = not part of this task's composition at all.
    included: boolean;
    mode: MemberMode;
    branch: string;
    base_branch: string;
  };
  const [members, setMembers] = useState<MemberSpec[]>([]);
  // Named member subsets ("backend only"), saved per project in localStorage
  // — see memberModes.ts. Loaded on open; the chips below apply one.
  const [memberSets, setMemberSets] = useState<MemberSet[]>([]);
  const [setSaveOpen, setSetSaveOpen] = useState(false);
  const [setSaveName, setSetSaveName] = useState("");
  const includedMembers = useMemo(() => members.filter(m => m.included), [members]);
  // The globals layer of the seatbelt auto-union, captured when the
  // seed's settingsLoad lands. Null until then — toggles before that
  // keep the textarea untouched rather than dropping lines it can't
  // yet reconstruct.
  const sbGlobals = useRef<Settings | null>(null);
  const sbLines = (s: string) => s.split("\n").map(l => l.trim()).filter(Boolean);
  const sbEq = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  // An include toggle re-syncs the seatbelt lists only while they still
  // hold the auto-union for the PREVIOUS checked set — a hand edit owns
  // the list from then on (the backend's "untouched" rule), and an
  // unchecked member's lines stop being pinned.
  const resyncSandbox = (before: MemberSpec[], after: MemberSpec[]) => {
    const pms = (ms: MemberSpec[]) => (project?.members ?? []).filter(pm =>
      ms.some(m => m.included && m.root_path === pm.root_path));
    const prev = memberSandboxUnion(sbGlobals.current, project, pms(before));
    const next = memberSandboxUnion(sbGlobals.current, project, pms(after));
    if (sbEq(sbLines(sbRw), prev.rw)) setSbRw(next.rw.join("\n"));
    if (sbEq(sbLines(sbHosts), prev.hosts)) setSbHosts(next.hosts.join("\n"));
  };
  const setIncluded = (fn: (m: MemberSpec) => boolean) =>
    setMembers(prev => {
      const next = prev.map(m => ({ ...m, included: fn(m) }));
      resyncSandbox(prev, next);
      return next;
    });
  const applyMemberSet = (set: MemberSet) => {
    const wanted = new Set(set.members);
    setIncluded(m => wanted.has(m.root_path));
  };
  const saveCurrentMemberSet = () => {
    const name = setSaveName.trim();
    setSetSaveName(""); setSetSaveOpen(false);
    if (!projectId || !name) return;
    saveMemberSet(projectId, name, includedMembers.map(m => m.root_path));
    setMemberSets(readMemberSets(projectId));
  };
  // Shared by the worktree member list and the main-checkout checklist:
  // apply-one chips, the inline save affordance, and an All/None reset.
  // Null when there's literally nothing to put in it — an empty flex div
  // would still take a slot in the parent gap.
  const memberSetsBar = members.length === 0 && memberSets.length === 0 ? null : (
    <div className="flex flex-wrap items-center gap-1.5">
      {memberSets.map(s => {
        // Stale paths are ignored at apply time — count what actually
        // applies, not what's stored.
        const applies = s.members.filter(p => members.some(m => m.root_path === p)).length;
        return (
        <span
          key={s.name}
          className="inline-flex items-stretch overflow-hidden rounded-[4px] border border-[var(--color-border)] text-[11.5px]"
        >
          <button
            type="button"
            data-testid="member-set-apply"
            title={t("newTask.memberSetApplies", { count: applies })}
            onClick={() => applyMemberSet(s)}
            className="px-2 py-[2px] text-[var(--color-fg-dim)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
          >
            {s.name}
          </button>
          <button
            type="button"
            aria-label={t("newTask.memberSetDelete", { name: s.name })}
            onClick={() => {
              if (!projectId) return;
              deleteMemberSet(projectId, s.name);
              setMemberSets(readMemberSets(projectId));
            }}
            className="flex items-center border-l border-[var(--color-border)] px-1 text-[var(--color-fg-faint)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
        );
      })}
      {members.length > 1 && (
        <>
          <button
            type="button"
            data-testid="members-all-include"
            onClick={() => setIncluded(() => true)}
            className="rounded-[4px] border border-[var(--color-border)] px-2 py-[2px] text-[11.5px] text-[var(--color-fg-dim)] transition-colors hover:text-[var(--color-fg)]"
          >
            {t("newTask.membersAll")}
          </button>
          <button
            type="button"
            data-testid="members-none-include"
            onClick={() => setIncluded(() => false)}
            className="rounded-[4px] border border-[var(--color-border)] px-2 py-[2px] text-[11.5px] text-[var(--color-fg-dim)] transition-colors hover:text-[var(--color-fg)]"
          >
            {t("newTask.membersNone")}
          </button>
        </>
      )}
      {members.length === 0 ? null : setSaveOpen ? (
        <input
          data-testid="member-set-name"
          value={setSaveName}
          autoFocus
          onChange={e => setSetSaveName(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); saveCurrentMemberSet(); }
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setSetSaveOpen(false); setSetSaveName(""); }
          }}
          onBlur={() => { setSetSaveOpen(false); setSetSaveName(""); }}
          placeholder={t("newTask.memberSetNamePlaceholder")}
          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          className="h-6 w-32 rounded-[4px] border-0 bg-[var(--color-bg-2)] px-2 text-[11.5px] text-[var(--color-fg)] outline-none ring-1 ring-inset ring-[var(--color-accent)]"
        />
      ) : (
        <button
          type="button"
          data-testid="member-set-save"
          onClick={() => setSetSaveOpen(true)}
          className="rounded-[4px] border border-dashed border-[var(--color-border)] px-2 py-[2px] text-[11.5px] text-[var(--color-fg-faint)] transition-colors hover:text-[var(--color-fg)]"
        >
          {t("newTask.memberSetSave")}
        </button>
      )}
    </div>
  );
  // Bulk flip for compositions with many members. Non-git members are pinned
  // to repo_root (no branches, no worktree), so "all worktree" skips them.
  // Persists each git member's new mode, same write-through as the row toggle.
  const setAllMemberModes = (mode: MemberMode) => {
    setMembers(prev => prev.map(m => ({ ...m, mode: m.non_git ? "repo_root" : mode })));
    for (const m of members) {
      if (!m.non_git) persistMemberMode(m.root_path, mode);
    }
  };
  const isMulti = (project?.type ?? "single") === "multi";
  // A plain-folder project has no branches, so it can only run in place. That
  // is a SINGLE-repo rule: a multi-repo project whose HOST is a plain folder
  // still worktrees its members, because `task_create_multi` makes the
  // wrapper dir itself for a non-git host (symlinking the shared CLAUDE.md /
  // .claude into it) and each git member is worktreed under it exactly as
  // under a git host. Clamping those projects to the main checkout took the
  // whole per-member list away from them.
  const hostNonGit = !!project?.non_git;
  const canWorktree = isMulti || !hostNonGit;
  // Sandbox is offered in every shape: the seatbelt + proxy cage the main
  // checkout identically to a worktree (task_open_repo takes sandbox args,
  // for single AND multi hosts), and the multi wrapper carries its own.
  const canSandbox = true;
  // Derived: Seatbelt cage on (Docker is its own separate flag below).
  // Drives the "send lists" gating.
  const sandbox = !dockerWanted && sandboxMode !== "off" && canSandbox;
  // Keychain row: enforcing modes only, and only sent while shown, so a
  // tick left behind by switching to Monitor never rides along.
  const kcRow = sandbox && sandboxMode !== "monitor";
  const blockKcArg = kcRow && blockKc;
  const roles = useSecrets(s => s.roles);
  const secretDefs = useSecrets(s => s.secrets);
  const roleAgent = agents.find(a => a.id === cli);
  const roleDef = roleDefault(project, roleAgent);
  const roleDisabled = roleDisabledReason(t, { docker: dockerWanted, mode: sandboxMode, seatbelt: osSandboxOk !== false });
  // What the task gets: the pick, but only while the block applies.
  const roleEff = roleDisabled === null && blockKcArg ? rolePick : "";
  // Saved on the task as picked. Not blocked: null, so Rust seeds it from
  // the defaults (seed_task_role), which apply once the block is turned on
  // (the footer's uncaged notice offers exactly that).
  const roleArg = roleDisabled === null && blockKcArg ? roleEff : null;
  const roleSeededFrom = roleDef && roleEff && roleEff === roleDef.id
    ? (roleDef.source === "project" ? { source: "project" as const } : { source: "agent" as const, agent: roleAgent?.display_name || cli })
    : null;
  const roleObj = roleEff ? roles.find(r => r.id === roleEff) ?? null : null;
  const pickRole = (id: string) => { setRolePick(id); if (id) setBlockKc(true); };
  const chooseBlockKc = (v: boolean) => { setBlockKc(v); if (!v) setRolePick(""); };
  const chooseSelection = (next: SandboxSelection) => {
    setSelection(next);
    const f = selectionToFields(next);
    if (f.docker || (f.mode !== "enforce" && f.mode !== "enforce-fs")) setRolePick("");
  };
  // YOLO is moot inside a cage (spawn turns it on, `isTaskCaged`) and has no
  // meaning when the default tab is not an agent, so the checkbox shows the
  // first as "auto" and hides for the second.
  const yoloCaged = isTaskCaged({ sandbox_mode: sandboxMode, docker_sandbox_enabled: dockerWanted });
  const yoloApplies = !isTerminalCli(cli);
  // Name the mode the way the chosen agent names it. "Skip permission prompts"
  // described something none of them shows you: claude calls it bypass
  // permissions MODE and prints a banner, not a prompt. The t() calls are
  // spelled out rather than built from the token so `usedKeys.test.ts` can see
  // them, and so a missing translation is a test failure and not a key
  // rendered into the dialog.
  const yoloArgs = agents.find(a => a.id === cli)?.capabilities?.yolo_args;
  const yoloMode = yoloModeName(yoloArgs);
  const yoloModeLabel =
    yoloMode === "bypassPermissions" ? t("newTask.yoloModeBypassPermissions")
    : yoloMode === "fullAccess" ? t("newTask.yoloModeFullAccess")
    : yoloMode === "allowAllTools" ? t("newTask.yoloModeAllowAllTools")
    : yoloMode === "autoApprove" ? t("newTask.yoloModeAutoApprove")
    : yoloMode === "yolo" ? t("newTask.yoloModeYolo")
    : yoloMode === "dangerous" ? t("newTask.yoloModeDangerous")
    : t("newTask.yoloSkipPrompts");
  const yoloArg = yoloForCreate(yolo, selection, yoloApplies);
  // Import mode (issue #5): instead of branching a fresh worktree, adopt
  // one that already exists on disk. Only offered for single-repo git
  // projects (multi composition / non-git folders don't apply). When on,
  // the git fields (branch / branch-from) are hidden and the
  // user picks from `importList` instead.
  const canImport = !isMulti && !project?.non_git && !isServer;
  const [importMode, setImportMode] = useState(false);
  const [importList, setImportList] = useState<ImportableWorktree[]>([]);
  const [importLoading, setImportLoading] = useState(false);
  const [importSelected, setImportSelected] = useState<string | null>(null);
  // Issue mode: seed the task from a GitHub issue / GitLab issue / Azure
  // DevOps work item. Same shape as import mode (a picker replacing the
  // name+branch fields), but it is orthogonal to worktree-vs-main-checkout -
  // picking an issue only prefills the name and branch and arms the prompt.
  // Loading is deferred to the moment the user asks for it: this is a
  // network call through gh/glab/az, and most New Task opens have nothing
  // to do with issues.
  const canIssues = !isMulti && !project?.non_git;
  const [issueMode, setIssueMode] = useState(false);
  const [issueLookup, setIssueLookup] = useState<IssueLookup | null>(null);
  // Which open issues the column lists: the repo's, or only the ones that
  // pulled YOU in (assigned, or an @-mention). GitHub only; see IssueScope in
  // forge.rs. Per-entry: re-entering the column starts back on "all".
  const [issueScope, setIssueScope] = useState<IssueScope>("all");
  // Bumped per fetch so a slow answer for a scope you already left cannot
  // overwrite the list for the one you clicked last.
  const issueFetchSeq = useRef(0);
  const [issueLoading, setIssueLoading] = useState(false);
  const [issuePicks, setIssuePicks] = useState<ForgeIssue[]>([]);
  const [issueQuery, setIssueQuery] = useState("");
  // Existing-branch mode: check out a branch that already exists (typically
  // someone else's, to review it) into a new worktree instead of cutting one.
  // Same shape as import mode: a picker replaces the branch field, and the
  // task-type toggle goes because the answer is always a worktree.
  // `checkoutBranch` is its own state rather than `branch`, so the
  // name-to-branch derive effect below can never overwrite a picked branch.
  const [checkoutMode, setCheckoutMode] = useState(false);
  const [checkoutBranch, setCheckoutBranch] = useState("");
  const [checkoutRefs, setCheckoutRefs] = useState<BranchContext | null>(null);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  // Pull request mode. Opens on lists about YOU: your open PRs and the ones
  // waiting on your review. "Every open PR" is not the default because it
  // does not scale (1,300 of them on the maintainer's work repo), and the
  // newest page of that is rarely the one you came for. It is one click away
  // ("All open"), fetched only on that click and capped at a page, and
  // anything older is reached by typing its number.
  const [prMode, setPrMode] = useState(false);
  // Which rail section's pane is showing. Every open starts on Task.
  const [section, setSection] = useState<Section>("task");
  const [prLookup, setPrLookup] = useState<PrPickList | null>(null);
  // The second list: open PRs waiting on YOUR review. Still scoped to you, so
  // it stays as small as the first. Fetched beside it, never blocking it.
  const [prReviewLookup, setPrReviewLookup] = useState<PrPickList | null>(null);
  const [prLoading, setPrLoading] = useState(false);
  // "For you" (the two lists above) or "All open". Starts on "For you" every
  // time the column is entered, like the issue chips start on All.
  const [prView, setPrView] = useState<"you" | "open">("you");
  const [prOpenLookup, setPrOpenLookup] = useState<PrPickList | null>(null);
  const [prOpenLoading, setPrOpenLoading] = useState(false);
  // A slow "All open" answer must not overwrite a newer one, or land after
  // the user went back to "For you": same sequence guard as the issue scopes.
  const prOpenSeq = useRef(0);
  const [prQuery, setPrQuery] = useState("");
  const [prBusy, setPrBusy] = useState(0);
  // A list painted from the shared cache whose re-fetch then failed: the
  // rows stay, and this says why they were not refreshed. Which list it is
  // about, so the PR pane shows it only under the view it belongs to.
  const [listRefreshErr, setListRefreshErr] = useState<{ list: "issues" | "you" | "open"; message: string } | null>(null);
  // Resume-args override, set at create so it applies from the FIRST spawn.
  // Exactly the field the task menu's "Resume override" edits
  // (Task.resume_override, task_set_resume_override): same storage, same
  // placeholder expansion, same "the agent owns a missing session" stance.
  //
  // Every agent gets this one. Codex, gemini and agy resume with
  // `--continue` / `resume --last`, which take no id, and raw resume args
  // work fine for them (GH #169). The "Resume a session" field below is the
  // narrower case: an external session id, only for agents declaring
  // `resume_id_args`. When both are filled the override wins, so the
  // session field steps aside (`sessionOverridden`).
  const [resumeOverride, setResumeOverride] = useState("");
  // Extra argv pinned to this task's agent (`Task.agent_args`), typed as one
  // line and split like the resume override, quotes keeping a value whole.
  const [agentArgsText, setAgentArgsText] = useState("");
  // An externally-started session the first spawn resumes (GH #169), the
  // dialog's version of `termic new --resume`.
  const [resumeSession, setResumeSession] = useState("");
  // Optional first message, typed into the agent once it finishes booting
  // (GH #192). Blank by default and blank for every existing entry point —
  // this exists so a `termic://` link can arrive with a summarized ticket
  // already in the box, and so the user SEES that text and can edit or
  // clear it before anything is created. Never auto-submitted from the
  // link: the Create button is the confirmation.
  const [prompt, setPrompt] = useState("");
  const promptRef = useRef<HTMLTextAreaElement>(null);
  // Agents that can't take a typed first message (a plain shell has no
  // prompt box to type into) hide the field rather than silently dropping
  // the text at create time.
  const canPrompt = cli !== "shell" && !isTerminalCli(cli);
  const agentLabel = agentDisplayName(cli);
  // Auto-grow to fit the content, capped by max-height (then it scrolls).
  //
  // Growing has to happen on ATTACH, not only when `prompt` changes, which
  // is why the ref below is a callback. The field is conditionally rendered
  // (`canPrompt`), so a seeded open sets the prompt in the same commit that
  // first mounts the textarea: the effect runs with `promptRef.current`
  // still null, and by the time the node exists `prompt` has not changed
  // again, so nothing ever grows it. A deep link's prompt then sat in a
  // one-row box (GH #192) and only sprang open once the user typed into it.
  // The effect still covers typing, where the node is already attached.
  const attachPrompt = useCallback((el: HTMLTextAreaElement | null) => {
    promptRef.current = el;
    growPrompt(el);
  }, []);
  useEffect(() => { growPrompt(promptRef.current); }, [prompt]);
  // A plain shell or a registry terminal entry (docker, ssh) has no agent
  // session to resume, so there is nothing for an override to replace. Every
  // real agent takes resume args, whether or not it can address a session by
  // id, which is the whole point of this being an args override.
  const canResumeOverride = cli !== "shell" && !isTerminalCli(cli);
  /** The override as sent to Rust: capability-gated, trimmed, blank → unset. */
  const resumeOverrideArg = () =>
    canResumeOverride ? resumeOverride.trim() || undefined : undefined;
  // Same capability gate for the extra args: a terminal has no agent to pass
  // them to, and a value typed before switching to one must not ride along.
  const agentArgsArg = () => {
    const a = canResumeOverride ? tokenizeArgs(agentArgsText.trim()) : [];
    return a.length ? a : undefined;
  };
  // the agent's own YOLO flags typed as extra args turn YOLO on for every
  // launch, out of reach of the checkbox and the issue / link hold, so they
  // count as YOLO for the warnings. A cage turns YOLO on anyway.
  const argsYolo = yoloApplies && !yoloCaged && !!yoloArgs?.length
    && `\0${(agentArgsArg() ?? []).join("\0")}\0`.includes(`\0${yoloArgs.join("\0")}\0`);
  // Resuming by id needs an agent that can address a session, and a single
  // task to seed it on (a multi-repo create takes no session id).
  const canResumeSession = canResumeOverride && cliSupportsResumeById(cli) && !isMulti;
  // spawnArgsForCli lets a resume override win outright, so a session id
  // beside one would never be used: not sent, and its field says why.
  const sessionOverridden = canResumeOverride && !!resumeOverride.trim();
  const resumeSessionArg = () => canResumeSession && !sessionOverridden ? resumeSession.trim() || undefined : undefined;
  // On a server, which of ITS credentials the agent runs on; the default
  // unless one is picked. Asked only when the agent pane could show it.
  const { t: tRemote } = useTranslation("remote");
  const serverId = project?.server ?? null;
  const serverName = useMachine(serverId ?? undefined)?.name ?? "";
  const [serverCreds, setServerCreds] = useState<AccountView[]>([]);
  const [credential, setCredential] = useState<string | null>(null);
  useEffect(() => {
    setServerCreds([]); setCredential(null);
    if (!serverId || !cli) return;
    let live = true;
    void accountsView(cli, false, serverId).then(v => { if (live) setServerCreds(v.accounts); }).catch(() => {});
    return () => { live = false; };
  }, [serverId, cli]);
  // Before the task is listed, so its first start is already on it.
  const applyCredential = async (taskId: string) => {
    if (credential && serverId) await setTaskAccount(taskId, cli, credential, serverId);
  };
  // The launch options under the agent: extra args, a session to resume, and
  // the resume args override (same copy as ResumeOverrideDialog). Agents
  // only, never a terminal.
  const agentLaunchFields = (
    <>
      <Field
        label={t("newTask.agentArgsLabel")}
        info={t("newTask.agentArgsHint", { agent: agentLabel })}
        hint={argsYolo ? <span className="text-[var(--color-err)]">{t("newTask.agentArgsYolo", { agent: agentLabel })}</span> : undefined}
      >
        <Input
          data-testid="agent-args"
          value={agentArgsText}
          onChange={e => setAgentArgsText(e.target.value)}
          placeholder={t("newTask.agentArgsPlaceholder")}
          className="font-mono"
          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        />
      </Field>
      {canResumeSession && (
        <Field
          label={t("newTask.resumeSessionLabel")}
          info={t("newTask.resumeSessionHint", { agent: agentLabel })}
          hint={sessionOverridden ? t("newTask.resumeSessionOverridden") : undefined}
        >
          <Input
            data-testid="resume-session"
            disabled={sessionOverridden}
            value={resumeSession}
            onChange={e => setResumeSession(e.target.value)}
            placeholder={t("newTask.resumeSessionPlaceholder")}
            className="font-mono"
            autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          />
        </Field>
      )}
      <Field
        label={t("newTask.resumeOverrideLabel")}
        info={t("newTask.resumeOverrideHint", { agent: agentLabel })}
      >
        <Input
          data-testid="resume-override"
          value={resumeOverride}
          onChange={e => setResumeOverride(e.target.value)}
          placeholder={t("newTask.resumeOverridePlaceholder")}
          className="font-mono"
          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        />
      </Field>
    </>
  );
  // Existing local branch names in the project's repo, loaded on open so the
  // auto-filled branch can dodge one still hanging around from an archived
  // task (issue #129). Empty until loaded / for non-git / multi projects.
  const [existingBranches, setExistingBranches] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  // Ref guard against double-submit. React batches setBusy(true) so the
  // button's `disabled` only updates on the next render — but during a
  // burst of Enter/click events, multiple submit() calls can already be
  // queued before that render lands. Without this guard, mashing Create
  // produces multiple worktrees on disk (the user's "hanged a lot of new
  // task" bug). The ref is checked + flipped synchronously inside
  // submit() so concurrent calls see the truth immediately.
  const submittingRef = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [err, setErr] = useState<string | null>(null);

  // Reset the form ONLY when the dialog opens for a different project —
  // never on re-fetches of the same project's data. Window-focus events fire
  // `loadAll()` (App.tsx) which replaces the projects array → `project`
  // object identity changes → an effect depending on `project` would wipe
  // every field the user just typed. Depending on `projectId` (a stable
  // string) avoids that. We seed CLI/base from the project but read them
  // imperatively at effect-time via getState so we don't need them in deps.
  //
  // `seedNonce` is the second key: a deep link arriving while the dialog is
  // ALREADY open for the same project changes no other dependency, so without
  // it the window would raise onto the previous link's name and prompt (GH
  // #192). It is bumped by `openNewTask` itself, so it can only change on an
  // explicit open — never on the `loadAll()` refetches this effect must
  // ignore.
  useEffect(() => {
    if (!projectId) return;
    const p = useApp.getState().projects.find(x => x.id === projectId);
    // Seed (from openNewTask's optional 2nd arg): used by the
    // "Duplicate task" flow to pre-fill `base` with the source
    // task's branch tip + optionally seed a name prefix.
    const seed = useUI.getState().newTaskSeed;
    const seededName = seed?.issue ? issueTaskName(seed.issue) : seed?.namePrefix ?? "";
    setName(seededName);
    const seededBranch = seed?.issue
      ? issueBranch(seed.issue, usePrefs.getState().branchPrefix)
      : derivedBranch(seededName, usePrefs.getState().branchPrefix);
    setBranch(seededBranch);
    setBranchEdited(false); setErr(null);
    setBase(seed?.baseBranch ?? p?.base_branch ?? "");
    // A LINK-supplied base is the one nobody can see before pressing Create:
    // a typo'd `base=` used to surface as a git error at create time, several
    // seconds later and with no hint that the URL caused it. So check it here
    // and say so next to the field.
    //
    // A warning, not a refusal, and not a blocked Create: create fetches the
    // base ref first (`git_fetch_base`), so a branch that exists only on the
    // remote and has never been fetched locally is legitimate — refusing it
    // would break links that work.
    setBaseUnknown(null);
    const seededBase = seed?.baseBranch;
    if (seededBase) {
      projectBranchContext(projectId)
        .then(ctx => {
          if (useUI.getState().newTaskProjectId !== projectId) return;
          const known = [...ctx.local, ...ctx.remote];
          if (!known.includes(seededBase)) setBaseUnknown(seededBase);
        })
        .catch(() => { /* no branch list ⇒ nothing to contradict */ });
    }
    // Pick a CLI that's actually present and respects the project's
    // saved default whenever usable. Order:
    //   1. project default — IF it's "shell" (always usable), or
    //      installed, or detection hasn't run yet (trust the saved
    //      pick before we know better).
    //   2. first installed agent (when project default is known-broken).
    //   3. "shell" as the no-agent fallback.
    const detected = isServer ? serverClis : useApp.getState().detectedClis;
    const list = useApp.getState().agents;
    const detectionRan = Object.keys(detected).length > 0;
    const isInstalled = (id: string) => detected[id]?.found === true;
    const isUsable = (id: string) =>
      id === "shell" || !detectionRan || isInstalled(id);
    //   0. an explicitly seeded agent (deep link) — but only if this
    //      install actually offers it, so a link naming an agent the user
    //      doesn't have falls through to the normal pick instead of
    //      selecting a pill that isn't there.
    const seededAgent =
      seed?.agent && list.some(a => !a.disabled && a.id === seed.agent) ? seed.agent
      : seed?.agent === "shell" ? "shell"
      : null;
    const projectDefault = p?.default_cli || "";
    setAgentUnknown(seed?.agent && !seededAgent ? seed.agent : null);
    const cli0 = seededAgent
      ? seededAgent
      : projectDefault && isUsable(projectDefault)
        ? projectDefault
        : list.find(a => !a.disabled && isInstalled(a.id))?.id ?? "shell";
    setCli(cli0);
    // Sandbox toggle defaults to project's preference OR the global
    // default (Settings → Sandbox). Either being true checks the box.
    // The user can still flip for THIS task - but once Create
    // fires, the pin is permanent on the Task record. The
    // three lists are seeded from the project's defaults; user
    // edits in this dialog land on the task ONLY, never on
    // the project.
    // Last-used SELECTION wins (the user's habit, now including Docker);
    // fall back to the project's Seatbelt-only default, then the app-wide
    // default (Settings → Sandbox), only before they've ever picked one.
    const sel0 = newTaskSandbox(p, readLastSandbox(), usePrefs.getState().globalDefaultSandboxKind);
    setSelection(sel0);
    // A default role (project's, then the agent's) starts picked, and with
    // it the Keychain block it needs, but only when the seeded sandbox can
    // carry a role at all.
    const role0 = roleDefault(p, list.find(a => a.id === cli0));
    const sel0f = selectionToFields(sel0);
    const roleOk0 = !!role0 && !sel0f.docker && (sel0f.mode === "enforce" || sel0f.mode === "enforce-fs")
      && useSecrets.getState().roles.some(r => r.id === role0.id);
    setRolePick(roleOk0 ? role0!.id : "");
    setBlockKc(roleOk0);
    const yoloDefault = projectYoloDefault(p, usePrefs.getState().defaultYolo);
    yoloDefaultRef.current = yoloDefault;
    const promptFromLink = !!seed?.prompt;
    setYolo(yoloDefault && !promptFromLink);
    setYoloHeld(yoloDefault && promptFromLink ? "link" : null);
    // Seed with project's lists immediately; once Settings loads,
    // merge global defaults on top (dedupe-preserving order).
    setSbRw((p?.sandbox_rw_paths ?? []).join("\n"));
    setSbHosts((p?.sandbox_allowed_hosts ?? []).join("\n"));
    setDockerMounts("");
    // (Per-member spec seeding lives in the useLayoutEffect below, so the
    // rows land on the first painted frame.)
    settingsLoad().then(s => {
      const merge = (...lists: (string[] | undefined)[]) => {
        const seen = new Set<string>(); const out: string[] = [];
        for (const list of lists) {
          for (const v of list ?? []) {
            if (v && !seen.has(v)) { seen.add(v); out.push(v); }
          }
        }
        return out.join("\n");
      };
      // For multi-repo: union globals + host + every INCLUDED member's
      // sandbox lists (carried inline on the member). A subset seed
      // (Duplicate) leaves unchecked members' lines out — unioning all
      // members would pin them, and since the textarea wouldn't equal the
      // checked-set union, resyncSandbox would never fix it either.
      sbGlobals.current = s;
      const multi = (p?.type ?? "single") === "multi";
      const wanted = seed?.memberPaths ? new Set(seed.memberPaths) : null;
      const incl = multi
        ? (p?.members ?? []).filter(pm => !wanted || wanted.has(pm.root_path))
        : [];
      const u = memberSandboxUnion(s, p, incl);
      setSbRw(u.rw.join("\n"));
      setSbHosts(u.hosts.join("\n"));
      setDockerMounts(merge(s.docker_default_extra_mounts));
    }).catch(() => {});
    // Import mode: off by default. We eager-load the project's existing
    // unopened worktrees so the "Import a worktree"
    // affordance only appears when there's actually something to import.
    const canImp = (p?.type ?? "single") !== "multi" && !p?.non_git && !p?.server;
    const wantImport = !!seed?.importMode && canImp;
    setImportSelected(null); setImportList([]); setImportLoading(false);
    setResumeOverride("");
    setAgentArgsText("");
    setResumeSession("");
    if (seed?.issue) {
      setPrompt(buildIssuesPrompt([seed.issue], MAX_PROMPT_CHARS, ""));
      setYolo(false);
      setYoloHeld("issue");
      setIssuePicks([seed.issue]);
    } else {
      setPrompt(seed?.prompt ?? "");
      setIssuePicks([]);
    }
    // (The source flags themselves reset in the layout effect below.)
    // Issue mode is per-OPEN, like import mode beside it. It was left out of
    // this reset, so picking issue #42 in project A and cancelling meant the
    // next open - for a DIFFERENT project - still showed project A's issue
    // list, and creating from it seeded the agent with project A's issue.
    setIssueLookup(null);
    setIssueScope("all");
    // The filter text is per-open too: a query typed against one project's
    // list must not silently carry into the next project's picker.
    setIssueQuery("");
    setIssueLoading(false);
    setListRefreshErr(null);
    // PR mode is per-open for exactly the issue-mode reason above: leaving
    // it set reopened a different project straight into the PR pane with
    // the PREVIOUS project's cached list.
    setPrLookup(null);
    setPrReviewLookup(null);
    setPrView("you");
    setPrOpenLookup(null);
    setPrOpenLoading(false);
    setPrQuery("");
    setPrLoading(false);
    setPrBusy(0);
    // Existing-branch mode is per-open too, like issue mode beside it: a
    // branch picked for one project must not survive into the next open.
    setCheckoutBranch("");
    setCheckoutRefs(null);
    setCheckoutLoading(false);
    // A seed can ask to open straight into the issue picker (the palette's
    // "New task from an issue…" row routes through the project picker and
    // arrives here). Only where issues are a thing at all - `canImp` is the
    // same single-repo-git test `canIssues` uses. This runs after the resets
    // above, so it wins; a seed carrying both modes lands on issues, which is
    // the more specific of the two.
    if (seed?.issueMode && canImp) enterIssues();
    // Load existing branches so `derived` can auto-number past a collision
    // (#129). Only meaningful for single-repo git projects (worktree mode).
    setExistingBranches([]);
    if (canImp) {
      // Guarded like the pickers: a slow `git branch` landing after a
      // re-open would feed THIS project's collision check another repo's
      // branch names.
      const stale = staleFor(projectId, seed);
      projectGitBranches(projectId).then(b => { if (!stale()) setExistingBranches(b); }).catch(() => {});
    }
    // Non-git folders can't be worktreed → force repo_root. Everything else
    // restores the user's last-used type (main checkout by default). Shares
    // the `newTaskLastMode` key with the sidebar quick menu, so the toggle
    // choice carries across both surfaces.
    // A seeded mode (deep link) outranks the remembered choice — the link
    // asked for a specific shape. The non-git clamp still wins over both;
    // parseDeepLink rejects `worktree` on a non-git project up front, so
    // this only ever catches a project that lost its git dir since.
    // Same rule as `canWorktree` above, computed off the effect's own project.
    const clamped = !!p?.non_git && (p?.type ?? "single") !== "multi";
    // An import seed (the launcher's "Import worktree") needs a worktree to
    // put it in, so it opens on one without touching the remembered mode.
    setMode(clamped ? "repo_root" : wantImport ? "worktree" : (seed?.mode ?? readLastMode() ?? "repo_root"));
    if (canImp) loadImportable(projectId);
    setBusy(false);
    submittingRef.current = false;
  }, [projectId, seedNonce]);

  // The member rows seed in a LAYOUT effect, separate from the big reset
  // above: useEffect runs after first paint, so a multi-project open would
  // paint one frame of an empty (or previous project's) member list before
  // the rows pop in — reads as a flicker against the dialog's own mount
  // animation. Layout effects commit before paint, so the seeded state is
  // what's painted.
  useLayoutEffect(() => {
    if (!projectId) return;
    const p = useApp.getState().projects.find(x => x.id === projectId);
    const seed = useUI.getState().newTaskSeed;
    if ((p?.type ?? "single") === "multi") {
      const remembered = readMemberModes();
      // A seed can pin the member subset (Duplicate of a subset task);
      // absent = everything in.
      const seedSet = seed?.memberPaths ? new Set(seed.memberPaths) : null;
      const seeded: MemberSpec[] = (p?.members ?? []).map(pm => ({
        root_path: pm.root_path,
        name: pm.name,
        non_git: !!pm.non_git,
        // Everything starts included; subsets are unchecks / a saved set.
        included: seedSet ? seedSet.has(pm.root_path) : true,
        mode: seedMemberMode(!!pm.non_git, remembered, pm.root_path),
        branch: "",
        base_branch: pm.base_branch || "",
      }));
      setMembers(seeded);
      setMemberSets(readMemberSets(projectId));
    } else {
      setMembers([]);
      setMemberSets([]);
    }
    setSetSaveOpen(false); setSetSaveName("");
    // Per-open, and here rather than in the passive reset above so a reopen
    // never paints one frame of the section it was closed on.
    setSection("task");
    // The source flags too, for the picker column. Reset in the passive
    // effect, a reopen first committed the column it was closed on and then
    // played its shrink-out on a fresh dialog. `hadPicker` is set to what
    // this open shows, so the flip from the closed state is not read as a
    // leave.
    const wantImport = !!seed?.importMode && (p?.type ?? "single") !== "multi" && !p?.non_git;
    setImportMode(wantImport);
    setIssueMode(false);
    setPrMode(false);
    setCheckoutMode(false);
    hadPicker.current = wantImport;
    setPickerLeaving(false);
  }, [projectId, seedNonce]);

  // Tauri event unlisten handles. Owned by submit() (which registers them
  // imperatively BEFORE invoking taskCreate — guaranteed ordering vs
  // the old useEffect-based subscription that races against fast/empty
  // setup scripts). Cleaned up on unmount + before each new submission.
  const unlistenRef = useRef<Array<() => void>>([]);
  useEffect(() => () => {
    for (const u of unlistenRef.current) u();
    unlistenRef.current = [];
  }, []);

  // Branch auto-fills from the name, but ONLY until the user touches the
  // branch field — after that it's theirs and we never clobber it (#15:
  // no more fighting a prefix you didn't want). Default shape is
  // `feature/<name>`, fully editable. A name that's already a qualified
  // branch (contains a "/", e.g. a Linear "username/my-feature" pasted
  // straight in) is taken verbatim with no prefix.
  const derived = useMemo(() => {
    const seed = useUI.getState().newTaskSeed;
    const base = seed?.issue
      ? issueBranch(seed.issue, branchPrefix)
      : derivedBranch(name, branchPrefix);
    return uniqueBranch(base, existingBranches);
  }, [name, branchPrefix, existingBranches]);
  // The name is real but derives no branch at all: every character of it is
  // outside a-z0-9-_ (an all-punctuation name, or a non-Latin script, which
  // `slugify` folds out because the slug is a path segment as well as a ref).
  // Only when the user has not typed their own branch — theirs is theirs.
  const nameSlugsAway = !!name.trim() && !derived && !branchEdited;
  // each warning the Task pane can show, gated exactly as the pane renders
  // it, so the rail's dot never points at text the pane is not showing.
  const branchFields = !importMode && mode === "worktree";
  const warnSlug = branchFields && !checkoutMode && nameSlugsAway;
  const warnBase = branchFields && !isMulti && !!baseUnknown && base === baseUnknown;
  useEffect(() => { if (!branchEdited) setBranch(derived); }, [derived, branchEdited]);

  /** A fetch that outlives a close must not land in the NEXT open. Two
   *  conditions: a different projectId is the obvious one; the same-
   *  project reopen is caught by seed IDENTITY - openNewTask mints a
   *  fresh `newTaskSeed` object every call (the nonce inside it resets
   *  to 1 after close, so it can't be compared). */
  const staleFor = (pid: string, seed: object | null) => () => {
    const u = useUI.getState();
    return u.newTaskProjectId !== pid || u.newTaskSeed !== seed;
  };

  // Load the project's importable (existing, unopened) worktrees.
  // Declared as a hoisted function so the open-effect can call it.
  function loadImportable(pid: string) {
    setImportLoading(true);
    // Same stale guard as the issue/branch fetches: the list outlives a
    // close, and late worktree paths would be pickable rows for the wrong
    // project.
    const stale = staleFor(pid, useUI.getState().newTaskSeed);
    taskImportableWorktrees(pid)
      .then(list => { if (!stale()) setImportList(list); })
      .catch(e => { if (!stale()) setErr(String(e)); })
      .finally(() => { if (!stale()) setImportLoading(false); });
  }

  // Flip into import mode from the in-form affordance, lazy-loading the
  // worktree list the first time. The list is the next step, and it sits at
  // the end of the tab order (the column comes after Name and the prompt),
  // so focus moves to it the way Branch focuses its input. Flushed first: the
  // rows do not exist until import mode renders.
  function enterImport() {
    if (!projectId) return;
    flushSync(() => {
      setImportMode(true);
      setCheckoutMode(false);
      if (issueMode) exitIssues();
      if (prMode) exitPrs();
      setErr(null);
    });
    formRef.current?.querySelector<HTMLElement>(IMPORT_ROW)?.focus();
    if (importList.length === 0 && !importLoading) loadImportable(projectId);
  }

  // Pick an existing worktree to import. Seed the name from its branch
  // (or the dir basename for a detached HEAD) so it's a one-step adopt.
  function pickImport(wt: ImportableWorktree) {
    setImportSelected(wt.path);
    const baseName = wt.path.split("/").pop() || "worktree";
    setName(wt.branch || baseName);
  }

  // The first message, if the user left one AND the chosen agent can take
  // one. Typed into the task's default tab once its agent finishes booting
  // (lib/seedPrompt); best-effort, so a create never fails over a prompt.
  function seedFirstMessage(taskId: string) {
    if (!canPrompt) return;
    // There used to be a second seeder beside this one that composed and sent
    // the issue prompt itself, which meant an issue task's first message was
    // never shown to the user before it went out. Picking an issue now fills
    // THIS box instead (toggleIssue), so there is one seeder, the user sees the
    // prompt, and they can edit or clear it before Create.
    //
    // SETUP_SPAWN_DEADLINE_MS, not the default: the issue seeder used the long
    // one because a task can sit behind a setup script before its PTY ever
    // spawns. That was never specific to issues - a typed first message on a
    // repo with a slow setup script hit the same wall and vanished - so the
    // patient deadline now covers both.
    seedPromptWhenReady(taskId, prompt.trim(), SETUP_SPAWN_DEADLINE_MS);
  }

  /** Flip into existing-branch mode. Re-reads the repo's branches on every
   *  entry (local git, no network), so one fetched since the dialog opened
   *  shows up. A branch this repo has never fetched is simply typed: Rust
   *  fetches it on create (`checkout_existing_branch`). */
  function enterCheckout() {
    if (!projectId) return;
    setCheckoutMode(true);
    setImportMode(false);
    setImportSelected(null);
    if (issueMode) exitIssues();
    if (prMode) exitPrs();
    setErr(null);
    setCheckoutLoading(true);
    // Same stale guard as enterIssues: the context fetch outlives a close,
    // and late refs would seed the reopened dialog's checkout pane.
    const stale = staleFor(projectId, useUI.getState().newTaskSeed);
    projectBranchContext(projectId)
      .then(refs => { if (!stale()) setCheckoutRefs(refs); })
      .catch(e => { if (!stale()) setErr(String(e)); })
      .finally(() => { if (!stale()) setCheckoutLoading(false); });
  }

  /** "I want a new branch off this one": New branch, cut from the branch
   *  that was about to be checked out. */
  function branchFromCheckout() {
    const b = checkoutBranch.trim();
    chooseSource("new");
    setBase(b);
    setBaseUnknown(null);
  }

  function exitCheckout() {
    setCheckoutMode(false);
    setCheckoutBranch("");
    setErr(null);
  }

  function enterPrs() {
    if (!projectId) return;
    setPrMode(true);
    setImportMode(false);
    setImportSelected(null);
    if (issueMode) exitIssues();
    setCheckoutMode(false);
    setErr(null);
    setPrQuery("");
    setPrView("you");
    setPrOpenLookup(null);
    setPrOpenLoading(false);
    prOpenSeq.current++;
    setListRefreshErr(null);
    // Painted from the shared cache when it has the list, and re-fetched
    // either way, like the issue list (loadIssues).
    const mineQuery = { projectId, kind: "prs", scope: "mine" } as const;
    const shownMine = cachedForgeList(mineQuery);
    setPrLookup(shownMine);
    setPrLoading(!shownMine);
    // Same stale guard as enterIssues: a lookup landing in a re-opened
    // dialog would show the previous project's PRs.
    const stale = staleFor(projectId, useUI.getState().newTaskSeed);
    fetchForgeList(mineQuery, { urgent: true })
      .then(l => {
        if (stale()) return;
        const { lookup, refreshErr } = afterRevalidate(shownMine, l);
        setPrLookup(lookup);
        if (refreshErr) setListRefreshErr({ list: "you", message: refreshErr });
      })
      .catch(e => {
        if (stale()) return;
        if (shownMine) setListRefreshErr({ list: "you", message: String(e) });
        else setErr(String(e));
      })
      .finally(() => { if (!stale()) setPrLoading(false); });
    // A failure here only hides the section: the list above already says
    // why the forge cannot be reached, and saying it twice is noise. Rows
    // painted from the cache stay through one, for the same reason.
    const reviewQuery = { projectId, kind: "prs", scope: "review" } as const;
    const shownReview = cachedForgeList(reviewQuery);
    setPrReviewLookup(shownReview);
    fetchForgeList(reviewQuery, { urgent: true })
      .then(l => { if (!stale()) setPrReviewLookup(afterRevalidate(shownReview, l).lookup); })
      .catch(() => {});
  }

  function exitPrs() {
    setPrMode(false);
    setPrLookup(null);
    setPrReviewLookup(null);
    setPrView("you");
    setPrOpenLookup(null);
    setPrOpenLoading(false);
    prOpenSeq.current++;
    setPrQuery("");
    setErr(null);
    setListRefreshErr(null);
  }

  /** "All open" is fetched on the click, never on entry: someone who never
   *  asks for the repo's list pays nothing for it. Refetched on each click,
   *  like the issue scopes, so a PR opened a minute ago shows up; the last
   *  answer paints from the shared cache meanwhile. Going back to "For you"
   *  needs no fetch, its lists are already loaded. */
  function choosePrView(next: "you" | "open") {
    if (next === prView || !projectId) return;
    setPrView(next);
    setErr(null);
    if (next === "you") {
      prOpenSeq.current++;
      setPrOpenLoading(false);
      return;
    }
    const reopened = staleFor(projectId, useUI.getState().newTaskSeed);
    const seq = ++prOpenSeq.current;
    const stale = () => reopened() || seq !== prOpenSeq.current;
    const query = { projectId, kind: "prs", scope: "open", limit: PR_OPEN_LIMIT } as const;
    const shown = cachedForgeList(query);
    setPrOpenLookup(shown);
    setPrOpenLoading(!shown);
    setListRefreshErr(e => (e?.list === "open" ? null : e));
    fetchForgeList(query, { urgent: true })
      .then(l => {
        if (stale()) return;
        const { lookup, refreshErr } = afterRevalidate(shown, l);
        setPrOpenLookup(lookup);
        if (refreshErr) setListRefreshErr({ list: "open", message: refreshErr });
      })
      .catch(e => {
        if (stale()) return;
        if (shown) setListRefreshErr({ list: "open", message: String(e) });
        else setPrOpenLookup({ provider: null, remote_url: "", status: "error", message: String(e), prs: [] });
      })
      .finally(() => { if (!stale()) setPrOpenLoading(false); });
  }

  /** Where this task comes from. Derived from the mode flags rather than
   *  stored beside them: they are what the rest of the dialog reads, and a
   *  second source of truth would be one more thing to keep in step.
   *
   *  Rendered as a row of sub-tabs under the task type, because these five
   *  are one question ("where does this task come from") and they used to be
   *  four separate buttons crowding the title line. */
  type TaskSource = "new" | "branch" | "issue" | "pr" | "import";
  const source: TaskSource =
    importMode ? "import" : checkoutMode ? "branch" : issueMode ? "issue" : prMode ? "pr" : "new";

  function chooseSource(next: TaskSource) {
    if (next === source) return;
    // Leave whatever is on before entering the next: each `enter*` already
    // clears its siblings, but "new" has no enter of its own.
    if (next === "new") {
      if (importMode) { setImportMode(false); setImportSelected(null); }
      if (checkoutMode) exitCheckout();
      if (issueMode) exitIssues();
      if (prMode) exitPrs();
      setErr(null);
      return;
    }
    if (next === "import") { enterImport(); return; }
    if (next === "branch") { enterCheckout(); return; }
    if (next === "issue") { enterIssues(); return; }
    enterPrs();
  }


  /** Turn a PR into a branch this repo has, then hand over to the ordinary
   *  check-out-a-branch flow: nothing about worktree creation is special here,
   *  and reusing that path means the PR route inherits everything it already
   *  handles. */
  async function pickPr(pr: ForgePr) {
    if (!projectId) return;
    // The fetch → checkout chain outlives a close: every step re-checks the
    // dialog is still open for THIS project before touching state, and before
    // the mutating checkout most of all (a repo_root pick would otherwise
    // switch the live checkout after the user already walked away).
    const stale = staleFor(projectId, useUI.getState().newTaskSeed);
    setPrBusy(b => b + 1);
    setErr(null);
    try {
      const branch = await projectFetchPrBranch(projectId, pr.number, pr.head_ref, pr.cross_repository);
      if (stale()) return;
      if (mode === "repo_root") {
        // Main checkout: the task IS the repo's live checkout, so getting onto
        // the PR means moving the checkout itself. Stash-safe on the Rust side
        // (stash, switch, pop, and put the work back if the switch fails), and
        // said out loud afterwards, because this branch change is shared with
        // every other main-checkout task, the editor and any dev server.
        const res = await projectGitCheckout(projectId, branch);
        if (stale()) return;
        void refreshMainCheckoutBranches();
        setPrMode(false);
        setName(n => n.trim() || `pr-${pr.number}`);
        useUI.getState().pushToast(
          res.conflicted
            ? t("newTask.prCheckedOutConflict", { branch })
            : res.stashed
              ? t("newTask.prCheckedOutStashed", { branch })
              : t("newTask.prCheckedOut", { branch }),
          res.conflicted ? "error" : "info",
        );
        return;
      }
      // Re-read the refs: the branch was created a moment ago, so the context
      // fetched when the dialog opened does not know it yet and the branch
      // field would flag its own fresh branch as unknown.
      const refs = await projectBranchContext(projectId).catch(() => null);
      if (stale()) return;
      if (refs) setCheckoutRefs(refs);
      setCheckoutBranch(branch);
      setPrMode(false);
      setCheckoutMode(true);
    } catch (e) {
      if (!stale()) setErr(String(e));
    } finally {
      if (!stale()) setPrBusy(b => b - 1);
    }
  }

  /** One clickable PR in either list. Picking one from "waiting for your
   *  review" is the same pick as one of yours: fetch the head, then check it
   *  out into the task. */
  const prRow = (pr: ForgePr) => (
    <li key={pr.number} className="min-w-0">
      <button
        type="button"
        data-testid="pr-row"
        data-pr-number={pr.number}
        disabled={prBusy > 0}
        onClick={() => void pickPr(pr)}
        className="flex w-full min-w-0 flex-col gap-0.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--color-accent)] disabled:opacity-60"
      >
        <span className="flex w-full min-w-0 items-center gap-1.5 text-[12.5px] text-[var(--color-fg)]">
          <span className="shrink-0 font-mono text-[11.5px] text-[var(--color-fg-faint)]">{prRef(pr.provider, pr.number)}</span>
          <span className="min-w-0 truncate">{pr.title}</span>
          {pr.draft && (
            <span className="shrink-0 rounded bg-[var(--color-bg-3)] px-1 py-px text-[10.5px] text-[var(--color-fg-faint)]">
              {t("newTask.prDraft")}
            </span>
          )}
        </span>
        <span className="truncate font-mono text-[11px] text-[var(--color-fg-faint)]">
          {pr.head_ref}{pr.cross_repository ? ` · ${t("newTask.prFork")}` : ""}
        </span>
      </button>
    </li>
  );

  async function pickPrByNumber() {
    if (!projectId) return;
    const n = parsePrRef(prQuery);
    if (!n) { setErr(t("newTask.prNumberUnparsed")); return; }
    const stale = staleFor(projectId, useUI.getState().newTaskSeed);
    setPrBusy(b => b + 1);
    setErr(null);
    try {
      const found = await projectForgePrs(projectId, { number: n });
      if (stale()) return;
      // A miss keeps the loaded list: replacing prLookup wholesale would
      // strand the pane on the not-found message with no way back.
      if (found.status === "not-found") setErr(found.message);
      else setPrLookup(found);
      const pr = found.prs[0];
      if (pr) await pickPr(pr);
    } catch (e) {
      if (!stale()) setErr(String(e));
    } finally {
      if (!stale()) setPrBusy(b => b - 1);
    }
  }

  // Adopt an existing worktree. No worktree-add / file-copy / setup
  // script, so this skips the streaming phases entirely.
  /** Flip into issue mode and fetch. Re-fetches on every entry so a freshly
   *  filed issue shows up without reopening the dialog. */
  function enterIssues() {
    setIssueMode(true);
    setImportMode(false);
    setCheckoutMode(false);
    // The sources are one question with one answer: arriving here from a PR
    // closes that pane, the same way enterPrs clears this one.
    if (prMode) exitPrs();
    setErr(null);
    if (!projectId) return;
    setIssueScope("all");
    loadIssues("all");
  }

  function loadIssues(scope: IssueScope) {
    if (!projectId) return;
    // The last answer for this list paints at once when the shared cache has
    // one (Todos fills it too, and it survives a relaunch); the spinner is
    // only for a list never fetched. Re-fetched either way, so a freshly
    // filed issue still shows up.
    const query = { projectId, kind: "issues", scope, limit: 50 } as const;
    const shown = cachedForgeList(query);
    setIssueLookup(shown);
    setIssueLoading(!shown);
    setListRefreshErr(e => (e?.list === "issues" ? null : e));
    // The fetch outlives a close: a stale lookup landing in a re-opened
    // dialog would seed the wrong project's issues (and its provider into
    // the pane copy and prompts). Same guard as projectBranchContext above,
    // plus the sequence check for a scope clicked away from mid-fetch.
    const reopened = staleFor(projectId, useUI.getState().newTaskSeed);
    const seq = ++issueFetchSeq.current;
    const stale = () => reopened() || seq !== issueFetchSeq.current;
    fetchForgeList(query, { urgent: true })
      .then(l => {
        if (stale()) return;
        const { lookup, refreshErr } = afterRevalidate(shown, l);
        setIssueLookup(lookup);
        if (refreshErr) setListRefreshErr({ list: "issues", message: refreshErr });
      })
      .catch(e => {
        if (stale()) return;
        if (shown) setListRefreshErr({ list: "issues", message: String(e) });
        else setIssueLookup({ provider: null, remote_url: "", status: "error", message: String(e), issues: [] });
      })
      .finally(() => { if (!stale()) setIssueLoading(false); });
  }

  function chooseIssueScope(next: IssueScope) {
    if (next === issueScope) return;
    setIssueScope(next);
    loadIssues(next);
  }

  // Resolve the project's forge up front. Backed by a cached, network-free
  // command, so this costs one `git remote get-url` per repo per 5 minutes
  // and gates whether the issue affordance exists at all: a repo on
  // Bitbucket, a plain SSH host, or no remote shows nothing.
  useEffect(() => {
    if (projectId) void usePr.getState().resolveProvider(projectId);
  }, [projectId]);
  const forgeProvider = usePr(s => (projectId ? s.providerByProject[projectId] ?? null : null));
  const forges = usePr(s => s.forges);
  const cliBin = forgeCli(forgeProvider);
  const forgeRow = forges?.find(f => f.provider === forgeProvider);
  const forgeCliReady = !!forgeRow?.authed;
  const warnForge = (source === "issue" || source === "pr") && !!forges && !forgeCliReady;
  const warnNoPromptBox = issuePicks.length > 0 && !canPrompt;

  // Client-side filter over the already-fetched list: no extra round-trip
  // for typing, and 50 issues is small enough to scan in the renderer.
  const visibleIssues = useMemo(() => {
    const all = issueLookup?.issues ?? [];
    const q = issueQuery.trim().toLowerCase();
    if (!q) return all;
    return all.filter(i =>
      String(i.number).includes(q) ||
      i.title.toLowerCase().includes(q) ||
      i.labels.some(l => l.toLowerCase().includes(q)),
    );
  }, [issueLookup, issueQuery]);

  // The picker's rows, filtered by what is typed. Local git only, so this is
  // cheap; the cap in branchChoices is what keeps a repo with thousands of
  // remote refs from rendering thousands of buttons.
  const checkoutView = useMemo(
    () => (checkoutRefs ? branchChoices(checkoutRefs, checkoutBranch) : null),
    [checkoutRefs, checkoutBranch],
  );
  // Memoized with the rows: both walk every remote ref, and this dialog
  // re-renders on each keystroke in ANY field.
  const checkoutRemotes = useMemo(() => (checkoutRefs ? remoteNames(checkoutRefs) : []), [checkoutRefs]);
  const checkoutUnfetched = useMemo(
    () => !!checkoutRefs && !!checkoutBranch.trim() && !isKnownBranch(checkoutRefs, checkoutBranch),
    [checkoutRefs, checkoutBranch],
  );
  // The task name a checkout gets when Name is left blank: the branch minus
  // its remote, the same default `termic new --checkout` uses. Shown as the
  // Name field's placeholder, so the default is visible before Create.
  const checkoutName = checkoutTaskName(checkoutBranch, checkoutRemotes);
  const effectiveName = checkoutMode ? (name.trim() || checkoutName) : name.trim();

  function exitIssues() {
    setIssueMode(false);
    // Drop the composed prompt with it. The name and branch survive because
    // they are just text the user may well want to keep; a first message that
    // opens "GitHub issue #266:" is actively wrong on a task that is no longer
    // about that issue, and "blank task instead" says what it clears.
    if (issuePicks.length > 0) {
      setPrompt("");
      if (yoloHeld === "issue") { setYolo(yoloDefaultRef.current); setYoloHeld(null); }
    } else if (yoloHeld === "issue" && !prompt.trim()) {
      setYolo(yoloDefaultRef.current);
      setYoloHeld(null);
    }
    setIssuePicks([]);
    setErr(null);
    setListRefreshErr(null);
  }

  /** Fills name, branch and first message from the picks: the LAST one
   *  supplies the name and branch, and the prompt covers every pick - one
   *  task seeded with all of them, created by the ordinary single submit. */
  function fillFromPicks(picks: ForgeIssue[]) {
    const lead = picks[picks.length - 1];
    setName(issueTaskName(lead));
    setBranch(uniqueBranch(issueBranch(lead, branchPrefix), existingBranches));
    // Marked edited so the derived-branch effect doesn't immediately
    // overwrite `issue-NNN-…` with `feature/<name>` on the name change.
    setBranchEdited(true);
    // Budgeted so the composed prompt fits what the box will actually send.
    setPrompt(buildIssuesPrompt(picks, MAX_PROMPT_CHARS, issueLookup?.remote_url ?? ""));
    // The issues' authors wrote that prompt, so a YOLO default steps back
    // (see `yoloHeld`). A box the user ticked themselves steps back too: the
    // text it was ticked for has just been replaced. One already held for a
    // link now says "the issue", since that is whose text is in the box.
    if (yolo || yoloHeld) { setYolo(false); setYoloHeld("issue"); }
  }

  /** Rows are a multi-select: every ticked issue goes into the ONE task's
   *  prompt. Toggling rebuilds name/branch (from the lead pick) and the
   *  prompt (all picks), so the box always previews exactly what the agent
   *  will get; un-picking the last clears the prompt - name and branch stay,
   *  same as leaving issue mode.
   *
   *  It does NOT force worktree mode: an issue task in the main checkout is a
   *  legitimate thing to want, and silently switching the mode under the user
   *  would be worse than letting them choose. */
  function toggleIssue(issue: ForgeIssue) {
    const rest = issuePicks.filter(p => p.number !== issue.number);
    const next = rest.length === issuePicks.length ? [...issuePicks, issue] : rest;
    setIssuePicks(next);
    if (next.length > 0) fillFromPicks(next);
    else {
      setPrompt("");
      // Release the branch-edited latch fillFromPicks set: with no picks
      // left, the derived branch should follow the name again.
      setBranchEdited(false);
      if (yoloHeld === "issue") { setYolo(yoloDefaultRef.current); setYoloHeld(null); }
    }
    setErr(null);
  }

  async function submitImport() {
    if (!projectId || !importSelected || !name.trim()) return;
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true); setErr(null);
    try {
      const splitLines = (s: string) => s.split("\n").map(l => l.trim()).filter(Boolean);
      const place = useUI.getState().newTaskSeed?.place;
      const w = await withCreateLock(() => taskImportWorktree(
        projectId, importSelected, name.trim(), cli,
        {
          enabled: sandbox, mode: sandboxMode, rwPaths: splitLines(sbRw), allowedHosts: splitLines(sbHosts),
          blockKeychain: blockKcArg, role: roleArg,
          docker: dockerWanted, dockerExtraMounts: dockerWanted ? splitLines(dockerMounts) : undefined,
        },
        resumeSessionArg(),
        // Gated on capability, not just field state: the input hides when
        // the agent switches to one with nothing to resume, but the typed
        // value would otherwise still ride along.
        resumeOverrideArg(),
        yoloArg,
        agentArgsArg(),
      ));
      await applyCredential(w.id);
      await applyPlacement(projectId, w.id, place);
      await loadAll();
      setActive(w.id);
      seedFirstMessage(w.id);
      close();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  // Repo-root create: no worktree, no file-copy, no setup script — just open
  // the agent in the repo's live checkout (same IPC the sidebar "Run in repo"
  // rows use). Skips the streaming phases entirely, like submitImport.
  async function submitRepoRoot() {
    if (!projectId || !name.trim()) return;
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true); setErr(null);
    try {
      const splitLines = (s: string) => s.split("\n").map(l => l.trim()).filter(Boolean);
      // Serialized behind the app-wide create lock, same as every
      // other create path (createLock.ts).
      const place = useUI.getState().newTaskSeed?.place;
      const w = await withCreateLock(() => taskOpenRepo(
        projectId, cli, name.trim(),
        {
          enabled: sandbox, mode: sandboxMode, rwPaths: splitLines(sbRw), allowedHosts: splitLines(sbHosts),
          blockKeychain: blockKcArg, role: roleArg,
          docker: dockerWanted, dockerExtraMounts: dockerWanted ? splitLines(dockerMounts) : undefined,
        },
        undefined,
        resumeSessionArg(),
        resumeOverrideArg(),
        agentArgsArg(),
        yoloArg,
        // Multi-repo: link only the checked members into the live host
        // checkout. Single-repo takes no member list at all.
        isMulti ? includedMembers.map(m => m.root_path) : undefined,
      ));
      await applyCredential(w.id);
      await applyPlacement(projectId, w.id, place);
      await loadAll();
      setActive(w.id);
      seedFirstMessage(w.id);
      close();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  async function submit() {
    // Remember how the user works for next time. The task type is the
    // host-level shape for multi too (members keep their own per-row memory);
    // sandbox mode is remembered whenever a create can carry one.
    persistLast(LS_LAST_MODE, mode);
    // Sandbox can now ride on a single-repo main-checkout create too, so
    // remember the mode whenever a create can carry one (i.e. always here).
    persistLast(LS_LAST_SANDBOX, selection);
    // Import wins over the task-type mode: adopting a worktree is orthogonal
    // to worktree-vs-main-checkout, and the dialog can now open straight into
    // import mode from the launcher menu while `mode` is still repo_root
    // (the remembered default). Checking repo_root first would silently open
    // the main checkout instead of importing the picked worktree.
    if (importMode) { submitImport(); return; }
    // Main checkout, single or multi: task_open_repo opens the live checkout
    // (for multi, with every member linked into the host). This is the SAME
    // task the sidebar quick menu's Main checkout creates, so the two entry
    // points can't drift into different task shapes.
    if (mode === "repo_root") { submitRepoRoot(); return; }
    const taskBranch = checkoutMode ? checkoutBranch.trim() : branch.trim();
    if (!projectId || !effectiveName || !taskBranch) return;
    if (submittingRef.current) return;
    submittingRef.current = true;
    const taskId = crypto.randomUUID();
    // Read before close() below clears the seed.
    const place = useUI.getState().newTaskSeed?.place;
    // Worktree path: the id is pre-generated, so the seeder can start
    // polling for the agent immediately and simply waits out the setup
    // script (hence the longer deadline).
    // Clean up any prior unlisteners from a previous (errored) submission
    // before registering new ones.
    for (const u of unlistenRef.current) u();
    unlistenRef.current = [];
    // Register the progress listener BEFORE invoking taskCreate/
    // taskCreateMulti — `await listen()` returns once the Tauri backend has
    // confirmed the subscription, so no line emitted the instant the Rust
    // side starts running can race past an unmounted listener (the same
    // ordering guarantee the old setup-output subscription relied on).
    // Both create paths emit onto this ONE channel now (worktree add, file
    // copy, port allocation — see emit_create_progress in lib.rs — and,
    // for single-repo, the setup script that follows via launchSetupTab
    // below), so the pending pane's log is the whole creation timeline
    // with no second event name to wire up.
    const uOut = await listen<{ line: string }>(`setup-output://${taskId}`, ev => {
      pendingAppendLine(taskId, ev.payload.line);
    });
    unlistenRef.current = [uOut];
    // Represent the in-flight task in the sidebar + main pane right away —
    // this IS the fix for GH #242 (worktree creation no longer locks the
    // whole window behind a modal). The dialog closes on the next line;
    // CreatingTaskPane (MainArea) and PendingTaskRow (Sidebar) take over.
    pendingAdd({ id: taskId, projectId, name: effectiveName, cli });
    setActive(taskId);
    close();
    try {
      // Snap textareas → string[]. Done at submit so blank lines
      // during typing don't roundtrip through the array state.
      const splitLines = (s: string) =>
        s.split("\n").map(l => l.trim()).filter(Boolean);
      if (isMulti) {
        await withCreateLock(() => taskCreateMulti({
          id: taskId,
          project_id: projectId,
          name: name.trim(),
          cli,
          base_branch: base.trim() || undefined,
          branch: branch.trim(),
          members: includedMembers.map(m => ({
            root_path: m.root_path,
            mode: m.mode,
            // Worktree mode: blank branch falls back to the task's
            // top-level branch on the Rust side. base falls back to
            // the member project's own base. RepoRoot mode ignores both.
            branch: m.mode === "worktree" ? (m.branch.trim() || undefined) : undefined,
            base_branch: m.mode === "worktree" ? (m.base_branch.trim() || undefined) : undefined,
          })),
          sandbox_enabled: sandbox,
          sandbox_mode: sandboxMode,
          sandbox_rw_paths:       sandbox ? splitLines(sbRw)    : undefined,
          sandbox_allowed_hosts:  sandbox ? splitLines(sbHosts) : undefined,
          sandbox_block_keychain: blockKcArg,
          role: roleArg,
          docker_sandbox_enabled: dockerWanted,
          docker_extra_mounts:    dockerWanted ? splitLines(dockerMounts) : undefined,
          resume_override: resumeOverrideArg(),
          agent_args: agentArgsArg(),
          yolo: yoloArg,
        }));
      } else {
        await withCreateLock(() => taskCreate({
          id: taskId,
          project_id: projectId,
          name: effectiveName,
          cli,
          base_branch: base.trim() || null,
          branch: taskBranch,
          // Existing-branch mode: Rust checks the branch out as it is and
          // never cuts a new one, so an unknown name fails here instead of
          // becoming a fresh branch off the base.
          checkout_existing: checkoutMode || undefined,
          // Capability-gated like import: the field hides when the agent has
          // nothing to resume, but typed state would otherwise ride along.
          resume_override: resumeOverrideArg(),
          agent_args: agentArgsArg(),
          resume_session_id: resumeSessionArg(),
          sandbox_enabled: sandbox,
          sandbox_mode: sandboxMode,
          // Only send lists when sandbox is on - keeps the JSON tidy
          // for unsandboxed tasks (they don't need these saved).
          sandbox_rw_paths:       sandbox ? splitLines(sbRw)    : undefined,
          sandbox_allowed_hosts:  sandbox ? splitLines(sbHosts) : undefined,
          sandbox_block_keychain: blockKcArg,
          role: roleArg,
          docker_sandbox_enabled: dockerWanted,
          docker_extra_mounts:    dockerWanted ? splitLines(dockerMounts) : undefined,
          yolo: yoloArg,
        }));
      }
      await applyCredential(taskId);
      await applyPlacement(projectId, taskId, place);
      await loadAll();
      // The real task now exists — MainArea/Sidebar prefer it over the
      // pending entry the moment `tasks` carries it, so drop the pending
      // entry here rather than leaving a stale duplicate row behind.
      pendingRemove(taskId);
      seedFirstMessage(taskId);
      // Single-repo worktree: no blocking "running setup…" phase — if the
      // project has a setup script, it fires right after as an unfocused
      // background tab (ensureDefaultTab excludes setup-kind tabs from its
      // "already mounted" check, so the two can't race each other out).
      // Multi-repo's member setup scripts already run this way from the
      // Rust side (task_create_multi_sync spawns them in a background
      // thread and returns immediately — see setup-output/-done emits
      // there), so both paths land the user on a live task with the same
      // "agent gets focus now, setup streams in its own tab" shape.
      if (!isMulti) launchSetupTab(taskId, { focus: false }).catch(() => {});
    } catch (e) {
      // Worktree/branch creation itself failed. Leave the pending entry in
      // place (now in "error" phase) so the sidebar row and, if the user is
      // still looking at it, the main pane surface exactly what failed —
      // no separate toast, no reopening a dialog.
      pendingFail(taskId, String(e));
    } finally {
      submittingRef.current = false;
    }
  }

  // Issue pane copy. Lifted out of the pane: the picker's title and the
  // Task rail entry name the noun too.
  // The lookup's provider wins over the cached project map: when
  // resolveProvider failed but project_forge_issues still resolved
  // one, the copy must name the CLI that actually failed, not the
  // stale/null guess.
  const paneProvider = issueLookup?.provider ?? forgeProvider;
  const paneNoun = issueNoun(paneProvider);
  const paneCli = forgeCli(paneProvider);
  // Noun morphology for the parameterized newTask.issue* keys:
  // issue/issues/Issue/Issues vs work item/work items/…
  const paneNouns = {
    noun: paneNoun,
    nouns: `${paneNoun}s`,
    cap: paneNoun[0].toUpperCase() + paneNoun.slice(1),
    caps: `${paneNoun[0].toUpperCase()}${paneNoun.slice(1)}s`,
  };
  // az is two installs (CLI + extension) - the suffix carries the
  // second requirement so mono styling stays on the binary name.
  const cliSuffix = paneProvider === "azure" ? t("common:azureCliSuffix") : "";
  // Existing branch and import get the same split as an issue or a PR: the
  // list beside the fields, a pick filling the fields on the left.
  const branchPicker = checkoutMode && !importMode && mode === "worktree";
  const hasPicker = prMode || issueMode || branchPicker || importMode;
  // The column's way OUT: its content is gone the moment the source changes,
  // so an empty stand-in holds its place while it shrinks and the form grows
  // back (index.css termic-column-shrink). A timer, not animationend: the
  // narrow layout and reduced motion run no animation, and would never end.
  const [pickerLeaving, setPickerLeaving] = useState(false);
  const hadPicker = useRef(hasPicker);
  useEffect(() => {
    const was = hadPicker.current;
    hadPicker.current = hasPicker;
    if (!was || hasPicker) { setPickerLeaving(false); return; }
    setPickerLeaving(true);
    const id = setTimeout(() => setPickerLeaving(false), 220);
    return () => clearTimeout(id);
  }, [hasPicker]);
  const runModeLabel = dockerWanted ? tc("sandbox.picker.dockerShort") : sandboxModeText(sandboxMode, tc).shortLabel;
  // The YOLO warning the Agent rail entry carries while its pane is hidden.
  // Uncaged reads straight off what Create sends. A files-only cage (Docker,
  // Enforcing (FS)) still turns YOLO on with the network open, which is
  // the exfiltration path when an issue wrote the prompt (docs/sandbox.md).
  const yoloWarn: { kind: "uncaged" | "net-open"; text: string } | null =
    yoloArg ? { kind: "uncaged", text: t("newTask.yoloHintOn") }
    : argsYolo ? { kind: "uncaged", text: t("newTask.agentArgsYolo", { agent: agentLabel }) }
    : yoloApplies && yoloCaged && (dockerWanted || sandboxMode === "enforce-fs")
      ? { kind: "net-open", text: t("newTask.yoloTabNetOpen") }
      : null;
  // The rail. Repos only for a multi-repo project, Secrets only once a role
  // exists.
  const sections: Section[] = [
    "task",
    ...(isMulti ? ["repos" as const] : []),
    "agent",
    ...(isServer ? [] : ["isolation" as const]),
    ...(roles.length > 0 && !isServer ? ["secrets" as const] : []),
  ];
  // a section that went away (a project's roles deleted) falls back to Task.
  const at: Section = sections.includes(section) ? section : "task";
  const pane = (id: Section) => ({ id: `new-task-pane-${id}`, role: "tabpanel", "data-testid": `new-task-pane-${id}` });
  const taskSourceSub = source === "issue" && issuePicks.length > 0
    ? issuePicks.map(issueRef).join(", ")
    : {
      new: mode === "worktree" ? t("newTask.railSrcNew") : t("newTask.railSrcBlank"),
      branch: t("newTask.railSrcBranch"),
      import: t("newTask.railSrcImport"),
      issue: paneProvider === "azure" ? t("newTask.railSrcWorkItem") : t("newTask.railSrcIssue"),
      pr: t("newTask.railSrcPr"),
    }[source];
  const taskWarn = warnSlug || warnBase || warnForge || warnNoPromptBox;
  // in host Main checkout every included member runs live (the pane's amber
  // note); in worktree mode it is the members set to Main checkout, or none.
  const reposWarn = isMulti && (mode === "repo_root"
    ? includedMembers.length > 0
    : includedMembers.length === 0 || includedMembers.some(m => m.mode === "repo_root"));
  const agentWarn: { kind: "uncaged" | "net-open" | "warn"; text: string } | null =
    yoloWarn
    ?? (agentUnknown ? { kind: "warn", text: t("newTask.agentUnknown", { agent: agentUnknown, fallback: agentLabel }) } : null);
  const roleColourCss = roleObj ? roleColour(roleObj.colour) : undefined;
  const rail: { id: Section; icon: React.ReactNode; sub: string; subColour?: string; warn?: { kind: string; text: string } | null; badge?: string }[] = [
    {
      id: "task",
      icon: mode === "worktree" ? <GitBranch className="h-3.5 w-3.5" /> : <Link2 className="h-3.5 w-3.5" />,
      sub: `${mode === "worktree" ? t("newTask.worktree") : t("newTask.mainCheckout")}, ${taskSourceSub}`,
      warn: taskWarn ? { kind: "warn", text: t("newTask.railWarn") } : null,
    },
    {
      id: "repos",
      icon: <FolderGit2 className="h-3.5 w-3.5" />,
      sub: t("newTask.railRepos", { included: includedMembers.length, count: members.length }),
      warn: reposWarn ? { kind: "warn", text: t("newTask.railWarn") } : null,
    },
    {
      id: "agent",
      // the agent's own colour: the one entry whose icon IS its value.
      icon: <CliIcon cli={cli} className={cn("h-3.5 w-3.5", CLI_BRAND_COLOR[cli])} />,
      sub: [
        agentLabel,
        yoloApplies && (yoloCaged ? t("newTask.railYoloAuto") : yolo || argsYolo ? t("newTask.railYoloOn") : t("newTask.railYoloOff")),
        !!agentArgsArg() && t("newTask.railArgs"),
        !!resumeSessionArg() && t("newTask.railResumesSession"),
        canResumeOverride && resumeOverride.trim() && t("newTask.railResumeSet"),
      ].filter(Boolean).join(", "),
      warn: agentWarn,
    },
    {
      id: "isolation",
      icon: dockerWanted ? <DockerSandboxIcon className="h-3.5 w-3.5" /> : <SandboxIcon mode={sandboxMode} className="h-3.5 w-3.5" />,
      sub: kcRow && blockKc ? `${runModeLabel}, ${t("newTask.railKcBlocked")}` : runModeLabel,
      subColour: dockerWanted ? DOCKER_SANDBOX_COLOR : sandboxMode === "off" ? undefined : SANDBOX_VISUALS[sandboxMode].color,
    },
    {
      id: "secrets",
      icon: <KeyRound className="h-3.5 w-3.5" style={roleColourCss ? { color: roleColourCss } : undefined} />,
      sub: roleDisabled ? t("newTask.railRoleUnavailable") : roleObj ? roleObj.name : t("newTask.railNoSecrets"),
      subColour: roleDisabled ? undefined : roleColourCss,
      badge: t("newTask.railExp"),
    },
  ].filter(r => sections.includes(r.id as Section)) as typeof rail;
  const railLabel: Record<Section, string> = {
    task: t("newTask.secTask"), repos: t("newTask.secRepos"), agent: t("newTask.secAgent"),
    isolation: t("newTask.secIsolation"), secrets: t("newTask.secSecrets"),
  };
  const railButton = (r: (typeof rail)[number]) => (
    <button
      key={r.id}
      type="button"
      role="tab"
      data-testid={`rail-${r.id}`}
      aria-selected={at === r.id}
      aria-controls={`new-task-pane-${r.id}`}
      tabIndex={at === r.id ? 0 : -1}
      onClick={() => setSection(r.id)}
      className={cn(
        "flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left",
        at === r.id ? "bg-[var(--color-sel)] text-[var(--color-fg)]" : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
      )}
    >
      <span className="mt-0.5 flex shrink-0">{r.icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5 text-[13px] font-medium">
          {railLabel[r.id]}
          {r.badge && (
            <span className="rounded bg-[var(--color-accent)]/15 px-1 text-[9.5px] font-semibold uppercase tracking-wider text-[var(--color-accent)]">{r.badge}</span>
          )}
        </span>
        <span data-testid={`rail-${r.id}-sub`} title={r.sub} className="truncate text-[11.5px] leading-snug text-[var(--color-fg-faint)]" style={r.subColour ? { color: r.subColour } : undefined}>
          {r.sub}
        </span>
      </span>
      {/* A dot, with its reason for a screen reader and on hover: red for
          YOLO with nothing caging the agent, amber for everything else. */}
      {r.warn && (
        <span
          data-testid="rail-warn"
          data-warn={r.warn.kind}
          title={r.warn.text}
          className={cn("mt-1.5 h-[7px] w-[7px] shrink-0 rounded-full", r.warn.kind === "uncaged" ? "bg-[var(--color-err)]" : "bg-[var(--color-warn)]")}
        >
          <span className="sr-only">{r.warn.text}</span>
        </span>
      )}
    </button>
  );
  // up / down walk the rail, the way a vertical tab list does.
  const railKeys = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const i = sections.indexOf(at);
    const next = sections[(i + (e.key === "ArrowDown" ? 1 : sections.length - 1)) % sections.length];
    setSection(next);
    e.currentTarget.querySelector<HTMLElement>(`[data-testid="rail-${next}"]`)?.focus();
  };
  // Why Create is disabled, if it is, and where to go to fix it. Ordered
  // like submit()'s dispatch (import wins over the task type), so the
  // reason named is the one submit would trip on. A disabled button that
  // explains nothing reads as broken.
  // every blocker lives in Task: show that pane first (synchronously, a
  // display: none field cannot take focus), then focus the field.
  const goTo = (sel: string) => () => {
    flushSync(() => setSection("task"));
    formRef.current?.querySelector<HTMLElement>(sel)?.focus();
  };
  const worktreeish = mode !== "repo_root";
  const createBlocked: { why: string; reason: string; go: () => void } | null =
    importMode && !importSelected
      // no rows to pick: go to New branch, the way out the empty list names.
      ? { why: "import", reason: t("newTask.createBlockedImport"), go: goTo(importList.length > 0 ? IMPORT_ROW : '[data-source-tab="new"]') }
    : worktreeish && !importMode && checkoutMode && !checkoutBranch.trim()
      ? { why: "checkout", reason: t("newTask.createBlockedCheckout"), go: goTo('[data-testid="checkout-branch-input"]') }
    : !effectiveName
      ? { why: "name", reason: t("newTask.createBlockedName"), go: goTo('[data-testid="new-task-name"]') }
    : worktreeish && !importMode && !checkoutMode && !branch.trim()
      ? { why: "branch", reason: t("newTask.createBlockedBranch"), go: goTo('[data-testid="new-task-branch"]') }
    : null;

  return (
    <AppDialog
      // Locked only while busy — which, since GH #242, is just the brief
      // window an instant import/repo-root create is actually in flight
      // (worktree/multi creates close the dialog immediately; see submit()).
      open={!!projectId}
      onOpenChange={(v) => { if (!v && !busy) close(); }}
      // Focus Name, never the first tabbable: that is the Task (i), whose
      // tooltip opens on focus and then takes the first Escape, so the
      // dialog popped a tooltip on open and needed two Escapes to close.
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        formRef.current?.querySelector<HTMLElement>('[data-testid="new-task-name"]')?.focus();
      }}
      title={isMulti
        ? (mode === "repo_root" ? t("newTask.titleMultiRoot") : t("newTask.titleMulti"))
        : importMode
          ? t("newTask.titleImport")
          : checkoutMode
            ? t("newTask.titleCheckout")
            : mode === "repo_root" ? t("newTask.titleRoot") : t("newTask.titleWorktree")}
      description={undefined}
      // ONE size, on every open, for every source and every section. It used
      // to switch between one column and two (and before that, six widths)
      // as the source and sandbox mode changed what it held, so the dialog
      // jumped under the pointer.
      //
      // The HEIGHT is fixed, not capped, for the same reason: every source
      // and section is a different-length pane, and an auto-height dialog
      // resized on every click. The window's height less a margin, capped at
      // 54rem: one section at a time is shorter than the old single form, so
      // edge to edge was more than any pane needs.
      //
      // WIDE because the Task pane holds the fields AND a branch / issue / PR
      // picker side by side, next to the rail; at 74rem the halves were
      // cramped, at 88rem the fields stretched further than they needed.
      className="h-[min(calc(100vh-4rem),54rem)] max-w-[82rem]"
      stickyFooter={
        <>
          {err && <p className="mb-2 max-h-32 overflow-auto whitespace-pre-wrap break-words text-[13.5px] text-[var(--color-err)]">{err}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" type="button" onClick={close}>{t("common:cancel")}</Button>
            <Tip content={createBlocked?.reason} stable>
              {/* The wrapper takes the hover and the click a disabled button
                  cannot (Button sets pointer-events: none when disabled). */}
              <span data-testid="new-task-create-wrap" onClick={createBlocked?.go} className="inline-flex">
                <Button
                  variant="primary"
                  type="submit"
                  form="new-task-form"
                  data-testid="new-task-create"
                  data-blocked={createBlocked?.why}
                  disabled={busy || !!createBlocked}
                >
                  {importMode ? t("newTask.import") : t("common:create")}
                </Button>
              </span>
            </Tip>
          </div>
        </>
      }
    >
      <form
        id="new-task-form"
        ref={formRef}
        onSubmit={(e) => { e.preventDefault(); submit(); }}
        // Cmd/Ctrl+Enter creates from any field in any section, the prompt
        // included (plain Enter there is a newline). Blocked, it goes to the
        // missing field, the keyboard's version of clicking the disabled
        // Create. A handler that already used the key (the PR number box,
        // holding a number) called preventDefault, so it is left alone.
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.defaultPrevented) return;
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          if (busy) return;
          if (createBlocked) createBlocked.go();
          else submit();
        }}
        // The answers the whole dialog is shaped by. Exposed because the
        // e2e was reduced to inferring the task type from a computed
        // background colour, which is a test that fails for the wrong reason
        // the moment the styling changes.
        data-task-mode={mode}
        data-task-source={source}
        data-section={at}
        className="mt-1.5 flex min-h-0 flex-1"
      >
      {/* The rail: one entry per section with its current value, so every
          answer is on screen without opening its pane, and a dot when the
          section holds a warning, so nothing goes unseen behind a pane you
          never opened. */}
      <nav
        role="tablist"
        aria-orientation="vertical"
        aria-label={t("newTask.railLabel")}
        data-testid="new-task-rail"
        onKeyDown={railKeys}
        className="flex w-[220px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-[var(--color-border-soft)] pr-3"
      >
        {rail.map(railButton)}
      </nav>

      {/* One pane per section. All stay mounted and only toggle `hidden`
          (display: none, never visibility), so a filter, a scroll position or
          a fetched list survives switching sections. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col pl-6">
      <section {...pane("task")} className={cn("flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto min-[1100px]:flex-row min-[1100px]:overflow-hidden", at !== "task" && "hidden")}>
        {/* Fields on the left. A source with a picker (branch, import, issue,
            PR) puts it beside them, because a pick writes into them and the
            two want to be side by side. Each scrolls on its own; below 1100px
            they stack and the pane scrolls instead. */}
        <div data-testid="new-task-fields" className="flex min-w-0 flex-col gap-4 min-[1100px]:min-h-0 min-[1100px]:flex-1 min-[1100px]:basis-0 min-[1100px]:overflow-y-auto min-[1100px]:pr-1">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5">
            <label className="text-[13px] font-medium text-[var(--color-fg)]">{t("newTask.taskTypeLabel")}</label>
            {/* What the choice below MEANS, behind the (i). The one part of
                it that is a warning, that the main checkout has no worktree,
                stays on screen under the rows. */}
            <InfoTip text={mode === "worktree"
              ? (isMulti ? t("newTask.descWorktreeMulti") : t("newTask.descWorktreeSingle"))
              : (isMulti ? t("newTask.descRootMulti") : t("newTask.descRootSingle"))} />
          </div>
          {/* Full width, half each: this is the first and biggest choice in
              the dialog, and a pair of small underlined labels read as chrome
              rather than as the fork they are. */}
          <div data-guide="task-mode" className="flex items-stretch gap-1 rounded-lg bg-[var(--color-bg)] p-1">
            {([
              ["repo_root", "task-type-main", t("newTask.mainCheckout"), Link2],
              ["worktree", "task-type-worktree", t("newTask.worktree"), GitBranch],
            ] as const).map(([m, testid, label, Icon]) => {
              const on = mode === m;
              // Main checkout is not offered for the two sources that ARE a
              // worktree: adopting an existing worktree, and checking a branch
              // into one. The tab stays visible and disabled rather than
              // disappearing, so the row does not reflow under you and the
              // answer to "why can I not pick that" is on screen.
              const worktreeOnlySource = source === "branch" || source === "import";
              const disabled = m === "worktree"
                ? !canWorktree
                : worktreeOnlySource;
              return (
                <button
                  key={m}
                  type="button"
                  data-testid={testid}
                  disabled={disabled}
                  title={disabled && m === "repo_root" ? t("newTask.mainCheckoutNotForSource") : undefined}
                  onClick={() => chooseMode(m)}
                  className={cn(
                    "flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-2 text-[13px] font-medium transition-colors",
                    on
                      ? "bg-[var(--color-accent-deep)] text-white"
                      : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
                    disabled && "cursor-not-allowed opacity-40 hover:bg-transparent hover:text-[var(--color-fg-dim)]",
                  )}
                >
                  <Icon className="h-3.5 w-3.5" /> {label}
                </button>
              );
            })}
          </div>

          {/* The warning belongs to the choice it qualifies, so it sits right
              under it rather than below the sources. */}
          {mode === "repo_root" && (
            <p data-testid="real-files-warn" className="flex items-center gap-1.5 text-[12px] text-[var(--color-warn)]">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> {t("newTask.realFilesWarn")}
            </p>
          )}

          {/* Sources. Which ones exist depends on the row above: importing a
              worktree and checking a branch into one need a worktree to put it
              in, while an issue or a PR seeds either kind. Labelled and drawn
              like Task type: a bare row of small words read as stray links. */}
          <label className="mt-1 text-[13px] font-medium text-[var(--color-fg)]">{t("newTask.startFrom")}</label>
          <div role="group" aria-label={t("newTask.startFrom")} className="flex flex-wrap items-stretch gap-1 rounded-lg bg-[var(--color-bg)] p-1">
            {([
              // "New branch" is only true of a worktree. In the main checkout
              // there is no branch to cut, so the default source is a blank
              // task, which is also the wording the old exit button used.
              ["new", "checkout-branch-exit",
                mode === "worktree" ? t("newTask.sourceNew") : t("newTask.blankInstead"), true],
              ["branch", "checkout-branch-toggle", t("newTask.sourceBranch"), mode === "worktree" && canImport],
              ["import", "source-import", t("newTask.sourceImport", { count: importList.length }),
                // shown while it is the source even with nothing to list: a
                // seeded import whose worktrees are gone would otherwise sit on
                // a source with no tab, under a Create blocked on a list that
                // is not there.
                mode === "worktree" && canImport && (importList.length > 0 || importMode)],
              ["issue", "source-issue",
                forgeProvider === "azure"
                  ? t("newTask.fromWorkItem", { forge: forgeName(forgeProvider) })
                  : t("newTask.sourceIssue"),
                canIssues && !!forgeProvider],
              ["pr", "from-pr-toggle", t("newTask.sourcePr"), canIssues && !!forgeProvider],
            ] as const).map(([sv, testid, label, shown]) => shown ? (
              <button
                key={sv}
                type="button"
                data-testid={testid}
                data-source-tab={sv}
                aria-pressed={source === sv}
                onClick={() => chooseSource(sv as TaskSource)}
                className={cn(
                  "flex-1 whitespace-nowrap rounded-md px-2.5 py-1.5 text-[12.5px] transition-colors",
                  source === sv
                    ? "bg-[var(--color-bg-3)] font-medium text-[var(--color-fg)]"
                    : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
                )}
              >
                {label}
              </button>
            ) : null)}
            {warnForge && (
              <span className="text-[11.5px] text-[var(--color-fg-faint)]">
                {/* `found` covers the CLI AND, for az, the extension — so
                    "needs az" is right only when the tool itself is absent;
                    while the probe is in flight (forges === null) show
                    nothing rather than a wrong "sign in needed". */}
                {forgeRow && !forgeRow.found
                  ? t("newTask.needsCli", { cli: cliBin + (forgeProvider === "azure" ? t("common:azureCliSuffix") : "") })
                  : t("newTask.needsSignIn")}
              </span>
            )}
          </div>

        </div>

        {/* Name + branch fields grouped tightly (gap-2, vs. gap-4 between
            fields elsewhere): the branch is DERIVED from the name (see
            `derived` above), so they read as one cluster rather than three
            unrelated questions. Default CLI (a real question, unrelated to
            naming) follows as its own field, not folded into this group. */}
        <div className="flex flex-col gap-2">
          <Field label={t("newTask.nameLabel")}>
            {/* A checkout's name may stay blank: it defaults to the branch,
                shown here as the placeholder, as `termic new --checkout`
                does. */}
            <Input
              data-testid="new-task-name"
              data-guide="task-name"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={checkoutMode && checkoutName ? checkoutName : t("newTask.namePlaceholder")}
              required={!checkoutMode}
            />
          </Field>

          {!importMode && mode === "worktree" && (<>
          {checkoutMode ? (
          // The branch to check out: typed, or picked from the repo's own
          // refs. The typed text is the value (the rows only fill it in), so
          // a branch this repo has never fetched is still one keystroke away.
          <Field label={t("newTask.checkoutBranchLabel")} info={t("newTask.checkoutBranchHint")}>
            <div className="flex flex-col gap-1.5">
              <Input
                data-testid="checkout-branch-input"
                value={checkoutBranch}
                onChange={e => setCheckoutBranch(e.target.value)}
                placeholder={t("newTask.checkoutPlaceholder")}
                autoFocus
              />
              {checkoutUnfetched && (
                <p data-testid="checkout-branch-unfetched" className="text-[11.5px] text-[var(--color-fg-dim)]">
                  {t("newTask.checkoutUnfetched")}
                </p>
              )}
              {/* A branch the repo has is checked out as it is, never renamed:
                  a different name is a new branch. Said once one is chosen,
                  with the one-click way to that instead. */}
              {!!checkoutRefs && !!checkoutBranch.trim() && !checkoutUnfetched && (
                <p data-testid="checkout-as-is" className="text-[11.5px] leading-snug text-[var(--color-fg-dim)]">
                  <Trans
                    ns="dialogs"
                    i18nKey="newTask.checkoutAsIs"
                    values={{ branch: checkoutBranch.trim() }}
                    // the branch comes from the repo or a fork PR's head, and
                    // Trans parses the interpolated string as markup: with
                    // the app's escapeValue: false a branch holding `<action>`
                    // would become a live component. Escaped here, unescaped
                    // for display.
                    tOptions={{ interpolation: { escapeValue: true } }}
                    shouldUnescape
                    components={{
                      mono: <span className="mono" />,
                      // not `link`: that is a void HTML tag, and the parser
                      // closed it at once, leaving plain text and no button.
                      action: (
                        <button
                          type="button"
                          data-testid="checkout-branch-from"
                          onClick={branchFromCheckout}
                          className="text-[var(--color-accent)] underline decoration-dotted underline-offset-2 hover:text-[var(--color-fg)]"
                        />
                      ),
                    }}
                  />
                </p>
              )}
            </div>
          </Field>
          ) : (
          /* Always editable. Auto-fills as “feature/<name>” while you type
              the name, then stops the moment you touch it, so pasting a
              branch from Linear (“username/my-feature”) is a true one-shot:
              select all, paste, done. No prefix control to fight (#15). */
          <Field label={t("newTask.branchName")} info={t("newTask.branchNameHint")}>
            <div className="flex flex-col gap-1">
              <Input
                data-testid="new-task-branch"
                value={branch}
                onChange={e => { setBranch(e.target.value); setBranchEdited(true); }}
                placeholder={t("newTask.branchPlaceholder")}
                required
              />
              {/* A name with nothing a branch can be made of. Create is already
                  disabled on an empty branch, but a dead button explains
                  nothing: the name looks perfectly good to the person who
                  typed it. Same sentence the CLI and quick-create give, at the
                  field that is actually empty. */}
              {warnSlug && (
                <p data-testid="name-unslugabble" className="text-[11.5px] text-[var(--color-warn)]">
                  {t("newTask.nameSlugsAway", { name: name.trim() })}
                </p>
              )}
            </div>
          </Field>
          )}

          {isMulti ? (
            // A plain-folder host has no branches to cut from; the members
            // still do, and they carry their own defaults in the list below.
            hostNonGit ? null : (
            <Field label={t("newTask.hostBranchFrom")} info={t("newTask.hostBranchHint")}>
              <Input
                value={base}
                onChange={e => { setBase(e.target.value); setBaseUnknown(null); }}
                placeholder={t("newTask.basePlaceholder")}
              />
            </Field>
            )
          ) : (
            // A checkout cuts nothing, so here the base only decides what the
            // diff pane compares the branch against.
            <Field
              label={checkoutMode ? t("newTask.compareAgainst") : t("newTask.branchFrom")}
              info={checkoutMode ? t("newTask.compareAgainstHint") : t("newTask.branchFromHint")}
            >
              <div className="flex flex-col gap-1">
                <Input
                  data-testid="new-task-base"
                  value={base}
                  // Typing here is the user taking ownership of the field, so
                  // the link's warning stops applying.
                  onChange={e => { setBase(e.target.value); setBaseUnknown(null); }}
                  placeholder={t("newTask.basePlaceholder")}
                />
                {warnBase && (
                  <p data-testid="base-unknown" className="text-[11.5px] text-[var(--color-warn)]">
                    {t("newTask.baseUnknown", { base: baseUnknown })}
                  </p>
                )}
              </div>
            </Field>
          )}
          </>)}
        </div>

        {/* Optional first message (GH #192). Sent to the agent once it
            finishes booting. Hidden for a plain terminal, which has no
            prompt box to type into. Starts at 1 row — growPrompt() (above)
            grows it on attach and as the user types, so the hint that used to explain
            "typed once ready, nothing sent until Create" isn't needed to
            justify the extra height; the placeholder carries that now. */}
        {/* The picked issues' own provider names the noun - the
            project-level `noun` above reads providerByProject, which can
            be null/stale while issuePicks is already in hand. With several
            picked, the box holds every pick's context under one ask. */}
        {canPrompt && (
          <Field label={issuePicks.length > 0 ? t("newTask.initialPromptFromIssue", { noun: issueNoun(issuePicks[issuePicks.length - 1].provider) }) : t("newTask.initialPrompt")}>
            <div className="flex flex-col gap-1">
              <textarea
                ref={attachPrompt}
                value={prompt}
                onChange={e => setPrompt(e.target.value.slice(0, MAX_PROMPT_CHARS))}
                rows={1}
                // Enter inserts a newline and nothing else. A textarea
                // never submits its form on Enter, but the dialog above it
                // does bind keys, and a multi-line first message must not
                // be able to trip anything mid-sentence. Cmd/Ctrl+Enter goes
                // through to the form: that is Create.
                onKeyDown={e => { if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) e.stopPropagation(); }}
                // No native autocorrect / autocapitalize / spellcheck: this
                // is agent input, not prose, and macOS text substitution
                // mangling a path or a flag is never wanted. Same reasoning
                // as the broadcast composer.
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("newTask.promptPlaceholder")}
                className="min-h-[9rem] max-h-[40vh] w-full resize-none overflow-y-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-2 text-[13px] leading-relaxed text-[var(--color-fg)] outline-none focus:border-[var(--color-accent-soft)]"
              />
              {/* Counter appears only as the cap gets close, so the common
                  case (a couple of sentences) stays uncluttered. */}
              {prompt.length > MAX_PROMPT_CHARS * 0.8 && (
                <span className={cn(
                  "self-end text-[11.5px] tabular-nums",
                  prompt.length >= MAX_PROMPT_CHARS
                    ? "text-[var(--color-warn)]"
                    : "text-[var(--color-fg-faint)]",
                )}>
                  {prompt.length} / {MAX_PROMPT_CHARS}
                </span>
              )}
            </div>
          </Field>
        )}
        </div>
        {!hasPicker && pickerLeaving && (
          <div aria-hidden data-testid="new-task-picker-leaving" className="termic-column-out hidden min-w-0 border-[var(--color-border-soft)] min-[1100px]:block min-[1100px]:basis-0 min-[1100px]:border-l min-[1100px]:pl-6" />
        )}
        {hasPicker && (
          <div data-testid="new-task-picker" className="termic-slide-in-right flex min-w-0 flex-col border-t border-[var(--color-border-soft)] pt-4 min-[1100px]:min-h-0 min-[1100px]:flex-1 min-[1100px]:basis-0 min-[1100px]:border-l min-[1100px]:border-t-0 min-[1100px]:pl-6 min-[1100px]:pt-0">
            <div className="mb-3 shrink-0 text-[13px] font-medium text-[var(--color-fg)]">
              {source === "import" ? t("newTask.importColumnTitle")
                : source === "branch" ? t("newTask.branchColumnTitle")
                : source === "pr" ? t("newTask.prColumnTitle")
                : t("newTask.issueColumnTitle", { noun: paneNouns.cap })}
            </div>
            <div className="flex min-w-0 flex-col min-[1100px]:min-h-0 min-[1100px]:flex-1 min-[1100px]:overflow-y-auto">
              {importMode && (
                <div data-testid="import-column" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
                  <p className="text-[12px] leading-snug text-[var(--color-fg-dim)]">{t("newTask.importColumnIntro")}</p>
                  {importLoading ? (
                    <div className="flex items-center gap-2 px-1 py-2 text-[12.5px] text-[var(--color-fg-faint)]">
                      <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" /> {t("newTask.scanningWorktrees")}
                    </div>
                  ) : importList.length === 0 ? (
                    <p data-testid="import-empty" className="px-1 py-2 text-[12.5px] text-[var(--color-fg-faint)]">
                      <Trans ns="dialogs" i18nKey="newTask.noWorktrees" components={{ code: <code className="mono" /> }} />
                    </p>
                  ) : (
                    <div data-testid="import-list" className="min-h-[220px] flex-1 overflow-auto rounded-md border border-[var(--color-border-soft)]">
                      {importList.map(wt => (
                        <button
                          key={wt.path}
                          type="button"
                          data-worktree-path={wt.path}
                          onClick={() => pickImport(wt)}
                          title={wt.path}
                          className={cn(
                            "flex w-full items-center gap-2.5 border-b border-[var(--color-border-soft)] px-3 py-2 text-left last:border-b-0 hover:bg-[var(--color-hover)]",
                            importSelected === wt.path && "bg-[var(--color-accent-deep)]/10",
                          )}
                        >
                          <FolderGit2 className={cn("h-4 w-4 shrink-0", importSelected === wt.path ? "text-[var(--color-accent)]" : "text-[var(--color-fg-faint)]")} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[13px] text-[var(--color-fg)]">
                              {wt.branch || <span className="italic text-[var(--color-fg-dim)]">{t("newTask.detached", { head: wt.head })}</span>}
                            </div>
                            <div className="truncate font-mono text-[11px] text-[var(--color-fg-faint)]">{wt.path}</div>
                          </div>
                          {importSelected === wt.path && <Check className="h-4 w-4 shrink-0 text-[var(--color-accent)]" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {branchPicker && (
                <div data-testid="branch-column" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
                  <p className="text-[12px] leading-snug text-[var(--color-fg-dim)]">{t("newTask.branchColumnIntro")}</p>
                  {checkoutLoading ? (
                    <div className="flex items-center gap-2 px-1 py-2 text-[12.5px] text-[var(--color-fg-faint)]">
                      <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" /> {t("newTask.checkoutReading")}
                    </div>
                  ) : checkoutView && checkoutView.choices.length > 0 ? (
                    <div data-testid="checkout-branch-list" className="min-h-[220px] flex-1 overflow-auto rounded-md border border-[var(--color-border-soft)]">
                      {checkoutView.choices.map(c => {
                        const picked = checkoutBranch.trim() === c.ref;
                        return (
                          <button
                            key={c.ref}
                            type="button"
                            data-branch-ref={c.ref}
                            onClick={() => setCheckoutBranch(c.ref)}
                            title={c.ref}
                            className={cn(
                              "flex w-full items-center gap-2.5 border-b border-[var(--color-border-soft)] px-3 py-1.5 text-left last:border-b-0 hover:bg-[var(--color-hover)]",
                              picked && "bg-[var(--color-accent-deep)]/10",
                            )}
                          >
                            <GitBranch className={cn("h-3.5 w-3.5 shrink-0", picked ? "text-[var(--color-accent)]" : "text-[var(--color-fg-faint)]")} />
                            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-[var(--color-fg)]">{c.ref}</span>
                            <span className="shrink-0 text-[11px] text-[var(--color-fg-faint)]">{c.source}</span>
                            {picked && <Check className="h-4 w-4 shrink-0 text-[var(--color-accent)]" />}
                          </button>
                        );
                      })}
                      {checkoutView.truncated && (
                        <div className="px-3 py-1.5 text-[11.5px] text-[var(--color-fg-faint)]">
                          {t("newTask.checkoutTruncated", { count: BRANCH_CHOICES_MAX })}
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="px-1 py-2 text-[12.5px] text-[var(--color-fg-faint)]">{t("newTask.branchColumnEmpty")}</p>
                  )}
                </div>
              )}
              {prMode && (
                <div
                  data-testid="pr-column"
                  className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
                >
                  <p className="text-[12px] leading-snug text-[var(--color-fg-dim)]">
                    {t("newTask.prColumnIntro")}
                  </p>

                  {/* The number box comes FIRST, and is always available. It is the
                      path that works on a repo with thousands of open PRs, and the one
                      you use for somebody else's PR, so it is not buried under a list
                      that may not contain what you want. */}
                  <div className="flex items-center gap-2">
                    <input
                      data-testid="pr-number-input"
                      value={prQuery}
                      onChange={e => setPrQuery(e.target.value)}
                      // enter picks the typed PR, Cmd+Enter too: a number in the box is
                      // what the user is asking for. An empty box lets Cmd+Enter
                      // through to the form.
                      onKeyDown={e => {
                        if (e.key !== "Enter" || ((e.metaKey || e.ctrlKey) && !prQuery.trim())) return;
                        e.preventDefault(); void pickPrByNumber();
                      }}
                      placeholder={t("newTask.prNumberPlaceholder")}
                      autoComplete="off" autoCorrect="off" spellCheck={false}
                      className="min-w-0 flex-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1.5 font-mono text-[12.5px] text-[var(--color-fg)] outline-none focus:border-[var(--color-accent)]"
                    />
                    <Button variant="ghost" size="sm" disabled={!prQuery.trim() || prBusy > 0} onClick={() => void pickPrByNumber()}>
                      {t("newTask.prOpen")}
                    </Button>
                  </div>

                  {/* Chips only once the forge has answered: a lookup that failed
                      already says why, and an "All open" under it would only fail
                      the same way a second time. */}
                  {prLookup?.status === "ok" && (
                    <div data-testid="pr-scope" className="flex flex-wrap items-center gap-1">
                      {([
                        ["you", t("newTask.prScopeYou")],
                        ["open", t("newTask.prScopeOpen")],
                      ] as const).map(([v, label]) => (
                        <button
                          key={v}
                          type="button"
                          data-pr-scope={v}
                          aria-pressed={prView === v}
                          onClick={() => choosePrView(v)}
                          className={cn(
                            "rounded-md px-2 py-1 text-[12px] transition-colors",
                            prView === v
                              ? "bg-[var(--color-bg-3)] text-[var(--color-fg)]"
                              : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}

                  {listRefreshErr && listRefreshErr.list === prView && (
                    <p data-testid="list-refresh-failed" className="break-words text-[12px] leading-snug text-[var(--color-fg-faint)]">
                      {t("newTask.listRefreshFailed", { message: listRefreshErr.message })}
                    </p>
                  )}
                  {prView === "open" ? (
                    prOpenLoading ? (
                      <div className="flex items-center gap-2 px-1 py-4 text-[12.5px] text-[var(--color-fg-faint)]">
                        <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" /> {t("newTask.loadingOpenPrs")}
                      </div>
                    ) : prOpenLookup && prOpenLookup.status !== "ok" ? (
                      <div className="rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-3 text-[12.5px] text-[var(--color-fg-dim)]">
                        {lookupMessage(prOpenLookup)}
                      </div>
                    ) : (prOpenLookup?.prs.length ?? 0) === 0 ? (
                      <div className="rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-3 text-[12.5px] text-[var(--color-fg-dim)]">
                        {t("newTask.prNoneOpen")}
                      </div>
                    ) : (
                      <>
                        <ul data-testid="pr-open-list" className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-y-auto overflow-x-hidden">
                          {(prOpenLookup?.prs ?? []).map(prRow)}
                        </ul>
                        {/* A full page means there may be more: say so, and where
                            the rest are, rather than letting the list pass for all. */}
                        {(prOpenLookup?.prs.length ?? 0) >= PR_OPEN_LIMIT && (
                          <p data-testid="pr-open-capped" className="text-[12px] leading-snug text-[var(--color-fg-faint)]">
                            {t("newTask.prOpenCapped", { count: PR_OPEN_LIMIT })}
                          </p>
                        )}
                      </>
                    )
                  ) : (
                    // ONE scroller for both lists. Yours used to flex-grow to the
                    // bottom with the review list pinned under it, which left a
                    // gap between them and gave each its own scrollbar.
                    <div data-testid="pr-lists" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden">
                      {prLoading ? (
                        <div className="flex items-center gap-2 px-1 py-4 text-[12.5px] text-[var(--color-fg-faint)]">
                          <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" /> {t("newTask.loadingPrs")}
                        </div>
                      ) : prLookup && prLookup.status !== "ok" ? (
                        <div className="rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-3 text-[12.5px] text-[var(--color-fg-dim)]">
                          {lookupMessage(prLookup)}
                        </div>
                      ) : (prLookup?.prs.length ?? 0) === 0 ? (
                        <div className="rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-3 text-[12.5px] text-[var(--color-fg-dim)]">
                          {t("newTask.prNoneOfYours")}
                        </div>
                      ) : (
                        <ul className="flex min-w-0 flex-col gap-1">
                          {(prLookup?.prs ?? []).map(prRow)}
                        </ul>
                      )}
                      {/* BELOW yours, not above: it lands on its own clock, and a list
                          that arrives late must not push down the rows you may be
                          about to click. Shown only when there is something in it. */}
                      {prReviewLookup?.status === "ok" && prReviewLookup.prs.length > 0 && (
                        <div data-testid="pr-review-section" className="flex min-w-0 flex-col gap-1.5">
                          <div className="text-[11px] uppercase tracking-[0.1em] text-[var(--color-fg-faint)]">
                            {t("newTask.prReviewTitle")}
                          </div>
                          <ul className="flex min-w-0 flex-col gap-1">
                            {prReviewLookup.prs.map(prRow)}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                  {prBusy > 0 && (
                    <div className="flex items-center gap-2 text-[12px] text-[var(--color-fg-faint)]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--color-accent)]" /> {t("newTask.prFetching")}
                    </div>
                  )}
                </div>
              )}

              {issueMode && (
                <div
                  data-testid="issue-column"
                  data-issue-picked={issuePicks.length > 0 ? String(issuePicks[issuePicks.length - 1].number) : undefined}
                  data-issue-count={issuePicks.length}
                  className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
                >
                  <p className="text-[12px] leading-snug text-[var(--color-fg-dim)]">
                    {t("newTask.issueColumnIntro", { noun: paneNouns.noun, nouns: paneNouns.nouns })}
                  </p>
                  {/* Scope chips: chosen, never arriving on their own, so the list
                      below only changes when you click, or once when a list painted
                      from the shared cache is replaced by its re-fetch (an unchanged
                      list keeps its rows as they are). GitHub offers All,
                      Assigned to you, and Mentions you; GitLab and Azure DevOps
                      offer All and Assigned to you. */}
                  {paneProvider && (
                    <div data-testid="issue-scope" className="flex flex-wrap items-center gap-1">
                      {(
                        paneProvider === "github"
                          ? ([
                              ["all", t("newTask.issueScopeAll")],
                              ["assigned", t("newTask.issueScopeAssigned")],
                              ["mentions", t("newTask.issueScopeMentions")],
                            ] as const)
                          : ([
                              ["all", t("newTask.issueScopeAll")],
                              ["assigned", t("newTask.issueScopeAssigned")],
                            ] as const)
                      ).map(([sv, label]) => (
                        <button
                          key={sv}
                          type="button"
                          data-issue-scope={sv}
                          aria-pressed={issueScope === sv}
                          onClick={() => chooseIssueScope(sv)}
                          className={cn(
                            "rounded-md px-2 py-1 text-[12px] transition-colors",
                            issueScope === sv
                              ? "bg-[var(--color-bg-3)] text-[var(--color-fg)]"
                              : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                  {listRefreshErr?.list === "issues" && (
                    <p data-testid="list-refresh-failed" className="break-words text-[12px] leading-snug text-[var(--color-fg-faint)]">
                      {t("newTask.listRefreshFailed", { message: listRefreshErr.message })}
                    </p>
                  )}
                  {issueLoading ? (
                    <div className="flex items-center gap-2 px-1 py-4 text-[12.5px] text-[var(--color-fg-faint)]">
                      <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" /> {t("newTask.loadingIssues", { nouns: paneNouns.nouns })}
                    </div>
                  ) : issueLookup && issueLookup.status !== "ok" ? (
                    <div className="rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-3 text-[12.5px] text-[var(--color-fg-dim)]">
                      {issueLookup.status === "cli-missing" ? (
                        <>
                          <div className="text-[var(--color-fg)]">
                            <Trans ns="dialogs" i18nKey="newTask.issuesNeedCli" values={{ nouns: paneNouns.caps, cli: paneCli, suffix: cliSuffix }} components={{ mono: <span className="mono" /> }} />
                          </div>
                          <div className="mt-1">
                            <Trans ns="dialogs" i18nKey="newTask.issuesNeedCliBody" values={{ install: forgeInstallCmd(paneProvider), auth: forgeLoginCmd(paneProvider) }} components={{ code: <code className="mono" /> }} />
                          </div>
                        </>
                      ) : issueLookup.status === "cli-unauthed" ? (
                        <>
                          <div className="text-[var(--color-fg)]">{t("newTask.signInTitle", { nouns: paneNouns.nouns })}</div>
                          <div className="mt-1">
                            <Trans ns="dialogs"
                              i18nKey={paneProvider === "azure" ? "newTask.signInBodyAzure" : "newTask.signInBody"}
                              values={{ auth: forgeLoginCmd(paneProvider), alt: azurePatLoginCmd }}
                              components={{ code: <code className="mono" /> }} />
                          </div>
                        </>
                      ) : (
                        <span className="break-words">{lookupMessage(issueLookup)}</span>
                      )}
                    </div>
                  ) : (issueLookup?.issues.length ?? 0) === 0 ? (
                    <div className="rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-4 text-center text-[12px] text-[var(--color-fg-faint)]">
                      {issueScope === "assigned"
                        ? t("newTask.noIssuesAssigned", { nouns: paneNouns.nouns })
                        : issueScope === "mentions"
                          ? t("newTask.noIssuesMentioned", { nouns: paneNouns.nouns })
                          : t("newTask.noOpenIssues", { nouns: paneNouns.nouns })}
                    </div>
                  ) : (
                    <div className="flex min-h-0 flex-1 flex-col">
                      <input
                        value={issueQuery}
                        onChange={e => setIssueQuery(e.target.value)}
                        placeholder={t("newTask.filterIssues", { field: paneProvider === "azure" ? "tag" : "label" })}
                        spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
                        className="mb-1.5 h-7 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 text-[12.5px] text-[var(--color-fg)] outline-none placeholder:text-[var(--color-fg-faint)] focus:border-[var(--color-accent)]"
                      />
                      <div className="min-h-[220px] flex-1 overflow-auto rounded-md border border-[var(--color-border-soft)]">
                        {visibleIssues.map(issue => {
                          const picked = issuePicks.some(p => p.number === issue.number);
                          return (
                          <button
                            key={issue.number}
                            type="button"
                            aria-pressed={picked}
                            onClick={() => toggleIssue(issue)}
                            title={issue.title}
                            className={cn(
                              "flex w-full items-start gap-2.5 border-b border-[var(--color-border-soft)] px-3 py-2 text-left last:border-b-0 hover:bg-[var(--color-hover)]",
                              picked && "bg-[var(--color-accent-deep)]/10",
                            )}
                          >
                            <CircleDot className={cn(
                              "mt-px h-4 w-4 shrink-0",
                              picked ? "text-[var(--color-accent)]" : "text-[var(--color-fg-faint)]",
                            )} />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[13px] text-[var(--color-fg)]">
                                <span className="text-[var(--color-fg-faint)]">{issueRef(issue)}</span> {issue.title}
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--color-fg-faint)]">
                                {issue.author && <span className="truncate">{issue.author}</span>}
                                {issue.comments > 0 && (
                                  <span className="shrink-0">
                                    {t(issue.comments === 1 ? "newTask.commentCountOne" : "newTask.commentCountMany", { count: issue.comments })}
                                  </span>
                                )}
                                {issue.labels.slice(0, 3).map(l => (
                                  <span key={l} className="shrink-0 truncate rounded bg-[var(--color-bg-3)] px-1 text-[10.5px]">{l}</span>
                                ))}
                              </div>
                            </div>
                            {picked && (
                              <Check className="mt-px h-4 w-4 shrink-0 text-[var(--color-accent)]" />
                            )}
                          </button>
                          );
                        })}
                        {visibleIssues.length === 0 && (
                          <div className="px-3 py-4 text-center text-[12px] text-[var(--color-fg-faint)]">
                            {t("newTask.noFilterMatch")}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                  {/* A plain shell / registry terminal has no prompt box, so the
                      composed prompt has nowhere to go. Say so here, where the issue
                      was chosen, rather than letting Create silently drop it. */}
                  {/* Multi-pick reads as one line under the list, not a mode: every
                      ticked row is still just "that issue, filled in". */}
                  {issuePicks.length > 1 && (
                    <p className="text-[12px] leading-snug text-[var(--color-fg-dim)]">
                      {t("newTask.picksHint", { count: issuePicks.length })}
                    </p>
                  )}
                  {warnNoPromptBox && (
                    <p className="text-[12px] leading-snug text-[var(--color-warn)]">
                      {t("newTask.noPromptBoxWarn", { agent: agentLabel, noun: paneNouns.noun })}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {isMulti && (
        <section {...pane("repos")} className={cn("flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto", at !== "repos" && "hidden")}>
          {/* Multi-repo: per-member mode + branch picker. Each member
              row renders a small toggle (Worktree | Repo root) and, when
              in Worktree mode, a branch + base override. RepoRoot mode
              collapses to a single warning line. */}
          {isMulti && mode === "repo_root" && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <label className="text-[13px] font-medium text-[var(--color-fg)]">
                  {t("newTask.membersLabelOf", { included: includedMembers.length, count: members.length })}
                </label>
                <span className="text-[11.5px] text-[var(--color-fg-faint)]">
                  {t("newTask.membersLinkedHint")}
                </span>
              </div>
              {memberSetsBar}
              <div className="flex flex-col gap-1.5">
                {members.map((m, idx) => (
                  <label
                    key={m.root_path}
                    data-testid="member-mode-row"
                    data-member-name={m.name}
                    data-member-mode="repo_root"
                    data-member-included={m.included ? "true" : "false"}
                    className={cn(
                      "flex cursor-pointer items-center gap-2.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2",
                      !m.included && "opacity-50",
                    )}
                  >
                    <Checkbox
                      data-testid="member-include"
                      aria-label={t("newTask.memberInclude", { name: m.name })}
                      checked={m.included}
                      onChange={v => setIncluded(x => x.root_path === m.root_path ? v : x.included)}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-[var(--color-fg)]">{m.name}</div>
                      <div className="truncate font-mono text-[11px] text-[var(--color-fg-faint)]">{m.root_path}</div>
                    </div>
                  </label>
                ))}
              </div>
              {includedMembers.length > 0 ? (
                <div
                  data-testid="members-live-note"
                  className="rounded-md border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-3 py-2 text-[12px] text-[var(--color-warn)]"
                >
                  <AlertTriangle className="mr-1 inline h-3.5 w-3.5" />
                  {/* One wording for both, "N of M members run live": the all
                      case used to get a separate "All N members…" string, which
                      read differently for no reason and is what this spec's
                      "2 of 2 members run live" assertion always expected. */}
                  {t("newTask.membersLiveNote", { included: includedMembers.length, count: members.length })}
                </div>
              ) : (
                <div
                  data-testid="members-live-note"
                  className="rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-2 text-[12px] text-[var(--color-fg-faint)]"
                >
                  {t("newTask.membersLiveNoteNone")}
                </div>
              )}
            </div>
          )}
          {isMulti && mode === "worktree" && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <label className="text-[13px] font-medium text-[var(--color-fg)]">
                  {t("newTask.membersLabelOf", { included: includedMembers.length, count: members.length })}
                </label>
                {members.length > 1 ? (
                  // Bulk flip, for compositions with many members. Same wording
                  // and order as the per-row toggle (main left, worktree right).
                  // Non-git members stay on repo_root: the constraint outranks
                  // the bulk ask, exactly like their disabled per-row button.
                  <div className="flex items-center gap-1 text-[11.5px]">
                    <span className="text-[var(--color-fg-faint)]">{t("newTask.setAll")}</span>
                    <button
                      type="button"
                      data-testid="members-all-main"
                      onClick={() => setAllMemberModes("repo_root")}
                      className="rounded-[4px] border border-[var(--color-border)] px-2 py-[2px] text-[var(--color-fg-dim)] transition-colors hover:text-[var(--color-fg)]"
                    >
                      {t("newTask.mainCheckout")}
                    </button>
                    <button
                      type="button"
                      data-testid="members-all-worktree"
                      onClick={() => setAllMemberModes("worktree")}
                      className="rounded-[4px] border border-[var(--color-border)] px-2 py-[2px] text-[var(--color-fg-dim)] transition-colors hover:text-[var(--color-fg)]"
                    >
                      {t("newTask.worktree")}
                    </button>
                  </div>
                ) : (
                  <span className="text-[11.5px] text-[var(--color-fg-faint)]">
                    {t("newTask.perRepo")}
                  </span>
                )}
              </div>
              {memberSetsBar}
              <div className="flex flex-col gap-2">
                {members.map((m, idx) => {
                  const update = (patch: Partial<MemberSpec>) =>
                    setMembers(prev => {
                      const next = prev.map((x, i) => (i === idx ? { ...x, ...patch } : x));
                      if ("included" in patch) resyncSandbox(prev, next);
                      return next;
                    });
                  // Write the flip through to storage right away (not on
                  // submit), mirroring chooseMode above: a cancelled dialog
                  // still teaches the next open. Non-git rows never persist:
                  // their repo_root is a constraint, not a choice.
                  const chooseMemberMode = (mode: MemberMode) => {
                    update({ mode });
                    if (!m.non_git) persistMemberMode(m.root_path, mode);
                  };
                  return (
                    <div
                      key={m.root_path}
                      data-testid="member-mode-row"
                      data-member-name={m.name}
                      data-member-mode={m.mode}
                      data-member-included={m.included ? "true" : "false"}
                      className={cn(
                        "rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2",
                        !m.included && "opacity-50",
                      )}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <label className="flex min-w-0 cursor-pointer items-center gap-2.5">
                          <Checkbox
                            data-testid="member-include"
                            aria-label={t("newTask.memberInclude", { name: m.name })}
                            checked={m.included}
                            onChange={v => update({ included: v })}
                          />
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-[var(--color-fg)]">{m.name}</div>
                            <div className="truncate font-mono text-[11px] text-[var(--color-fg-faint)]">{m.root_path}</div>
                          </div>
                        </label>
                        {m.included && (
                        <div className="inline-flex shrink-0 items-stretch rounded-md border border-[var(--color-border)] bg-[var(--color-bg-1)] p-[2px] text-[11.5px]">
                          {/* Main checkout first, matching the single-repo toggle
                              and the sidebar quick menu (left = main, right =
                              worktree everywhere). */}
                          <button
                            type="button"
                            onClick={() => chooseMemberMode("repo_root")}
                            className={cn(
                              "flex h-6 items-center gap-1 rounded-[4px] px-2 transition-colors",
                              m.mode === "repo_root"
                                ? "bg-[var(--color-accent-deep)] text-white"
                                : "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                            )}
                          >
                            <Link2 className="h-3 w-3" /> {t("newTask.mainCheckout")}
                          </button>
                          <button
                            type="button"
                            // Non-git members have no branches → worktree is
                            // impossible; lock them to repo-root like a non-git
                            // single project.
                            disabled={m.non_git}
                            title={m.non_git ? t("newTask.nonGitMemberTitle") : undefined}
                            onClick={() => chooseMemberMode("worktree")}
                            className={cn(
                              "flex h-6 items-center gap-1 rounded-[4px] px-2 transition-colors",
                              m.mode === "worktree"
                                ? "bg-[var(--color-accent-deep)] text-white"
                                : "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                              m.non_git && "cursor-not-allowed opacity-40 hover:text-[var(--color-fg-dim)]",
                            )}
                          >
                            <GitBranch className="h-3 w-3" /> {t("newTask.worktree")}
                          </button>
                        </div>
                        )}
                      </div>
                      {m.included && (m.mode === "worktree" ? (
                        <div className="mt-2 grid grid-cols-2 gap-2">
                          <Input
                            value={m.branch}
                            onChange={e => update({ branch: e.target.value })}
                            placeholder={branch || t("newTask.memberBranchPlaceholder")}
                          />
                          <Input
                            value={m.base_branch}
                            onChange={e => update({ base_branch: e.target.value })}
                            placeholder={m.base_branch || t("newTask.memberBasePlaceholder")}
                          />
                        </div>
                      ) : (
                        <div className="mt-2 text-[11.5px] text-[var(--color-warn)]">
                          {t("newTask.liveSymlinkWarn")}
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
              {members.some(m => m.included && m.mode === "repo_root") && (
                <div className="rounded-md border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-3 py-2 text-[12px] text-[var(--color-warn)]">
                  <AlertTriangle className="mr-1 inline h-3.5 w-3.5" />
                  {t("newTask.someLiveWarn")}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Agents in a column on the left, like Settings > Agents, and what
          this task passes it on the right. Stacks below 900px. */}
      <section {...pane("agent")} className={cn("flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto min-[900px]:flex-row min-[900px]:gap-6", at !== "agent" && "hidden")}>
        <div className="flex min-w-0 shrink-0 flex-col min-[900px]:w-56 min-[900px]:overflow-y-auto">
        <Field label={t("newTask.defaultCli")}>
          {/* Pulled from the editable agent registry (Settings → Agent
              CLIs), not hard-coded, so custom agents show up here. Disabled
              and not-installed agents are filtered out (see cliChoices).
              "Terminal" (cli="shell") is appended as a no-agent fallback. */}
          {/* Picking one yourself answers the warning, so it goes. */}
          <AgentPills
            layout="list"
            choices={cliChoices}
            value={cli}
            onChange={id => { setCli(id); setAgentUnknown(null); }}
          />
          {/* Same deal as the base warning below: a link naming an agent this
              install doesn't offer falls back to the normal pick, which is
              right, but doing it silently means the user creates a task with
              a different agent than the link asked for and never learns why. */}
          {agentUnknown && (
            <p data-testid="agent-unknown" className="mt-1 text-[11.5px] text-[var(--color-warn)]">
              {t("newTask.agentUnknown", { agent: agentUnknown, fallback: cliChoices.find(a => a.id === cli)?.display_name ?? cli })}
            </p>
          )}
        </Field>
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-5 min-[900px]:border-l min-[900px]:border-[var(--color-border-soft)] min-[900px]:pl-6">
        {/* YOLO, seeded from the defaults (this project's, then Settings →
            Sandbox) and shown BEFORE Create, so a default is never a silent
            auto-approve on an uncaged task. The same two states as the Race
            dialog's checkbox: live and red when the agent would run uncaged,
            disabled "auto" when the cage already turns it on. */}
        {yoloApplies && (
          <Field
            label={t("newTask.yoloLabel")}
            // Warning (on, uncaged) and why-it-is-off (held) stay on screen;
            // the plain explanations go behind the (i).
            info={yoloCaged ? t("newTask.yoloHintAuto") : !yolo && !yoloHeld ? t("newTask.yoloHintOff") : undefined}
            hint={yoloCaged
              ? undefined
              : !yolo && yoloHeld
                ? t(yoloHeld === "link" ? "newTask.yoloHintHeldLink" : "newTask.yoloHintHeldIssue")
                : yolo
                  ? <span data-testid="yolo-uncaged-warn" className="text-[var(--color-err)]">{t("newTask.yoloHintOn")}</span>
                  : undefined}
          >
            <label
              data-testid="new-task-yolo"
              data-yolo-state={yoloCaged ? "auto" : yolo ? "on" : "off"}
              data-yolo-held={yoloHeld ?? undefined}
              data-yolo-mode={yoloMode ?? undefined}
              // The flag itself, on hover. Whatever we call the mode, this is
              // what gets appended to the command line, and it is the only
              // thing here that cannot be out of date.
              title={yoloArgs?.length ? yoloArgs.join(" ") : undefined}
              className={cn(
                "flex w-fit items-center gap-2 text-[13px] select-none",
                yoloCaged
                  ? "cursor-default text-[var(--color-fg-faint)]"
                  : "cursor-pointer text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                !yoloCaged && yolo && "text-[var(--color-err)] hover:text-[var(--color-err)]",
              )}
            >
              <input
                type="checkbox"
                checked={yoloCaged || yolo}
                disabled={yoloCaged}
                onChange={e => { setYolo(e.target.checked); setYoloHeld(null); }}
                className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-[var(--color-border)] bg-[var(--color-bg-2)] text-[var(--color-accent)] focus:ring-0 focus:ring-offset-0 disabled:cursor-default"
              />
              <Zap className="h-3.5 w-3.5 shrink-0" fill="none" />
              {yoloCaged ? t("newTask.yoloAutoCaged") : yoloModeLabel}
            </label>
          </Field>
        )}
      {serverCreds.length > 1 && (
        <Field label={tRemote("credentials.taskLabel", { server: serverName })}>
          <div role="radiogroup" aria-label={tRemote("credentials.taskLabel", { server: serverName })} data-testid="new-task-credentials" className="flex flex-wrap gap-1.5">
            {serverCreds.map(c => {
              const on = (credential ?? serverCreds.find(x => x.isDefault)?.name) === c.name;
              return (
                <button key={c.name} type="button" role="radio" aria-checked={on} disabled={!c.signedIn} data-testid={`new-task-credential-${c.name}`}
                  title={c.signedIn ? c.email ?? undefined : tRemote("credentials.notSignedIn")}
                  onClick={() => setCredential(c.name)}
                  className={cn("h-8 rounded-md border px-2.5 text-[13px] disabled:opacity-50",
                    on ? "border-[var(--color-accent)] text-[var(--color-fg)]" : "border-[var(--color-border-soft)] text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]")}>
                  {c.isDefault ? tRemote("credentials.taskDefault", { name: c.label ?? c.name }) : c.label ?? c.name}
                </button>
              );
            })}
          </div>
        </Field>
      )}
      {canResumeOverride && agentLaunchFields}
        </div>
      </section>

      {/* Modes in a column on the left, what the picked one needs on the
          right: the pane is wide, and a strip of five buttons left the
          descriptions to a tooltip. Stacks below 900px. */}
      <section {...pane("isolation")} className={cn("flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto min-[900px]:flex-row min-[900px]:gap-6", at !== "isolation" && "hidden")}>
        {/* Pinned at creation: the lists below freeze onto the task and
            can't be edited after (archive + recreate to change). */}
        <div className="flex min-w-0 shrink-0 flex-col min-[900px]:w-64">
        <Field label={t("newTask.sandboxLabel")} info={t("newTask.sandboxHint")}>
          <SandboxPicker
            layout="column"
            onEnableDocker={() => { close(); useApp.getState().openSettings("docker"); }}
            value={selection}
            onChange={chooseSelection}
            seatbeltUnavailable={osSandboxOk === false}
            dockerOffered={dockerOffered}
          />
        </Field>
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-5 min-[900px]:border-l min-[900px]:border-[var(--color-border-soft)] min-[900px]:pl-6">
        {sandbox && (
          <div data-testid="sandbox-config" className="flex min-w-0 flex-col gap-3">
            <div className={EYEBROW}>
              {t("newTask.sandboxConfigTitle")}
            </div>
            <SandboxPresetRow
              mode={sandboxMode}
              rw={sbRw}
              hosts={sbHosts}
              onPick={p => { setSbRw(p.rwPaths.join("\n")); setSbHosts(p.allowedHosts.join("\n")); }}
            />
            <Field label={t("newTask.allowedPathsLabel")} info={t("newTask.allowedPathsHint")}>
              <textarea
                data-testid="sandbox-rw-paths"
                value={sbRw}
                onChange={e => setSbRw(e.target.value)}
                rows={3}
                placeholder={"$HOME/Work/other-project\n$HOME/Notes"}
                className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[12.5px] text-[var(--color-fg)] outline-none focus:border-[var(--color-accent)]"
              />
            </Field>
            {/* ENFORCING (FS) disables the network sandbox, so the host
                allow-list is irrelevant, so hide it in that mode. */}
            {sandboxMode !== "enforce-fs" && (
              <Field label={t("newTask.allowedHostsLabel")} info={t("newTask.allowedHostsHint")}>
                <textarea
                  data-testid="sandbox-allowed-hosts"
                  value={sbHosts}
                  onChange={e => setSbHosts(e.target.value)}
                  rows={3}
                  placeholder={"*.mycompany.com\nbitbucket.org"}
                  className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[12.5px] text-[var(--color-fg)] outline-none focus:border-[var(--color-accent)]"
                />
              </Field>
            )}
            {sandboxMode === "enforce-fs" && (
              <p className="text-[12px] leading-snug text-[var(--color-fg-faint)]">
                {t("newTask.enforceFsNote")}
              </p>
            )}
          </div>
        )}
        {selection === "docker" && (
          <div className="flex flex-col gap-2">
            <DockerEngineNote compact />
            <ListField
              label={t("newTask.extraMounts")}
              placeholder={"$HOME/mcp-data:/data/mcp"}
              value={dockerMounts}
              onChange={setDockerMounts}
            />
          </div>
        )}
        {kcRow && <KeychainBlockField checked={blockKc} onChange={chooseBlockKc} tip />}
        {kcRow && project && <CagedSpawnLine projectId={project.id} cfg={dockerSettingsForNew?.caged_spawn} onSettings={close} />}
        </div>
      </section>

      {roles.length > 0 && (
        <section {...pane("secrets")} className={cn("flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto", at !== "secrets" && "hidden")}>
          <RolePicker
            roles={roles}
            secrets={secretDefs}
            value={roleEff}
            onChange={withRoleCage(dockerWanted ? "off" : sandboxMode, chooseSelection, pickRole)}
            seededFrom={roleSeededFrom}
            disabledReason={roleDisabled}
            note={roleCageNote(t, { docker: dockerWanted, mode: sandboxMode })}
            tip
          />
          {roleObj && <SecretsForTask role={roleObj} secrets={secretDefs} />}
        </section>
      )}

      </div>
      </form>
    </AppDialog>
  );
}

/** A rail entry and its pane. */
type Section = "task" | "repos" | "agent" | "isolation" | "secrets";

/** Small uppercase section label. */
const EYEBROW = "text-[11.5px] uppercase tracking-[0.1em] text-[var(--color-fg-faint)]";

/** Form field layout: label (+ an (i) holding `info`) / optional visible
 *  hint / control, each on its own line. `hint` is for text that must stay
 *  on screen (a warning, why something is off); explanations go in `info`. */
function Field({ label, hint, info, children }: {
  label: string;
  hint?: React.ReactNode;
  info?: string;
  children: React.ReactNode;
}) {
  // a group named by the label, as AgentsSection's Field does: a bare
  // `<label>` here wrapped only text, so it named nothing.
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <span id={id} className="text-[13px] font-medium text-[var(--color-fg)]">{label}</span>
        {info && <InfoTip text={info} />}
      </div>
      {hint && <div className="text-[12px] leading-snug text-[var(--color-fg-faint)] -mt-1">{hint}</div>}
      {children}
    </div>
  );
}

// Per-member script editor moved to NewProjectDialog / RepositorySection
// — scripts are project-scoped, not task-scoped.

/** What an agent caged in this task may create, read-only: the policy is
 *  per profile (Settings > Sandbox > Agents creating tasks), not per task. */
function CagedSpawnLine({ projectId, cfg, onSettings }: { projectId: string; cfg: Settings["caged_spawn"]; onSettings: () => void }) {
  const { t } = useTranslation("dialogs");
  const projects = useApp(s => s.projects);
  const known = (projects ?? []).filter(p => !p.server).map(p => p.id);
  const full = withDefaults(cfg);
  const reach = reachOf(full, projectId, known);
  const names = reach?.map(id => projects?.find(p => p.id === id)?.name ?? id).join(", ");
  const text = !reach
    ? t("newTask.cagedSpawnOff")
    : full.boundary === "whole_profile"
      ? t("newTask.cagedSpawnAny")
      : t("newTask.cagedSpawnIn", { names });
  return (
    <p data-testid="new-task-caged-spawn" className="text-[12px] leading-snug text-[var(--color-fg-faint)]">
      {text}{" · "}
      <button
        type="button"
        className="underline decoration-dotted underline-offset-2 hover:text-[var(--color-fg)]"
        onClick={() => { onSettings(); useApp.getState().openSettings("sandbox", undefined, "caged-spawn"); }}
      >{t("newTask.cagedSpawnSettings")}</button>
    </p>
  );
}
