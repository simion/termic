// Single Zustand store. Mirrors the legacy `state` object but with React-shaped
// updates (immutable replacements, not in-place mutations).

import { sinceLastInput } from "@/lib/userPresence";
import { create } from "zustand";
import { logWorkState } from "@/lib/workStateLog";
import { useUI } from "@/store/ui";
import type { Project, Task, Tab, TerminalTab, DiffTab, PersistedTab, SplitTree, PaneLeaf, SplitDir, TaskSchedule, Agent } from "@/lib/types";
import { sameSchedule } from "@/lib/schedules/record";
import {
  findLeaf, getAllLeaves, countLeaves, replaceNode, removeLeaf,
  addLeafTab, removeLeafTab, setLeafTabs, setLeafActiveTabId, pruneLeafTabs, dropEmptyLeaves,
  updateSplitRatio, findAdjacentPane, equalizeSplitsOnAxis,
} from "@/lib/splitTree";
import { pinBoundary } from "@/lib/tabActions";
import * as ipc from "@/lib/ipc";
import { groupOf } from "@/lib/projectGroups";
import { useRace } from "@/store/race";
import { useFileViewed } from "@/store/fileViewed";
import { usePinnedFolders } from "@/store/pinnedFolders";
import { useCodeIntel } from "@/store/codeIntel";
import { useNavHistory } from "@/store/navHistory";
import { useRecentPlaces } from "@/store/recentPlaces";
import { usePlaceHistory } from "@/store/placeHistory";
import { takeUnattendedSpawn } from "@/lib/unattendedSpawns";
import { failCliQueuedPromptsInTabs } from "@/lib/cliPromptReports";
import { hydrateScheduled, scheduledOf } from "@/lib/scheduledQueue";
import { focusTerminalTab, focusMainTab, focusPaneTab } from "@/lib/tabFocus";
import { agentDisplayName, STICKY_DONE_MS } from "@/lib/agents";
import { applyProp } from "@/lib/tabProps";
import { visitMayClearWorking } from "@/lib/taskBoardState";
import { unreadClearsOnSight } from "@/lib/taskWorkState";
import { scoped } from "@/lib/profileScope";
import { pruneMemberSets } from "@/components/dialogs/memberModes";
import { updateMainCheckoutBranches } from "@/lib/taskLocation";
import { shareArray } from "@/lib/structuralShare";

/** An agent tab closed via the "X", snapshotted just before its session
 *  becomes unreachable. Powers the "+" menu's Resume section — in-memory
 *  only, cleared on app restart.
 *
 *  Two tabs get an entry, for two different reasons:
 *
 *  - a SECONDARY tab, because `syncDurableTabs` forgets it on close (× on a
 *    "+" agent is "get rid of it for good"), so this is the only copy of its
 *    session id left anywhere.
 *  - the MAIN tab, but ONLY when closing it leaves the task awake. A close
 *    that empties the task puts it to sleep, and waking it restores the tab
 *    from `persisted_tabs` with its session — an entry there would be a
 *    confusing duplicate. A close that leaves ANY other main tab standing
 *    (a shell, a Run tab, a diff) does not sleep the task, and
 *    `ensureDefaultTab` bails while a task owns main tabs, so nothing ever
 *    restores it: the durable record sits on disk, correct and complete, and
 *    the only route back is "+" → a NEW agent on a NEW tab id. In a worktree
 *    that replacement quietly resumes from the cwd and nobody notices; in the
 *    main checkout, where cwd resume is off by design, the conversation is
 *    simply gone. Measured end to end in `agent.e2e.ts`.
 *
 *  `tabId` is the id of the tab that was closed, NOT this entry's own `id`.
 *  Resuming reuses it, so the restored tab re-attaches to its existing
 *  `persisted_tabs` record instead of minting a second one pointed at the
 *  same session. */
export interface ClosedTabEntry {
  id: string;
  /** The closed tab's own id, reused on resume (see above). */
  tabId?: string;
  /** Whether it was the task's main agent, so resuming restores that too:
   *  `is_default` is what `seedPrompt`, `sendComments`, the CLI and the race
   *  board all resolve "the task's agent" by. */
  isDefault?: boolean;
  cli: string;
  title: string;
  customTitle?: boolean;
  command?: string | null;
  sessionId?: string | null;
  agentArgs?: string[];
  closedAt: string;
}

const MAX_CLOSED_TABS = 6;

export interface View {
  /** Underlying page — dashboard / history / board / scheduled / empty. NOT "settings":
   *  Settings is a separate overlay flag (`settingsOpen`), so closing it
   *  returns to whatever this page was. */
  page: "dashboard" | "history" | "board" | "scheduled" | "todos" | "empty";
  /** True when the Settings overlay is up. The overlay renders on top of
   *  the main app layout (see App.tsx) so the active task, terminals,
   *  and panel state all stay intact while it's open. */
  settingsOpen?: boolean;
  /** When the Settings overlay is open, which section is selected. */
  settingsTab?: "general" | "updates" | "tasks" | "notifications" | "sandbox" | "secrets" | "docker" | "cli" | "appearance" | "agents" | "prompts" | "repositories" | "shortcuts" | "profiles" | "sync" | "mcp" | "peers" | "mobile" | "remote" | "servers";
  /** When viewing a repository's settings, which project id is active. */
  settingsRepoId?: string;
  /** DOM id to scroll into view + briefly highlight once the settings
   *  section mounts (e.g. a banner's "Settings" link pointing at the exact
   *  toggle it changed). Consumed and cleared by the section itself on
   *  mount, so a later manual visit to the same tab doesn't re-trigger it. */
  settingsHighlight?: string;
  /** History only: the page's project filter (undefined = All projects).
   *  Seeded by setView (sidebar Resume › More…), changed by the page's
   *  dropdown. Any other setView drops it, so the plain History entry
   *  points always open on All projects; the Settings overlay spreads the
   *  view, so it survives opening Settings over History. */
  projectId?: string;
}

export interface AppState {
  projects: Project[];
  tasks: Task[];
  activeTaskId: string | null;
  /** task id → tab list */
  tabs: Record<string, Tab[]>;
  /** task id → active tab id */
  activeTab: Record<string, string>;
  /** task id → recently closed secondary agent tabs, most-recent
   *  first, capped at MAX_CLOSED_TABS. See `ClosedTabEntry`. */
  closedTabs: Record<string, ClosedTabEntry[]>;
  view: View;
  compactSidebar: boolean;
  rightPanelHidden: boolean;
  /** Sidebar width in px (full mode). Compact mode is a fixed 56px. */
  sidebarWidth: number;
  /** Right panel width in px. */
  rightPanelWidth: number;
  /** Right panel footer (Setup/Run/Terminal subtabs) height in px. */
  rightFooterHeight: number;
  /** Per-task: whether the main pane is split horizontally (agent on
   *  top, scratch shell on the bottom). Persisted in localStorage so it
   *  survives reloads. */
  terminalSplit: Record<string, boolean>;
  /** Per-task: pixel height of the bottom split terminal. */
  terminalSplitHeight: Record<string, number>;
  /** Per-task: bottom split collapsed = panel shrinks to just the
   *  tab strip; AuxTerminals stay mounted so shells keep running.
   *  Distinct from `terminalSplit=false`, which fully unmounts and
   *  kills the shells. Persisted. */
  terminalSplitCollapsed: Record<string, boolean>;
  /** Per-task: bottom-terminal tab IDs (each = its own scratch shell).
   *  Lives in memory only — like the main terminal tabs, PTYs die with the app. */
  bottomTabs: Record<string, { id: string; title: string; liveTitle?: string; autoFocus?: boolean; pinned?: boolean;
    /** The Secrets role this shell was started with (docs/sandbox.md
     *  "Shells"). Session-only, like the tab, and never seeded from a default. */
    secretsRole?: string }[]>;
  /** Per-task: id of the active bottom-terminal tab. */
  activeBottomTab: Record<string, string>;
  /** Per-task: the iTerm-like split-pane tree for the main content area.
   *  Absent = single pane (legacy/simple mode). A SplitNode at the root means
   *  at least two panes are showing. Session-only — not persisted. */
  splitTree: Record<string, SplitTree>;
  /** Per-task: id of the leaf pane node that has keyboard focus.
   *  Absent = main pane is active (no splits or main leaf focused). */
  activePaneId: Record<string, string>;
  /** Per-task: the pane that was focused just before the current one.
   *  Used to restore focus on close and to prefer the origin pane on
   *  reverse navigation. */
  /** Per-tab focus history stack (newest first, capped at 10).
   *  Used to restore focus to the last-used pane when the active one is closed. */
  paneHistory: Record<string, string[]>;
  /** Tasks the user has activated this session. We keep them rendered
   *  (hidden) after switching away so terminals + PTYs stay alive. Cleared
   *  on app restart — survival is intentionally per-session. */
  mountedTasks: Set<string>;
  /** Per-task: has the user explicitly opened a Terminal tab inside the
   *  right-panel footer? Default false — we don't auto-spawn the scratch
   *  shell. Flips true when the user clicks the "+terminal" icon. */
  footerTerm: Record<string, boolean>;
  /** Per-project collapse state in the sidebar. true = tasks hidden.
   *  Persisted to localStorage so the user's tree shape survives launches. */
  collapsedProjects: Record<string, boolean>;
  collapsedTasks: Record<string, boolean>;
  /** Per-GROUP collapse state, keyed by group NAME (groups are derived
   *  from Project.group labels, they have no id). true = members hidden.
   *  Persisted to localStorage; renaming a group migrates its entry. */
  collapsedGroups: Record<string, boolean>;
  /** Per-GROUP accent color (palette key, e.g. "red"), keyed by group
   *  name like collapsedGroups. Persisted to localStorage; pruned and
   *  rename-migrated alongside the collapse map. */
  groupColors: Record<string, string>;
  /** Per TASK GROUP collapse state (src/lib/taskGroups.ts), keyed by group
   *  id. true = members hidden behind the caption, which then shows their
   *  marks instead. localStorage like the project folders' map, pruned in
   *  `loadAll` when a group is gone. */
  collapsedTaskGroups: Record<string, boolean>;
  /** Task ids most recently activated, newest first, capped at
   *  RECENT_TASKS_CAP. Drives the dashboard's "Recent" row, which is the
   *  only way back into a task from the home screen without hunting the
   *  sidebar for it.
   *
   *  localStorage rather than a persisted `last_opened_at` on the Task
   *  record, for the same reason collapsedGroups lives here: it is a
   *  per-machine UI convenience, and a disk write on every task click to
   *  store it would be the wrong trade. Pruned in `loadAll` alongside the
   *  group maps, so an archived or deleted task leaves no ghost. */
  recentTasks: string[];
  /** Editable agent registry from settings.json. Loaded by `loadAll` so
   *  `spawnArgsForCli` can consult `agent.command + args + capabilities`
   *  instead of hard-coding by CLI string. Empty until first loadAll. */
  agents: import("@/lib/types").Agent[];
  /** App-wide browser command (`Settings.preview_browser`, GH #245). Mirrored
   *  into the store because terminal link clicks need it synchronously — an
   *  async settings read per Cmd+click would be a round trip on a hot path.
   *  Written on load and again by Settings on save. "" = OS default. */
  previewBrowser: string;
  /** PATH-detection results keyed by agent id. Empty until `refreshClis`
   *  first resolves — an empty map means "show every agent" so the
   *  pickers are never stranded before/without detection. Drives the
   *  install badge in Settings and the hide-uninstalled picker filter. */
  detectedClis: Record<string, import("@/lib/types").CliInfo>;
  /** Agent ids whose hooks are installed, so their own protocol reports
   *  working / attention / done. While true, the terminal TITLE stops being
   *  allowed to end a turn for that agent: measured on an 8.5 minute run with
   *  four real subagents, claude's title claimed idle for 30% of it while the
   *  work was still outstanding, and its own `Stop` correctly stayed silent
   *  the whole time. Refreshed by `refreshAgentHooks`. */
  agentHooksInstalled: Record<string, boolean>;
  /** Whether termic can install hooks for each agent at all, from the same
   *  status read. False for an agent whose hooks do not work on this OS
   *  (Windows: everything but claude-based agents, agent_hooks.rs
   *  `hooks_work_for`), where offering the install would only fail. */
  agentHooksSupported: Record<string, boolean>;
  /** Per-project spotlight: project_id → ws_id of the currently spotlighted
   *  task, or absent if none. Updated by spotlight://status events and
   *  hydrated from the Rust side on app start. Session-only (not persisted). */
  spotlightTaskId: Record<string, string>;
  /** Set or clear the spotlighted task for a project. */
  setSpotlight: (projectId: string, taskId: string | null) => void;

  // ── actions ──
  loadAll: () => Promise<void>;
  /** Re-probe each agent's command for installed-ness. Fired once at
   *  startup (App mount) and whenever Settings → Agent CLIs opens —
   *  deliberately NOT on every window focus. */
  refreshClis: () => Promise<void>;
  refreshAgentHooks: () => Promise<void>;
  /** Bring every already-installed agent's hooks up to THIS build's set, then
   *  re-read status. Startup only. See `syncAgentHooks` in the store body. */
  syncAgentHooks: () => Promise<void>;
  setActiveTask: (id: string | null) => void;
  /** The board's drop-on-Settled command: the focus-clear write applied to
   *  EVERY terminal tab of the task instead of only the active one. Same
   *  clearable guard as setActiveTask (done always; working only for agents
   *  read from their terminal), `unread` cleared on every terminal tab, which
   *  is what dismisses attention. No-op (writes nothing) when no tab holds
   *  anything clearable. */
  clearTaskWorkState: (taskId: string) => void;
  /** Union `ids` into mountedTasks WITHOUT changing the active task, so their
   *  TaskViews mount (and their agents spawn) while focus stays put. Agent
   *  Race uses this to boot N agents at once from one action. */
  mountTasks: (ids: string[]) => void;
  /** Stop a task without archiving it (GH #119): evict it from mountedTasks
   *  so its TaskView unmounts and every PTY dies (TerminalPane/AuxTerminal
   *  cleanup), then clear the runtime-only tab fields so the task looks like
   *  one not yet visited this session. The resume key (sessionId) survives,
   *  so opening the task again respawns the agents with their conversations
   *  resumed. */
  stopTask: (taskId: string) => void;
  setView: (page: View["page"], opts?: { projectId?: string }) => void;
  setHistoryProject: (projectId: string | undefined) => void;
  openSettings: (tab?: View["settingsTab"], repoId?: string, highlight?: string) => void;
  closeSettings: () => void;
  clearSettingsHighlight: () => void;
  toggleCompactSidebar: () => void;
  toggleRightPanel: () => void;
  /** Request the "All files" tree reveal a path: un-hides the right panel and
   *  signals RightPanel/FileTree to switch to files, expand ancestors, scroll
   *  and highlight. `isDir` expands the path itself (folder breadcrumb segment);
   *  false reveals a file (expand its ancestors only). Transient one-shot. */
  revealFile: { taskId: string; path: string; isDir: boolean; nonce: number } | null;
  revealInTree: (taskId: string, path: string, isDir: boolean) => void;
  clearReveal: () => void;
  setSidebarWidth: (px: number) => void;
  setRightPanelWidth: (px: number) => void;
  setRightFooterHeight: (px: number) => void;
  toggleTerminalSplit: (taskId: string) => void;
  enableFooterTerm: (taskId: string) => void;
  disableFooterTerm: (taskId: string) => void;
  setProjectCollapsed:   (projectId: string, collapsed: boolean) => void;
  setTaskCollapsed: (taskId: string,      collapsed: boolean) => void;
  /** Several tasks in one write: a project's or a task group's Expand /
   *  Collapse all. Leaves the state untouched when none changes. */
  setTasksCollapsed: (taskIds: string[], collapsed: boolean) => void;
  /** Set a project-group's collapse state (keyed by group name). */
  setGroupCollapsed: (group: string, collapsed: boolean) => void;
  setTaskGroupCollapsed: (groupId: string, collapsed: boolean) => void;
  /** Assign a palette color to a group folder (null clears back to the
   *  default). Keys are palette names ("red"…); the sidebar maps them to
   *  --color-palette-* tokens and ignores unknown keys. */
  setGroupColor: (group: string, color: string | null) => void;
  /** Re-read folder colors after config sync wrote them behind the store's
   *  back. Publishes only when they changed (bear trap 8). */
  reloadGroupColors: () => boolean;
  /** Move a group's stored UI state (collapse + color) from an old name
   *  in one write, used by the sidebar's group-rename flow. Renaming onto
   *  an existing group merges; the destination's state wins. */
  renameGroupState: (from: string, to: string) => void;
  /** Bulk set: flips every task's explicit collapsed state to the
   *  given value in one update (single localStorage write + render). */
  setAllTasksCollapsed: (collapsed: boolean) => void;
  /** Bulk set for GROUP folders — companion to setAllTasksCollapsed;
   *  the sidebar's "Expand/Collapse all agents" actions call both so a
   *  collapsed folder can't hide freshly-expanded agent rows. */
  setAllGroupsCollapsed: (collapsed: boolean) => void;
  setTerminalSplitHeight: (taskId: string, px: number) => void;
  toggleTerminalSplitCollapsed: (taskId: string) => void;
  toggleBottomTerminal: (taskId: string) => void;
  /** Returns the id of the new bottom tab. `focus` (default true) marks the
   *  fresh shell to grab focus once it spawns; pass false for the auto-seed
   *  on split-open / launch-restore so it can't yank focus off the agent. */
  addBottomTab: (taskId: string, opts?: { focus?: boolean }) => string;
  closeBottomTab: (taskId: string, tabId: string) => void;
  setActiveBottomTab: (taskId: string, tabId: string) => void;
  /** `pinTab` / `unpinTab` for the bottom scratch shells. Those live in their
   *  own array and are never persisted, so their pin lasts the session only. */
  pinBottomTab: (taskId: string, tabId: string) => void;
  unpinBottomTab: (taskId: string, tabId: string) => void;
  /** Update a bottom-shell tab's live OSC 0/2 title (what the shell emits,
   *  e.g. the running command or cwd). Falls back to the base "shell N" when
   *  empty. Idempotent. */
  setBottomTabLiveTitle: (taskId: string, tabId: string, liveTitle: string) => void;
  /** Set (or clear, with undefined) the Secrets role of a shell tab, main /
   *  pane or bottom. The shell respawns with it, since a broker binding is
   *  fixed at spawn. No-op when unchanged (bear trap 8). */
  setShellSecretsRole: (taskId: string, tabId: string, role: string | undefined) => void;
  /** Split the currently focused pane (or `paneId`) in the given direction.
   *  dir 'v' = add new pane to the right; 'h' = add new pane below.
   *  Returns the new leaf pane's id. */
  splitPane: (taskId: string, dir: SplitDir, paneId?: string) => string;
  /** Close a split pane (its sibling takes the freed space). Kills the pane's tab PTY. */
  closePane: (taskId: string, paneId: string) => void;
  /** Set which split-pane leaf has keyboard focus. */
  setActivePaneId: (taskId: string, paneId: string) => void;
  /** Adjust the ratio of a SplitNode (called from the resize handle). */
  setSplitRatio: (taskId: string, splitId: string, ratio: number) => void;
  /** Once the SplitLauncher in an empty leaf has chosen a cli, create the tab
   *  and wire it into the leaf. Returns the new tab id. */
  addPaneTab: (taskId: string, paneId: string, cli: string, opts?: { title?: string; command?: string; initialInput?: string; secretsRole?: string }) => string;
  /** Switch which tab is visible in a split pane's mini tab strip. */
  setPaneActiveTab: (taskId: string, paneId: string, tabId: string) => void;
  /** Close a specific tab within a split pane (kills PTY if terminal). */
  closePaneTab: (taskId: string, paneId: string, tabId: string) => void;
  /** Move an existing tab (from main pool or another pane) into a split pane.
   *  Updates paneId on the tab, rewires the split tree, and focuses the target pane. */
  moveTabToPane: (taskId: string, tabId: string, toPaneId: string) => void;
  /** Move a tab out of its split pane back into the main pane (drag onto the
   *  main tab strip). Clears paneId, activates it in main, focuses it. */
  moveTabToMain: (taskId: string, tabId: string) => void;
  /** Drop-to-split (edge drop): split the target pane in half along `zone`
   *  and put the dragged tab in the new half. `targetPaneId` null = the main
   *  pane. Creates the first split tree when none exists yet. */
  moveTabToSplit: (taskId: string, tabId: string, targetPaneId: string | null, zone: 'left' | 'right' | 'top' | 'bottom') => void;

  /** Restore the task's durable agent tabs from `persisted_tabs` if
   *  any (quit → reopen → everything back, each id-capable tab resuming its
   *  own session), else seed a single default tab. No-op once the task
   *  already has tabs in memory. */
  ensureDefaultTab: (taskId: string, cli: string) => void;
  /** Recompute the task's durable agent-tab list from the current
   *  in-memory tabs (drops shell / scratch tabs), mirror it onto the
   *  in-memory task, and persist to disk via `taskSetTabs`. Call
   *  after any add / close / reorder / rename so quit-restore stays accurate
   *  and an X-close is durably forgotten. */
  syncDurableTabs: (taskId: string) => void;
  /** Persist the active split-tree JSON for `taskId` to disk so the layout
   *  survives a relaunch. No-op when the layout hasn't changed. */
  saveSplitLayout: (taskId: string) => void;
  /** Explicit "close & forget": close the tab AND drop the agent from the
   *  durable set so it does NOT auto-resume on reopen. For secondary tabs
   *  plain closeTab already forgets; this exists for the one case closeTab
   *  deliberately keeps durable — the MAIN tab. */
  forgetTab: (taskId: string, tabId: string) => void;
  /** Pin (or clear, via "") a single tab's termic-owned session uuid:
   *  updates the in-memory tab AND its persisted_tabs entry, then persists
   *  to disk. Keyed by tab id so agents in one task resume
   *  independently. */
  setTabSessionId: (taskId: string, tabId: string, uuid: string) => void;
  /** Mirror a just-persisted custom launch command into the in-memory
   *  task AND any open custom-command tabs so the next PTY respawn
   *  runs the new script (the disk write alone doesn't refresh either). */
  setTaskCustomCommand: (taskId: string, command: string) => void;
  /** Mirror a task's resume-args override into the store so the next
   *  PTY spawn in THIS session reads it (the disk write alone doesn't
   *  refresh the loaded task). Empty string clears it. */
  setTaskResumeOverride: (taskId: string, command: string) => void;
  /** Optimistically set a task's YOLO flag in the store. The caller
   *  persists via ipc.taskSetYolo. */
  setTaskYolo: (taskId: string, yolo: boolean) => void;
  /** Mirror a task's pin (GH #458) after, or just before, `ipc.taskSetPinned`.
   *  Bails on an unchanged value: `tasks` feeds every sidebar row (bear trap 8). */
  setTaskPinned: (taskId: string, pinned: boolean) => void;
  /** Mirror a task's recurring schedule (GH #300) after `taskSetSchedule`
   *  landed. Bails on an unchanged record (bear trap 8): `tasks` feeds every
   *  sidebar row. The schedule runner is the only caller. */
  setTaskSchedule: (taskId: string, schedule: TaskSchedule | null) => void;
  /** `opts.focus` (default true) — pass false to add the tab without
   *  activating or stealing keyboard focus (e.g. a background setup run).
   *  `opts.afterTabId` inserts right after that tab instead of appending
   *  (the sidebar tab row's "New below"); an unknown id appends.
   *  `opts.beforeTabId` inserts right before that tab instead ("New above"). */
  addTab: (taskId: string, tab: Tab, opts?: { focus?: boolean; afterTabId?: string; beforeTabId?: string }) => void;
  /** Mark a tab unread from the sidebar menu (`markedUnread`). Persisted;
   *  cleared the next time the tab is shown. */
  markTabUnread: (taskId: string, tabId: string) => void;
  /** "Mark as unread" on a task row and its shortcut (GH #473): the same mark,
   *  on the task's active terminal tab (else its first one). False when the
   *  task has no terminal tab to carry it. */
  markTaskUnread: (taskId: string) => boolean;
  /** Add a terminal tab to whichever pane is active: the focused split pane
   *  (wired into its tab strip) or the main pane. Used by the Run pop-out
   *  (GH #54) so the run terminal lands where the user is looking.
   *  `opts.focus` — see `addTab`. */
  addTabToActivePane: (taskId: string, tab: TerminalTab, opts?: { focus?: boolean }) => void;
  /** Move `tabId` to `toIndex` — its final position in the list AFTER the
   *  tab is pulled out (i.e. an index into the other tabs, 0..length-1).
   *  No-op if the order is unchanged. */
  reorderTab: (taskId: string, tabId: string, toIndex: number) => void;
  /** Pin a tab: flag it and append it to its strip's pinned block. Unpin: clear
   *  the flag and drop it to the first slot after that block (Chrome
   *  semantics). Works for both main-strip and split-pane tabs. */
  pinTab: (taskId: string, tabId: string) => void;
  unpinTab: (taskId: string, tabId: string) => void;
  closeTab: (taskId: string, tabId: string) => void;
  /** Reopen a `closedTabs` entry as a fresh tab, forcing its original
   *  `sessionId` so the agent resumes via `--resume <uuid>` (see
   *  `decideResume` in TerminalPane) instead of starting a new
   *  conversation. Removes the entry from `closedTabs` once reopened. */
  resumeClosedTab: (taskId: string, entryId: string, opts?: { afterTabId?: string; beforeTabId?: string; paneId?: string | null }) => void;
  setActiveTabId: (taskId: string, tabId: string) => void;
  /** Show a place WITHOUT treating it as a visit — see the implementation. */
  previewPlace: (taskId: string, tabId: string) => void;
  persistTab: (taskId: string, tabId: string) => void;
  /** Open a file in the tab strip. By default it lands in the PREVIEW slot
   *  (italic, recycled by the next preview open). `permanent` opens it as a
   *  regular tab instead: an already-open preview of the same file is pinned
   *  in place, the preview slot is never recycled, and a new tab is created
   *  non-preview. For deliberate opens (cmd+click in a terminal, the file
   *  finder), where the user asked for THAT file and expects it to stay. */
  openPreviewTab: (taskId: string, data: { type: "edit" | "diff" | "dir" | "external"; path: string; title: string; scope?: DiffTab["scope"]; revealAt?: { line: number; col?: number }; revealHeading?: string; permanent?: boolean }) => void;
  /** Clear an edit tab's `revealAt` after EditorPane has consumed it,
   *  so a re-render doesn't re-jump the cursor. */
  consumeReveal: (taskId: string, tabId: string) => void;
  patchTab: (taskId: string, tabId: string, patch: Partial<Tab>) => void;
  /** Turn a promoted scratchpad (GH #244) into an ordinary `edit` tab on
   *  `path`. Same tab id and same slot in the strip, so the pad the user was
   *  looking at is the file they are now looking at. The ONLY path that ends
   *  a pad's permanent dirty state, because it is the only one that writes
   *  the buffer somewhere the user chose. No-op if the tab isn't a pad. */
  promoteScratchTab: (taskId: string, tabId: string, path: string) => void;
  /** Append a message to an agent tab's queue and wake the drain engine.
   *  Shared by the message-queue button and the prompt library so the
   *  queueKick-bump protocol (don't rely on a queueActive false->true edge)
   *  lives in exactly one place. No-op for non-terminal tabs. */
  enqueueAgentMessage: (taskId: string, tabId: string, text: string, repeat?: number, promptId?: string) => void;
  /** Queue a one-shot message that waits for `notBefore` (GH #300), persist
   *  it with the tab, and wake the drain (it sends at once if already due and
   *  the agent is idle). Does NOT activate the queue: a scheduled item never
   *  needs it, and activating it would start draining ordinary items the
   *  user had paused. */
  scheduleAgentMessage: (taskId: string, tabId: string, text: string, notBefore: number) => void;
  /** Write a tab's scheduled queue items to the task file when they differ
   *  from its `persisted_tabs` record. Call after ANY change to a queue that
   *  may hold scheduled items (add, remove, clear, delivery). Writes nothing
   *  when they already match. */
  syncScheduledMessages: (taskId: string, tabId: string) => void;
  /** Force a queued message out immediately (the "Send now" button), even
   *  while the agent is mid-turn. Bumps `queueForceKick`, which a dedicated
   *  TerminalPane effect watches and drains without the mid-turn guard. No-op
   *  for non-terminal tabs or an empty/inactive queue.
   *
   *  With `itemId`, that item is moved to the head first, so a per-row "send
   *  this one now" reuses the whole head-send path (repeat counting, CLI
   *  prompt-delivery reporting, the scheduled-item branch) instead of growing
   *  a second delivery route beside it. */
  forceAgentQueueSend: (taskId: string, tabId: string, itemId?: string) => void;
  /** Send EVERY queued message now, in order, without waiting for work-done
   *  between them ("Send all now"). Bumps `queueFlushKick`; TerminalPane runs
   *  the loop, awaiting each delivery before starting the next. */
  flushAgentQueue: (taskId: string, tabId: string) => void;
  renameTab: (taskId: string, tabId: string, title: string) => void;
  clearTabCustomTitle: (taskId: string, tabId: string) => void;
  /** `termic prop` (GH #358): set `key` to `value` on one tab ("" removes
   *  it). Returns "too_many" without writing when it would add a key past
   *  the per-tab limit, "unknown_tab" when the tab is gone, else "ok". An
   *  unchanged value writes nothing. */
  setTabProp: (taskId: string, tabId: string, key: string, value: string) => "ok" | "too_many" | "unknown_tab";
  /** Update the tab's PTY-driven `OSC 0/2` title. No-op when the user
   *  has manually renamed the tab (`customTitle === true`). */
  setTabLiveTitle: (taskId: string, tabId: string, liveTitle: string) => void;
  /** `message` is the agent's own words (an OSC 9/777 body). When present it
   *  becomes the OS notification body instead of the generic phrasing, which
   *  is what lets the terminal stop forwarding its own duplicate banner. */
  /** `repeat` marks a re-assertion of something the user was already told
   *  about this turn: the dot still updates, the OS banner does not. Only the
   *  caller knows where the turn began, so only the caller can set it. See
   *  `Tab.unread.repeat` and lib/attentionNotify.ts (GH #276). */
  markAttention: (taskId: string, tabId: string, reason: "bell" | "idle" | "exit" | "done" | "attention", message?: string, repeat?: boolean, guess?: boolean) => void;
  clearAttention: (taskId: string, tabId: string) => void;
  /** A phone looked at the task (its chat or terminal): what its agents
   *  finished is read, as a desktop visit reads it, without moving this
   *  window's active tab. Bails when nothing changes. */
  markSeenRemotely: (taskId: string) => void;
  /** Per-tab work-progress state. Idempotent — writing the same value is
   *  a no-op so we don't churn React for every OSC 9;4 the agent emits. */
  setWorkState: (taskId: string, tabId: string, state: "idle" | "working" | "done", reason?: string) => void;
  /** ConEmu OSC 9;4 progress: pct 0..100 + kind (1 normal / 2 err /
   *  3 indeterminate / 4 warn). Null pct = indeterminate.
   *  Idempotent (no-op on equal values). */
  setWorkProgress: (taskId: string, tabId: string, pct: number | null, kind: 1 | 2 | 3 | 4) => void;
  /** Per-task "files on disk may have changed" tick. Bumped when an
   *  agent terminal settles (workState leaves "working"), the cheap stand-in
   *  for an FS watcher: the file tree, open editor tabs, and the Git panel
   *  re-read on the rising edge. Ephemeral (not persisted). */
  fsRevision: Record<string, number>;
  bumpFsRevision: (taskId: string) => void;
  /** Per-task "git status may have changed" tick — the lighter sibling of
   *  `fsRevision` for mutations that can't have changed the visible file
   *  tree or any open editor buffer (an editor ⌘S, a tree rename/delete
   *  that already refetched its own dir). Only the Git panel re-fetches.
   *  Using `fsRevision` for these would make every open editor re-read
   *  its file; after a save that re-read can race fresh keystrokes and
   *  pop a spurious "changed on disk" banner. Ephemeral (not persisted). */
  gitRevision: Record<string, number>;
  bumpGitRevision: (taskId: string) => void;
}

const LS_COMPACT = "compactSidebar";
const LS_RPANEL  = "rightPanelHidden";
const LS_SPLIT   = "terminalSplit";       // Record<taskId, boolean>
const LS_SPLITH  = "terminalSplitHeight"; // Record<taskId, number>
const LS_SPLITC  = "terminalSplitCollapsed"; // Record<taskId, boolean>
// Note: split tree (splitTree, activePaneId) is session-only, not persisted.
// Split pane layout always starts fresh; PTYs are ephemeral across launches.
const LS_SBW     = "sidebarWidth";
const LS_RPW     = "rightPanelWidth";
const LS_RFH     = "rightFooterHeight";
const LS_COLLAPSED_PROJ = scoped("collapsedProjects"); // Record<projId, true>
const LS_COLLAPSED_TASK   = scoped("collapsedTasks"); // Record<taskId, bool>
const LS_COLLAPSED_GRP  = scoped("collapsedGroups"); // Record<groupName, bool>
const LS_COLLAPSED_TASK_GRP = scoped("collapsedTaskGroups"); // Record<taskGroupId, bool>
const LS_GROUP_COLORS   = scoped("groupColors"); // Record<groupName, paletteKey>
const LS_RECENT_TASKS   = scoped("recentTasks"); // string[] of task ids, newest first
/** How many tasks the dashboard's Recent row remembers. A way back into what
 *  you were just doing, not a second history view — `History` already lists
 *  everything, and a long list here would push the projects off the screen. */
export const RECENT_TASKS_CAP = 8;
const initialCollapsed   = (() => { try { return JSON.parse(localStorage.getItem(LS_COLLAPSED_PROJ) || "{}"); } catch { return {}; } })();
const initialCollapsedTask = (() => { try { return JSON.parse(localStorage.getItem(LS_COLLAPSED_TASK)   || "{}"); } catch { return {}; } })();
const initialCollapsedGrp = (() => { try { return JSON.parse(localStorage.getItem(LS_COLLAPSED_GRP) || "{}"); } catch { return {}; } })();
const initialCollapsedTaskGrp = (() => { try { return JSON.parse(localStorage.getItem(LS_COLLAPSED_TASK_GRP) || "{}"); } catch { return {}; } })();
const initialGroupColors = (() => { try { return JSON.parse(localStorage.getItem(LS_GROUP_COLORS) || "{}"); } catch { return {}; } })();
// Array, not a record: an unparseable or hand-edited value must not become a
// non-array that every consumer then has to defend against.
const initialRecentTasks: string[] = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(LS_RECENT_TASKS) || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
})();

const initialCompact = (() => { try { return localStorage.getItem(LS_COMPACT) === "1"; } catch { return false; } })();
const initialHidden  = (() => { try { return localStorage.getItem(LS_RPANEL)  === "1"; } catch { return false; } })();
const initialSplit   = (() => { try { return JSON.parse(localStorage.getItem(LS_SPLIT)  || "{}"); } catch { return {}; } })();
const initialSplitH  = (() => { try { return JSON.parse(localStorage.getItem(LS_SPLITH) || "{}"); } catch { return {}; } })();
const initialSplitC  = (() => { try { return JSON.parse(localStorage.getItem(LS_SPLITC) || "{}"); } catch { return {}; } })();
const numOrDefault = (k: string, fallback: number) => {
  // Math.round on read too — protects against any older saved fractional
  // value sneaking through and re-blurring the layout on next launch.
  try { const v = Math.round(Number(localStorage.getItem(k))); return Number.isFinite(v) && v > 0 ? v : fallback; }
  catch { return fallback; }
};
const initialSBW = numOrDefault(LS_SBW, 280);
const initialRPW = numOrDefault(LS_RPW, 280);
const initialRFH = numOrDefault(LS_RFH, 260);

/** Migrate old split tree JSON (pre-multi-tab era: `tabId: string | null`)
 *  to the new shape (`tabIds: string[], activeTabId: string | null`). */
function migrateSplitTree(tree: any): any {
  if (!tree) return tree;
  if (tree.type === 'pane') {
    if ('tabId' in tree && !('tabIds' in tree)) {
      const tabId = tree.tabId as string | null;
      return { ...tree, tabIds: tabId ? [tabId] : [], activeTabId: tabId };
    }
    return tree;
  }
  return { ...tree, a: migrateSplitTree(tree.a), b: migrateSplitTree(tree.b) };
}

/** The durable subset of a task's tabs:
 *  - Main panel: agent and custom-command tabs only (no shell — no session to resume).
 *  - Split-pane tabs: all of them including shells (they re-spawn fresh on restore).
 *  Pane tabs carry `pane_leaf_id` so they restore into the correct leaf. */
function durablePersistedTabs(tabs: Tab[] | undefined): PersistedTab[] {
  return (tabs ?? [])
    .filter((t): t is TerminalTab =>
      t.type === "terminal"
      // One-shot setup tabs are session-only — restoring one would re-run
      // the setup script on every task wake.
      && (t as TerminalTab).runTab?.kind !== "setup"
      && (
        // Main panel: skip shell/scratch (no session to restore)
        (!(t as TerminalTab).paneId && (t as TerminalTab).cli !== "shell") ||
        // Split-pane tabs: all persist (shells re-spawn, agents resume)
        !!(t as TerminalTab).paneId
      ),
    )
    .map(t => ({
      id: t.id,
      cli: t.cli,
      title: t.customTitle ? t.title : null,
      custom_title: !!t.customTitle,
      is_default: !!t.is_default,
      command: t.command ?? null,
      session_id: t.sessionId ?? null,
      ...(t.agentArgs?.length ? { agent_args: t.agentArgs } : {}),
      pane_leaf_id: t.paneId ?? null,
      // Run pop-out tabs persist WITH their marker so the RunPane comes back
      // in its pane on relaunch (the run script re-fires, like custom tabs).
      run_member: t.runTab ? t.runTab.member : null,
      pinned: !!t.pinned,
      ...(t.markedUnread ? { marked_unread: true } : {}),
      ...(t.byAgent ? { by_agent: true } : {}),
      // The store is the ONLY writer of tab properties (GH #358), so the
      // full list rides every sync and the disk copy simply follows it.
      ...(t.props?.length ? { props: t.props } : {}),
    }));
}

/** Carry each record's `scheduled` over from `prior` by tab id. The durable
 *  tab list is built from live tabs, which know nothing of what is on disk;
 *  `scheduled` is written only by syncScheduledMessages, so the in-memory
 *  mirror must keep the value that write left, not re-derive it. Appended
 *  last and only when non-empty, which is how Rust serializes it, so a record
 *  read back from disk still compares equal. */
function withPriorScheduled(next: PersistedTab[], prior: PersistedTab[]): PersistedTab[] {
  const byId = new Map(prior.filter(p => p.scheduled?.length).map(p => [p.id, p.scheduled!]));
  if (!byId.size) return next;
  return next.map(t => byId.has(t.id) ? { ...t, scheduled: byId.get(t.id) } : t);
}

/** A tab moved into a split pane has no sidebar row, so nothing could ever
 *  clear a manual unread mark there, and dragging it in is looking at it. */
function intoPane(t: Tab, paneId: string): Tab {
  return { ...t, paneId, ...((t as TerminalTab).markedUnread ? { markedUnread: false } : {}) } as Tab;
}

/** Clear the manual unread mark on the tab a close or a move just put on
 *  screen in the main pane. Those paths write `activeTab` directly rather
 *  than through setActiveTabId, and a click on the revealed tab is no
 *  visit (it is already showing), so without this the dot would stick.
 *  Only when the task is the one on screen; persists the clear. */
function clearShownMark(
  get: () => AppState,
  set: (fn: (s: AppState) => Partial<AppState>) => void,
  taskId: string,
) {
  const s = get();
  if (s.activeTaskId !== taskId) return;
  const id = s.activeTab[taskId];
  const tab = (s.tabs[taskId] ?? []).find(t => t.id === id);
  if (!tab || tab.type !== "terminal" || !tab.markedUnread) return;
  set(st => ({
    tabs: { ...st.tabs, [taskId]: (st.tabs[taskId] ?? []).map(t => t.id === id ? { ...t, markedUnread: false } as Tab : t) },
  }));
  get().syncDurableTabs(taskId);
}

/** `list` with `tab` added: right after `afterTabId` when that tab is in
 *  the list, else at the end. An unpinned tab never lands inside the pinned
 *  block at the front of the main strip (the invariant `reseatAtPinBoundary`
 *  keeps), so "below" a pinned tab means the first slot after the block. The
 *  block ends after the LAST pinned main-strip tab, not at the first tab that
 *  is not one: a split-pane tab keeps its array slot and can sit between two
 *  pinned tabs ([A(P), X(pane), C(P)]), and stopping there would put the new
 *  tab between A and C in the strip. The `sidebarTabMoveIndex` rule. */
function insertTab(list: Tab[], tab: Tab, afterTabId?: string, beforeTabId?: string): Tab[] {
  const anchorId = beforeTabId ?? afterTabId;
  const anchor = anchorId ? list.findIndex(t => t.id === anchorId) : -1;
  if (anchor < 0) return [...list, tab];
  // "Above" a tab is its own slot; the pin rule below applies the same way.
  let at = beforeTabId ? anchor : anchor + 1;
  if (!tab.pinned) {
    let pinEnd = 0;
    list.forEach((t, i) => { if (t.pinned && !(t as TerminalTab).paneId) pinEnd = i + 1; });
    at = Math.max(at, pinEnd);
  }
  return [...list.slice(0, at), tab, ...list.slice(at)];
}

/**
 * Move `tabId` to its strip's pin boundary and persist. Shared by `pinTab` and
 * `unpinTab`: both send the tab to the SAME index, so this reads the flag that
 * was just written rather than being told which way it went.
 */
function reseatAtPinBoundary(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
  taskId: string,
  tabId: string,
) {
  const s = get();
  const list = s.tabs[taskId] ?? [];
  const tab = list.find(t => t.id === tabId);
  if (!tab) return;
  const paneId = (tab as TerminalTab).paneId;
  if (paneId) {
    const tree = s.splitTree[taskId];
    if (!tree) return;
    const leaf = findLeaf(tree, paneId);
    if (!leaf) return;
    const strip = leaf.tabIds.map(id => list.find(t => t.id === id)).filter(Boolean) as Tab[];
    const without = leaf.tabIds.filter(id => id !== tabId);
    without.splice(pinBoundary(strip, tabId), 0, tabId);
    set({ splitTree: { ...s.splitTree, [taskId]: setLeafTabs(tree, paneId, without) } });
    get().saveSplitLayout(taskId);
  } else {
    // reorderTab indexes into the FULL per-task array, which interleaves
    // split-pane tabs — so anchor on the main tab that must follow this one
    // (the same mapping useTabStripDrag does).
    const main = list.filter(t => !(t as TerminalTab).paneId);
    const mainWithout = main.filter(t => t.id !== tabId);
    const anchor = mainWithout[pinBoundary(main, tabId)];
    const fullWithout = list.filter(t => t.id !== tabId);
    get().reorderTab(taskId, tabId, anchor
      ? fullWithout.findIndex(t => t.id === anchor.id)
      : fullWithout.length);
  }
  // reorderTab bails when the order is already right (a tab pinned while it
  // sits at the boundary), but the flag itself still has to reach disk.
  get().syncDurableTabs(taskId);
}

/** `reseatAtPinBoundary` for the bottom scratch shells (own array, no disk). */
function reseatBottomAtPinBoundary(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
  taskId: string,
  tabId: string,
) {
  const list = get().bottomTabs[taskId] ?? [];
  const tab = list.find(t => t.id === tabId);
  if (!tab) return;
  const next = list.filter(t => t.id !== tabId);
  next.splice(pinBoundary(list, tabId), 0, tab);
  set({ bottomTabs: { ...get().bottomTabs, [taskId]: next } });
}

/**
 * True when the user can actually SEE this tab, and therefore does not need a
 * badge, bell, or OS notification for it.
 *
 * The windowless clause is load-bearing. `activeTaskId` is only ever a PROXY
 * for "the user is looking at this", and the proxy breaks the moment there is
 * no window at all: closing to the menu bar leaves activeTaskId set, so every
 * completion signal for that task would be swallowed exactly when a
 * notification is the only way to learn about it.
 *
 * Pass `tabId` to ask about one tab, or omit it for the task-level question
 * (the OS-notification gate, which is not per-tab).
 *
 * Four call sites used to spell this predicate out independently and had
 * already drifted: fireDone/seenAtIdle omitted the split-pane leaf, so a tab
 * the user was watching in a split still got a badge. They all route here now.
 */
/** Is this tab the one on screen for its task? PURE in the app store: it
 *  answers "would the user see this tab if they looked", and says nothing
 *  about whether they are looking.
 *
 *  Split out from `isUserWatchingIn` because the presence half lives in the UI
 *  store, and a Zustand selector over `useApp` does not re-run when `useUI`
 *  changes. A subscriber that needs to react to BOTH has to read them
 *  separately, which it cannot do while the two are welded together. */
/** May a manual visit clear this tab's `working` state?
 *
 *  Clicking a task means "I have seen this", which is true of a DONE badge and
 *  false of a running agent: the spinner is not a notification to acknowledge,
 *  it is live state, and the agent keeps working either way. The clear exists
 *  as an escape hatch from a spinner that got STUCK, which was a real hazard
 *  while the state came from reading a terminal.
 *
 *  When the agent reports its own state that hazard is gone, and the clear
 *  became the bug instead: visiting a working task dropped its spinner, the
 *  grace window below then refused to let it back, and with hooks nothing
 *  re-asserts working the way a repainting title used to. The spinner stayed
 *  gone for the rest of the turn. Reported from a real session.
 *
 *  So the escape hatch survives exactly where it is still needed. The
 *  predicate itself lives in lib/taskBoardState.ts (the board's drop matrix
 *  shares it); this store passes its hooks map as plain data. */

export function isTabOnScreenIn(s: AppState, taskId: string, tabId?: string): boolean {
  if (s.activeTaskId !== taskId) return false;
  if (tabId === undefined) return true;
  const tree = s.splitTree[taskId];
  const paneId = s.activePaneId[taskId];
  const leaf = (tree && paneId) ? findLeaf(tree, paneId) : null;
  return s.activeTab[taskId] === tabId || leaf?.activeTabId === tabId;
}

export function isUserWatchingIn(s: AppState, taskId: string, tabId?: string): boolean {
  const ui = useUI.getState();
  if (ui.windowless) return false;
  // An unfocused window is not somebody watching. Without this a turn that
  // finished while the user was in another app was suppressed as already-seen,
  // so they came back to a task that had quietly gone idle with no badge and
  // no notification. `windowless` alone only covered the window being CLOSED.
  if (!ui.windowFocused) return false;
  // A frontmost window nobody has touched for a while is not somebody
  // watching either: start a task, walk away, and its done would be
  // acknowledged as seen (no dot, no banner) on a screen with nobody at it.
  if (sinceLastInput() > WATCH_IDLE_MS) return false;
  return isTabOnScreenIn(s, taskId, tabId);
}

/** How long without input in Termic before "watching" lapses: long enough to
 *  read along while an agent works, short enough that walking away counts. */
export const WATCH_IDLE_MS = 2 * 60_000;

/** `isUserWatchingIn` against the current store. */
export function isUserWatching(taskId: string, tabId?: string): boolean {
  return isUserWatchingIn(useApp.getState(), taskId, tabId);
}

/** The title a terminal tab carries when nobody renamed it: the rules the
 *  restore path and `termic tab` title tabs by, so resetting a rename lands
 *  on what a relaunch would show. */
function automaticTabTitle(t: TerminalTab, task: Task | undefined, agents: AppState["agents"]): string {
  if (t.runTab) {
    if (t.runTab.kind === "setup") return "Setup";
    return t.runTab.member ? `Run · ${t.runTab.member}` : "Run";
  }
  if (t.cli === "shell") return "Terminal";
  if (t.cli === "custom") return task?.name || "Command";
  return agentDisplayName(t.cli, agents);
}

/** Hydrate a runtime `TerminalTab` from a persisted durable tab record,
 *  preserving its tab ID, CLI, session, agent args, props, and markers. */
export function tabFromPersisted(
  pt: PersistedTab,
  agents: Agent[],
  unattended = false,
): TerminalTab {
  return {
    id: pt.id,
    type: "terminal" as const,
    cli: pt.cli,
    // Honor a user rename; otherwise re-derive the display name (the
    // agent's configured name may have changed since last launch). Run
    // tabs keep their "Run" title — the generic custom-tab fallback
    // would label them "Command".
    title: pt.custom_title && pt.title ? pt.title
      : pt.run_member != null ? (pt.run_member ? `Run · ${pt.run_member}` : "Run")
      : agentDisplayName(pt.cli, agents),
    customTitle: !!pt.custom_title,
    is_default: !!pt.is_default,
    ...(pt.command ? { command: pt.command } : {}),
    ...(pt.session_id ? { sessionId: pt.session_id } : {}),
    ...(pt.agent_args?.length ? { agentArgs: pt.agent_args } : {}),
    ...(unattended ? { unattended: true } : {}),
    ...(pt.pinned ? { pinned: true } : {}),
    ...(pt.marked_unread ? { markedUnread: true } : {}),
    ...(pt.by_agent ? { byAgent: true } : {}),
    ...(pt.scheduled?.length ? { queue: hydrateScheduled(pt.scheduled) } : {}),
    ...(pt.props?.length ? { props: pt.props } : {}),
    // idle: restored run tabs keep their spot but never auto-fire the
    // script — the user presses play (RunPane placeholder / pill).
    ...(pt.run_member != null ? { runTab: { member: pt.run_member, previewUrl: null, idle: true } } : {}),
  };
}

let loadAllSeq = 0;
let loadAllLatest: Promise<void> = Promise.resolve();

export const useApp = create<AppState>((set, get) => ({
  projects: [],
  tasks: [],
  activeTaskId: null,
  tabs: {},
  activeTab: {},
  closedTabs: {},
  fsRevision: {},
  gitRevision: {},
  view: { page: "dashboard" },
  compactSidebar: initialCompact,
  rightPanelHidden: initialHidden,
  sidebarWidth: initialSBW,
  rightPanelWidth: initialRPW,
  rightFooterHeight: initialRFH,
  terminalSplit: initialSplit,
  terminalSplitHeight: initialSplitH,
  terminalSplitCollapsed: initialSplitC,
  bottomTabs: {},
  activeBottomTab: {},
  splitTree: {},
  activePaneId: {},
  paneHistory: {},
  mountedTasks: new Set<string>(),
  footerTerm: {},
  collapsedProjects:   initialCollapsed   as Record<string, boolean>,
  collapsedTasks: initialCollapsedTask as Record<string, boolean>,
  collapsedGroups: initialCollapsedGrp as Record<string, boolean>,
  collapsedTaskGroups: initialCollapsedTaskGrp as Record<string, boolean>,
  groupColors: initialGroupColors as Record<string, string>,
  recentTasks: initialRecentTasks,
  agents: [],
  previewBrowser: "",
  detectedClis: {},
  agentHooksInstalled: {},
  agentHooksSupported: {},
  spotlightTaskId: {},

  setSpotlight: (projectId, taskId) =>
    set(s => ({
      spotlightTaskId: taskId
        ? { ...s.spotlightTaskId, [projectId]: taskId }
        : Object.fromEntries(Object.entries(s.spotlightTaskId).filter(([k]) => k !== projectId)),
    })),

  loadAll: () => {
    const seq = ++loadAllSeq;
    return (loadAllLatest = (async () => {
    // Pull projects + tasks + settings (for the agent registry).
    // Agents drive spawn args via spawnArgsForCli, so this list must be
    // fresh whenever the user edits Settings → Agents and immediately
    // opens a new terminal.
    const [projects, diskTasks, settings] = await Promise.all([
      ipc.projectsList(),
      ipc.tasksList(),
      ipc.settingsLoad().catch(() => ({ agents: [] } as Partial<import("@/lib/types").Settings>)),
    ]);
    // Overlapping calls can resolve out of order. A newer one read the disk
    // later, so landing this older read would put stale tasks back over it;
    // wait for the newer one instead, so our caller still sees fresh state.
    if (seq !== loadAllSeq) return loadAllLatest;
    // The disk copy of a main checkout's branch is only rewritten when the
    // task opens, so keep the live one refreshMainCheckoutBranches already
    // read, or every window focus repaints the stale branch for a beat.
    const liveMainBranches = new Map(get().tasks
      .filter(t => t.is_main_checkout && !t.archived)
      .map(t => [t.project_id, t.branch] as const));
    const tasks = updateMainCheckoutBranches(diskTasks, liveMainBranches);
    // Prune UI state for groups that no longer exist (groups are
    // derived from Project.group — dissolving / renaming one would
    // otherwise leave its entries in localStorage forever, and a stale
    // entry would haunt a future group reusing the name).
    const liveGroups = new Set(projects.map(groupOf).filter(Boolean));
    let collapsedGroups = get().collapsedGroups;
    if (Object.keys(collapsedGroups).some(k => !liveGroups.has(k))) {
      collapsedGroups = Object.fromEntries(
        Object.entries(collapsedGroups).filter(([k]) => liveGroups.has(k)),
      );
      try { localStorage.setItem(LS_COLLAPSED_GRP, JSON.stringify(collapsedGroups)); } catch {}
    }
    let groupColors = get().groupColors;
    if (Object.keys(groupColors).some(k => !liveGroups.has(k))) {
      groupColors = Object.fromEntries(
        Object.entries(groupColors).filter(([k]) => liveGroups.has(k)),
      );
      try { localStorage.setItem(LS_GROUP_COLORS, JSON.stringify(groupColors)); } catch {}
    }
    // Same reasoning for recents: an archived or deleted task must not sit in
    // the dashboard's Recent row offering a dead link. Archived counts as
    // gone here (History is where an archived task is reachable from).
    const openTaskIds = new Set(tasks.filter(t => !t.archived).map(t => t.id));
    let recentTasks = get().recentTasks;
    if (recentTasks.some(id => !openTaskIds.has(id))) {
      recentTasks = recentTasks.filter(id => openTaskIds.has(id));
      try { localStorage.setItem(LS_RECENT_TASKS, JSON.stringify(recentTasks)); } catch {}
    }
    // Named member subsets (New Task dialog) are keyed by projectId — a
    // removed project's can never come back, so they prune with it.
    pruneMemberSets(new Set(projects.map(p => p.id)));
    // Task groups likewise: a group whose last live member left takes its
    // collapse entry with it.
    const liveTaskGroups = new Set(tasks.filter(t => !t.archived && t.group).map(t => t.group!.id));
    let collapsedTaskGroups = get().collapsedTaskGroups;
    if (Object.keys(collapsedTaskGroups).some(k => !liveTaskGroups.has(k))) {
      collapsedTaskGroups = Object.fromEntries(
        Object.entries(collapsedTaskGroups).filter(([k]) => liveTaskGroups.has(k)),
      );
      try { localStorage.setItem(LS_COLLAPSED_TASK_GRP, JSON.stringify(collapsedTaskGroups)); } catch {}
    }
    // Unchanged data keeps its references: on a no-op refresh (most window
    // focuses) nothing subscribed to tasks/projects/agents re-renders.
    const prev = get();
    set({
      projects: shareArray(prev.projects, projects, p => p.id),
      tasks: shareArray(prev.tasks, tasks, t => t.id),
      collapsedGroups, collapsedTaskGroups, groupColors, recentTasks,
      agents: shareArray(prev.agents, (settings.agents as import("@/lib/types").Agent[]) ?? [], a => a.id),
      previewBrowser: settings.preview_browser ?? "",
    });
    // Same housekeeping for Agent Race cohorts: once every task in a race is
    // archived or deleted, drop the race so the board and its localStorage
    // don't accumulate dead entries.
    const liveTaskIds = new Set(tasks.filter(t => !t.archived).map(t => t.id));
    useRace.getState().prune(liveTaskIds);
    // "Mark as viewed" marks are bounded the same way, by TASK liveness only
    // (GH #248): the map is one namespace shared by the Git panel, the Compare
    // panel and DiffPane's compare walk, so nothing that sees a partial slice
    // of it may prune paths. Archived tasks keep their marks until the task is
    // gone for good, matching the race prune above.
    useFileViewed.getState().prune(new Set(tasks.map(t => t.id)));
    // File-tree pins are keyed by PROJECT (tasks are worktrees of one project,
    // and the pin is a task-relative path), so they die with the project: once
    // its last task is archived/deleted the project never comes back.
    usePinnedFolders.getState().prune(new Set(projects.map(p => p.id)));
    // Code-navigation grants are refcounted against the tasks that armed them
    // and are deliberately not sticky (GH #174): when a checkout's last task
    // is archived or deleted, the grant lapses and the server is reaped with
    // it, so an enablement can never outlive the work that motivated it. This
    // is the reconcile for a task that went away behind our back — archived in
    // another window, or deleted on disk.
    useCodeIntel.getState().pruneTo([...liveTaskIds]);
    // The jump trail goes the same way: a Back that lands in an archived
    // task's file would fail silently, since the tab cannot be reopened.
    useNavHistory.getState().pruneTo([...liveTaskIds]);
    // And the ⌃⇥ ring, for the same reason: a place in an archived task is a
    // step that goes nowhere. The gesture filters again at read time (only
    // MOUNTED tasks are reachable), so this is hygiene rather than the
    // correctness check.
    useRecentPlaces.getState().pruneTo([...liveTaskIds]);
    usePlaceHistory.getState().pruneTo([...liveTaskIds]);
    // A project with a standing "always" instruction gets its servers started
    // by the TASK existing, not by an editor being opened on the right kind of
    // file, and stopped when the last covered task goes. Dynamic because the
    // client is behind mainChunkGuard, and fire-and-forget because loadAll is
    // on the hot path: nothing here may make the task list wait on a process.
    void import("@/lib/lsp/autoStart")
      .then(m => m.syncAutoStart())
      .catch(() => {});
    })());
  },

  // The hook set is versioned (`SCHEMA_VERSION` in agent_hooks.rs) and the
  // backend already knows how to replace a stale install in place. Nothing
  // called it, so the mechanism existed and never ran: an install from an
  // older termic kept reporting `installed: true` while missing whatever the
  // newer set added, forever, and the user had no way to know. The type
  // comment on `AgentHookStatus.stale` has claimed this was automatic since it
  // was written.
  //
  // The consent recorded is "hooks on for this agent", not "these exact
  // scripts", so re-running install for an agent already opted in introduces
  // nothing the user declined - `agent_hooks_sync` skips anything not already
  // installed, and refuses the same cases install refuses.
  //
  // Ordered BEFORE the status read so `agentHooksInstalled` reflects the
  // upgraded install rather than the one we just replaced. Best-effort: a
  // refused sync (unreadable config, disableAllHooks) still leaves a correct
  // status, just a stale one.
  syncAgentHooks: async () => {
    try {
      const updated = await ipc.agentHooksSync();
      if (updated.length) logWorkState("hooks-synced", `upgraded: ${updated.join(" ")}`);
    } catch {
      // Leave the install as found; the refresh below still reports the truth.
    }
    await get().refreshAgentHooks();
  },

  refreshAgentHooks: async () => {
    try {
      const ids = get().agents.filter(a => a.kind !== "terminal").map(a => a.id);
      const statuses = await Promise.all(
        ids.map(id => ipc.agentHooksStatus(id).then(s => [id, s.host.installed, s.supported] as const)
          .catch(() => [id, false, true] as const)),
      );
      const rows = statuses.map(([id, on]) => [id, on] as const);
      set({
        agentHooksInstalled: Object.fromEntries(rows),
        agentHooksSupported: Object.fromEntries(statuses.map(([id, , ok]) => [id, ok])),
      });
      // Logged because the SPAWN line lies about this until it resolves. This
      // is async and a tab can spawn first, so the trace showed
      // `hooksInstalled=false` for an agent whose hooks were installed and
      // working. Behaviour self-corrects (the value is read live per tick);
      // the diagnostic did not, and a diagnostic that lies is worse than none.
      logWorkState("hooks-resolved",
        rows.map(([id, on]) => `${id}=${on}`).join(" ") || "none");
    } catch {
      // Leave the previous answer alone. Defaulting to "installed" here would
      // silently disable the title fallback for an agent that has no hooks.
    }
  },

  refreshClis: async () => {
    try {
      const list = await ipc.detectClis();
      const map: Record<string, import("@/lib/types").CliInfo> = {};
      for (const c of list) map[c.name] = c;
      set({ detectedClis: map });
    } catch {
      // Keep prior results; an empty map just means "show all".
    }
  },

  mountTasks: (ids) => set(s => {
    let changed = false;
    const next = new Set(s.mountedTasks);
    for (const id of ids) if (!next.has(id)) { next.add(id); changed = true; }
    return changed ? { mountedTasks: next } : s;
  }),

  stopTask: (taskId) => {
    // Fall back to the dashboard first (the same path archiveAndRefresh
    // takes) so activeTaskId never points at a view that is about to
    // leave the tree.
    if (get().activeTaskId === taskId) get().setActiveTask(null);
    set(s => {
      if (!s.mountedTasks.has(taskId)) return s;
      const mounted = new Set(s.mountedTasks);
      mounted.delete(taskId);
      // The unmount kills the PTYs; clear the fields that imply a live
      // one. Broadcast targets tabs by `ptyId`, and a stale "working"
      // workState would spin the sidebar indicator forever; a question it
      // was asking went with it, so its "Needs you" goes too. CLI-queued
      // prompts fail fast: nothing will drain a stopped task's queue,
      // and a pending `send --wait` must get its exit 9 now, not hang.
      const cleared = failCliQueuedPromptsInTabs(
        (s.tabs[taskId] ?? []).map(t =>
          t.type === "terminal"
            ? { ...t, ptyId: undefined, lastInputAt: null, lastOutputAt: null, firstOutputAt: null, agentReadyAt: null, workState: undefined, unread: null }
            : t,
        ),
        "the task was stopped before the queued prompt delivered",
      );
      return {
        mountedTasks: mounted,
        tabs: { ...s.tabs, [taskId]: cleared ?? [] },
      };
    });
  },

  setActiveTask: (id) => {
    const prev = get().activeTaskId;
    if (prev && prev !== id) {
      // Reset activity timestamps on the tab we're leaving so the idle
      // heuristic requires a fresh input→output cycle before firing.
      const prevTabs = get().tabs[prev] || [];
      const activeId = get().activeTab[prev];
      const t = prevTabs.find(x => x.id === activeId);
      if (t && t.type === "terminal") get().patchTab(prev, t.id, { lastInputAt: null, lastOutputAt: null });
    }
    // Track this task as "mounted for the session" so MainArea keeps
    // its TaskView rendered (just hidden) when the user switches away.
    // This is what keeps PTYs alive across task switches.
    const nextMounted = id && !get().mountedTasks.has(id)
      ? new Set([...get().mountedTasks, id])
      : get().mountedTasks;
    // Auto-expand the parent project in the sidebar so the activated
    // task is actually visible. Covers brand-new worktrees (the
    // create dialog calls setActive on success — if the project was
    // collapsed, the new row would be hidden) AND ⌘1..9 / ⇧⌘[/] nav
    // to a task under a collapsed project.
    let nextCollapsed = get().collapsedProjects;
    let nextCollapsedGroups = get().collapsedGroups;
    if (id) {
      const task = get().tasks.find(w => w.id === id);
      // Force the parent project expanded (explicit false) — covers the
      // case where it was either explicitly collapsed by the user OR
      // default-collapsed-because-empty after a worktree just got added.
      if (task && nextCollapsed[task.project_id] !== false) {
        nextCollapsed = { ...nextCollapsed, [task.project_id]: false };
        try { localStorage.setItem(LS_COLLAPSED_PROJ, JSON.stringify(nextCollapsed)); } catch {}
      }
      // Same for the project's GROUP: a task activated under a
      // collapsed group must become visible, so expand the folder too.
      // groupOf — the sidebar keys collapse state by the normalized name.
      const proj = task ? get().projects.find(p => p.id === task.project_id) : undefined;
      const grp = proj ? groupOf(proj) : "";
      const cur = Object.hasOwn(nextCollapsedGroups, grp) ? nextCollapsedGroups[grp] : undefined;
      if (grp && cur !== false) {
        nextCollapsedGroups = { ...nextCollapsedGroups, [grp]: false };
        try { localStorage.setItem(LS_COLLAPSED_GRP, JSON.stringify(nextCollapsedGroups)); } catch {}
      }
    }
    // Recents ride along in the set() that was happening anyway: a separate
    // write here would copy the whole state a second time and re-run every
    // mounted task's selectors for a localStorage list nobody renders while a
    // task is open (see docs/performance.md bear trap 8).
    let nextRecent = get().recentTasks;
    if (id && nextRecent[0] !== id) {
      nextRecent = [id, ...nextRecent.filter(x => x !== id)].slice(0, RECENT_TASKS_CAP);
      try { localStorage.setItem(LS_RECENT_TASKS, JSON.stringify(nextRecent)); } catch {}
    }
    // And its TASK group: navigating to a task, by any route that activates
    // it (click, ⌘1..9, the next-waiting jump, a notification), opens the
    // group it sits in. Routes that only preview a place (previewPlace) are
    // covered at render time instead: a collapsed group always shows the
    // active task's row.
    let nextCollapsedTaskGroups = get().collapsedTaskGroups;
    const gid = id ? get().tasks.find(w => w.id === id)?.group?.id : undefined;
    if (gid && nextCollapsedTaskGroups[gid]) {
      nextCollapsedTaskGroups = { ...nextCollapsedTaskGroups, [gid]: false };
      try { localStorage.setItem(LS_COLLAPSED_TASK_GRP, JSON.stringify(nextCollapsedTaskGroups)); } catch {}
    }
    set({
      activeTaskId: id,
      view: { page: id ? "dashboard" : get().view.page },
      mountedTasks: nextMounted,
      collapsedProjects: nextCollapsed,
      collapsedGroups: nextCollapsedGroups,
      collapsedTaskGroups: nextCollapsedTaskGroups,
      recentTasks: nextRecent,
    });
    if (id) {
      // Mark the WHOLE task as read on activation. Previously we
      // only cleared the active tab's unread, but `isUnread(taskId)` in the
      // sidebar checks ANY tab — so the task icon stayed in its
      // unread color until the user manually visited each other tab.
      // Clicking the task = "I've seen this" → clear all, except an agent
      // blocked on the user: seeing a question is not answering it
      // (`unreadClearsOnSight`).
      const tabs = get().tabs[id] || [];
      const activeId = get().activeTab[id];
      const now = Date.now();
      // Patch the active tab inline (clear workState + stamp
      // workClearedAt for the grace window) and clear unread on all
      // others via clearAttention. Doing the active-tab work via a
      // single set() avoids two cascading patches (the setWorkState
      // path doesn't stamp workClearedAt — only manual clears do).
      set(s => {
        const list = s.tabs[id] || [];
        const next = list.map(t => {
          if (t.type !== "terminal") return t;
          let nt = t;
          if (unreadClearsOnSight(t.unread)) {
            nt = { ...nt, unread: null };
          }
          // A manual mark clears only when its tab COMES on screen: the task
          // was not active before. Re-activating the task already on
          // screen (every sidebar tab-row click does, before it picks the
          // tab) is not a visit, or marking the open tab and clicking away
          // would clear it on the way out.
          if (t.id === activeId && t.markedUnread && prev !== id) nt = { ...nt, markedUnread: false };
          const clearable = t.workState === "done"
            || (t.workState === "working" && visitMayClearWorking(s.agentHooksInstalled, t.cli));
          if (t.id === activeId && clearable) {
            nt = {
              ...nt,
              workState: "idle",
              workProgress: null,
              workProgressKind: null,
              workClearedAt: now,
            };
          }
          return nt;
        });
        return { tabs: { ...s.tabs, [id]: next } };
      });
      if (prev !== id && tabs.some(t => t.id === activeId && t.type === "terminal" && t.markedUnread)) get().syncDurableTabs(id);
    }
  },

  clearTaskWorkState: (taskId) => set(s => {
    const list = s.tabs[taskId];
    if (!list?.length) return s;
    const now = Date.now();
    let changed = false;
    const next = list.map(t => {
      if (t.type !== "terminal") return t;
      // Same guard as setActiveTask's focus clear. Unlike focus, there is no
      // single "active tab" here: the command means the WHOLE task is seen.
      const clearable = t.workState === "done"
        || (t.workState === "working" && visitMayClearWorking(s.agentHooksInstalled, t.cli));
      if (!t.unread && !clearable) return t;
      changed = true;
      return {
        ...t,
        unread: null,
        ...(clearable ? {
          workState: "idle" as const,
          workProgress: null,
          workProgressKind: null,
          workClearedAt: now,
        } : {}),
      };
    });
    // Bear trap 8: an unchanged tabs object must not go through the setter.
    // Every settled-column drop that lands on an already-clear task lands
    // here, and the write would re-run every mounted task's selectors.
    if (!changed) return s;
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  setView: (page, opts) => set({ view: { page, projectId: opts?.projectId }, activeTaskId: null }),
  setHistoryProject: (projectId) => set(s => ({ view: { ...s.view, projectId } })),
  // Opening Settings does NOT clear `activeTaskId` or change `view.page`
  // away from whatever the user was on — Settings renders as a fixed
  // z-40 overlay (App.tsx). Preserving the underlying state means closing
  // Settings drops the user back into the exact task + tab they were
  // in, terminals still running, no context lost.
  openSettings: (tab = "general", repoId, highlight) =>
    set(s => ({ view: { ...s.view, settingsTab: tab, settingsRepoId: repoId, settingsOpen: true, settingsHighlight: highlight } as View })),
  closeSettings: () =>
    set(s => ({ view: { ...s.view, settingsOpen: false } as View })),
  clearSettingsHighlight: () =>
    set(s => ({ view: { ...s.view, settingsHighlight: undefined } as View })),

  toggleCompactSidebar: () => set(s => {
    const next = !s.compactSidebar;
    try { localStorage.setItem(LS_COMPACT, next ? "1" : "0"); } catch {}
    // Resize the sidebar column INSTANTLY — suppress the 220ms grid
    // transition (same `--cols-transition: none` trick the resize handle
    // uses) just for this toggle, then restore it on the next frame so the
    // right-panel show/hide keeps animating.
    try {
      const root = document.documentElement;
      root.style.setProperty("--cols-transition", "none");
      requestAnimationFrame(() =>
        requestAnimationFrame(() => root.style.removeProperty("--cols-transition")),
      );
    } catch {}
    return { compactSidebar: next };
  }),
  toggleRightPanel: () => set(s => {
    const next = !s.rightPanelHidden;
    try { localStorage.setItem(LS_RPANEL, next ? "1" : "0"); } catch {}
    return { rightPanelHidden: next };
  }),
  revealFile: null,
  revealInTree: (taskId, path, isDir) => set(s => {
    if (s.rightPanelHidden) { try { localStorage.setItem(LS_RPANEL, "0"); } catch {} }
    return {
      rightPanelHidden: false,
      revealFile: { taskId, path, isDir, nonce: (s.revealFile?.nonce ?? 0) + 1 },
    };
  }),
  clearReveal: () => set({ revealFile: null }),

  // All three setters round to integer px — anywhere a fractional value
  // would land in a CSS dimension makes nested text render at sub-pixel
  // positions in WKWebView and look blurry.
  setSidebarWidth: (px) => {
    const v = Math.round(px);
    try { localStorage.setItem(LS_SBW, String(v)); } catch {}
    set({ sidebarWidth: v });
  },
  setRightPanelWidth: (px) => {
    const v = Math.round(px);
    try { localStorage.setItem(LS_RPW, String(v)); } catch {}
    set({ rightPanelWidth: v });
  },
  setRightFooterHeight: (px) => {
    const v = Math.round(px);
    try { localStorage.setItem(LS_RFH, String(v)); } catch {}
    set({ rightFooterHeight: v });
  },

  toggleTerminalSplit: (taskId) => set(s => {
    const next = { ...s.terminalSplit, [taskId]: !s.terminalSplit[taskId] };
    try { localStorage.setItem(LS_SPLIT, JSON.stringify(next)); } catch {}
    return { terminalSplit: next };
  }),
  setTerminalSplitHeight: (taskId, px) => set(s => {
    const next = { ...s.terminalSplitHeight, [taskId]: px };
    try { localStorage.setItem(LS_SPLITH, JSON.stringify(next)); } catch {}
    return { terminalSplitHeight: next };
  }),
  // Focus follows the collapse in BOTH directions, so the chevron in the strip
  // and ⌘J behave the same. Collapsing hides the shell with display:none,
  // which drops DOM focus to <body> and swallows every keystroke; expanding is
  // an explicit request for the panel, so the shell takes focus.
  toggleTerminalSplitCollapsed: (taskId) => {
    const s = get();
    const collapsed = !s.terminalSplitCollapsed[taskId];
    set(st => {
      const next = { ...st.terminalSplitCollapsed, [taskId]: collapsed };
      try { localStorage.setItem(LS_SPLITC, JSON.stringify(next)); } catch {}
      return { terminalSplitCollapsed: next };
    });
    if (!collapsed) { focusTerminalTab(s.activeBottomTab[taskId]); return; }
    // Return focus to the active split pane or main pane, never <body>.
    const tree = s.splitTree[taskId];
    const activePaneId = tree ? s.activePaneId[taskId] : null;
    const activePaneLeaf = (activePaneId && tree) ? findLeaf(tree, activePaneId) : null;
    if (activePaneLeaf?.activeTabId) focusPaneTab(activePaneLeaf.activeTabId);
    else focusMainTab(s.activeTab[taskId]);
  },
  // ⌘J / command palette: VS Code-style 3-state cycle on the bottom-split
  // terminal. "Visible" = split open AND not collapsed.
  //   hidden/collapsed        → show, expand, seed a shell if empty, focus it.
  //   visible but NOT focused → just move focus into it (don't hide — a first
  //                             ⌘J from the agent should land you in the panel).
  //   visible AND focused     → collapse (not full close, so shells + PTYs stay
  //                             mounted) and return focus to whichever pane was
  //                             active (right split or main), never <body>.
  toggleBottomTerminal: (taskId) => {
    const s = get();
    const splitOpen = !!s.terminalSplit[taskId];
    const isCollapsed = !!s.terminalSplitCollapsed[taskId];
    if (splitOpen && !isCollapsed) {
      // Focus lives in the DOM (xterm textarea), not the store — the bottom
      // split tags its container with `data-bottom-split`.
      const bottomFocused = !!document.activeElement?.closest("[data-bottom-split]");
      if (!bottomFocused) {
        focusTerminalTab(s.activeBottomTab[taskId]);
        return;
      }
      // toggleTerminalSplitCollapsed hands focus back to the active pane.
      get().toggleTerminalSplitCollapsed(taskId);
      return;
    }
    if (!splitOpen) get().toggleTerminalSplit(taskId);
    // Expanding already focuses the active shell, so only focus here when
    // there was nothing to expand.
    if (isCollapsed) get().toggleTerminalSplitCollapsed(taskId);
    // addBottomTab focuses the new shell itself; TaskView's seed effect
    // sees the non-empty list and won't double-add.
    if ((get().bottomTabs[taskId]?.length ?? 0) === 0) get().addBottomTab(taskId);
    else if (!isCollapsed) focusTerminalTab(get().activeBottomTab[taskId]);
  },
  enableFooterTerm:  (taskId) => set(s => ({ footerTerm: { ...s.footerTerm, [taskId]: true } })),
  disableFooterTerm: (taskId) => set(s => {
    const { [taskId]: _, ...rest } = s.footerTerm; void _;
    return { footerTerm: rest };
  }),
  // Explicit set so the sidebar can default empty projects to collapsed
  // without losing the user's manual override. Three states are encoded:
  //   undefined → "no preference" — sidebar's render decides based on
  //               whether the project has any tasks (empty=collapsed).
  //   true      → user explicitly collapsed it (sticks even when populated).
  //   false     → user explicitly expanded it (sticks even when empty).
  setProjectCollapsed: (projectId, collapsed) => set(s => {
    const next = { ...s.collapsedProjects, [projectId]: collapsed };
    try { localStorage.setItem(LS_COLLAPSED_PROJ, JSON.stringify(next)); } catch {}
    return { collapsedProjects: next };
  }),
  setTaskCollapsed: (taskId, collapsed) => set(s => {
    const next = { ...s.collapsedTasks, [taskId]: collapsed };
    try { localStorage.setItem(LS_COLLAPSED_TASK, JSON.stringify(next)); } catch {}
    return { collapsedTasks: next };
  }),
  setTasksCollapsed: (taskIds, collapsed) => set(s => {
    if (taskIds.every(id => s.collapsedTasks[id] === collapsed)) return s; // bear trap 8
    const next = { ...s.collapsedTasks };
    for (const id of taskIds) next[id] = collapsed;
    try { localStorage.setItem(LS_COLLAPSED_TASK, JSON.stringify(next)); } catch {}
    return { collapsedTasks: next };
  }),
  setTaskGroupCollapsed: (groupId, collapsed) => set(s => {
    if (!!s.collapsedTaskGroups[groupId] === collapsed) return s; // bear trap 8
    const next = { ...s.collapsedTaskGroups, [groupId]: collapsed };
    try { localStorage.setItem(LS_COLLAPSED_TASK_GRP, JSON.stringify(next)); } catch {}
    return { collapsedTaskGroups: next };
  }),
  setGroupCollapsed: (group, collapsed) => set(s => {
    const next = { ...s.collapsedGroups, [group]: collapsed };
    try { localStorage.setItem(LS_COLLAPSED_GRP, JSON.stringify(next)); } catch {}
    return { collapsedGroups: next };
  }),
  setGroupColor: (group, color) => set(s => {
    const next = { ...s.groupColors };
    if (color) next[group] = color;
    else delete next[group];
    try { localStorage.setItem(LS_GROUP_COLORS, JSON.stringify(next)); } catch {}
    return { groupColors: next };
  }),
  reloadGroupColors: () => {
    let next: Record<string, string> = {};
    try { next = JSON.parse(localStorage.getItem(LS_GROUP_COLORS) || "{}"); } catch {}
    if (JSON.stringify(next) === JSON.stringify(get().groupColors)) return false;
    set({ groupColors: next });
    return true;
  },
  renameGroupState: (from, to) => set(s => {
    // Object.hasOwn (not `in`): the records round-trip through JSON.parse,
    // so a group named "toString"/"constructor" would otherwise hit the
    // prototype chain. Rename onto an existing group MERGES them — the
    // destination's own state wins; only carry the source's entry to a
    // fresh name.
    const migrate = <T,>(map: Record<string, T>): Record<string, T> | null => {
      if (!Object.hasOwn(map, from)) return null;
      const { [from]: prev, ...rest } = map;
      return Object.hasOwn(rest, to) ? rest : { ...rest, [to]: prev };
    };
    const out: Partial<Pick<AppState, "collapsedGroups" | "groupColors">> = {};
    const collapsed = migrate(s.collapsedGroups);
    if (collapsed) {
      out.collapsedGroups = collapsed;
      try { localStorage.setItem(LS_COLLAPSED_GRP, JSON.stringify(collapsed)); } catch {}
    }
    const colors = migrate(s.groupColors);
    if (colors) {
      out.groupColors = colors;
      try { localStorage.setItem(LS_GROUP_COLORS, JSON.stringify(colors)); } catch {}
    }
    return out;
  }),
  setAllTasksCollapsed: (collapsed) => set(s => {
    // Build a fresh map covering every task so the default-by-mode
    // fallback in TaskRow can't sneak back in for any of them. We
    // intentionally write entries for archived tasks too: cheap,
    // and unifies behavior if one is later restored.
    const next: Record<string, boolean> = {};
    for (const w of s.tasks) next[w.id] = collapsed;
    try { localStorage.setItem(LS_COLLAPSED_TASK, JSON.stringify(next)); } catch {}
    return { collapsedTasks: next };
  }),
  setAllGroupsCollapsed: (collapsed) => set(s => {
    // Fresh map over the LIVE groups (derived from loaded projects) —
    // one write, and stale names fall out as a bonus.
    const next: Record<string, boolean> = {};
    for (const p of s.projects) {
      const g = groupOf(p);
      if (g) next[g] = collapsed;
    }
    try { localStorage.setItem(LS_COLLAPSED_GRP, JSON.stringify(next)); } catch {}
    return { collapsedGroups: next };
  }),

  addBottomTab: (taskId, opts) => {
    const id = crypto.randomUUID();
    const focus = opts?.focus ?? true;
    set(s => {
      const list = s.bottomTabs[taskId] || [];
      const title = `shell ${list.length + 1}`;
      // `autoFocus` is read by AuxTerminal: it self-focuses once its PTY is
      // live (the external poll below fires too early on first open — the
      // xterm textarea isn't focusable yet during the heavy mount/fit).
      return {
        bottomTabs:      { ...s.bottomTabs, [taskId]: [...list, { id, title, autoFocus: focus }] },
        activeBottomTab: { ...s.activeBottomTab, [taskId]: id },
      };
    });
    // Move focus into the freshly-spawned shell so the user can type
    // straight away. Covers the bottom-strip "+", ⌘T and ⇧⌘D. The
    // AuxTerminal self-focus (via autoFocus) is the reliable path; this
    // best-effort poll just narrows the window before the PTY is up.
    if (focus) focusTerminalTab(id);
    return id;
  },
  closeBottomTab: (taskId, tabId) => {
    // Focus follows the close so the user keeps typing in the right
    // place. `focusId` is resolved inside the updater and applied
    // after, once React has the new active tab mounted+visible.
    let focusId = "";
    set(s => {
      const list = s.bottomTabs[taskId] || [];
      const idx = list.findIndex(t => t.id === tabId);
      if (idx < 0) return s;
      const next = list.filter(t => t.id !== tabId);
      const wasActive = s.activeBottomTab[taskId] === tabId;
      let active = s.activeBottomTab[taskId];
      if (wasActive) active = next[Math.max(0, idx - 1)]?.id || next[0]?.id || "";
      // Last shell closed → collapse the split entirely so the user
      // isn't left staring at an empty terminal pane.
      if (next.length === 0) {
        // No bottom shell survives → focus falls back to the main-area
        // active tab rather than to <body>.
        if (wasActive) focusId = s.activeTab[taskId] || "";
        // Persist the closed split too — otherwise localStorage keeps the
        // `true` that toggleTerminalSplit wrote on open, and the split (and
        // thus an auto-spawned shell) reappears on the next launch.
        const nextSplit = { ...s.terminalSplit, [taskId]: false };
        try { localStorage.setItem(LS_SPLIT, JSON.stringify(nextSplit)); } catch {}
        return {
          bottomTabs:      { ...s.bottomTabs, [taskId]: next },
          activeBottomTab: { ...s.activeBottomTab, [taskId]: "" },
          terminalSplit:   nextSplit,
        };
      }
      // Closed the focused shell → keep focus in the bottom split by
      // moving it to the shell that takes over (the previous one).
      if (wasActive) focusId = active;
      return {
        bottomTabs:      { ...s.bottomTabs, [taskId]: next },
        activeBottomTab: { ...s.activeBottomTab, [taskId]: active },
      };
    });
    if (focusId) focusTerminalTab(focusId);
  },
  // AuxTerminal deliberately doesn't grab focus when it becomes active (so
  // opening the split / switching tasks doesn't steal focus from the agent),
  // so the switch itself must move focus. Covers ⇧⌘[ / ⇧⌘] and clicking a
  // pill in the strip.
  setActiveBottomTab: (taskId, tabId) => {
    set(s => ({ activeBottomTab: { ...s.activeBottomTab, [taskId]: tabId } }));
    focusTerminalTab(tabId);
  },
  pinBottomTab: (taskId, tabId) => {
    set(s => ({
      bottomTabs: {
        ...s.bottomTabs,
        [taskId]: (s.bottomTabs[taskId] ?? []).map(t => t.id === tabId ? { ...t, pinned: true } : t),
      },
    }));
    reseatBottomAtPinBoundary(set, get, taskId, tabId);
  },
  unpinBottomTab: (taskId, tabId) => {
    set(s => ({
      bottomTabs: {
        ...s.bottomTabs,
        [taskId]: (s.bottomTabs[taskId] ?? []).map(t => t.id === tabId ? { ...t, pinned: false } : t),
      },
    }));
    reseatBottomAtPinBoundary(set, get, taskId, tabId);
  },
  setBottomTabLiveTitle: (taskId, tabId, liveTitle) => set(s => {
    const list = s.bottomTabs[taskId];
    if (!list) return s;
    const trimmed = liveTitle.trim();
    let changed = false;
    const next = list.map(t => {
      if (t.id !== tabId || t.liveTitle === trimmed) return t;
      changed = true;
      return { ...t, liveTitle: trimmed };
    });
    return changed ? { bottomTabs: { ...s.bottomTabs, [taskId]: next } } : s;
  }),
  setShellSecretsRole: (taskId, tabId, role) => set(s => {
    const role_ = role || undefined;
    const tabs = s.tabs[taskId];
    const main = tabs?.find(t => t.id === tabId);
    if (main) {
      if (main.type !== "terminal" || main.cli !== "shell" || main.secretsRole === role_) return s;
      return { tabs: { ...s.tabs, [taskId]: tabs!.map(t => t.id === tabId ? { ...t, secretsRole: role_ } as Tab : t) } };
    }
    const bottom = s.bottomTabs[taskId];
    const b = bottom?.find(t => t.id === tabId);
    if (!b || b.secretsRole === role_) return s;
    return { bottomTabs: { ...s.bottomTabs, [taskId]: bottom!.map(t => t.id === tabId ? { ...t, secretsRole: role_ } : t) } };
  }),

  splitPane: (taskId, dir, paneIdArg) => {
    const s = get();
    // Determine target pane via DOM focus rather than the store's activePaneId,
    // which can be stale when the user clicked back to main without moving the
    // tracked active-pane pointer. If DOM focus is inside an extra split leaf,
    // target it; otherwise fall through to main (the !targetLeaf branch below).
    let activePaneId = paneIdArg;
    if (activePaneId === undefined) {
      const el = (document.activeElement as HTMLElement | null)
        ?.closest?.("[data-split-leaf]") as HTMLElement | null;
      if (el && !el.hasAttribute("data-main-content")) {
        activePaneId = el.getAttribute("data-pane-id") ?? undefined;
      }
    }
    const newLeafId = crypto.randomUUID();
    const newLeaf: PaneLeaf = { type: 'pane', id: newLeafId, tabIds: [], activeTabId: null };

    let newTree: SplitTree;
    const currentTree = s.splitTree[taskId];

    if (!currentTree) {
      // First split: main leaf is always root.a; new pane is root.b.
      const mainLeafId = crypto.randomUUID();
      const mainLeaf: PaneLeaf = { type: 'pane', id: mainLeafId, isMain: true, tabIds: [], activeTabId: null };
      newTree = { type: 'split', id: crypto.randomUUID(), dir, ratio: 0.5, a: mainLeaf, b: newLeaf };
    } else {
      // Split the focused pane's own cell — MAIN INCLUDED. Main is just a
      // leaf in the tree (the renderer positions it by its tree rect), so
      // "split main below" nests main in a quadrant instead of restructuring
      // the root and shoving the new pane under every other column.
      const targetLeaf = findLeaf(currentTree, activePaneId ?? "")
        ?? getAllLeaves(currentTree).find(l => l.isMain)!;
      newTree = replaceNode(currentTree, targetLeaf.id, {
        type: 'split', id: crypto.randomUUID(), dir, ratio: 0.5, a: targetLeaf, b: newLeaf,
      });
      // Equalize all same-axis columns/rows so splits remain visually even.
      // Perpendicular subtrees count as 1 slot so mixed layouts aren't distorted.
      newTree = equalizeSplitsOnAxis(newTree, dir);
    }

    set(s2 => {
      const cur = s2.activePaneId[taskId];
      const prevStack = s2.paneHistory[taskId] ?? [];
      return {
        splitTree: { ...s2.splitTree, [taskId]: newTree },
        activePaneId: { ...s2.activePaneId, [taskId]: newLeafId },
        paneHistory: cur
          ? { ...s2.paneHistory, [taskId]: [cur, ...prevStack.filter(id => id !== cur)].slice(0, 10) }
          : s2.paneHistory,
      };
    });

    const tryFocus = (tries = 30) => {
      const el = document.querySelector(`[data-split-launcher][data-pane-id="${newLeafId}"]`) as HTMLElement | null;
      if (el) { el.focus({ preventScroll: true }); return; }
      if (tries > 0) setTimeout(() => tryFocus(tries - 1), 20);
    };
    tryFocus();
    get().saveSplitLayout(taskId);
    return newLeafId;
  },

  closePane: (taskId, paneId) => {
    let focusOnMain = false;
    let focusTabId = "";
    set(s => {
      const tree = s.splitTree[taskId];
      if (!tree) return s;
      const leaf = findLeaf(tree, paneId);
      const tabIds = leaf?.tabIds ?? [];

      // Kill all PTYs in the pane.
      for (const tabId of tabIds) {
        const tab = (s.tabs[taskId] ?? []).find(t => t.id === tabId);
        if (tab?.type === 'terminal' && tab.ptyId) ipc.ptyKill(tab.ptyId).catch(() => {});
      }

      // removeLeaf collapses the parent split: the sibling takes the freed space.
      // Equalize BOTH axes so mixed v/h layouts stay even regardless of which
      // pane was closed (rootDir alone misses the perpendicular axis).
      const removedTree = removeLeaf(tree, paneId);
      const newTree = removedTree && removedTree.type === 'split'
        ? equalizeSplitsOnAxis(equalizeSplitsOnAxis(removedTree, 'v'), 'h')
        : removedTree;

      // Build a new tabs list without the closed pane's tabs.
      const tabIdSet = new Set(tabIds);
      const nextTabs = tabIdSet.size > 0
        ? (s.tabs[taskId] ?? []).filter(t => !tabIdSet.has(t.id))
        : s.tabs[taskId] ?? [];

      const patch: Partial<AppState> = { tabs: { ...s.tabs, [taskId]: nextTabs } };

      if (!newTree || newTree.type === 'pane') {
        // Collapsed to 0 or 1 leaves → no more splits.
        const { [taskId]: _t, ...treeRest } = s.splitTree; void _t;
        const { [taskId]: _p, ...paneRest } = s.activePaneId; void _p;
        const { [taskId]: _ph2, ...histRest } = s.paneHistory; void _ph2;
        patch.splitTree = treeRest;
        patch.activePaneId = paneRest;
        patch.paneHistory = histRest;
        focusOnMain = true;
      } else {
        const remaining = getAllLeaves(newTree);
        const remainingIds = new Set(remaining.map(l => l.id));
        // Walk history stack to find the most recently focused surviving pane.
        const history = s.paneHistory[taskId] ?? [];
        const newActive =
          history.find(id => id !== paneId && remainingIds.has(id)) ||
          remaining.find(l => l.id !== paneId)?.id ||
          remaining[0].id;
        // Remove the closed pane from history; rest of the stack is preserved.
        const newHistory = history.filter(id => id !== paneId).slice(0, 10);
        patch.splitTree = { ...s.splitTree, [taskId]: newTree };
        patch.activePaneId = { ...s.activePaneId, [taskId]: newActive };
        patch.paneHistory = { ...s.paneHistory, [taskId]: newHistory };
        const newActiveLeaf = remaining.find(l => l.id === newActive);
        if (newActiveLeaf?.activeTabId) focusTabId = newActiveLeaf.activeTabId;
        else focusOnMain = true;
      }
      return patch as any;
    });

    // focusPaneTab: the surviving pane's visible tab may be an editor, which
    // the terminal-only selector never matches.
    if (focusTabId) focusPaneTab(focusTabId);
    else if (focusOnMain) focusMainTab(get().activeTab[taskId]);
    get().syncDurableTabs(taskId);
    get().saveSplitLayout(taskId);
  },

  setActivePaneId: (taskId, paneId) => set(s => {
    if (s.activePaneId[taskId] === paneId) return s;
    const cur = s.activePaneId[taskId];
    if (!cur) return { activePaneId: { ...s.activePaneId, [taskId]: paneId } };
    const prevStack = s.paneHistory[taskId] ?? [];
    return {
      activePaneId: { ...s.activePaneId, [taskId]: paneId },
      paneHistory: { ...s.paneHistory, [taskId]: [cur, ...prevStack.filter(id => id !== cur)].slice(0, 10) },
    };
  }),

  setSplitRatio: (taskId, splitId, ratio) => set(s => {
    const tree = s.splitTree[taskId];
    if (!tree) return s;
    return { splitTree: { ...s.splitTree, [taskId]: updateSplitRatio(tree, splitId, ratio) } };
  }),

  addPaneTab: (taskId, paneId, cli, opts) => {
    const s = get();
    const tabId = crypto.randomUUID();
    const tab: TerminalTab = {
      id: tabId, type: 'terminal',
      title: opts?.title ?? (cli === 'shell' ? 'Terminal' : agentDisplayName(cli, s.agents)),
      cli,
      paneId,
      ...(opts?.command ? { command: opts.command } : {}),
      ...(opts?.initialInput ? { initialInput: opts.initialInput } : {}),
      ...(cli === 'shell' && opts?.secretsRole ? { secretsRole: opts.secretsRole } : {}),
    };
    set(s2 => {
      const tree = s2.splitTree[taskId];
      const newTree = tree ? addLeafTab(tree, paneId, tabId) : tree;
      return {
        tabs: { ...s2.tabs, [taskId]: [...(s2.tabs[taskId] ?? []), tab] },
        ...(newTree ? { splitTree: { ...s2.splitTree, [taskId]: newTree } } : {}),
        activePaneId: { ...s2.activePaneId, [taskId]: paneId },
      };
    });
    focusTerminalTab(tabId);
    get().syncDurableTabs(taskId);
    get().saveSplitLayout(taskId);
    return tabId;
  },

  setPaneActiveTab: (taskId, paneId, tabId) => {
    set(s => {
      const tree = s.splitTree[taskId];
      if (!tree) return s;
      return { splitTree: { ...s.splitTree, [taskId]: setLeafActiveTabId(tree, paneId, tabId) } };
    });
  },

  closePaneTab: (taskId, paneId, tabId) => {
    let focusId = "";
    set(s => {
      const tree = s.splitTree[taskId];
      if (!tree) return s;
      const leaf = findLeaf(tree, paneId);
      if (!leaf || leaf.isMain) return s;

      // Kill PTY if terminal.
      const tab = (s.tabs[taskId] ?? []).find(t => t.id === tabId);
      if (tab?.type === 'terminal' && (tab as TerminalTab).ptyId) {
        ipc.ptyKill((tab as TerminalTab).ptyId!).catch(() => {});
      }

      // Update the leaf.
      const wasActive = (leaf.activeTabId ?? (leaf as any).tabId) === tabId;
      const newTree = removeLeafTab(tree, paneId, tabId);
      const updatedLeaf = findLeaf(newTree, paneId);
      // Focus follows the close ONLY when the pane's visible tab was closed —
      // X-ing a background pill must not yank keyboard focus across panes.
      if (wasActive && updatedLeaf?.activeTabId) focusId = updatedLeaf.activeTabId;

      return {
        tabs: { ...s.tabs, [taskId]: (s.tabs[taskId] ?? []).filter(t => t.id !== tabId) },
        splitTree: { ...s.splitTree, [taskId]: newTree },
        // Keep the store's active-pane pointer on the pane the user is acting
        // in, so pane-focused rendering (accent underline) and ⌘W agree with
        // where focus actually lands.
        ...(wasActive ? { activePaneId: { ...s.activePaneId, [taskId]: paneId } } : {}),
      };
    });
    // focusPaneTab, not focusTerminalTab: the surviving tab can be an editor
    // (CodeMirror .cm-content), which the terminal-only selector never matches —
    // focus would fall to <body> and the next ⌘W would be a no-op.
    if (focusId) focusPaneTab(focusId);
    get().syncDurableTabs(taskId);
    get().saveSplitLayout(taskId);
  },

  moveTabToPane: (taskId, tabId, toPaneId) => {
    set(s => {
      const tree = s.splitTree[taskId];
      if (!tree) return s;
      const toLeaf = findLeaf(tree, toPaneId);
      if (!toLeaf || toLeaf.isMain) return s;

      // Find source pane (if tab is already in a split pane).
      const fromLeaf = getAllLeaves(tree).find(l => !l.isMain && l.tabIds.includes(tabId));
      if (fromLeaf?.id === toPaneId) return s;

      const tab = (s.tabs[taskId] ?? []).find(t => t.id === tabId);
      if (!tab) return s;

      // Main must keep at least one tab — moving its only tab into a pane
      // would leave a blank main pane (no launcher renders there, and main
      // has no close button, so it would be stuck empty). Same invariant as
      // moveTabToSplit's edge-drop guard.
      if (!fromLeaf) {
        const mainCount = (s.tabs[taskId] ?? []).filter(t => !(t as TerminalTab).paneId).length;
        if (mainCount <= 1) return s;
      }

      let newTree = tree;
      if (fromLeaf) newTree = removeLeafTab(newTree, fromLeaf.id, tabId);
      newTree = addLeafTab(newTree, toPaneId, tabId);

      // Moving the LAST tab out leaves the source pane empty (launcher) —
      // the user was moving, not asking for a new pane. Collapse it. The
      // target pane still exists, so the tree stays a split.
      let removedPaneId: string | null = null;
      if (fromLeaf) {
        const emptied = findLeaf(newTree, fromLeaf.id);
        if (emptied && !emptied.isMain && (emptied.tabIds?.length ?? 0) === 0) {
          const pruned = removeLeaf(newTree, fromLeaf.id);
          if (pruned && pruned.type === 'split') {
            newTree = equalizeSplitsOnAxis(equalizeSplitsOnAxis(pruned, 'v'), 'h');
            removedPaneId = fromLeaf.id;
          }
        }
      }

      const updatedTabs = (s.tabs[taskId] ?? []).map(t =>
        t.id !== tabId ? t : intoPane(t, toPaneId),
      );

      // Moving the ACTIVE main tab out: hand the main pane to its neighbor
      // (same previous-tab rule as closeTab) — otherwise activeTab points at
      // a tab no longer in the main pool and the main pane renders blank.
      let nextActive = s.activeTab[taskId];
      if (!fromLeaf && nextActive === tabId) {
        const mainList = (s.tabs[taskId] ?? []).filter(t => !(t as TerminalTab).paneId);
        const idx = mainList.findIndex(t => t.id === tabId);
        const mainNext = mainList.filter(t => t.id !== tabId);
        nextActive = mainNext[Math.max(0, idx - 1)]?.id || mainNext[0]?.id || "";
      }

      return {
        tabs: { ...s.tabs, [taskId]: updatedTabs },
        splitTree: { ...s.splitTree, [taskId]: newTree },
        activeTab: { ...s.activeTab, [taskId]: nextActive },
        activePaneId: { ...s.activePaneId, [taskId]: toPaneId },
        ...(removedPaneId ? {
          paneHistory: { ...s.paneHistory, [taskId]: (s.paneHistory[taskId] ?? []).filter(id => id !== removedPaneId) },
        } : {}),
      };
    });
    // The main pane's next tab just came on screen.
    clearShownMark(get, set, taskId);
    // The moved tab becomes the target pane's visible tab — focus follows the
    // drop so the user can type immediately (terminal or editor).
    focusPaneTab(tabId);
    // The durable set changes shape on a move (pane tabs persist with their
    // pane_leaf_id) — without a sync, quit-right-after-drag restores the tab
    // in its old home while the saved split layout references the new one.
    get().syncDurableTabs(taskId);
    get().saveSplitLayout(taskId);
  },

  moveTabToMain: (taskId, tabId) => {
    let moved = false;
    set(s => {
      const tree = s.splitTree[taskId];
      if (!tree) return s;
      const fromLeaf = getAllLeaves(tree).find(l => !l.isMain && (l.tabIds ?? []).includes(tabId));
      if (!fromLeaf) return s;
      const tab = (s.tabs[taskId] ?? []).find(t => t.id === tabId);
      if (!tab) return s;
      moved = true;

      let newTree: SplitTree | null = removeLeafTab(tree, fromLeaf.id, tabId);
      // Collapse the source pane if this was its last tab — an empty
      // launcher pane the user didn't ask for. Can dissolve the whole split
      // (only main left) → drop the tree state entirely, like closePane.
      const emptied = findLeaf(newTree, fromLeaf.id);
      if (emptied && (emptied.tabIds?.length ?? 0) === 0) {
        const pruned = removeLeaf(newTree, fromLeaf.id);
        newTree = pruned && pruned.type === 'split'
          ? equalizeSplitsOnAxis(equalizeSplitsOnAxis(pruned, 'v'), 'h')
          : pruned;
      }
      const mainLeaf = newTree ? getAllLeaves(newTree).find(l => l.isMain) : null;
      // Clearing paneId puts the tab back in the main strip's filter.
      const updatedTabs = (s.tabs[taskId] ?? []).map(t =>
        t.id !== tabId ? t : { ...t, paneId: undefined },
      );

      if (!newTree || newTree.type === 'pane') {
        // Splits fully dissolved — clear all split state for the task.
        const { [taskId]: _t, ...treeRest } = s.splitTree; void _t;
        const { [taskId]: _p, ...paneRest } = s.activePaneId; void _p;
        const { [taskId]: _h, ...histRest } = s.paneHistory; void _h;
        return {
          tabs: { ...s.tabs, [taskId]: updatedTabs },
          splitTree: treeRest,
          activePaneId: paneRest,
          paneHistory: histRest,
          activeTab: { ...s.activeTab, [taskId]: tabId },
        };
      }
      return {
        tabs: { ...s.tabs, [taskId]: updatedTabs },
        splitTree: { ...s.splitTree, [taskId]: newTree },
        activeTab: { ...s.activeTab, [taskId]: tabId },
        paneHistory: { ...s.paneHistory, [taskId]: (s.paneHistory[taskId] ?? []).filter(id => id !== fromLeaf.id) },
        ...(mainLeaf ? { activePaneId: { ...s.activePaneId, [taskId]: mainLeaf.id } } : {}),
      };
    });
    if (moved) {
      clearShownMark(get, set, taskId);
      focusMainTab(tabId);
      get().syncDurableTabs(taskId);
      get().saveSplitLayout(taskId);
    }
  },

  moveTabToSplit: (taskId, tabId, targetPaneId, zone) => {
    const newLeafId = crypto.randomUUID();
    let moved = false;
    set(s => {
      const tab = (s.tabs[taskId] ?? []).find(t => t.id === tabId);
      if (!tab) return s;
      // Main must keep at least one tab — splitting away its only tab would
      // leave a blank main pane (no launcher renders there).
      if (!(tab as TerminalTab).paneId) {
        const mainCount = (s.tabs[taskId] ?? []).filter(t => !(t as TerminalTab).paneId).length;
        if (mainCount <= 1) return s;
      }
      const dir: SplitDir = zone === 'left' || zone === 'right' ? 'v' : 'h';
      const newFirst = zone === 'left' || zone === 'top';
      const newLeaf: PaneLeaf = { type: 'pane', id: newLeafId, tabIds: [tabId], activeTabId: tabId };

      let tree: SplitTree | null = s.splitTree[taskId] ?? null;
      if (!tree) {
        // First split ever (dragged from the main strip to a main-pane edge):
        // build the root with a fresh main leaf, halved along the drop zone.
        const mainLeaf: PaneLeaf = { type: 'pane', id: crypto.randomUUID(), isMain: true, tabIds: [], activeTabId: null };
        tree = {
          type: 'split', id: crypto.randomUUID(), dir, ratio: 0.5,
          a: newFirst ? newLeaf : mainLeaf,
          b: newFirst ? mainLeaf : newLeaf,
        };
      } else {
        const targetId = targetPaneId ?? getAllLeaves(tree).find(l => l.isMain)?.id;
        if (!targetId) return s;
        const fromLeaf = getAllLeaves(tree).find(l => !l.isMain && (l.tabIds ?? []).includes(tabId));
        let targetLeaf: PaneLeaf | null = null;
        if (fromLeaf?.id === targetId) {
          // Same-pane edge split only makes sense when another tab remains
          // behind. A single-tab pane would create an empty launcher half.
          if ((fromLeaf.tabIds?.length ?? 0) <= 1) return s;
          tree = removeLeafTab(tree, fromLeaf.id, tabId);
          targetLeaf = findLeaf(tree, targetId);
        } else {
          if (fromLeaf) {
            tree = removeLeafTab(tree, fromLeaf.id, tabId);
            const emptied = findLeaf(tree, fromLeaf.id);
            if (emptied && (emptied.tabIds?.length ?? 0) === 0) {
              const pruned = removeLeaf(tree, fromLeaf.id);
              if (pruned) tree = pruned;
            }
          }
          targetLeaf = findLeaf(tree, targetId);
        }
        if (!targetLeaf) return s;
        // ratio 0.5 on the target's own cell = "resize that pane at half";
        // deliberately NOT equalized across the axis — only the target halves.
        tree = replaceNode(tree, targetId, {
          type: 'split', id: crypto.randomUUID(), dir, ratio: 0.5,
          a: newFirst ? newLeaf : targetLeaf,
          b: newFirst ? targetLeaf : newLeaf,
        });
      }
      moved = true;

      const updatedTabs = (s.tabs[taskId] ?? []).map(t =>
        t.id !== tabId ? t : intoPane(t, newLeafId),
      );
      // Moving the ACTIVE main tab out: hand main to its neighbor (same rule
      // as closeTab / moveTabToPane).
      let nextActive = s.activeTab[taskId];
      if (!(tab as TerminalTab).paneId && nextActive === tabId) {
        const mainList = (s.tabs[taskId] ?? []).filter(t => !(t as TerminalTab).paneId);
        const idx = mainList.findIndex(t => t.id === tabId);
        const mainNext = mainList.filter(t => t.id !== tabId);
        nextActive = mainNext[Math.max(0, idx - 1)]?.id || mainNext[0]?.id || "";
      }
      return {
        tabs: { ...s.tabs, [taskId]: updatedTabs },
        splitTree: { ...s.splitTree, [taskId]: tree },
        activeTab: { ...s.activeTab, [taskId]: nextActive },
        activePaneId: { ...s.activePaneId, [taskId]: newLeafId },
      };
    });
    if (moved) {
      focusPaneTab(tabId);
      get().syncDurableTabs(taskId);
      get().saveSplitLayout(taskId);
    }
  },

  ensureDefaultTab: (taskId, cli) => {
    const s = get();
    // Already mounted (visited this session) → leave the live tabs alone.
    // Count only MAIN tabs — split-pane tabs live in the same array but should
    // not prevent seeding the main agent tab on first visit. A background
    // setup tab (fired right after task creation, unfocused) is also
    // excluded: its presence must never block seeding the main agent, since
    // the two are launched independently and can race either way.
    const mainTabs = (s.tabs[taskId] || []).filter(
      t => !(t as TerminalTab).paneId && (t as TerminalTab).runTab?.kind !== "setup",
    );
    if (mainTabs.length) return;
    const task = s.tasks.find(w => w.id === taskId);
    const persisted = task?.persisted_tabs ?? [];

    // Restore path: a prior session left a durable agent-tab set. Bring
    // back every tab (not just the primary), each with its own session id
    // so id-capable agents resume independently. This is the "quit the app,
    // reopen the task, everything is back" behavior.
    if (persisted.length) {
      // Separate main-panel tabs from split-pane tabs; each group is restored
      // differently (pane tabs get paneId set and link into the split tree).
      const persistedMain = persisted.filter(pt => !pt.pane_leaf_id);
      const persistedPane = persisted.filter(pt => !!pt.pane_leaf_id);

      // Repair corruption from older builds: a buggy close path could wipe
      // then re-seed the default tab, leaving SEVERAL entries all flagged
      // is_default (each a phantom "main agent"). Restoring all of them spawns
      // a pile of agents that collide on session ids. There is only ever ONE
      // main, so dedupe by id and DROP every is_default entry after the first
      // (real secondary agents are is_default:false and are kept).
      const seenIds = new Set<string>();
      let keptDefault = false;
      const clean = persistedMain.filter(pt => {
        if (seenIds.has(pt.id)) return false;
        seenIds.add(pt.id);
        if (pt.is_default) {
          if (keptDefault) return false; // extra phantom main → drop
          keptDefault = true;
        }
        return true;
      });
      const wasCorrupt = clean.length !== persistedMain.length;
      // The CLI's `send --resume` marks the task before mounting (same
      // as `new -p` on the seed path below): the restored DEFAULT tab
      // spawns unattended so a startup update menu can't swallow the
      // injection that follows.
      const unattendedRestore = takeUnattendedSpawn(taskId);
      const restoredMain: TerminalTab[] = clean.map(pt =>
        tabFromPersisted(pt, s.agents, unattendedRestore && !!pt.is_default),
      );
      // A task must always own at least one MAIN tab, and this path can
      // legitimately restore with none: main-panel shells are not durable (no
      // session to resume), so moving the only agent into a split pane and
      // leaving a shell behind persists nothing for main. moveTabToPane's
      // "main must keep at least one tab" guard does not catch it, because it
      // counts LIVE main tabs and a shell satisfies it while not surviving the
      // restart. Seed BEFORE `active` is picked below: this returns before the
      // seed path at the end of the function, so otherwise the task comes back
      // with an empty main pane and activeTab "".
      if (!restoredMain.length) {
        restoredMain.push({
          id: crypto.randomUUID(), type: "terminal", cli,
          title: cli === "custom" ? (task?.name || "Command") : agentDisplayName(cli, s.agents),
          is_default: true,
          ...(cli === "custom" && task?.custom_command ? { command: task.custom_command } : {}),
        } as TerminalTab);
      }

      const active = restoredMain.find(t => t.is_default) ?? restoredMain[0];

      // Restore the split tree and pane tabs if a layout was saved.
      let restoredTree: SplitTree | undefined;
      let restoredMainLeafId: string | undefined;
      const restoredPaneTabs: TerminalTab[] = [];
      if (task?.split_layout) {
        try {
          restoredTree = migrateSplitTree(JSON.parse(task.split_layout)) as SplitTree;
          restoredMainLeafId = getAllLeaves(restoredTree).find(l => (l as PaneLeaf).isMain)?.id;
          for (const pt of persistedPane) {
            restoredPaneTabs.push({
              id: pt.id, type: "terminal" as const,
              cli: pt.cli,
              // Same Run-title rule as the main restore above.
              title: pt.custom_title && pt.title ? pt.title
                : pt.run_member != null ? (pt.run_member ? `Run · ${pt.run_member}` : "Run")
                : agentDisplayName(pt.cli, s.agents),
              customTitle: !!pt.custom_title,
              paneId: pt.pane_leaf_id!,
              ...(pt.pinned ? { pinned: true } : {}),
              ...(pt.marked_unread ? { markedUnread: true } : {}),
              ...(pt.command ? { command: pt.command } : {}),
              ...(pt.session_id ? { sessionId: pt.session_id } : {}),
              ...(pt.agent_args?.length ? { agentArgs: pt.agent_args } : {}),
              ...(pt.scheduled?.length ? { queue: hydrateScheduled(pt.scheduled) } : {}),
              ...(pt.props?.length ? { props: pt.props } : {}),
                    ...(pt.run_member != null ? { runTab: { member: pt.run_member, previewUrl: null, idle: true } } : {}),
            });
          }
          // The saved tree can reference tabs that weren't restored (edit /
          // diff tabs are session-only; only terminals persist). Prune ghost
          // ids so a leaf's activeTabId always points at a real tab — a ghost
          // would render the pane blank (all wrappers hidden, no launcher).
          restoredTree = pruneLeafTabs(restoredTree, new Set(restoredPaneTabs.map(t => t.id)));
          // Pruning empties a leaf's tabIds but leaves the leaf standing, so a
          // pane whose tabs didn't come back would restore as a blank half of a
          // split the user never asked for, clearable only by closing it by
          // hand. Collapse those away; if that leaves no split at all, restore
          // as an unsplit task rather than a one-legged tree.
          const collapsed = dropEmptyLeaves(restoredTree);
          restoredTree = collapsed && collapsed.type === "split" ? collapsed : undefined;
          restoredMainLeafId = restoredTree
            ? getAllLeaves(restoredTree).find(l => (l as PaneLeaf).isMain)?.id
            : undefined;
        } catch {
          restoredTree = undefined;
        }
      }

      const allRestored = [...restoredMain, ...restoredPaneTabs];
      // When we repaired corruption, overwrite persisted_tabs DIRECTLY with
      // the cleaned set — can't go through syncDurableTabs, whose merge would
      // re-add the dropped phantom tabs as "closed-but-durable".
      const cleaned = wasCorrupt ? withPriorScheduled(durablePersistedTabs(allRestored), persisted) : null;
      set(state => ({
        // Merge rather than replace: a background setup tab may already have
        // been added (fired right after task creation, before this effect
        // runs) and must survive the seed/restore write. Restored tabs go
        // FIRST so the primary tabs stay leftmost and any raced-in setup tab
        // trails them.
        tabs: { ...state.tabs, [taskId]: [...allRestored, ...(state.tabs[taskId] ?? [])] },
        activeTab: { ...state.activeTab, [taskId]: active?.id ?? "" },
        ...(restoredTree
          ? { splitTree: { ...state.splitTree, [taskId]: restoredTree } }
          : {}),
        ...(restoredMainLeafId
          ? { activePaneId: { ...state.activePaneId, [taskId]: restoredMainLeafId } }
          : {}),
        ...(cleaned ? {
          tasks: state.tasks.map(w => w.id === taskId ? { ...w, persisted_tabs: cleaned } : w),
        } : {}),
      }));
      if (cleaned) ipc.taskSetTabs(taskId, cleaned).catch(() => {});
      return;
    }

    // Seed path: fresh task (or a legacy record from before tab
    // persistence) — create the single default agent tab. Custom-command
    // tasks seed the launch command + task-name title.
    const isCustom = cli === "custom";
    const title = isCustom ? (task?.name || "Command") : agentDisplayName(cli, s.agents);
    // Migrate a legacy per-cli session uuid onto the default tab so
    // repo-root tasks created before per-tab uuids keep resuming the
    // same session. `syncDurableTabs` carries this into `persisted_tabs`
    // (the Rust merge honors a payload session_id on a tab's first write).
    const legacyUuid = task?.agent_session_ids?.[cli];
    // Racers get their prompt injected with nobody at the keyboard, so the
    // spawn must suppress startup update menus (UNATTENDED_SPAWN_ARGS in
    // lib/agents); startRace records the cohort before mounting, so a race
    // task's seed always sees itself here. The CLI's `new -p` marks its
    // task the same way (lib/unattendedSpawns) before mounting.
    const raced = Object.values(useRace.getState().races).some(r => r.taskIds.includes(taskId))
      || takeUnattendedSpawn(taskId);
    const tab: TerminalTab = {
      id: crypto.randomUUID(), type: "terminal", title, cli, is_default: true,
      ...(isCustom && task?.custom_command ? { command: task.custom_command } : {}),
      ...(legacyUuid ? { sessionId: legacyUuid } : {}),
      ...(raced ? { unattended: true } : {}),
    };
    set(state => ({
      // Merge rather than replace, seed tab FIRST — see the restore-path
      // comment above; a background setup tab may already be present and
      // should trail the agent seed.
      tabs: { ...state.tabs, [taskId]: [tab, ...(state.tabs[taskId] ?? [])] },
      activeTab: { ...state.activeTab, [taskId]: tab.id },
    }));
    get().syncDurableTabs(taskId);
  },

  syncDurableTabs: (taskId) => {
    const st = get();
    const task = st.tasks.find(w => w.id === taskId);
    if (!task) return;
    const live = durablePersistedTabs(st.tabs[taskId]);
    // Merge rule = the close semantics (issue #23 decision):
    //   - Every OPEN agent tab is durable → quitting the app restores all.
    //   - A CLOSED (X-ed) MAIN tab stays durable: closing main is "end it
    //     for now"; it auto-resumes when the task wakes.
    //   - A CLOSED secondary tab is FORGOTTEN: X on a "+" agent tab is the
    //     way to get rid of it for good.
    // Open agents sort first in live order; a closed main keeps the tail.
    const liveIds = new Set(live.map(t => t.id));
    const prev = task.persisted_tabs ?? [];
    const closed = prev.filter(p => !liveIds.has(p.id) && p.is_default);
    const next = [...withPriorScheduled(live, prev), ...closed];
    // Skip the work when nothing changed (avoids task-identity churn
    // that would re-render the sidebar, and a redundant disk write).
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    set(s => ({
      tasks: s.tasks.map(w => w.id === taskId ? { ...w, persisted_tabs: next } : w),
    }));
    ipc.taskSetTabs(taskId, next).catch(() => {});
  },

  saveSplitLayout: (taskId) => {
    const s = get();
    const tree = s.splitTree[taskId];
    const task = s.tasks.find(w => w.id === taskId);
    if (!task) return;
    const layout = tree ? JSON.stringify(tree) : null;
    if ((task.split_layout ?? null) === layout) return;
    set(st => ({
      tasks: st.tasks.map(w => w.id === taskId ? { ...w, split_layout: layout } : w),
    }));
    ipc.taskSetSplitLayout(taskId, layout).catch(() => {});
  },

  forgetTab: (taskId, tabId) => {
    // Explicit "close & forget": drop the agent from the durable set so it
    // does NOT come back on reopen, then close it. Order matters — remove from
    // persisted BEFORE close's syncDurable* runs, so the merge can't re-add it.
    const tab = (get().tabs[taskId] ?? []).find(t => t.id === tabId);
    const isPaneTab = tab?.type === "terminal" && !!(tab as TerminalTab).paneId;
    const task = get().tasks.find(w => w.id === taskId);
    if (!isPaneTab && task) {
      const next = (task.persisted_tabs ?? []).filter(t => t.id !== tabId);
      set(s => ({ tasks: s.tasks.map(w => w.id === taskId ? { ...w, persisted_tabs: next } : w) }));
      ipc.taskSetTabs(taskId, next).catch(() => {});
    }
    get().closeTab(taskId, tabId);
  },

  setTabSessionId: (taskId, tabId, uuid) => {
    const val = uuid || undefined;
    set(s => {
      const list = s.tabs[taskId];
      const nextTabs = list
        ? list.map(t => (t.id === tabId && t.type === "terminal" ? { ...t, sessionId: val } as Tab : t))
        : list;
      const taskUpdate = {
        tasks: s.tasks.map(w => w.id !== taskId ? w : {
          ...w,
          persisted_tabs: (w.persisted_tabs ?? []).map(pt =>
            pt.id === tabId ? { ...pt, session_id: uuid || null } : pt,
          ),
        }),
      };
      return {
        ...(nextTabs ? { tabs: { ...s.tabs, [taskId]: nextTabs } } : {}),
        ...taskUpdate,
      };
    });
    ipc.taskSetTabSessionId(taskId, tabId, uuid).catch(() => {});
  },


  setTaskYolo: (taskId, yolo) => set(s => ({
    tasks: s.tasks.map(w => w.id === taskId ? { ...w, yolo } : w),
  })),
  setTaskPinned: (taskId, pinned) => set(s => {
    const cur = s.tasks.find(w => w.id === taskId);
    if (!cur || !!cur.pinned === pinned) return s;
    return { tasks: s.tasks.map(w => w.id === taskId ? { ...w, pinned: pinned || undefined } : w) };
  }),
  setTaskSchedule: (taskId, schedule) => set(s => {
    const cur = s.tasks.find(w => w.id === taskId);
    if (!cur || sameSchedule(cur.schedule, schedule)) return s;
    return { tasks: s.tasks.map(w => w.id === taskId ? { ...w, schedule: schedule ?? undefined } : w) };
  }),
  setTaskCustomCommand: (taskId, command) => set(s => {
    const tabs = s.tabs[taskId];
    // Re-seed any custom-command tab so a future respawn re-runs the
    // edited script. The running PTY isn't restarted here — the user
    // restarts the agent tab to apply it live.
    const nextTabs = tabs
      ? tabs.map(t =>
          t.type === "terminal" && (t as TerminalTab).cli === "custom"
            ? { ...t, command } as Tab
            : t,
        )
      : tabs;
    return {
      tasks: s.tasks.map(w =>
        w.id === taskId ? { ...w, custom_command: command } : w,
      ),
      ...(nextTabs ? { tabs: { ...s.tabs, [taskId]: nextTabs } } : {}),
    };
  }),
  setTaskResumeOverride: (taskId, command) => set(s => ({
    tasks: s.tasks.map(w =>
      w.id === taskId ? { ...w, resume_override: command.trim() || null } : w,
    ),
  })),

  addTab: (taskId, tab, opts) => {
    const focus = opts?.focus ?? true;
    set(s => {
      const next = insertTab(s.tabs[taskId] || [], tab, opts?.afterTabId, opts?.beforeTabId);
      return {
        tabs: { ...s.tabs, [taskId]: next },
        ...(focus ? { activeTab: { ...s.activeTab, [taskId]: tab.id } } : {}),
      };
    });
    // Persist the new durable set (a `+` agent tab is restorable; a shell
    // tab is filtered out by syncDurableTabs).
    get().syncDurableTabs(taskId);
    // A new terminal tab grabs focus so the user can type immediately.
    // (edit/diff tabs manage their own focus — no terminal to target.)
    // Skipped for background tabs (opts.focus === false) — e.g. a setup
    // script fired right after creating a task, which should leave the main
    // agent tab focused instead.
    if (focus && tab.type === "terminal") focusTerminalTab(tab.id);
  },

  addTabToActivePane: (taskId, tab, opts) => {
    const focus = opts?.focus ?? true;
    const s = get();
    const tree = s.splitTree[taskId];
    const paneId = s.activePaneId[taskId];
    const leaf = tree && paneId ? findLeaf(tree, paneId) : null;
    if (leaf && !leaf.isMain) {
      const paneTab = { ...tab, paneId: leaf.id };
      set(s2 => {
        const tree2 = s2.splitTree[taskId];
        if (!tree2) return s2;
        return {
          tabs: { ...s2.tabs, [taskId]: [...(s2.tabs[taskId] ?? []), paneTab] },
          splitTree: { ...s2.splitTree, [taskId]: addLeafTab(tree2, leaf.id, paneTab.id) },
        };
      });
      if (focus) focusTerminalTab(tab.id);
      get().syncDurableTabs(taskId);
      get().saveSplitLayout(taskId);
      return;
    }
    get().addTab(taskId, tab, opts);
  },

  reorderTab: (taskId, tabId, toIndex) => {
    let changed = false;
    set(s => {
      const list = s.tabs[taskId] || [];
      const from = list.findIndex(t => t.id === tabId);
      if (from < 0) return s;
      const without = list.filter(t => t.id !== tabId);
      const dest = Math.max(0, Math.min(toIndex, without.length));
      without.splice(dest, 0, list[from]);
      // Bail if the order is unchanged — avoids a needless render + the
      // tabs identity churn that would defeat tight selectors.
      if (without.every((t, i) => t.id === list[i].id)) return s;
      changed = true;
      return { tabs: { ...s.tabs, [taskId]: without } };
    });
    // Persist the new order so restore preserves it.
    if (changed) get().syncDurableTabs(taskId);
  },

  pinTab: (taskId, tabId) => {
    get().patchTab(taskId, tabId, { pinned: true });
    reseatAtPinBoundary(set, get, taskId, tabId);
  },

  unpinTab: (taskId, tabId) => {
    get().patchTab(taskId, tabId, { pinned: false });
    reseatAtPinBoundary(set, get, taskId, tabId);
  },

  closeTab: (taskId, tabId) => {
   let focusId = "";
   // Whether a tab was actually removed, gating the durable re-sync below
   // (the reorderTab pattern). Without it, a close that matched NOTHING
   // still rewrote persisted_tabs from the store's tab list — and on a
   // task not opened this session that list is empty, so the rewrite kept
   // only the default tab and dropped every other agent's session id from
   // disk. No GUI path passes an id it is not rendering, so this never
   // fired in the app; `termic tab close` can name a tab on an unmounted
   // task, which is what surfaced it (GH #185).
   let closed = false;
   set(s => {
    const list = s.tabs[taskId] || [];
    const idx = list.findIndex(t => t.id === tabId);
    if (idx < 0) return s;
    closed = true;
    const closing = list[idx];
    // Best-effort PTY kill; ignore failures (already-dead PTYs etc.).
    if (closing.type === "terminal" && closing.ptyId) ipc.ptyKill(closing.ptyId).catch(() => {});
    const closingTerm = closing.type === "terminal" ? closing as TerminalTab : null;
    const next = list.filter(t => t.id !== tabId);
    const wasActive = s.activeTab[taskId] === tabId;
    // Active-tab replacement considers only main tabs (no paneId).
    // Use mainIdx so "go to previous" is correct when pane tabs sit before the closing tab.
    const mainList = list.filter(t => !(t as TerminalTab).paneId);
    const mainIdx = mainList.findIndex(t => t.id === tabId);
    const mainNext = mainList.filter(t => t.id !== tabId);
    let active = s.activeTab[taskId];
    if (wasActive) active = mainNext[Math.max(0, mainIdx - 1)]?.id || mainNext[0]?.id || "";
    // Last main tab closed → put the task to sleep (the eviction is further
    // down). Read HERE because the snapshot below turns on it too: sleeping is
    // what makes the durable record restorable, and therefore what makes an
    // entry redundant.
    const isLast = mainNext.length === 0;
    // Snapshot the closed agent tab into closedTabs, so its session has a way
    // back. Two cases, one rule: take the snapshot whenever nothing else will
    // restore this tab.
    //   - secondary tab: `syncDurableTabs` is about to forget it outright, so
    //     this is the only copy of its session id left anywhere.
    //   - main tab, task left AWAKE: the durable record survives, but
    //     `ensureDefaultTab` only restores it when a task with no main tabs
    //     wakes — and this close left one standing, so nothing ever will. See
    //     ClosedTabEntry for what that looks like from the user's seat.
    //   - main tab, task put to SLEEP: skipped. Waking restores it with its
    //     session, and an entry would offer a second, duplicate way back.
    // Shells are excluded throughout: no session, nothing to resume.
    const closedEntry: ClosedTabEntry | null =
      closingTerm && closingTerm.cli !== "shell" && !closingTerm.paneId
        && !(closingTerm.is_default && isLast)
        ? {
            id: crypto.randomUUID(),
            tabId: closingTerm.id,
            isDefault: !!closingTerm.is_default,
            cli: closingTerm.cli,
            title: closingTerm.customTitle ? closingTerm.title : (closingTerm.liveTitle || closingTerm.title),
            customTitle: closingTerm.customTitle,
            command: closingTerm.command ?? null,
            sessionId: closingTerm.sessionId ?? null,
            agentArgs: closingTerm.agentArgs,
            closedAt: new Date().toISOString(),
          }
        : null;
    // Pane tabs are managed separately and should not keep the task alive with
    // an empty main pane, which is why `isLast` above counts main tabs only.
    // Closed the focused tab and another tab survives → focus follows
    // to the tab that takes over (the previous one), so ⌘W-ing through
    // tabs keeps keyboard focus in the main pane.
    if (wasActive && !isLast) focusId = active;
    // Clean up the closed tab's split state (keyed by tabId, not taskId).
    const { [tabId]: _st, ...splitTreeRest } = s.splitTree;   void _st;
    const { [tabId]: _ap, ...activePaneRest } = s.activePaneId; void _ap;
    const { [tabId]: _ph, ...paneHistoryRest } = s.paneHistory; void _ph;
    const update: Partial<typeof s> = {
      tabs: { ...s.tabs, [taskId]: next },
      activeTab: { ...s.activeTab, [taskId]: active },
      splitTree: _st ? splitTreeRest : s.splitTree,
      activePaneId: _ap ? activePaneRest : s.activePaneId,
      paneHistory: _ph ? paneHistoryRest : s.paneHistory,
      ...(closedEntry ? {
        closedTabs: {
          ...s.closedTabs,
          [taskId]: [closedEntry, ...(s.closedTabs[taskId] ?? [])].slice(0, MAX_CLOSED_TABS),
        },
      } : {}),
    };
    if (isLast) {
      // Evict from mountedTasks → TaskView unmounts → xterm
      // disposes → PTY listener teardown. Without this, the empty
      // task view stays in the DOM forever holding dead refs.
      const mounted = new Set(s.mountedTasks);
      mounted.delete(taskId);
      (update as any).mountedTasks = mounted;
      if (s.activeTaskId === taskId) {
        (update as any).activeTaskId = null;
      }
    }
    return update as any;
   });
   // Re-sync the durable set: a closed SECONDARY tab is dropped (X = forget
   // it), while a closed MAIN tab stays durable and auto-resumes when the
   // task wakes — see the merge rule in syncDurableTabs. No-op if
   // nothing changed, and skipped entirely when nothing was closed.
   // The tab that takes over the main pane just came on screen.
   if (closed) clearShownMark(get, set, taskId);
   if (closed) get().syncDurableTabs(taskId);
   if (focusId) {
     // Sync activePaneId to the main pane so the store agrees with where
     // focus is going. Without this, activePaneId still points to the split
     // pane (last mouse interaction), the split terminal stays isActive=true,
     // its useEffect can re-focus it, and inMainPane() breaks for ⌘W.
     const tree = get().splitTree[taskId];
     if (tree) {
       const mainLeaf = getAllLeaves(tree).find(l => l.isMain);
       if (mainLeaf) get().setActivePaneId(taskId, mainLeaf.id);
     }
     focusMainTab(focusId);
   }
  },

  resumeClosedTab: (taskId, entryId, opts) => {
    const entry = (get().closedTabs[taskId] ?? []).find(e => e.id === entryId);
    if (!entry) return;
    set(s => ({
      closedTabs: { ...s.closedTabs, [taskId]: (s.closedTabs[taskId] ?? []).filter(e => e.id !== entryId) },
    }));
    // Reuse the CLOSED TAB's id when we have it, rather than minting a fresh
    // one. The id is free (the tab is gone) and it is the key `persisted_tabs`
    // is written against: a new id would leave the old durable record in place
    // and add a second one pointing at the same session, so the next wake
    // would restore two agents onto one conversation. A legacy entry from
    // before `tabId` existed still mints.
    const tab: TerminalTab = {
      id: entry.tabId ?? crypto.randomUUID(),
      type: "terminal",
      title: entry.title,
      customTitle: entry.customTitle,
      cli: entry.cli,
      // The task's agent is resolved by this flag (seedPrompt, sendComments,
      // the CLI, the race board), so restoring the main tab without it would
      // leave the task with no agent as far as any of them can tell.
      ...(entry.isDefault ? { is_default: true } : {}),
      command: entry.command ?? undefined,
      sessionId: entry.sessionId ?? undefined,
      agentArgs: entry.agentArgs,
      ...(opts?.paneId ? { paneId: opts.paneId } : {}),
    };
    if (opts?.paneId) {
      set(s2 => {
        const tree = s2.splitTree[taskId];
        const newTree = tree ? addLeafTab(tree, opts.paneId!, tab.id) : tree;
        return {
          tabs: { ...s2.tabs, [taskId]: [...(s2.tabs[taskId] ?? []), tab] },
          ...(newTree ? { splitTree: { ...s2.splitTree, [taskId]: newTree } } : {}),
          activePaneId: { ...s2.activePaneId, [taskId]: opts.paneId! },
        };
      });
      focusTerminalTab(tab.id);
      get().syncDurableTabs(taskId);
      get().saveSplitLayout(taskId);
    } else {
      get().addTab(taskId, tab, { afterTabId: opts?.afterTabId, beforeTabId: opts?.beforeTabId });
    }
  },

  setActiveTabId: (taskId, tabId) => {
    // A manual mark clears when the tab COMES on screen, not when the tab
    // that is already showing is picked again: marking the open tab must
    // last until the user leaves it and comes back.
    const alreadyShown = get().activeTaskId === taskId && get().activeTab[taskId] === tabId;
    const marked = !alreadyShown
      && (get().tabs[taskId] || []).some(t => t.id === tabId && t.type === "terminal" && t.markedUnread);
    set(s => {
      // Looking at a tab = "I've seen this / I'm dealing with it now."
      // Clear EVERY status flag on focus:
      //   - unread (bell/attention/exit)
      //   - workState (done OR working) → idle
      // Clearing "working" on focus is the manual escape hatch for
      // stuck spinners, and it applies ONLY to agents whose state is read
      // from their terminal (see visitMayClearWorking). For an agent that
      // reports its own state there is nothing to escape from, and the
      // clear was destroying live state that nothing put back.
      // Historically it was unconditional because agents like Claude Code
      // stream continuously (thinking dots, elapsed counter), defeating every automatic
      // demoter — focusing the tab is now the user's "I see it, kill
      // the spinner" gesture. The next sender signal / submit will
      // re-arm working if work is actually still happening.
      const list = s.tabs[taskId] || [];
      const now = Date.now();
      const next = list.map(t => {
        if (t.id !== tabId) return t;
        // Terminal tabs carry workState — clear via a typed TerminalTab
        // patch. Edit/diff tabs only have `unread` to clear.
        if (t.type === "terminal") {
          const patch: Partial<TerminalTab> = {};
          // Not an attention bell: the agent is still waiting on an answer.
          if (unreadClearsOnSight(t.unread)) patch.unread = null;
          // A tab the user marked unread is read once it is shown again.
          if (marked) patch.markedUnread = false;
          // "Some of the delegated work came back" is news, and looking at the
          // tab is reading it: drop the partial mark and keep the plain
          // delegated ring, which still says the rest is running.
          if (t.delegatedWork?.partial) patch.delegatedWork = { ...t.delegatedWork, partial: false };
          if (t.workState === "done"
              || (t.workState === "working" && visitMayClearWorking(s.agentHooksInstalled, t.cli))) {
            patch.workState = "idle";
            patch.workProgress = null;
            patch.workProgressKind = null;
            patch.workClearedAt = now;
          }
          return Object.keys(patch).length ? { ...t, ...patch } : t;
        }
        // Every non-terminal tab type has only `unread` to clear. Spreading a
        // `Partial<typeof t>` over the union widens `type` back to the union
        // (TS distributes the spread, not the narrowing), so cast the result
        // rather than the patch.
        // A pad's own "changed since you looked" mark clears the same way.
        if ((t.type === "scratch" || t.type === "shown") && t.unseen) return { ...t, unread: null, unseen: false } as Tab;
        if (t.unread) return { ...t, unread: null } as Tab;
        return t;
      });
      return {
        activeTab: { ...s.activeTab, [taskId]: tabId },
        tabs: { ...s.tabs, [taskId]: next },
      };
    });
    // The mark is on disk, so seeing the tab has to clear it there too.
    if (marked) get().syncDurableTabs(taskId);
  },

  markTabUnread: (taskId, tabId) => {
    const tab = (get().tabs[taskId] || []).find(t => t.id === tabId);
    if (!tab || tab.type !== "terminal" || tab.markedUnread) return;
    get().patchTab(taskId, tabId, { markedUnread: true });
    get().syncDurableTabs(taskId);
  },

  markTaskUnread: (taskId) => {
    const s = get();
    const list = s.tabs[taskId] || [];
    const active = list.find(t => t.id === s.activeTab[taskId] && t.type === "terminal");
    const tab = active ?? list.find(t => t.type === "terminal");
    if (!tab) return false;
    s.markTabUnread(taskId, tab.id);
    return true;
  },

  /**
   * Show a place, without any of the bookkeeping that means "the user is now
   * dealing with this". For the ⌃⇥ walk, whose steps are a PREVIEW: you pass
   * through places on your way somewhere, in well under a second each.
   *
   * `setActiveTask` / `setActiveTabId` cannot be used for that, because being
   * selected is how this app decides you have SEEN something:
   *
   *   - setActiveTask clears `unread` on every terminal tab of the task and
   *     demotes the active tab's done/working state to idle ("Clicking the
   *     task = I've seen this"). Flashing past an agent that had just finished
   *     would destroy its done badge, and nothing puts it back.
   *   - It also resets the departing tab's activity timestamps, force-expands
   *     the parent project AND its sidebar group (two localStorage writes),
   *     reorders `recentTasks` (a third), and replaces `view` wholesale, which
   *     drops `settingsOpen`.
   *   - setActiveTabId clears the target tab's flags the same way, and rebuilds
   *     `tabs[taskId]` unconditionally, so every `selectTaskTabs` subscriber
   *     re-renders even when no flag changed.
   *
   * So this writes only what decides what is ON SCREEN, in ONE set(), each
   * field guarded on actually differing. `activePaneId` is folded in rather
   * than left to `setActivePaneId`, which would be a second write per step and
   * would also push onto `paneHistory`; without it the main pane stays dimmed
   * and `inMainPane()`-derived logic like ⌘W breaks.
   *
   * Safe because every place the ring offers is already mounted (see
   * `livePlaces`), so this can never wake a task or spawn a PTY. Landing goes
   * through the real setters, so the bookkeeping happens exactly once, for the
   * place the user actually stopped on.
   */
  previewPlace: (taskId, tabId) => set(s => {
    const patch: Partial<AppState> = {};
    if (s.activeTaskId !== taskId) patch.activeTaskId = taskId;
    if (s.activeTab[taskId] !== tabId) patch.activeTab = { ...s.activeTab, [taskId]: tabId };
    // Spread, unlike setActiveTask: replacing `view` would close Settings.
    if (s.view.page !== "dashboard") patch.view = { ...s.view, page: "dashboard" };
    const tree = s.splitTree[taskId];
    const mainLeafId = tree ? getAllLeaves(tree).find(l => l.isMain)?.id : undefined;
    if (mainLeafId && s.activePaneId[taskId] !== mainLeafId) {
      patch.activePaneId = { ...s.activePaneId, [taskId]: mainLeafId };
    }
    // An unchanged write still copies ~233 keys and re-runs every mounted
    // task's selectors (docs/performance.md bear trap 8).
    return Object.keys(patch).length ? patch : s;
  }),

  patchTab: (taskId, tabId, patch) => set(s => {
    const list = s.tabs[taskId] || [];
    const next = list.map(t => {
      if (t.id === tabId) {
        const updated = { ...t, ...patch } as Tab;
        if (patch.dirty === true) {
          updated.preview = false;
        }
        return updated;
      }
      return t;
    });
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  promoteScratchTab: (taskId, tabId, path) => set(s => {
    const list = s.tabs[taskId] || [];
    const cur = list.find(t => t.id === tabId);
    if (cur?.type !== "scratch") return s;
    const next = list.map(t => {
      if (t.id !== tabId) return t;
      // Build the edit tab from BaseTab fields only. Spreading the old tab
      // would carry `scratchId` and the pad's persisted `syntax` onto an
      // EditTab, where the stale override would beat the extension the user
      // just picked in the save dialog.
      return {
        id: t.id,
        type: "edit",
        path,
        title: path.split("/").pop() || path,
        ...(t.customTitle ? { customTitle: true, title: t.title } : {}),
        ...(t.pinned ? { pinned: true } : {}),
        ...(t.paneId ? { paneId: t.paneId } : {}),
        dirty: false,
      } as Tab;
    });
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  enqueueAgentMessage: (taskId, tabId, text, repeat = 1, promptId) => set(s => {
    const list = s.tabs[taskId] || [];
    const r = Math.max(1, Math.round(repeat) || 1);
    const next = list.map(t => {
      if (t.id !== tabId || t.type !== "terminal") return t;
      const item = {
        id: crypto.randomUUID(),
        text,
        repeat: r,
        remaining: r,
        ...(promptId ? { promptId } : {}),
      };
      return {
        ...t,
        queue: [...(t.queue ?? []), item],
        queueActive: true,
        queueKick: (t.queueKick ?? 0) + 1,
      } as Tab;
    });
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  scheduleAgentMessage: (taskId, tabId, text, notBefore) => {
    set(s => {
      const list = s.tabs[taskId] || [];
      const next = list.map(t => {
        if (t.id !== tabId || t.type !== "terminal") return t;
        const item = { id: crypto.randomUUID(), text, repeat: 1, remaining: 1, notBefore, created: Date.now() };
        return { ...t, queue: [...(t.queue ?? []), item], queueKick: (t.queueKick ?? 0) + 1 } as Tab;
      });
      return { tabs: { ...s.tabs, [taskId]: next } };
    });
    get().syncScheduledMessages(taskId, tabId);
  },

  syncScheduledMessages: (taskId, tabId) => {
    const s = get();
    const tab = (s.tabs[taskId] ?? []).find(t => t.id === tabId);
    const task = s.tasks.find(w => w.id === taskId);
    if (!task || tab?.type !== "terminal") return;
    const items = scheduledOf(tab.queue);
    const record = (task.persisted_tabs ?? []).find(pt => pt.id === tabId);
    // Not durable (yet): the Rust side would no-op too. A durable agent tab is
    // recorded on add, so this only skips tabs that never persist.
    if (!record) return;
    if (JSON.stringify(record.scheduled ?? []) === JSON.stringify(items)) return;
    set(st => ({
      tasks: st.tasks.map(w => w.id !== taskId ? w : {
        ...w,
        persisted_tabs: (w.persisted_tabs ?? []).map(pt => {
          if (pt.id !== tabId) return pt;
          const { scheduled: _drop, ...rest } = pt;
          return items.length ? { ...rest, scheduled: items } : rest;
        }),
      }),
    }));
    ipc.taskSetTabScheduled(taskId, tabId, items).catch(() => {});
  },

  forceAgentQueueSend: (taskId, tabId, itemId) => set(s => {
    const list = s.tabs[taskId] || [];
    const next = list.map(t => {
      if (t.id !== tabId || t.type !== "terminal" || !(t.queue?.length)) return t;
      // A named item is PROMOTED to the head rather than sent where it sits.
      // The engine only ever sends the head, so promoting is what lets one row
      // jump the line without a second delivery path: the item keeps its
      // identity (repeat, remaining, promptId, notBefore) and the order behind
      // it is preserved. An unknown id leaves the queue alone and still kicks,
      // which is the same thing the plain "Send now" does.
      const queue = itemId
        ? (() => {
          const i = t.queue!.findIndex(q => q.id === itemId);
          if (i <= 0) return t.queue!;   // absent, or already the head
          const picked = t.queue![i];
          return [picked, ...t.queue!.filter((_, j) => j !== i)];
        })()
        : t.queue!;
      // Re-activate in case the loop had stalled, then bump the force kick so
      // TerminalPane drains the head right now (ignoring the mid-turn guard).
      return {
        ...t,
        queue,
        queueActive: true,
        queueForceKick: (t.queueForceKick ?? 0) + 1,
      } as Tab;
    });
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  flushAgentQueue: (taskId, tabId) => set(s => {
    const list = s.tabs[taskId] || [];
    const next = list.map(t => {
      if (t.id !== tabId || t.type !== "terminal" || !(t.queue?.length)) return t;
      return {
        ...t,
        queueActive: true,
        queueFlushKick: (t.queueFlushKick ?? 0) + 1,
      } as Tab;
    });
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  persistTab: (taskId, tabId) => set(s => {
    const list = s.tabs[taskId] || [];
    const next = list.map(t => t.id === tabId ? { ...t, preview: false } as Tab : t);
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  openPreviewTab: (taskId, data) => set(s => {
    const list = s.tabs[taskId] || [];
    // Reveal targets only make sense on edit tabs; explicitly UNDEFINED when
    // absent (and for diff tabs), so RECYCLING a preview tab to a different
    // file never keeps a stale reveal from the previous occupant (e.g. a
    // file.md#heading link whose fragment never matched, then the tab is
    // reused for another file that happens to contain that heading). Applied
    // unconditionally by the two "recycle this preview tab" branches below,
    // where the file identity itself is changing.
    //
    // remoteImagesUnblocked rides along here for the same reason, but it's
    // NOT just reveal-target hygiene: it's a per-document trust decision
    // (issue #69), and letting it survive a recycle would silently unblock
    // remote images in a file the user never actually approved, just
    // because a PREVIOUS file shown in this same tab slot was unblocked.
    const revealPatch = {
      // `external` (GH #240) carries a reveal target too — a clicked
      // `path:line:col` outside the task jumps the same way an in-task one
      // does. It has no heading fragment: a `file.md#heading` link inside an
      // external preview opens its target without scrolling to the heading.
      revealAt: data.type === "edit" || data.type === "external" ? data.revealAt : undefined,
      revealHeading: data.type === "edit" ? data.revealHeading : undefined,
      remoteImagesUnblocked: undefined as boolean | undefined,
      // Diff-side scope (GH #122) is part of the tab's identity: recycling
      // a preview slot to another file (or the same file from the other
      // Git pane) must adopt the new scope, never keep the old one.
      scope: data.type === "diff" ? data.scope : undefined,
      // Folder history (issue #151) is per-tab-occupant, exactly like the
      // reveal targets above: a recycled slot starts a fresh trail at the
      // folder it just landed on, so ⌘[ can never walk back into whatever
      // the tab was showing before.
      dirHistory: data.type === "dir" ? [data.path] : undefined,
      dirHistoryIndex: data.type === "dir" ? 0 : undefined,
    };
    // Used instead by the "already open, same file" branches: only a field
    // the caller explicitly supplied is ever applied. Unlike the recycle
    // case, the file identity ISN'T changing here, so there's no stale
    // previous-occupant risk — and wiping unconditionally would be actively
    // wrong: a call that says nothing about reveals must never cancel one
    // that's already pending and not yet consumed (e.g. a Find-in-Files
    // jump whose EditorPane effect hasn't run yet when a second, unrelated
    // openPreviewTab call for the same file lands first).
    const withNewRevealOnly = (existing: Tab) => {
      const patch: { revealAt?: unknown; revealHeading?: unknown; reloadNonce?: number } = {};
      if ((data.type === "edit" || data.type === "external") && data.revealAt !== undefined) patch.revealAt = data.revealAt;
      if (data.type === "edit" && data.revealHeading !== undefined) patch.revealHeading = data.revealHeading;
      // Opening a diff that is ALREADY open re-reads it (GH #266). Clicking
      // the file in the Git panel used to just focus the tab, so a file the
      // agent had rewritten kept showing the old content and closing and
      // reopening the tab was the only way out. Asking for a file again is
      // the clearest possible statement that you want to see it as it is now.
      //
      // Only on this branch, which is a user opening the same file a second
      // time. A `commit:` diff is exempt: both its sides are committed blobs
      // and cannot have moved.
      // A diff holding unsaved edits on its right side is exempt too: the
      // re-read would rebuild the view (cursor, scroll, undo) only to keep
      // those edits anyway, and its banner already says when the file moved.
      if (data.type === "diff" && !data.scope?.startsWith("commit:") && !existing.dirty) {
        patch.reloadNonce = ((existing as { reloadNonce?: number }).reloadNonce ?? 0) + 1;
      }
      // A permanent open of a file that is sitting in the preview slot pins
      // it where it is, rather than opening a second tab for the same file.
      const pin = data.permanent && existing.preview ? { preview: false } : {};
      if (Object.keys(patch).length === 0 && !("preview" in pin)) return list; // nothing new — leave any pending reveal alone
      return list.map(t => t.id === existing.id ? { ...t, ...patch, ...pin } as Tab : t);
    };
    const tree = s.splitTree[taskId];
    const activePaneIdVal = s.activePaneId[taskId];
    const activePaneLeaf = (activePaneIdVal && tree) ? findLeaf(tree, activePaneIdVal) : null;

    // If a non-main split pane is focused, open the file there.
    if (activePaneLeaf && !activePaneLeaf.isMain && tree) {
      const paneTabIds = activePaneLeaf.tabIds;
      const paneTabs = list.filter(t => paneTabIds.includes(t.id));
      const setActiveInPane = (tid: string, updatedTree: SplitTree) => ({
        tabs: { ...s.tabs, [taskId]: list.map(t => t) },
        splitTree: { ...s.splitTree, [taskId]: updatedTree },
      });

      // Already open in this pane?
      const existing = paneTabs.find(t => t.type === data.type && (t as any).path === data.path
        && (t.type !== "diff" || (t as any).scope === (data.type === "diff" ? data.scope : undefined)));
      if (existing) {
        const next = withNewRevealOnly(existing);
        const newTree = setLeafActiveTabId(tree, activePaneLeaf.id, existing.id);
        return { tabs: { ...s.tabs, [taskId]: next }, splitTree: { ...s.splitTree, [taskId]: newTree } };
      }

      // Replace existing preview tab in this pane? Never for a permanent
      // open: that would evict whatever the preview was showing.
      const previewTab = data.permanent ? undefined : paneTabs.find(t => t.preview);
      if (previewTab) {
        const next = list.map(t => t.id === previewTab.id ? {
          ...t, type: data.type, path: data.path, title: data.title,
          liveTitle: undefined, customTitle: false, dirty: false, preview: true,
        // The recycled slot is now a DIFFERENT file: a syntax the user set
        // on the previous occupant (or one sniffed from its content) must
        // not carry over, or a preview tab silently mislabels every file
        // that lands in it afterwards. Same for `readOnly`, which the
        // editor re-asks for the new file on load.
        syntax: undefined, syntaxAuto: undefined, mdDoc: undefined, readOnly: undefined,
          ...revealPatch,
        } as unknown as Tab : t);
        const newTree = setLeafActiveTabId(tree, activePaneLeaf.id, previewTab.id);
        return { tabs: { ...s.tabs, [taskId]: next }, splitTree: { ...s.splitTree, [taskId]: newTree } };
      }

      // Add new tab to split pane.
      const newTab: Tab = {
        id: crypto.randomUUID(), type: data.type, title: data.title,
        path: data.path, preview: !data.permanent, paneId: activePaneLeaf.id,
        ...revealPatch,
      } as any;
      const newTree = replaceNode(tree, activePaneLeaf.id, {
        ...activePaneLeaf,
        tabIds: [...activePaneLeaf.tabIds, newTab.id],
        activeTabId: newTab.id,
      });
      return { ...setActiveInPane(newTab.id, newTree), tabs: { ...s.tabs, [taskId]: [...list, newTab] } };
    }

    // Default: open in the main pane.
    const mainList = list.filter(t => !(t as TerminalTab).paneId);
    const previewTab = data.permanent ? undefined : mainList.find(t => t.preview);
    const setActive = (id: string): Partial<AppState> =>
      ({ activeTab: { ...s.activeTab, [taskId]: id } });

    const existing = mainList.find(t => t.type === data.type && (t as any).path === data.path
      && (t.type !== "diff" || (t as any).scope === (data.type === "diff" ? data.scope : undefined)));
    if (existing) {
      const next = withNewRevealOnly(existing);
      return { tabs: { ...s.tabs, [taskId]: next }, ...setActive(existing.id) };
    }

    if (previewTab) {
      const next = list.map(t => t.id === previewTab.id ? {
        ...t, type: data.type, path: data.path, title: data.title,
        liveTitle: undefined, customTitle: false, dirty: false, preview: true,
        // The recycled slot is now a DIFFERENT file: a syntax the user set
        // on the previous occupant (or one sniffed from its content) must
        // not carry over, or a preview tab silently mislabels every file
        // that lands in it afterwards. Same for `readOnly`, which the
        // editor re-asks for the new file on load.
        syntax: undefined, syntaxAuto: undefined, mdDoc: undefined, readOnly: undefined,
        ...revealPatch,
      } as unknown as Tab : t);
      return { tabs: { ...s.tabs, [taskId]: next }, ...setActive(previewTab.id) };
    }

    const newTab: Tab = {
      id: crypto.randomUUID(), type: data.type, title: data.title,
      path: data.path, preview: !data.permanent,
      ...revealPatch,
    } as any;
    return { tabs: { ...s.tabs, [taskId]: [...list, newTab] }, ...setActive(newTab.id) };
  }),

  consumeReveal: (taskId, tabId) => set(s => {
    const list = s.tabs[taskId] || [];
    if (!list.some(t => t.id === tabId && t.type === "edit" && (t as any).revealAt)) return s;
    const next = list.map(t => t.id === tabId && t.type === "edit"
      ? { ...t, revealAt: undefined } as Tab
      : t);
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  renameTab: (taskId, tabId, title) => {
    set(s => {
      const list = s.tabs[taskId] || [];
      const trimmed = title.trim();
      if (!trimmed) return s;
      // Manual rename = locked title. Subsequent OSC 0/2 emissions
      // from the running program won't overwrite it (`customTitle` is
      // the gate the TabBar / setTabLiveTitle path checks).
      const next = list.map(t => t.id === tabId ? { ...t, title: trimmed, customTitle: true } as Tab : t);
      return { tabs: { ...s.tabs, [taskId]: next } };
    });
    get().syncDurableTabs(taskId);
    // A pad renamed `notes.md` is Markdown, unless a syntax was picked.
    const pad = (get().tabs[taskId] ?? []).find(t => t.id === tabId);
    if (pad?.type === "scratch" && !pad.path && !pad.syntax) {
      void import("@/lib/scratchTabs").then(m => m.syntaxFromPadTitle(taskId, tabId)).catch(() => {});
    }
  },

  setTabProp: (taskId, tabId, key, value) => {
    const list = get().tabs[taskId] ?? [];
    const tab = list.find(t => t.id === tabId);
    if (!tab || tab.type !== "terminal") return "unknown_tab";
    const cur = (tab as TerminalTab).props;
    const next = applyProp(cur, key, value, Date.now());
    if (next === "too_many") return "too_many";
    // Unchanged: no store write, no durable sync (bear trap 8).
    if (next === cur) return "ok";
    set(s => ({
      tabs: {
        ...s.tabs,
        [taskId]: (s.tabs[taskId] ?? []).map(t => {
          if (t.id !== tabId) return t;
          const { props: _old, ...rest } = t as TerminalTab;
          return (next ? { ...rest, props: next } : rest) as Tab;
        }),
      },
    }));
    get().syncDurableTabs(taskId);
    return "ok";
  },
  clearTabCustomTitle: (taskId, tabId) => {
    set(s => {
      const list = s.tabs[taskId] || [];
      const task = s.tasks.find(t => t.id === taskId);
      // Put the AUTOMATIC title back, not just drop the lock. Leaving the
      // custom string in `title` kept it as the tab's selector (`--tab`
      // matches `title`, GH #331) and on screen for any tab with no live
      // OSC title yet, e.g. a shell, until a relaunch re-derived it.
      const next = list.map(t => t.id !== tabId ? t : {
        ...t,
        customTitle: false,
        ...(t.type === "terminal" ? { title: automaticTabTitle(t as TerminalTab, task, s.agents) } : {}),
      } as Tab);
      return { tabs: { ...s.tabs, [taskId]: next } };
    });
    get().syncDurableTabs(taskId);
  },

  setTabLiveTitle: (taskId, tabId, liveTitle) => set(s => {
    const list = s.tabs[taskId] || [];
    // Bail on a write that changes nothing, the way setWorkState and
    // setWorkProgress already do. xterm fires onTitleChange for EVERY OSC 0/2
    // without comparing it to the previous value (InputHandler.setTitle), and
    // an agent TUI re-emits its unchanged title while it sits at the prompt —
    // so without this, an idle agent still allocated a tab object, a tabs
    // array and a tabs record, then woke every store subscriber, several times
    // a second, per terminal, forever.
    const cur = list.find(t => t.id === tabId);
    if (!cur || cur.customTitle || (cur as TerminalTab).liveTitle === liveTitle) return s;
    const next = list.map(t => {
      if (t.id !== tabId) return t;
      // Locked tab: drop the agent's title entirely (user picked one).
      if (t.customTitle) return t;
      return { ...t, liveTitle } as Tab;
    });
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  markAttention: (taskId, tabId, reason, message, repeat, guess) => set(s => {
    // Always mark — iTerm2 shows the bullet/bell even on the focused
    // tab so users have a clear "yes, this turn really finished"
    // confirmation. OS notification suppression for the focused
    // task lives in useAttentionNotifier (focus gating), not
    // here. Indicator clears on user input (term.onData) — never on
    // tab view.
    const list = s.tabs[taskId] || [];
    // `repeat` is only ever written as `true`: an absent flag means news, so
    // spreading `repeat: false` into every record would be noise on disk and
    // in every test snapshot for no behavioural difference.
    const next = list.map(t => t.id === tabId
      ? {
          ...t,
          unread: {
            reason,
            ...(message ? { message } : null),
            ...(repeat ? { repeat: true } : null),
            ...(guess ? { guess: true } : null),
            ...(reason === "attention"
              ? { since: (t.type === "terminal" && t.unread?.reason === "attention" && t.unread.since) || Date.now() }
              : null),
          },
        } as Tab
      : t);
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  markSeenRemotely: (taskId) => set(s => {
    const list = s.tabs[taskId];
    if (!list) return s;
    let changed = false;
    const next = list.map(t => {
      if (t.type !== "terminal") return t;
      const patch: Partial<TerminalTab> = {};
      if (t.workState === "done") {
        patch.workState = "idle";
        patch.workProgress = null;
        patch.workProgressKind = null;
        patch.workClearedAt = Date.now();
      }
      if (unreadClearsOnSight(t.unread)) patch.unread = null;
      if (!Object.keys(patch).length) return t;
      changed = true;
      return { ...t, ...patch };
    });
    return changed ? { tabs: { ...s.tabs, [taskId]: next } } : s;
  }),

  clearAttention: (taskId, tabId) => set(s => {
    const list = s.tabs[taskId] || [];
    const next = list.map(t => t.id === tabId ? { ...t, unread: null } as Tab : t);
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),

  setWorkState: (taskId, tabId, state, reason) => set(s => {
    const list = s.tabs[taskId] || [];
    const cur = list.find(t => t.id === tabId);
    if (!cur || cur.type !== "terminal") return s;
    // Trace context, resolved once. `where` names the tab in the log the way a
    // person reads the UI, so a line can be matched to what they were looking
    // at without cross-referencing ids.
    const task = s.tasks.find(t => t.id === taskId);
    const where = `task=${JSON.stringify(task?.name ?? taskId)} cli=${cur.cli ?? "?"}`
      + ` from=${cur.workState ?? "idle"} req=${state}`
      + ` watching=${isUserWatchingIn(s, taskId, tabId)} why=${reason ?? "-"}`;
    // Sticky `done`, but only for STICKY_DONE_MS: an immediate "back to
    // working" from the same turn is noise (Claude oscillates ✳ ↔ spinner for
    // a few frames right after a response). A busy signal still arriving
    // seconds later is not noise, it is the agent working, and it takes the
    // tab back to "working" — a done we got wrong mid-turn used to be
    // unrecoverable, leaving no spinner for the rest of a long turn until the
    // user clicked the tab. The user-driven exits (keypress in term.onData,
    // focus in setActiveTask) are unchanged and still clear to "idle".
    //
    // A SUBMIT ends the stickiness on the spot, whatever the clock says. The
    // oscillation this guards against happens with nothing in between; a
    // working signal that follows something the user sent is a new turn, and
    // holding "done" over it shows a finished badge on an agent that is
    // visibly working. Measured from termic-workstate-dev.log: done at
    // :40.238, the user typed at :40.5, the agent's first working hook at
    // :46.363 was refused as sticky, and the tab claimed done for the two
    // seconds until the 8s window expired. `lastInputAt` is stamped by every
    // send path, and nothing the AGENT does touches it, which is what makes
    // it the right question here. Same test the delegated verdict uses
    // (lib/delegatedWork.ts).
    const doneAt = cur.workDoneAt ?? 0;
    const askedSince = (cur.lastInputAt ?? 0) > doneAt;
    if (cur.workState === "done" && state === "working" && !askedSince
        && (doneAt === 0 || Date.now() - doneAt < STICKY_DONE_MS)) {
      logWorkState("refused", `${where} rule=sticky-done ageMs=${doneAt ? Date.now() - doneAt : "never"}`);
      return s;
    }
    // A second "done" signal on an already-done tab is a no-op — skip
    // the focused-tab downgrade logic that would turn it into "idle" and
    // wipe the bullet. The only exits from "done" are user-driven
    // (keypress in term.onData, focus in setActiveTask).
    if (cur.workState === "done" && state === "done") {
      logWorkState("refused", `${where} rule=already-done`);
      return s;
    }
    // Focused tab gating:
    //   - "done" on the tab the user is actively looking at (active
    //     task AND active tab) → drop to "idle". They can see the
    //     agent finished; no badge needed on what's in front of them.
    //     The badge is for tabs the user has navigated AWAY from.
    //   - "working" on the focused tab → drop to "idle" ONLY within a
    //     short grace window after a manual clear (setActiveTabId /
    //     task activation). The grace stops a stuck spinner from
    //     instantly re-arming after the user clicked to dismiss it.
    //     OUTSIDE the grace window, working applies normally — so the
    //     spinner + progress bar show right after a fresh submit.
    let effective = state;
    const tree = s.splitTree[taskId];
    const activePaneLeaf = tree ? findLeaf(tree, s.activePaneId[taskId]) : null;
    // `activeTaskId` is a proxy for "the user is looking at this", which
    // stops holding the moment Termic is windowless: the window is GONE, so
    // nothing is focused however the store is set. Without this, closing to
    // the menu bar with a task active downgrades its "done" to "idle" and the
    // user comes back to no badge for work that finished while they were away.
    const isFocused = isUserWatchingIn(s, taskId, tabId);
    if (isFocused) {
      if (effective === "done") {
        effective = "idle";
        logWorkState("downgrade", `${where} rule=done-on-watched-tab -> idle`);
      } else if (effective === "working") {
        const clearedAt = cur.workClearedAt ?? 0;
        const GRACE_MS = 5_000;
        // Same exemption, same reason: the grace is for a spinner the user
        // dismissed re-arming itself, not for the turn they started
        // afterwards by typing.
        const askedSinceClear = (cur.lastInputAt ?? 0) > clearedAt;
        if (clearedAt > 0 && !askedSinceClear && Date.now() - clearedAt < GRACE_MS) {
          effective = "idle";
          // The one that hides a spinner on a task that is still working: the
          // user clicked to dismiss it and a `working` inside the grace window
          // is read as the stuck spinner re-arming. Logged with the age so a
          // reader can tell a genuine re-arm from a fresh signal.
          logWorkState("downgrade",
            `${where} rule=working-inside-clear-grace ageMs=${Date.now() - clearedAt} -> idle`);
        }
      }
    }
    // Deliberately NOT traced. Re-asserting a state the tab already holds is
    // the hot path (every busy title, every output line), and it says nothing:
    // the interesting events are the ones that CHANGE or REFUSE a state.
    // Logging it buried them and would have burned the session cap in minutes.
    if ((cur.workState ?? "idle") === effective) return s;
    logWorkState("set", `${where} eff=${effective}`);
    // Falling edge of "working" → the agent just finished a turn, so any
    // files it touched are now settled on disk. Bump fsRevision so the file
    // tree / open editors / Git panel re-read. This is our FS-watcher stand-in:
    // it fires once per turn, only when an agent was actually working.
    const settled = cur.workState === "working" && effective !== "working";
    const next = list.map(t => {
      if (t.id !== tabId) return t;
      // Leaving "working" → clear progress so the bar disappears on
      // done/idle. Entering "working" keeps any prior pct that just
      // came in via OSC 9;4 (set in the same parser turn).
      const patch: Partial<TerminalTab> = { workState: effective };
      if (effective !== "working") {
        patch.workProgress = null;
        patch.workProgressKind = null;
        patch.workStartedAt = undefined;
      } else {
        patch.workDoneAt = undefined;
        patch.workStartedAt = Date.now();
        // The agent went back to work after we called it done, so the bullet
        // this turn produced was wrong — drop it rather than leaving a "this
        // finished" mark on a tab that is visibly working. An `attention`
        // badge stays: the agent asked for the user in its own words, and
        // that request outlives our guess about the turn.
        if (cur.workState === "done" && t.type === "terminal" && t.unread?.reason === "done") {
          patch.unread = null;
        }
      }
      if (effective === "done") patch.workDoneAt = Date.now();
      return { ...t, ...patch } as Tab;
    });
    return {
      tabs: { ...s.tabs, [taskId]: next },
      ...(settled
        ? { fsRevision: { ...s.fsRevision, [taskId]: (s.fsRevision[taskId] ?? 0) + 1 } }
        : null),
    };
  }),

  bumpFsRevision: (taskId) => set(s => ({
    fsRevision: { ...s.fsRevision, [taskId]: (s.fsRevision[taskId] ?? 0) + 1 },
  })),

  bumpGitRevision: (taskId) => set(s => ({
    gitRevision: { ...s.gitRevision, [taskId]: (s.gitRevision[taskId] ?? 0) + 1 },
  })),

  setWorkProgress: (taskId, tabId, pct, kind) => set(s => {
    const list = s.tabs[taskId] || [];
    const cur = list.find(t => t.id === tabId);
    if (!cur || cur.type !== "terminal") return s;
    const clamped = pct === null ? null : Math.max(0, Math.min(100, Math.round(pct)));
    if ((cur.workProgress ?? null) === clamped && (cur.workProgressKind ?? null) === kind) return s;
    const next = list.map(t => t.id === tabId
      ? { ...t, workProgress: clamped, workProgressKind: kind } as Tab
      : t);
    return { tabs: { ...s.tabs, [taskId]: next } };
  }),
}));

// Convenience selectors. CRITICAL: never create a new array/object literal
// inside the selector — Zustand 5 / React 19 will warn (or worse, loop) on
// non-cached snapshots. We use a shared EMPTY constant for the "no tabs" case.
export const EMPTY_TABS: Tab[] = Object.freeze([]) as unknown as Tab[];

// The selector BODIES are exported separately from the hooks that wrap them so
// `selectorFanout.test.ts` can measure the real selectors instead of a copy
// that silently drifts. Passing a fresh arrow to `useApp` on every render is
// fine and is what these did inline: `useSyncExternalStore` compares the
// returned snapshot with Object.is, never the selector's identity.

export const selectActiveTask = (s: AppState) => {
  const id = s.activeTaskId;
  if (!id) return null;
  return s.tasks.find(w => w.id === id) ?? null;
};
/** All tabs for a task (main pane + split panes). */
export const selectTaskTabs = (taskId: string | null | undefined) =>
  (s: AppState): Tab[] => (taskId ? (s.tabs[taskId] ?? EMPTY_TABS) : EMPTY_TABS);
export const selectActiveTabId = (taskId: string | null | undefined) =>
  (s: AppState) => (taskId ? s.activeTab[taskId] : undefined);

/** Whether a task lives on a remote server (its project's `server`): its files
 *  are on that box. The panel, editor, git and ⌘P reach them through
 *  termic-server; find in files (local rg) does not. */
export const isTaskOnServer = (s: Pick<AppState, "tasks" | "projects">, taskId: string | null | undefined): boolean => {
  if (!taskId) return false;
  const pid = s.tasks.find(t => t.id === taskId)?.project_id;
  return !!pid && !!s.projects.find(p => p.id === pid)?.server;
};

export const useActiveTask = () => useApp(selectActiveTask);
export const useTaskTabs = (taskId: string | null | undefined) =>
  useApp(selectTaskTabs(taskId));
export const useActiveTabId = (taskId: string | null | undefined) =>
  useApp(selectActiveTabId(taskId));
