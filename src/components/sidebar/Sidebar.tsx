// Left sidebar: traffic-light spacer, toggle, primary nav, projects tree, footer.
// Two layout flavors: full (220px) vs compact (56px, icon-only with tooltips).

import { claimTerminal } from "@/lib/claimTerminal";
import { ThemePicker } from "@/components/ThemePicker";
import { CaffeinateControl } from "./CaffeinateControl";
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type FocusEvent as ReactFocusEvent } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { logWorkState } from "@/lib/workStateLog";
import { useApp, useActiveTabId } from "@/store/app";
import { useRowTabs, useSidebarTabFacts } from "@/store/sidebarTabs";
import { usePrefs, scheduledNavVisible, taskLocationIconShown, newTaskButtonShown } from "@/store/prefs";
import { TaskBranchText } from "@/components/TaskBranchText";
import { Button } from "@/components/ui/Button";
import { Tip } from "@/components/ui/Tooltip";
import { Spinner } from "@/components/ui/Spinner";
import { RemoteSidebarSection, RemoteFooterButton } from "@/components/remote/RemoteMachines";
import { stopRemoteAgent } from "@/components/remote/RemoteTaskView";
import { Sparkles, LayoutGrid, History, Columns3, CalendarClock, ListTodo, FolderPlus, Settings, Plus, MoreHorizontal, Pin, PinOff, Archive, Layers, Moon, Cog, MoreVertical, GitBranch, GitBranchPlus, FolderGit2, ChevronRight, ChevronDown, Bug, Mail, Zap, X, Pencil, Copy, ChevronsDownUp, ChevronsUpDown, Check, AudioWaveform, Radio, SquareChevronRight, CircleStop, Trash2, Folder, FolderMinus, FolderOpen, Megaphone, Keyboard, Activity, Waypoints, Square, Play, GitPullRequest, SlidersHorizontal, CircleDot, Lock, LockOpen, Gauge } from "lucide-react";
import { DropdownRoot, DropdownTrigger, DropdownMenu, DropdownItem, DropdownSeparator, DropdownLabel, DropdownSub, DropdownSubTrigger, DropdownSubContent } from "@/components/ui/Dropdown";
import { ContextMenuRoot, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuLabel, ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent } from "@/components/ui/ContextMenu";
import { ProjectActionsMenuItems, ProjectNewTaskRoot } from "./ProjectActionsMenuItems";
import { NewTabMenuItems } from "@/components/task/NewTabMenuItems";
import { newScratchTab, openOrCreateScopedScratchTab } from "@/lib/scratchTabs";
import { UpdateCard } from "./UpdateCard";
import { CliIcon, CLI_BRAND_COLOR, resolveIconId } from "@/icons/cli";
import { useUI } from "@/store/ui";
import { usePendingTasks } from "@/store/pendingTasks";
import { useIsArchiving } from "@/store/archivingTasks";
import { cn } from "@/lib/utils";
import { justNamed } from "@/lib/autoName";
import { Expand } from "@/components/ui/Expand";
import { useRemote, openNewTaskOnServer } from "@/lib/remote";
import { formatTerminalTitle, lockableTitle } from "@/lib/terminalTitle";
import { requestCloseTab } from "@/lib/closeTab";
import { reportBug } from "@/lib/reportBug";
import { taskRename, taskReorder, taskSetPinned, taskGroupJoin, taskGroupLeave, taskGroupNew, projectRename, openPath, projectReorder, taskSetYolo, projectRemove, projectUpdate, projectSetGroup, procmonOpenWindow, ptyKill } from "@/lib/ipc";
import { copyToClipboard } from "@/lib/clipboard";
import { copyAgentBriefing } from "@/lib/agentBriefing";
import { groupOf, projectSections, projectGroupLabel } from "@/lib/projectGroups";
import { createQuickTask, derivedBranch, type NewTaskMode } from "@/lib/quickTask";
import { selectionWith, useTaskSelection } from "@/store/taskSelection";
import { liveMainAgentTaskIds } from "@/lib/broadcastTargets";
import { placementGroupId, type TaskPlacement } from "@/lib/taskPlacement";
import { withCreateLock } from "@/lib/createLock";
import { confirmAndArchive, confirmAndArchiveMany } from "@/lib/archiveTask";
import { startSpotlight, stopSpotlight } from "@/lib/spotlight";
import { ResizeHandle } from "@/components/ui/ResizeHandle";
import type { Tab, Task, TaskGroup, TerminalTab } from "@/lib/types";
import { agentDisplayName, workDoneCapable } from "@/lib/agents";
import { effectiveSandboxMode, isSandboxEnforced, isTaskCaged } from "@/lib/types";
import { SandboxIcon, sandboxModeText, DockerSandboxIcon } from "@/components/SandboxIcon";
import { TaskRoleKey } from "@/components/secretsUi/RolePicker";
import { TaskLocationIcon } from "@/components/TaskLocationIcon";
import { taskLabel, taskLabelIsBranch, useTaskLabel } from "@/lib/taskLabel";
import { TaskLabelText } from "@/components/TaskLabelText";
import { useProfilesSync } from "@/components/ProfileChip";
import { useProfiles } from "@/store/profiles";
import { accentCss, profileSidebarWashCss } from "@/lib/accents";
import { TaskWorkBadge } from "@/components/TaskWorkBadge";
import { CallBadge } from "@/components/CallBadge";
import { usePhoneTip } from "@/lib/phoneTip";
import { guideNames } from "@/lib/guide/useTip";
import { TaskPrBadge } from "@/components/TaskPrBadge";
import { PlanBadge } from "@/components/task/PlanButton";
import { CredentialsMenuItems } from "./CredentialsMenuItems";
import { GroupActionsMenuItems } from "./GroupActionsMenuItems";
import { ProjectFilterBar, ProjectFilterToggle } from "./ProjectTaskFilter";
import { filterTasks, isFilterActive } from "@/lib/taskFilter";
import { collectTaskProps, collectedText } from "@/lib/tabProps";
import { TaskGroupBlock } from "./TaskGroupBlock";
import { StatusChips } from "./StatusChips";
import { StatusSection } from "./StatusSection";
import { RollupMarks } from "./RollupMarks";
import { BoardFilterBar } from "@/components/views/BoardFilterBar";
import { useTaskQuery } from "@/hooks/useTaskQuery";
import { setTreeFold, treeFoldKey, type TreeFold } from "@/lib/treeFold";
import { SpawnedFromMark, SpawnLinksOverlay } from "./SpawnLinks";
import { crossProjectStrays, flattenSegments, groupColorCss as taskGroupColorCss, groupLabel, layoutTaskList, liveGroups, nextGroupColor } from "@/lib/taskGroups";
import { taskNeedsAttention, taskWorkDone, taskWorking, taskDelegated, taskMarkedUnread } from "@/lib/taskWorkState";
import { delegatedTitle } from "@/lib/delegatedWork";
import { FILE_MANAGER } from "@/lib/openExternal";
import { IS_MAC, kbd } from "@/lib/platform";
import { useSidebarTabDrag } from "./useSidebarTabDrag";
import { useCagedAsks } from "@/lib/cagedAsk";

/** Pick a default name for a freshly-created task (repo-root OR worktree).
 *  Format: "<agent>-N" where N is the next unused index for that CLI among
 *  ALL of the project's existing rows. "shell" → "terminal". The user can
 *  edit before pressing Enter.
 *
 *  Repo-root and worktree rows share one counter on purpose: they share a
 *  namespace (a worktree's branch derives from its name, and the sidebar
 *  rejects a duplicate name either way), so counting only one kind hands
 *  out a name the other kind already took. */
function defaultTaskName(cli: string, taskList: Task[]): string {
  const slug = cli === "shell" ? "terminal" : cli.toLowerCase();
  const prefix = `${slug}-`;
  const used = new Set<number>();
  for (const w of taskList) {
    if (w.name === slug) { used.add(1); continue; }
    if (!w.name.startsWith(prefix)) continue;
    const tail = w.name.slice(prefix.length);
    const n = Number(tail);
    if (Number.isInteger(n) && n > 0) used.add(n);
  }
  let n = 1;
  while (used.has(n)) n += 1;
  return `${slug}-${n}`;
}

// Group folder accent resolution. Shared with profiles (GH #280) and therefore
// lifted into @/lib/accents; the alias below keeps this file's call sites
// reading the way they always did. (The palette itself, GROUP_COLORS, moved
// with the swatch row into GroupActionsMenuItems.)
const groupColorCss = accentCss;

// `compact` is normally read from the store, but the Arc-style hover reveal
// (App.tsx) renders TWO instances at once: the 56px icon rail (`compact`)
// plus a full-width overlay (`compact={false}`) that slides in on hover. The
// optional prop lets that overlay force full mode regardless of the store.
export function Sidebar({ compact: compactProp }: { compact?: boolean } = {}) {
  const { t } = useTranslation("sidebar");
  const compactStore = useApp(s => s.compactSidebar);
  const compact = compactProp ?? compactStore;
  const openSettings = useApp(s => s.openSettings);
  // Whether the compact rail's list has more below the fold. Written only when
  // it FLIPS, so scrolling costs no re-render of the sidebar per frame.
  const projectsScrollRef = useRef<HTMLDivElement | null>(null);
  const [moreBelow, setMoreBelow] = useState(false);
  // The floating update card's height, padded under the project list.
  const [updateSlot, setUpdateSlot] = useState<HTMLDivElement | null>(null);
  const [updateH, setUpdateH] = useState(0);
  useEffect(() => {
    if (!updateSlot) return;
    const ro = new ResizeObserver(() => setUpdateH(updateSlot.offsetHeight));
    ro.observe(updateSlot);
    return () => ro.disconnect();
  }, [updateSlot]);
  useEffect(() => {
    const el = projectsScrollRef.current;
    if (!el || !compact) { setMoreBelow(false); return; }
    const check = () => {
      const more = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
      setMoreBelow(prev => (prev === more ? prev : more));
    };
    check();
    el.addEventListener("scroll", check, { passive: true });
    const ro = new ResizeObserver(check);
    ro.observe(el);
    // The list grows without the scroller resizing (a task or project added),
    // which only a child-list observer sees. `check` is O(1) and writes
    // nothing unless the answer flips.
    const mo = new MutationObserver(check);
    mo.observe(el, { childList: true, subtree: true });
    return () => { el.removeEventListener("scroll", check); ro.disconnect(); mo.disconnect(); };
  }, [compact]);
  // GH #280: keeps this window's registry view fresh, and decides whether the
  // strip exists at all.
  useProfilesSync();
  const projects = useApp(s => s.projects);
  const sidebarWidth = useApp(s => s.sidebarWidth);
  const setSidebarWidth = useApp(s => s.setSidebarWidth);
  const tasks = useApp(s => s.tasks);
  const activeTask = useApp(s => s.activeTaskId);
  const setActive = useApp(s => s.setActiveTask);
  const setView = useApp(s => s.setView);
  // Esc ends a task multi-selection. Listening only while there is one, in
  // the capture phase (a focused terminal stops the key before it bubbles to
  // the window), and without preventDefault, so Esc still reaches whatever
  // has focus.
  const hasTaskSelection = useTaskSelection(s => s.ids.length > 0);
  useEffect(() => {
    if (!hasTaskSelection) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") useTaskSelection.getState().clear(); };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hasTaskSelection]);
  // An archived or deleted task leaves the selection, or a right-click on
  // the last row still selected would open the selection menu for one.
  useEffect(() => {
    if (!hasTaskSelection) return;
    useTaskSelection.getState().prune(new Set(tasks.filter(t => !t.archived).map(t => t.id)));
  }, [tasks, hasTaskSelection]);
  const currentView = useApp(s => s.view.page);
  // NOT the `tabs` map: that re-rendered the whole sidebar, every row with
  // it, on each `lastOutputAt` stamp of each streaming terminal. The body
  // reads only these per-task facts (src/store/sidebarTabs.ts); rows
  // subscribe to their own tabs.
  const tabFacts = useSidebarTabFacts();
  const agents = useApp(s => s.agents);
  const taskFilters = useUI(s => s.taskFilters);
  const setTaskFilterText = useUI(s => s.setTaskFilterText);
  const toggleTaskFilterBell = useUI(s => s.toggleTaskFilterBell);
  const mountedTasks = useApp(s => s.mountedTasks);
  const loadAll = useApp(s => s.loadAll);
  const openNewProject = useUI(s => s.openNewProject);
  const openNewTask = useUI(s => s.openNewTask);
  const collapsedProjects = useApp(s => s.collapsedProjects);
  const collapsedGroups = useApp(s => s.collapsedGroups);
  const collapsedTaskGroups = useApp(s => s.collapsedTaskGroups);
  const groupColors = useApp(s => s.groupColors);
  const setGroupColor = useApp(s => s.setGroupColor);
  const setAllTasksCollapsed = useApp(s => s.setAllTasksCollapsed);
  const setAllGroupsCollapsed = useApp(s => s.setAllGroupsCollapsed);
  // Tasks mid-creation (GH #242): no real Task yet, so they can't come from
  // `tasks` above — rendered as synthetic rows in the same list, filtered by
  // project inside renderProject below (a plain object filter, not a hook
  // call, since renderProject runs per-project inside a loop).
  const pendingTasksById = usePendingTasks(s => s.pending);
  const pendingTaskList = Object.values(pendingTasksById);
  // (agents subscription lives inside ProjectActionsMenuItems now —
  // Sidebar itself doesn't need the registry.)

  // If the user disabled the settled highlight (Settings → Notifications),
  // isWorkDone() below returns false and the rollup dots stay calm
  // regardless of agent activity.
  const settledHighlight = usePrefs(s => s.settledHighlight);
  const branchPrefix = usePrefs(s => s.branchPrefix);
  const taskExpandMode = usePrefs(s => s.taskExpandMode);
  const setTaskExpandMode = usePrefs(s => s.setTaskExpandMode);
  const hideInactiveProjects = usePrefs(s => s.hideInactiveProjects);
  const setHideInactiveProjects = usePrefs(s => s.setHideInactiveProjects);
  const showStatusSection = usePrefs(s => s.showStatusSection);
  const uppercaseNames = usePrefs(s => s.uppercaseNames);
  const setUppercaseNames = usePrefs(s => s.setUppercaseNames);
  const taskLocationIcon = usePrefs(s => s.taskLocationIcon);
  const setTaskLocationIcon = usePrefs(s => s.setTaskLocationIcon);
  const taskBranchName = usePrefs(s => s.taskBranchName);
  const setTaskBranchName = usePrefs(s => s.setTaskBranchName);
  const taskPrBadge = usePrefs(s => s.taskPrBadge);
  const setTaskPrBadge = usePrefs(s => s.setTaskPrBadge);
  const planBadgeMode = usePrefs(s => s.planBadge);
  const setPlanBadge = usePrefs(s => s.setPlanBadge);
  const showBoard = usePrefs(s => s.showBoard);
  const showTodos = usePrefs(s => s.showTodos);
  const scheduledNav = usePrefs(s => s.scheduledNav);
  const newTaskButtonMode = usePrefs(s => s.newTaskButton);
  const setNewTaskButton = usePrefs(s => s.setNewTaskButton);
  // The New task row's labels are the Settings page's (same pref).
  const { t: tSettings } = useTranslation("settings");
  // A server project sits in REMOTE, whose own display menu says whether its
  // New task row shows (RemoteMachines.tsx RemoteDisplayMenu).
  const remoteNewTask = usePrefs(s => s.remoteDisplay.newTask);
  // A boolean out of the selector, so a task write that leaves the answer
  // alone re-renders nothing here.
  const hasSchedule = useApp(s => s.tasks.some(x => !!x.schedule && !x.archived));
  const showScheduled = scheduledNavVisible(scheduledNav, hasSchedule);
  // The profile's accent carried down from the title bar, opt-in. Selected as
  // the finished CSS string (or undefined) so the sidebar re-renders only when
  // the colour itself changes, not on every profile-store touch.
  const sidebarWashOn = usePrefs(s => s.profileSidebarWash);
  const sidebarWash = useProfiles(s => {
    if (!sidebarWashOn) return undefined;
    const me = s.profiles.find(p => p.slug === s.current);
    return profileSidebarWashCss(me?.accent, s.profiles.length > 0);
  });
  const setShowStatusSection = usePrefs(s => s.setShowStatusSection);
  // Temporary, non-persisted reveal of the hidden inactive projects. Reset
  // whenever the hide pref flips off so the "Show N inactive" row starts
  // collapsed next time the user re-enables hiding.
  const [showInactive, setShowInactive] = useState(false);

  // The sidebar's filter bar (docs/ui.md "The sidebar's filter bar"): the
  // board's bar and query engine over every task the tree lists. Absent on
  // the icon rail, so a query typed in the full sidebar filters nothing
  // there, and neither does a menu left open when ⌘B folded the bar away.
  // With no query every subscription below holds a constant (useTaskQuery),
  // so this costs the body nothing.
  const sidebarQuery = useUI(s => s.sidebarQuery);
  const setSidebarQuery = useUI(s => s.setSidebarQuery);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const queryText = compact ? "" : sidebarQuery;
  const filterWorkingIndicator = usePrefs(s => s.workingIndicator);
  const filterAttentionIndicator = usePrefs(s => s.attentionIndicator);
  const filterWorkPrefs = useMemo(
    () => ({ settledHighlight, workingIndicator: filterWorkingIndicator, attentionIndicator: filterAttentionIndicator }),
    [settledHighlight, filterWorkingIndicator, filterAttentionIndicator],
  );
  // What the tree can list: unarchived, in a project of this profile.
  const queryLiveTasks = useMemo(() => {
    const ids = new Set(projects.map(p => p.id));
    return tasks.filter(w => !w.archived && ids.has(w.project_id));
  }, [tasks, projects]);
  const taskQuery = useTaskQuery({
    text: queryText, menuOpen: !compact && filterMenuOpen, live: queryLiveTasks, workPrefs: filterWorkPrefs, facts: tabFacts,
  });
  /** Ids the query lets through, or null while nothing is filtering. */
  const queryMatchIds = useMemo(
    () => (taskQuery.filtering ? new Set(queryLiveTasks.filter(taskQuery.matches).map(w => w.id)) : null),
    [taskQuery.filtering, taskQuery.matches, queryLiveTasks],
  );
  const queryOn = queryMatchIds !== null;
  // While filtering, matching projects, folders and task groups render open
  // whatever their stored fold says: results behind a chevron read as
  // "nothing matched". Their chevrons still work, through the throwaway
  // folds every write reaches via setTreeFold, so a filter never rewrites
  // the user's layout and clearing it puts every fold back as it was.
  const queryFolds = useUI(s => s.sidebarQueryFolds);
  /** A fold as the tree draws it: the throwaway one while the query filters
   *  (open unless folded during this query), else `stored`. */
  const foldOf = (kind: TreeFold, id: string, stored: boolean) =>
    queryOn ? queryFolds[treeFoldKey(kind, id)] === true : stored;
  // Expand / collapse all: folders go through setTreeFold like every other
  // fold, so under a query they fold the throwaway way too.
  const setAllFolders = (folded: boolean) => {
    if (!queryOn) { setAllGroupsCollapsed(folded); return; }
    for (const g of new Set(projects.map(groupOf))) if (g) setTreeFold("folder", g, folded, compact);
  };
  /** A project's or a task group's Expand / Collapse all: the same two
   *  writes as the view menu's, narrowed to these tasks and groups. Task
   *  rows have no throwaway fold, so under a query they are left alone. */
  const setSubtreeFolded = (taskIds: string[], groupIds: string[], folded: boolean) => {
    if (!queryOn) useApp.getState().setTasksCollapsed(taskIds, folded);
    for (const g of groupIds) setTreeFold("taskGroup", g, folded, compact);
  };

  /** Build a mailto: URL with prefilled subject + body and hand it to
   *  the OS's default mail handler via `open_path` (the same Rust
   *  command the Open button uses for preview URLs — it shells out to
   *  macOS `open`, which DTRT for mailto: too).
   *
   *  `open` always exits 0 once it hands the URL to *some* app, even
   *  when that app can't do anything useful with a mailto: link — on
   *  macOS the mailto: scheme handler in LaunchServices isn't tied to
   *  the "default email reader" setting, and can end up pointing at a
   *  browser (e.g. Chrome) instead of Mail/Outlook, which just opens a
   *  blank tab (#103). There's no reliable way to detect that failure
   *  from here, so always copy the address too: whatever mailto: does,
   *  the user still walks away with contact@termic.dev in hand. */
  const openMailto = (to: string, subject: string, body: string) => {
    const url = `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    openPath(url).catch(() => {});
    copyToClipboard(to, to);
  };
  /** True if ANY tab in the task just transitioned to settled/idle
   *  (work-done signal — agent stopped producing output, waiting on
   *  user). Gated on the same `settledHighlight` pref so the check
   *  disappears entirely when the user disables the work-done UI. */
  const isWorkDone = (taskId: string) =>
    settledHighlight && !!tabFacts[taskId]?.done;
  // Distinct from work-done: the agent is explicitly blocked on the
  // user (Gemini ✋ Action Required, Codex Waiting, OSC 1337
  // RequestAttention). Different sidebar icon (bell vs check).
  const needsAttention = (taskId: string) => !!tabFacts[taskId]?.attention;

  // Inline rename state for PROJECTS and GROUPS (for groups, `id` is the
  // group NAME — groups are derived from Project.group labels and have no
  // id). Task rename is managed inside TaskRow so it can co-exist with
  // per-tab rename state.
  const [renaming, setRenaming] = useState<{ kind: "proj" | "group"; id: string; value: string } | null>(null);
  // Radix menus close AFTER onSelect and asynchronously restore focus to the
  // trigger; autoFocus on the freshly-mounted input loses that race (worse for
  // groups, whose header is focusable and reclaims it). Re-focus + select on
  // the next two frames to land after Radix's restore tick. Same workaround as
  // the task rename input (see TaskRow). Keyed on which rename so switching
  // targets re-focuses, but typing (value change) doesn't re-select.
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!renaming) return;
    let cancelled = false;
    const r1 = requestAnimationFrame(() => {
      const r2 = requestAnimationFrame(() => {
        if (cancelled) return;
        // Focus + select unconditionally (same as PendingRepoRootRow's
        // name prompt): when the rename starts AFTER the menu's
        // focus-restore already settled (e.g. new-group, where async IPC
        // delays setRenaming), autoFocus wins — but the suggested name
        // must still be selected so typing replaces it.
        const el = renameInputRef.current;
        if (el) { el.focus(); el.select(); }
      });
      if (cancelled) cancelAnimationFrame(r2);
    });
    return () => { cancelled = true; cancelAnimationFrame(r1); };
  }, [renaming?.kind, renaming?.id]);
  // Project whose `+` dropdown is currently open. Used to keep the row
  // visually "hovered" (bg + Cog visible) while the menu is open;
  // otherwise the menu trigger looks like it un-selected its parent.
  const [menuOpenProjectId, setMenuOpenProjectId] = useState<string | null>(null);
  // Projects whose filter bar the user opened (GH #324), valued by a counter
  // that bumps on every open so the bar's input re-takes focus.
  const [filterInputs, setFilterInputs] = useState<Record<string, number>>({});
  // a sidebar query closes every open bar: one holding a filter comes back on
  // its own when the query clears (it is still set), an empty one has nothing
  // to come back for
  useEffect(() => {
    if (queryOn) setFilterInputs(prev => Object.keys(prev).length === 0 ? prev : {});
  }, [queryOn]);
  // Inline name-prompt state for repo-root task creation. When the
  // user picks an agent from the project's `+` menu, we stash the choice
  // here and render a focused input row under the project — Enter creates
  // the task with the typed name, Esc cancels. This is the
  // low-friction alternative to a modal dialog.
  // Inline "new task" name prompt. For a worktree it also carries the
  // auto-derived (but editable) branch; `branchEdited` freezes auto-derive
  // once the user touches the branch field.
  const [pendingRepoRoot, setPendingRepoRoot] =
    useState<{
      projectId: string;
      cli: string;
      mode: NewTaskMode;
      value: string;
      /** #512: the name an empty box creates with (`claude-1`), which the
       *  task then replaces with its first prompt or its agent's title. */
      fallback: string;
      branch: string;
      branchEdited: boolean;
      /** Asked for from a task row or a group caption: the prompt draws in
       *  that slot and the task is created there. */
      place?: TaskPlacement;
    } | null>(null);
  // The task row's "New task above/below" and the group caption's "New task"
  // open the same inline prompt as the project's `+`. Rows are memoized and
  // live outside this component, so they reach it through a context holding
  // one stable function.
  const startInlineNewTaskRef = useRef<StartInlineNewTask>(() => {});
  startInlineNewTaskRef.current = (projectId, cli, mode, place) => {
    setTreeFold("project", projectId, false, compact);
    // The prompt draws inside the group, so a folded one has to open first.
    // Not a stray's raw group: that caption lives in another project.
    const groupId = place ? placementGroupId(tasks, place) : undefined;
    if (groupId) setTreeFold("taskGroup", groupId, false, compact);
    const fallback = defaultTaskName(cli, tasks.filter(w => w.project_id === projectId && !w.archived));
    setPendingRepoRoot({
      projectId,
      cli,
      mode,
      // A terminal has no agent to name it: it keeps its old prefilled name.
      value: cli === "shell" ? fallback : "",
      fallback,
      branch: mode === "worktree" ? derivedBranch(fallback, branchPrefix) : "",
      branchEdited: false,
      place,
    });
  };
  const startInlineNewTask = useCallback<StartInlineNewTask>(
    (...args) => startInlineNewTaskRef.current(...args), []);
  // Guards the inline commit against a double Enter while the (multi-second)
  // create IPC is in flight — otherwise two tasks / a swallowed error.
  const inlineCreatingRef = useRef(false);
  // Drag-to-reorder PROJECTS. Pointer-event based (WKWebView's HTML5
  // DnD is unreliable in Tauri). The row physically moves during the
  // drag — we mutate the live `projects` order in the app store on
  // every pointermove, so the item being dragged actually shifts
  // past siblings instead of just showing a drop-target ring.
  //
  // CRITICAL: pointermove + pointerup listeners go on `document`,
  // NOT the per-row React element. When the array reorders mid-drag,
  // React detaches + reattaches the moved DOM node, which kills any
  // pointer capture held on it — subsequent moves fire on whatever
  // element sits under the cursor, and per-row handlers bail because
  // they check `armed.id !== p.id`. Document-level listeners survive
  // every reorder.
  //
  // Flow:
  //   onPointerDown (per-row) → arm dragArmed.current + add document
  //     pointermove/pointerup listeners
  //   document pointermove past 4px → enter dragging
  //   document pointermove while dragging → hit-test, splice store
  //   document pointerup → IPC project_reorder + clean up listeners
  const [dragProjectId, setDragProjectId] = useState<string | null>(null);
  // translateY applied to the dragged header so it follows the cursor (the
  // smooth feel, same as the prompt library); the list still reorders live.
  const [dragTy, setDragTy] = useState(0);
  const dragArmed = useRef<
    { id: string; x: number; y: number; started: boolean; grabOffsetY: number; appliedTy: number; pointerY: number; origGroup: string; fromFold: boolean } | null
  >(null);
  const dragListenersRef = useRef<{ move: (e: PointerEvent) => void; up: (e: PointerEvent) => void } | null>(null);
  // Folder header the cursor is currently over while dragging a project —
  // "drop INTO this group". State drives the header highlight; the ref is
  // what the document-level pointerup reads (the listener closure would
  // otherwise see a stale state value).
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);
  const dragOverGroupRef = useRef<string | null>(null);
  // Clicking a group header to dismiss its open rename input must NOT also
  // toggle collapse: the input's blur (→ commitRename → renaming=null) fires
  // on mousedown, BEFORE the click event, so a state check in onClick sees
  // rename already closed. Captured on pointerdown instead, when the input
  // is still mounted. Also set after a completed group drag so the click
  // that follows pointerup doesn't collapse the folder that was just moved.
  const suppressGroupToggle = useRef(false);

  // ── Task drag-to-reorder ──────────────────────────────────────────────
  // Same document-level pointer pattern as project rows (see the long note
  // above for why the listeners can't live on the row), with one difference
  // that shapes the whole hit-test: a task NEVER leaves its project. Only
  // sibling rows are candidates, so a cursor dragged over another project
  // finds no midpoint below it and the row simply clamps to the top or
  // bottom of its own list instead of defecting.
  //
  // Persistence differs from projects too: projects.json is one array whose
  // order IS the order, while tasks are a file each, so the drop writes an
  // explicit index per task via `task_reorder`.
  // Every row the drag carries: the grabbed one, or the whole multi-selection
  // it belongs to (src/store/taskSelection.ts). They move as one run.
  const [dragTaskIds, setDragTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dragTaskTy, setDragTaskTy] = useState(0);
  const taskDragArmed = useRef<
    { id: string; ids: string[]; projectId: string; x: number; y: number; started: boolean; grabOffsetY: number; appliedTy: number; pointerY: number; origGroups: Map<string, string | null> } | null
  >(null);
  // Task GROUP the dragged row is over (src/lib/taskGroups.ts). `undefined`
  // until the drag has hit-tested once, so a drag that never moved keeps its
  // own group; `null` = outside every group block. The row wears this group
  // while dragging, so the block grows and shrinks under it before the drop
  // commits a join or a leave. Mirrored in a ref for endTaskDrag, which runs
  // from a document listener holding a stale closure.
  const [dragTaskGroup, setDragTaskGroupState] = useState<TaskGroup | null | undefined>(undefined);
  const dragTaskGroupRef = useRef<TaskGroup | null | undefined>(undefined);
  const setDragTaskGroup = (g: TaskGroup | null | undefined) => {
    dragTaskGroupRef.current = g;
    setDragTaskGroupState(g);
  };
  // Pre-link data: a group spanning projects draws its lone members as plain
  // rows (taskGroups.ts crossProjectStrays).
  const groupStrays = useMemo(() => crossProjectStrays(tasks), [tasks]);
  const groupFor = (t: Task): TaskGroup | null =>
    dragTaskIds.has(t.id) && dragTaskGroup !== undefined
      ? dragTaskGroup
      : groupStrays.has(t.id) ? null : t.group ?? null;
  const taskDragListenersRef = useRef<{ move: (e: PointerEvent) => void; up: (e: PointerEvent) => void } | null>(null);
  // A completed drop still fires a click on the row (pointerup lands on the
  // same element), which would activate the task the user only meant to
  // move. Set on drop; consumed by the row's click handler, and cleared on a
  // timer regardless (see endTaskDrag) for the drops whose click never lands.
  const taskClickSuppressed = useRef(false);

  const computeTaskTy = (clientY: number): number => {
    const armed = taskDragArmed.current;
    const el = armed && dragRoot().querySelector<HTMLElement>(`[data-sidebar-task-id="${CSS.escape(armed.id)}"]`);
    if (!armed || !el) return 0;
    const layoutTop = el.getBoundingClientRect().top - armed.appliedTy;
    const ty = (clientY - armed.grabOffsetY) - layoutTop;
    armed.appliedTy = ty;
    return ty;
  };

  const endTaskDrag = (commit: boolean) => {
    const ls = taskDragListenersRef.current;
    if (ls) {
      document.removeEventListener("pointermove", ls.move);
      document.removeEventListener("pointerup", ls.up);
      document.removeEventListener("pointercancel", ls.up);
      taskDragListenersRef.current = null;
    }
    const armed = taskDragArmed.current;
    const wasStarted = armed?.started ?? false;
    const target = dragTaskGroupRef.current;
    taskDragArmed.current = null;
    setDragTaskIds(new Set());
    setDragTaskTy(0);
    setDragTaskGroup(undefined);
    if (commit && wasStarted && armed) {
      taskClickSuppressed.current = true;
      // Clear on the next tick whether or not the click lands: `click` fires
      // on the common ancestor of down and up, so releasing over another
      // project (or off the window) never reaches the row's handler, and a
      // flag left standing would swallow the user's NEXT click on any task —
      // one ref is shared by every row. Same pattern as suppressGroupToggle.
      setTimeout(() => { taskClickSuppressed.current = false; }, 0);
      // Only this project's visible rows: task_reorder numbers exactly the
      // ids it is handed, so passing the whole task list would stamp an
      // order on every other project too.
      //
      // A changed task group is applied to the store FIRST, in the same
      // update the drag state clears in, so the row stays where it was
      // dropped instead of snapping back to its old group for the frames
      // until the IPC round-trip lands. The ids are then taken in DISPLAY
      // order (groups gathered into blocks), so what is stored is what the
      // user saw.
      const moved = target === undefined ? [] : armed.ids.filter(id => (target?.id ?? null) !== armed.origGroups.get(id));
      const joining = moved.length > 0;
      let all = useApp.getState().tasks;
      if (joining) {
        all = all.map(t => (moved.includes(t.id) ? { ...t, group: target ?? undefined } : t));
        useApp.setState({ tasks: all });
      }
      const projectRows = all.filter(t => t.project_id === armed.projectId && !t.archived);
      const finalIds = flattenSegments(layoutTaskList(projectRows)).map(t => t.id);
      const reorder = taskReorder(finalIds);
      if (joining) {
        // Join through a LIVE member, not the group id: that is the lead's
        // task id, and the lead may be archived or gone entirely.
        // In THIS project: a group that spans projects from before groups stayed
        // in one has members elsewhere, and Rust refuses a join across.
        // A member this drop does not move (a carried row already in the
        // group counts), so every moved row joins through the same one.
        const via = target && all.find(t => t.group?.id === target.id && !moved.includes(t.id) && !t.archived && t.project_id === armed.projectId)?.id;
        // Dropped into a collapsed group: open it, or the task you just
        // placed disappears from view the moment you let go.
        if (target) setTreeFold("taskGroup", target.id, false, compact);
        // AFTER the reorder, not beside it: task_reorder re-saves every task
        // whose order moved, the dropped one included, from a list it loaded
        // before the join landed, so a concurrent join could be written and
        // then overwritten with the old group. Lost on the Windows runner.
        void reorder.catch(() => {})
          .then(async () => {
            for (const id of moved) {
              try {
                if (!target) await taskGroupLeave(id);
                else if (via) await taskGroupJoin(id, via);
              } catch { /* the reload shows what landed */ }
            }
          })
          .then(() => useApp.getState().loadAll());
      } else {
        reorder.catch(() => { void useApp.getState().loadAll(); });
      }
    }
  };

  const onTaskDragPointerMove = (e: PointerEvent) => {
    const armed = taskDragArmed.current;
    if (!armed) return;
    if (!armed.started) {
      const dx = e.clientX - armed.x;
      const dy = e.clientY - armed.y;
      if (dx * dx + dy * dy < 16) return;
      armed.started = true;
      setDragTaskIds(new Set(armed.ids));
    }
    // Stashed for the post-reorder re-anchor effect, which has no event to
    // read the cursor from. Set BEFORE the hit-test, which has early returns.
    armed.pointerY = e.clientY;
    setDragTaskTy(computeTaskTy(e.clientY));
    const dragId = armed.id;
    const carried = new Set(armed.ids);
    const all = useApp.getState().tasks;
    if (!all.some(t => t.id === dragId)) return;

    // Candidates are this project's OTHER visible rows, in document order.
    // First midpoint below the cursor wins; none = past the last sibling,
    // so the row lands at the bottom of its own project.
    const rows = Array.from(dragRoot().querySelectorAll<HTMLElement>("[data-sidebar-task-id]"))
      .filter(el => el.dataset.sidebarTaskProjectId === armed.projectId && !carried.has(el.dataset.sidebarTaskId!));
    let beforeId: string | null = null;
    for (const el of rows) {
      const r = el.getBoundingClientRect();
      if (e.clientY < (r.top + r.bottom) / 2) { beforeId = el.dataset.sidebarTaskId!; break; }
    }

    const rest = all.filter(t => !carried.has(t.id));
    let insertAt: number;
    if (beforeId) {
      insertAt = rest.findIndex(t => t.id === beforeId);
      if (insertAt === -1) return;
    } else {
      // Index just past this project's last visible row in the GLOBAL array
      // — the sidebar filters one shared list, so the dragged task has to
      // stay inside its own project's span of it.
      let last = -1;
      rest.forEach((t, i) => { if (t.project_id === armed.projectId && !t.archived) last = i; });
      insertAt = last + 1;
    }
    const next = [...rest];
    next.splice(insertAt, 0, ...all.filter(t => carried.has(t.id)));
    hitTestTaskGroup(e.clientY, armed.projectId, dragId);
    if (next.every((t, i) => t.id === all[i].id)) return; // no visible change
    useApp.setState({ tasks: next });
  };

  // Which of this project's drawn group blocks the cursor is inside, the
  // header included. Stable at the edges without hysteresis: inside a block
  // the row becomes a member, which keeps the block under the cursor; past
  // its edge the row leaves, which shrinks the block further away.
  const hitTestTaskGroup = (clientY: number, projectId: string, dragId: string) => {
    let hit: string | null = null;
    for (const el of Array.from(dragRoot().querySelectorAll<HTMLElement>("[data-task-group-id]"))) {
      if (el.dataset.taskGroupProjectId !== projectId) continue;
      const r = el.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) { hit = el.dataset.taskGroupId!; break; }
    }
    if (hit === (dragTaskGroupRef.current === undefined ? undefined : dragTaskGroupRef.current?.id ?? null)) return;
    // The lead's copy is the canonical one (layoutTaskList's rule); any
    // other member's is identical unless a write is mid-flight.
    const all = useApp.getState().tasks;
    const g = hit === null
      ? null
      : (all.find(t => t.id === hit && t.group?.id === hit) ?? all.find(t => t.id !== dragId && t.group?.id === hit))?.group ?? null;
    setDragTaskGroup(g);
  };

  // ── Task GROUP block drag-to-reorder ──────────────────────────────────
  // The task-level twin of the project folder drag below: grab a group's
  // caption and the whole block moves through its project's rows as one
  // contiguous run. Top-level boundaries only (loose rows and OTHER blocks),
  // since a block never nests; like a task, it never leaves its project.
  const [dragBlockId, setDragBlockId] = useState<string | null>(null);
  const [dragBlockTy, setDragBlockTy] = useState(0);
  const blockDragArmed = useRef<
    { groupId: string; projectId: string; x: number; y: number; started: boolean; grabOffsetY: number; appliedTy: number; pointerY: number } | null
  >(null);
  const blockDragListenersRef = useRef<{ move: (e: PointerEvent) => void; up: (e: PointerEvent) => void } | null>(null);
  const blockClickSuppressed = useRef(false);
  const blockSel = (a: { groupId: string; projectId: string }) =>
    `[data-task-group-id="${CSS.escape(a.groupId)}"][data-task-group-project-id="${CSS.escape(a.projectId)}"]`;

  const computeBlockTy = (clientY: number): number => {
    const armed = blockDragArmed.current;
    const el = armed && dragRoot().querySelector<HTMLElement>(blockSel(armed));
    if (!armed || !el) return 0;
    const layoutTop = el.getBoundingClientRect().top - armed.appliedTy;
    const ty = (clientY - armed.grabOffsetY) - layoutTop;
    armed.appliedTy = ty;
    return ty;
  };

  const endBlockDrag = (commit: boolean) => {
    const ls = blockDragListenersRef.current;
    if (ls) {
      document.removeEventListener("pointermove", ls.move);
      document.removeEventListener("pointerup", ls.up);
      document.removeEventListener("pointercancel", ls.up);
      blockDragListenersRef.current = null;
    }
    const armed = blockDragArmed.current;
    blockDragArmed.current = null;
    setDragBlockId(null);
    setDragBlockTy(0);
    if (commit && armed?.started) {
      // The drop's trailing click lands on the caption, which toggles now:
      // swallow it, and clear on the next tick for the drops whose click
      // never arrives (same pattern as the task row drag).
      blockClickSuppressed.current = true;
      setTimeout(() => { blockClickSuppressed.current = false; }, 0);
      // Display order, as the task drop does: what is stored is what was seen.
      const projectRows = useApp.getState().tasks.filter(t => t.project_id === armed.projectId && !t.archived);
      taskReorder(flattenSegments(layoutTaskList(projectRows)).map(t => t.id))
        .catch(() => { void useApp.getState().loadAll(); });
    }
  };

  const onBlockDragPointerMove = (e: PointerEvent) => {
    const armed = blockDragArmed.current;
    if (!armed) return;
    if (!armed.started) {
      const dx = e.clientX - armed.x;
      const dy = e.clientY - armed.y;
      if (dx * dx + dy * dy < 16) return;
      armed.started = true;
      setDragBlockId(armed.groupId);
    }
    armed.pointerY = e.clientY;
    setDragBlockTy(computeBlockTy(e.clientY));
    const { groupId, projectId } = armed;
    const all = useApp.getState().tasks;
    const inBlock = (t: Task) => t.project_id === projectId && !t.archived && t.group?.id === groupId;
    const members = all.filter(inBlock);
    if (members.length === 0) return;
    const rest = all.filter(t => !inBlock(t));
    // Loose rows and other blocks of THIS project, in document order; the
    // first midpoint below the cursor is the slot.
    const boundaries = Array.from(
      dragRoot().querySelectorAll<HTMLElement>("[data-sidebar-task-id], [data-task-group-id]"),
    ).filter(el => el.dataset.taskGroupId !== undefined
      ? el.dataset.taskGroupProjectId === projectId && el.dataset.taskGroupId !== groupId
      : el.dataset.sidebarTaskProjectId === projectId && !el.closest("[data-task-group-id]"));
    let beforeId: string | null = null;
    for (const el of boundaries) {
      const r = el.getBoundingClientRect();
      if (e.clientY < (r.top + r.bottom) / 2) {
        beforeId = el.dataset.taskGroupId !== undefined
          ? rest.find(t => t.project_id === projectId && !t.archived && t.group?.id === el.dataset.taskGroupId)?.id ?? null
          : el.dataset.sidebarTaskId!;
        break;
      }
    }
    let insertAt = beforeId ? rest.findIndex(t => t.id === beforeId) : -1;
    if (insertAt === -1) {
      // Past the last slot: just after this project's last visible row.
      let last = -1;
      rest.forEach((t, i) => { if (t.project_id === projectId && !t.archived) last = i; });
      insertAt = last + 1;
    }
    const next = [...rest.slice(0, insertAt), ...members, ...rest.slice(insertAt)];
    if (next.every((t, i) => t === all[i])) return;
    useApp.setState({ tasks: next });
  };

  const onBlockDragPointerDown = (e: React.PointerEvent, groupId: string, projectId: string) => {
    if (compact || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, a, [data-no-drag], [role="menu"], [role="dialog"]')) return;
    const el = e.currentTarget.closest<HTMLElement>("[data-task-group-id]");
    blockDragArmed.current = {
      groupId, projectId, x: e.clientX, y: e.clientY, started: false,
      grabOffsetY: e.clientY - (el ?? (e.currentTarget as HTMLElement)).getBoundingClientRect().top,
      appliedTy: 0, pointerY: e.clientY,
    };
    const onUp = () => endBlockDrag(true);
    blockDragListenersRef.current = { move: onBlockDragPointerMove, up: onUp };
    document.addEventListener("pointermove", onBlockDragPointerMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
  };

  const onTaskDragPointerDown = (e: React.PointerEvent, w: Task) => {
    if (compact) return;
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    // Same bail-out set as the project header: real controls, plus anything
    // inside a portaled Radix menu/dialog (those bubble synthetic pointer
    // events back up the React tree to this row).
    if (target.closest('button, input, a, [data-no-drag], [role="menu"], [role="dialog"]')) return;
    // Grabbing a row of a multi-selection carries the whole selection, in
    // its display order (the order the rows will keep once they are one run).
    const sel = selectionWith(w.id);
    const all = useApp.getState().tasks;
    const ids = sel ? all.filter(t => sel.includes(t.id) && !t.archived).map(t => t.id) : [w.id];
    taskDragArmed.current = {
      id: w.id, ids, projectId: w.project_id, x: e.clientX, y: e.clientY, started: false,
      grabOffsetY: e.clientY - (e.currentTarget as HTMLElement).getBoundingClientRect().top,
      appliedTy: 0, pointerY: e.clientY,
      origGroups: new Map(ids.map(id => [id, all.find(t => t.id === id)?.group?.id ?? null])),
    };
    const onUp = () => endTaskDrag(true);
    taskDragListenersRef.current = { move: onTaskDragPointerMove, up: onUp };
    document.addEventListener("pointermove", onTaskDragPointerMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
  };
  // Rows are memoized (TaskRowSlot), and a handler re-created per render
  // would defeat that for every row on every sidebar render. One stable
  // function that calls whatever the last committed render built.
  const taskDragPointerDownRef = useRef(onTaskDragPointerDown);
  useLayoutEffect(() => { taskDragPointerDownRef.current = onTaskDragPointerDown; });
  const onTaskDragPointerDownStable = useCallback(
    (e: React.PointerEvent, w: Task) => taskDragPointerDownRef.current(e, w), []);

  // ── Group header drag-to-reorder ──────────────────────────────────────
  // Same pointer pattern as project rows, but the unit is the whole folder:
  // its members move through the array as one contiguous block (labels
  // never change), and the section container follows the cursor.
  const [dragGroupName, setDragGroupName] = useState<string | null>(null);
  const [dragGroupTy, setDragGroupTy] = useState(0);
  const groupDragArmed = useRef<
    { name: string; x: number; y: number; started: boolean; grabOffsetY: number; appliedTy: number; pointerY: number } | null
  >(null);
  const groupDragListenersRef = useRef<{ move: (e: PointerEvent) => void; up: (e: PointerEvent) => void } | null>(null);

  // All drag hit-testing is scoped to THIS instance's DOM — the Arc-style
  // hover reveal renders two Sidebars at once (compact rail + full overlay),
  // and a document-wide query would also match the other instance's rows.
  const dragRoot = (): ParentNode => asideRef.current ?? document;

  // translateY that keeps the dragged header under the cursor, self-correcting
  // against the live layout after each reorder (reads the header's real rect
  // minus the transform already applied to recover its untranslated slot).
  const computeProjectTy = (clientY: number): number => {
    const armed = dragArmed.current;
    const el = armed && dragRoot().querySelector<HTMLElement>(`[data-project-id="${CSS.escape(armed.id)}"]`);
    if (!armed || !el) return 0;
    const layoutTop = el.getBoundingClientRect().top - armed.appliedTy;
    const ty = (clientY - armed.grabOffsetY) - layoutTop;
    armed.appliedTy = ty;
    return ty;
  };

  // Tear-down helper, used by both pointerup and pointercancel.
  const endDrag = (commit: boolean) => {
    const ls = dragListenersRef.current;
    if (ls) {
      document.removeEventListener("pointermove", ls.move);
      document.removeEventListener("pointerup", ls.up);
      document.removeEventListener("pointercancel", ls.up);
      dragListenersRef.current = null;
    }
    const armed = dragArmed.current;
    const wasStarted = armed?.started ?? false;
    const hoverGroup = dragOverGroupRef.current;
    dragArmed.current = null;
    dragOverGroupRef.current = null;
    setDragOverGroup(null);
    setDragProjectId(null);
    setDragTy(0);
    if (commit && wasStarted && armed) {
      const list = [...useApp.getState().projects];
      const idx = list.findIndex(x => x.id === armed.id);
      if (idx === -1) return;
      let dragged = list[idx];
      if (hoverGroup) {
        // Dropped on a folder header → become the group's first member
        // (that's where the cursor is). Update the local order optimistically
        // and expand the folder so the drop is visible.
        dragged = { ...dragged, group: hoverGroup };
        list.splice(idx, 1);
        // First member of the group in array order. Grouped rows never fold
        // under "Hide inactive projects" (only loose rows do), so every member
        // is visible; the shown() guard just keeps this in lockstep with the
        // render's shownInline.
        const hideInactive = usePrefs.getState().hideInactiveProjects;
        const wss = useApp.getState().tasks;
        const firstIdx = list.findIndex(x =>
          groupOf(x) === hoverGroup
          && (!hideInactive || !!groupOf(x) || wss.some(w => w.project_id === x.id && !w.archived)),
        );
        // -1 = dragged is the folder's SOLE (visible) member (dropped on
        // its own header): keep its slot instead of teleporting the
        // folder to the end of the list.
        list.splice(firstIdx === -1 ? idx : firstIdx, 0, dragged);
        useApp.setState({ projects: list });
        setTreeFold("folder", hoverGroup, false, compact);
      }
      // Group changed during the drag (live adoption between rows, or the
      // header drop above) → persist it before the reorder. projectSetGroup
      // touches ONLY the group field, so a stale snapshot of the dragged
      // project can't clobber concurrent edits to its other fields.
      const newGroup = groupOf(dragged);
      const groupChanged = newGroup !== armed.origGroup;
      // As stored by a member already there, so the folder keeps its case (GH #506).
      const newLabel = newGroup && (list.find(x => x.id !== dragged.id && groupOf(x) === newGroup)?.group?.trim() || newGroup);
      const finalIds = list.map(x => x.id);
      (async () => {
        try {
          if (groupChanged) await projectSetGroup([dragged.id], newLabel || null);
          await projectReorder(finalIds);
        } catch {
          void useApp.getState().loadAll();
        }
      })();
    }
  };

  // Single shared pointermove handler — keyed off armed.id (the
  // dragged project) rather than any per-row closure. Survives the
  // dragged element being reparented during reorder.
  const onDragPointerMove = (e: PointerEvent) => {
    const armed = dragArmed.current;
    if (!armed) return;
    if (!armed.started) {
      const dx = e.clientX - armed.x;
      const dy = e.clientY - armed.y;
      if (dx * dx + dy * dy < 16) return;
      armed.started = true;
      setDragProjectId(armed.id);
    }
    // Follow the cursor every move (before the reorder hit-test, which has
    // early returns), so the header tracks smoothly even when no swap happens.
    armed.pointerY = e.clientY;
    setDragTy(computeProjectTy(e.clientY));
    const dragId = armed.id;
    const all = useApp.getState().projects;
    const fromIdx = all.findIndex(x => x.id === dragId);
    if (fromIdx === -1) return;

    // Anchors below resolve against the projects the user can SEE. Grouped
    // rows never fold under "Collapse inactive ungrouped projects" (only loose
    // rows do), so shown() mirrors the render's shownInline: grouped always
    // visible, loose visible only when active. getState (not the render
    // closure): the document-level listener is captured once at pointerdown and
    // would otherwise read stale values.
    const hideInactive = usePrefs.getState().hideInactiveProjects;
    const wss = useApp.getState().tasks;
    const shown = (x: typeof all[number]) =>
      !hideInactive || !!groupOf(x) || wss.some(w => w.project_id === x.id && !w.archived);
    // First VISIBLE member of group `g` in array order (skipping the
    // dragged row) — matches the first row rendered inside the folder.
    const firstIdOfGroup = (g: string): string | null =>
      all.find(x => x.id !== dragId && shown(x) && groupOf(x) === g)?.id ?? null;
    // Id of the project that FOLLOWS group `g`'s last VISIBLE member in
    // array order (null = end of array) — "insert at the end of the folder".
    const idAfterGroup = (g: string): string | null => {
      let last = -1;
      all.forEach((x, i) => { if (x.id !== dragId && shown(x) && groupOf(x) === g) last = i; });
      for (let i = last + 1; i < all.length; i++) if (all[i].id !== dragId) return all[i].id;
      return null;
    };
    // Project following the dragged row itself — the "stay at this index"
    // slot, used when the dragged row is a folder's SOLE member (the
    // group-relative anchors above have nothing to anchor to then).
    const idAfterSelf = (): string | null => {
      for (let i = fromIdx + 1; i < all.length; i++) if (all[i].id !== dragId) return all[i].id;
      return null;
    };

    // Zone-based target: where the cursor is decides both the slot AND the
    // dragged project's group.
    //   inside a folder's rendered container:
    //     header top half    → before the folder, ungrouped
    //     header bottom half → INTO the folder (highlight; assign on drop)
    //     members area       → before the member under the cursor, in-group;
    //                          past the last member (but still inside the
    //                          container) stays at the folder's end — so
    //                          hovering the tail of your own folder doesn't
    //                          eject you.
    //   outside any folder: walk loose headers + whole folder sections in
    //   document order; first midpoint below the cursor wins, ungrouped.
    let hovered: string | null = null;
    let slot: { beforeId: string | null; group: string } | null = null;
    const curGroup = groupOf(all[fromIdx]);
    // The revealed inactive fold is its own drag domain: rows there render
    // flat in a separate section regardless of their group label, so a
    // reorder across it must NOT rewrite the dragged project's group —
    // neither stripping a grouped inactive row nor silently adopting a
    // group when an inactive row passes an active folder's y-range. That
    // cuts BOTH ways: a drag that ORIGINATES in the fold keeps its group
    // everywhere (fold rows render flat, so an adoption or strip would be
    // invisible until hide-inactive is toggled off) — sections are plain
    // reorder boundaries for it, never drop targets.
    const fold = dragRoot().querySelector<HTMLElement>("[data-inactive-fold]");
    const foldRect = fold?.getBoundingClientRect();
    const inFold = !!foldRect && e.clientY >= foldRect.top && e.clientY <= foldRect.bottom;
    let inSection: HTMLElement | null = null;
    if (!inFold && !armed.fromFold) {
      for (const sec of Array.from(dragRoot().querySelectorAll<HTMLElement>("[data-group-section]"))) {
        const r = sec.getBoundingClientRect();
        if (e.clientY >= r.top && e.clientY <= r.bottom) { inSection = sec; break; }
      }
    }
    if (inFold && fold) {
      slot = { beforeId: null, group: curGroup };
      for (const el of Array.from(fold.querySelectorAll<HTMLElement>("[data-project-id]"))) {
        if (el.dataset.projectId === dragId) continue;
        const r = el.getBoundingClientRect();
        if (e.clientY < (r.top + r.bottom) / 2) {
          slot = { beforeId: el.dataset.projectId!, group: curGroup };
          break;
        }
      }
    } else if (inSection) {
      const g = inSection.dataset.groupSection!;
      const header = inSection.querySelector<HTMLElement>("[data-group-name]");
      const hr = header?.getBoundingClientRect();
      if (hr && e.clientY < (hr.top + hr.bottom) / 2) {
        // ?? idAfterSelf(): dragged is the folder's sole member — pulling
        // it out above the header keeps its index, just ungroups it.
        slot = { beforeId: firstIdOfGroup(g) ?? idAfterSelf(), group: "" };
      } else if (hr && e.clientY <= hr.bottom) {
        hovered = g;
      } else if (!firstIdOfGroup(g)) {
        // Members area of a folder whose only member IS the dragged row:
        // nothing to reorder against — stay put.
        slot = null;
      } else {
        slot = { beforeId: idAfterGroup(g), group: g };
        for (const el of Array.from(inSection.querySelectorAll<HTMLElement>("[data-project-id]"))) {
          if (el.dataset.projectId === dragId) continue;
          const r = el.getBoundingClientRect();
          if (e.clientY < (r.top + r.bottom) / 2) {
            slot = { beforeId: el.dataset.projectId!, group: g };
            break;
          }
        }
      }
    } else {
      // Fold-origin drags keep their label (see the fold-domain note above);
      // everything else dropped at top level becomes ungrouped.
      slot = { beforeId: null, group: armed.fromFold ? curGroup : "" };
      const boundaries = Array.from(
        dragRoot().querySelectorAll<HTMLElement>("[data-project-id], [data-group-section]"),
      ).filter(el =>
        el.dataset.groupSection !== undefined
          ? true
          : el.dataset.projectId !== dragId
            && !el.closest("[data-group-section]")
            && !el.closest("[data-inactive-fold]"));
      for (const el of boundaries) {
        const r = el.getBoundingClientRect();
        if (e.clientY < (r.top + r.bottom) / 2) {
          slot.beforeId = el.dataset.groupSection !== undefined
            ? (firstIdOfGroup(el.dataset.groupSection) ?? idAfterSelf())
            : el.dataset.projectId!;
          break;
        }
      }
    }
    if (hovered !== dragOverGroupRef.current) {
      dragOverGroupRef.current = hovered;
      setDragOverGroup(hovered);
    }
    if (hovered || !slot) return;

    const { beforeId, group: targetGroup } = slot;
    const nextIds = all.map(x => x.id).filter(id => id !== dragId);
    const insertAt = beforeId
      ? nextIds.findIndex(id => id === beforeId)
      : nextIds.length;
    const targetIdx = insertAt === -1 ? nextIds.length : insertAt;
    if (targetIdx === fromIdx && targetGroup === curGroup) return;
    nextIds.splice(targetIdx, 0, dragId);
    useApp.setState(s => ({
      projects: nextIds
        .map(id => s.projects.find(x => x.id === id)!)
        .filter(Boolean)
        // Live group adoption: the row visually slides into / out of the
        // folder as it crosses the boundary; persisted on drop by endDrag.
        .map(p => p.id === dragId && groupOf(p) !== targetGroup
          ? { ...p, group: targetGroup || undefined }
          : p),
    }));
  };

  // translateY for the dragged SECTION (group drag) — same self-correcting
  // scheme as computeProjectTy, measured on the section container.
  const computeGroupTy = (clientY: number): number => {
    const armed = groupDragArmed.current;
    const el = armed && dragRoot().querySelector<HTMLElement>(`[data-group-section="${CSS.escape(armed.name)}"]`);
    if (!armed || !el) return 0;
    const layoutTop = el.getBoundingClientRect().top - armed.appliedTy;
    const ty = (clientY - armed.grabOffsetY) - layoutTop;
    armed.appliedTy = ty;
    return ty;
  };

  const endGroupDrag = (commit: boolean) => {
    const ls = groupDragListenersRef.current;
    if (ls) {
      document.removeEventListener("pointermove", ls.move);
      document.removeEventListener("pointerup", ls.up);
      document.removeEventListener("pointercancel", ls.up);
      groupDragListenersRef.current = null;
    }
    const wasStarted = groupDragArmed.current?.started ?? false;
    groupDragArmed.current = null;
    setDragGroupName(null);
    setDragGroupTy(0);
    if (commit && wasStarted) {
      const finalIds = useApp.getState().projects.map(x => x.id);
      projectReorder(finalIds).catch(() => { void useApp.getState().loadAll(); });
    }
  };

  const onGroupDragPointerMove = (e: PointerEvent) => {
    const armed = groupDragArmed.current;
    if (!armed) return;
    if (!armed.started) {
      const dx = e.clientX - armed.x;
      const dy = e.clientY - armed.y;
      if (dx * dx + dy * dy < 16) return;
      armed.started = true;
      setDragGroupName(armed.name);
    }
    armed.pointerY = e.clientY;
    setDragGroupTy(computeGroupTy(e.clientY));
    const name = armed.name;
    const all = useApp.getState().projects;
    const members = all.filter(x => groupOf(x) === name);
    if (members.length === 0) return;
    const rest = all.filter(x => groupOf(x) !== name);
    const hideInactive = usePrefs.getState().hideInactiveProjects;
    const wss = useApp.getState().tasks;
    const shown = (x: typeof all[number]) =>
      !hideInactive || !!groupOf(x) || wss.some(w => w.project_id === x.id && !w.archived);
    // Top-level boundaries only: loose rows + OTHER folder sections in
    // document order. A folder can't nest, so its drop slots are always
    // between top-level items; first midpoint below the cursor wins.
    const boundaries = Array.from(
      dragRoot().querySelectorAll<HTMLElement>("[data-project-id], [data-group-section]"),
    ).filter(el =>
      el.dataset.groupSection !== undefined
        ? el.dataset.groupSection !== name
        : !el.closest("[data-group-section]") && !el.closest("[data-inactive-fold]"));
    let beforeId: string | null = null;
    for (const el of boundaries) {
      const r = el.getBoundingClientRect();
      if (e.clientY < (r.top + r.bottom) / 2) {
        beforeId = el.dataset.groupSection !== undefined
          ? rest.find(x => shown(x) && groupOf(x) === el.dataset.groupSection)?.id ?? null
          : el.dataset.projectId!;
        break;
      }
    }
    const at = beforeId ? rest.findIndex(x => x.id === beforeId) : rest.length;
    const insertAt = at === -1 ? rest.length : at;
    const next = [...rest.slice(0, insertAt), ...members, ...rest.slice(insertAt)];
    if (next.every((x, i) => x === all[i])) return;
    useApp.setState({ projects: next });
  };

  // After a live reorder re-renders the list, the dragged header sits in a new
  // slot — re-derive its transform from the new layout BEFORE paint so it
  // doesn't jump for a frame. `tasks` is a dep for the same reason `projects`
  // is: a task drag splices that array, and without the re-anchor the row
  // paints a row-height out of place until the NEXT pointermove corrects it
  // (visible whenever the user pauses or releases right at a swap point).
  useLayoutEffect(() => {
    if (dragArmed.current?.started) setDragTy(computeProjectTy(dragArmed.current.pointerY));
    if (groupDragArmed.current?.started) setDragGroupTy(computeGroupTy(groupDragArmed.current.pointerY));
    if (taskDragArmed.current?.started) setDragTaskTy(computeTaskTy(taskDragArmed.current.pointerY));
    if (blockDragArmed.current?.started) setDragBlockTy(computeBlockTy(blockDragArmed.current.pointerY));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, tasks]);

  async function commitRename() {
    if (!renaming) return;
    const { kind, id, value } = renaming;
    setRenaming(null);
    const trimmed = value.trim();
    if (!trimmed) return;
    try {
      if (kind === "proj") {
        await projectRename(id, trimmed);
      } else {
        // Group rename = relabel every member in ONE atomic write (groups
        // are derived from Project.group, there is no group entity).
        // Renaming onto an existing group's name merges the two.
        // Stored as typed (GH #506). groupOf, the key for collapse and
        // color state, is case-insensitive, so a case-only rename relabels
        // the members and keeps that state.
        const members = useApp.getState().projects.filter(p => groupOf(p) === id);
        if (members.every(p => (p.group ?? "").trim() === trimmed)) return;
        await projectSetGroup(members.map(p => p.id), trimmed);
        const key = trimmed.toUpperCase();
        if (key !== id) useApp.getState().renameGroupState(id, key);
      }
      await loadAll();
    } catch (e) {
      console.error("rename failed", e);
      // Resync from disk — the UI may be showing optimistic state.
      void loadAll();
    }
  }

  // ── Project groups (UI-only folders in this list) ──────────────────────
  // A group exists iff ≥1 project carries its label; ordered by first
  // appearance in the (user-orderable) projects array. Includes groups
  // whose members are currently folded into the inactive section so the
  // "Move to group" menu can still target them.
  const allGroups: string[] = [];
  for (const p of projects) {
    const g = groupOf(p);
    if (g && !allGroups.includes(g)) allGroups.push(g);
  }

  const moveToGroup = async (p: typeof projects[number], target: string | null): Promise<boolean> => {
    // Joining an existing folder takes its label as stored, so the folder
    // keeps the case it was typed in (GH #506); `target` may be its key.
    const group = target && (useApp.getState().projects
      .find(x => x.id !== p.id && groupOf(x) === target.toUpperCase())?.group?.trim() || target);
    try {
      // Filing INTO an existing folder also repositions the project to the
      // folder's end in the array. Without this a project that sits earlier
      // in the array than the folder would drag the whole folder up to its
      // old position (a section renders at its FIRST member's index).
      let reorderIds: string[] | null = null;
      if (group) {
        const all = useApp.getState().projects;
        const key = group.toUpperCase();
        if (all.some(x => x.id !== p.id && groupOf(x) === key)) {
          const list = all.filter(x => x.id !== p.id);
          let last = -1;
          list.forEach((x, i) => { if (groupOf(x) === key) last = i; });
          list.splice(last + 1, 0, { ...p, group });
          useApp.setState({ projects: list });
          reorderIds = list.map(x => x.id);
        }
      }
      await projectSetGroup([p.id], group);
      if (reorderIds) await projectReorder(reorderIds);
      // Expand the destination so the project doesn't silently vanish
      // into a collapsed folder.
      if (group) setTreeFold("folder", group.toUpperCase(), false, compact);
      await loadAll();
      return true;
    } catch (e) {
      console.error("move to group failed", e);
      void loadAll();
      return false;
    }
  };

  const createGroupWith = async (p: typeof projects[number]) => {
    // allGroups holds keys (groupOf: upper case).
    const names = new Set(allGroups);
    let name = "New group";
    for (let n = 2; names.has(name.toUpperCase()); n += 1) name = `New group ${n}`;
    const ok = await moveToGroup(p, name);
    // Immediately offer the real name — but only when the fresh folder
    // actually renders an editable header: full mode (compact has no inline
    // rename, matching project rename) AND a visible member (a hidden
    // inactive project renders no folder, which would strand the rename
    // state with no input to commit or escape it).
    if (ok && !compact && shownInline(p)) {
      setRenaming({ kind: "group", id: name.toUpperCase(), value: name });
    }
  };

  const dissolveGroup = async (name: string) => {
    const ids = useApp.getState().projects.filter(p => groupOf(p) === name).map(p => p.id);
    try {
      await projectSetGroup(ids, null);
      await loadAll();
    } catch (e) {
      console.error("ungroup failed", e);
      void loadAll();
    }
  };

  const asideRef = useRef<HTMLElement>(null);

  // Inactive = no active (non-archived) tasks. When the hide pref is on we
  // split the list into two groups that each KEEP the original project order:
  // active rows render in place, inactive rows fold into a group below the
  // "Show N inactive" toggle. Membership is purely "does it have a task" —
  // a project only graduates to the active group once an actual task
  // exists, NOT while its repo-name prompt is still open (the prompt renders in
  // place within the revealed inactive group). Because both groups preserve
  // order, a folded project that gains a task pops back to its rightful
  // position among the active rows.
  //
  // GROUPED projects are EXEMPT from the fold: a project inside a folder stays
  // in that folder regardless of activity, so hide-inactive never yanks a
  // grouped project out to the flat bottom fold (that read as a bug — you
  // grouped it on purpose). Only LOOSE (ungrouped) inactive projects fold. So
  // the fold is "declutter the loose top-level list"; folders stay intact and
  // are the user's own organization to prune.
  const projectIsActive = (pid: string) =>
    tasks.some(w => w.project_id === pid && !w.archived);
  const shownInline = (p: typeof projects[number]) =>
    !hideInactiveProjects || projectIsActive(p.id) || !!groupOf(p) || !!p.server;
  // While filtering: a project shows when a task of its matches (the open
  // task counts, the tree keeps it listed), or when `project:` names it, so
  // an empty project can still be found to start a task in. The inactive
  // fold is not drawn: the filter already removed the clutter it hides.
  const queryProjectIds = queryMatchIds && new Set(
    queryLiveTasks.filter(w => queryMatchIds.has(w.id) || w.id === activeTask || w.pinned).map(w => w.project_id),
  );
  const queryNamed = queryOn
    ? new Set(taskQuery.query.clauses.filter(c => c.key === "project" && !c.negated).flatMap(c => c.values))
    : null;
  const activeProjects = queryProjectIds
    ? projects.filter(p => queryProjectIds.has(p.id) || !!queryNamed?.has(p.name.toLowerCase()))
    : projects.filter(shownInline);
  const inactiveProjects = projects.filter(p => !shownInline(p));
  const inactiveCount = inactiveProjects.length;
  // If hiding is disabled (or nothing is hidden), keep the reveal latch off so
  // re-enabling starts collapsed.
  if (showInactive && inactiveCount === 0) setShowInactive(false);

  return (
    // The aside clips (`overflow-hidden`), so the resize handle is its SIBLING
    // inside this wrapper rather than its child: the outer half of a grab strip
    // that leaves the aside's box is clipped out of existence, hit testing
    // included, which is how the divider shipped grabbable across one pixel.
    // The wrapper is the grid cell now; it does not clip, and the 5px that
    // overhang the sidebar land on the main area, a sibling.
    <div className="relative flex h-full min-w-0">
    <InlineNewTaskContext.Provider value={startInlineNewTask}>
    <aside
      ref={asideRef}
      data-profile-wash={sidebarWash ? "" : undefined}
      style={sidebarWash ? { backgroundImage: sidebarWash } : undefined}
      className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden border-r border-[var(--color-border-soft)] bg-[var(--color-bg-1)]"
    >
      {/* The sidebar's head: nav, filter bar, chips. ONE gap spaces them, and
          none of the three sets vertical padding of its own. Each used to
          (12/8 on the nav, 8 over the bar, 6 over the chips), which is how
          three rows ended up three different distances apart. */}
      <div className={cn("flex shrink-0 flex-col", !compact && "gap-3 pt-3")}>
      {/* Primary nav: Dashboard / History / Kanban / Scheduled. One strip of
          icons in the full sidebar (docs/ui.md "One glyph per meaning"): four
          full-width rows took the top of the sidebar before anything about
          your work showed. The rail keeps its column. */}
      <nav className={cn("flex gap-0.5", compact ? "flex-col p-1.5 pt-2" : "px-2")}>
        <NavItem icon={<LayoutGrid className={iconSize(compact)} />} label={t("navDashboard")}
          active={currentView === "dashboard" && !activeTask} compact={compact}
          onClick={() => setView("dashboard")}
        />
        <NavItem icon={<History className={iconSize(compact)} />} label={t("navHistory")}
          active={currentView === "history" && !activeTask} compact={compact}
          onClick={() => setView("history")}
        />
        {showTodos && (
          <NavItem icon={<ListTodo className={iconSize(compact)} />} label={t("navTodos")}
            active={currentView === "todos" && !activeTask} compact={compact}
            onClick={() => setView("todos")} testId="nav-todos"
          />
        )}
        {showBoard && (
          <NavItem icon={<Columns3 className={iconSize(compact)} />} label={t("navBoard")}
            active={currentView === "board" && !activeTask} compact={compact}
            onClick={() => setView("board")} testId="nav-board"
          />
        )}
        {showScheduled && (
          <NavItem icon={<CalendarClock className={iconSize(compact)} />} label={t("navScheduled")}
            active={currentView === "scheduled" && !activeTask} compact={compact}
            onClick={() => setView("scheduled")} testId="nav-scheduled"
          />
        )}
      </nav>

      {/* The filter bar: above STATUS and PROJECTS, outside their scroller,
          because it scopes both and must not scroll away from them. */}
      {!compact && (
        <BoardFilterBar
          variant="sidebar"
          text={sidebarQuery}
          onTextChange={setSidebarQuery}
          shown={queryMatchIds?.size ?? queryLiveTasks.length}
          total={queryLiveTasks.length}
          unknownKeys={taskQuery.query.unknownKeys}
          valuesFor={taskQuery.valuesFor}
          sections={taskQuery.sections}
          menuOpen={filterMenuOpen}
          onMenuOpenChange={setFilterMenuOpen}
        />
      )}
      {/* One row under the bar: the status chips, and nothing else. The
          filter's count used to share this line, and with six chips it did
          not fit: the row scrolled and the count covered the last chip, which
          is the one a click had just turned on. The count is at the foot of
          the tree now, with the note about hidden projects. The chips stand
          in for the STATUS section while it is off; with it on they would
          count the same buckets the section lists. `empty:hidden` drops the
          row when the section is on; with the chips it is always there, at
          one height, so the tree below never shifts. No rule under it: one
          was tried and read as too harsh against the sidebar. */}
      {!compact && (
        <div className="flex shrink-0 items-center gap-2 px-2 empty:hidden">
          {!showStatusSection && <StatusChips />}
        </div>
      )}
      </div>

      {/* Projects section */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      {/* The project list and the update card floating over its end. The
          card floats (it never pushes the list or the REMOTE drawer below
          it), anchored to the list's bottom edge, which is the drawer's top,
          so it covers neither the drawer nor the footer. Renders nothing in
          compact mode or when there's no pending update / unseen release. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20">
        <div ref={setUpdateSlot} className="pointer-events-auto">
          <UpdateCard />
        </div>
      </div>
      <div
        ref={projectsScrollRef}
        // Scrolls (wheel, trackpad, keyboard) with no visible bar, compact or not.
        className={cn("no-scrollbar relative flex-1 overflow-y-auto min-h-0", compact ? "px-1.5 py-1.5" : "px-2 py-2")}
        // Room under the last row for the floating update card, so the end of
        // the list scrolls out from under it instead of hiding behind it.
        style={updateH ? { paddingBottom: updateH + 8 } : undefined}
      >
        {/* Lines to the hovered task's parent and the tasks it spawned. The
            icon rail has no room for them. */}
        {!compact && <SpawnLinksOverlay containerRef={projectsScrollRef} />}
        {/* STATUS above PROJECTS, in the same scroller (docs/ui.md "The
            sidebar's status section"). Not on the icon rail: the hover
            overlay is a full sidebar and shows it there instead. */}
        {!compact && showStatusSection && <StatusSection matchIds={queryMatchIds} />}
        {!compact && showStatusSection && (
          // Space only: both sections open on a filled bar, and a rule
          // between two bars was one more line.
          <div data-testid="sidebar-section-divider" className="h-2" />
        )}
        <div
          data-testid="projects-section-header"
          className={cn(
            compact
              ? "flex flex-col gap-1.5 py-1"
              // A header bar: the label and its icon buttons on one filled
              // surface (no border), the label in the buttons' colour and at
              // 12px so the row reads as one unit. Stronger fill than a
              // project's band below it, which is the tree's hierarchy.
              : "group mb-1.5 flex h-8 select-none items-center justify-between rounded-md bg-[var(--color-bg-2)] pl-2 pr-0.5 text-[12px] font-semibold uppercase tracking-[0.06em] text-[var(--color-fg-dim)]",
          )}
        >
          {!compact && (
            // A label, not a fold. STATUS above it folds because it is a
            // second copy of some tasks; this is the tree itself, and folding
            // it away left a sidebar with nothing in it.
            <div className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5">
              <FolderGit2 className="h-4 w-4 shrink-0" />
              <span className="truncate">{t("projectsHeader")}</span>
            </div>
          )}
          <div className={cn("flex gap-0.5", compact && "flex-col")}>
            {/* Expand/collapse-all + expand-mode + hide-inactive controls act
                on the full project TREE (names, task rows), none of which
                compact mode renders — the rail is icon-only. Nothing here
                would do anything if opened, so skip it entirely rather than
                show a trigger with nothing behind it. */}
            {!compact && (
            <DropdownRoot>
              <Tip content={t("listOptionsTip")}>
                <DropdownTrigger asChild>
                  <Button size="icon" variant="icon" data-testid="sidebar-list-options">
                    {/* Sliders, the usual "view options" mark: the menu is
                        display settings (expand mode, row icons, what the
                        tree shows), not just expand/collapse, which the old
                        up/down chevrons said. A step under the folder icon
                        beside it, which reads lighter. */}
                    <SlidersHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownTrigger>
              </Tip>
              {/* preventDefault on close keeps focus from snapping back to the
                  trigger, which would otherwise re-fire its (focus-triggered)
                  tooltip and leave it stuck open after selecting an item. */}
              <DropdownMenu side="right" align="start" sideOffset={4} className="w-[280px]" onCloseAutoFocus={(e) => e.preventDefault()}>
                {/* Both actions cover group folders too — expanding agents
                    under a still-collapsed folder would look like a no-op,
                    and "collapse all" means the whole tree tidies up. Task rows
                    have no throwaway fold, so while the query filters they are
                    left alone rather than rewriting the stored layout. */}
                {/* Three sections, one control style each: actions (close the
                    menu), SHOW (switches and submenus), and a pick-one list.
                    Every row is one line; what a row means lives in its
                    tooltip, because six hint sentences made the menu twice
                    the height of its content. Settings do NOT close the menu
                    (preventDefault), so several can be flipped in one visit. */}
                <DropdownItem onSelect={() => { if (!queryOn) setAllTasksCollapsed(false); setAllFolders(false); }}>
                  <ChevronsUpDown className="h-4 w-4 text-[var(--color-fg-dim)]" />
                  <span>{t("expandAll")}</span>
                </DropdownItem>
                <DropdownItem onSelect={() => { if (!queryOn) setAllTasksCollapsed(true); setAllFolders(true); }}>
                  <ChevronsDownUp className="h-4 w-4 text-[var(--color-fg-dim)]" />
                  <span>{t("collapseAll")}</span>
                </DropdownItem>
                <DropdownSeparator />
                <DropdownLabel>{t("viewShow")}</DropdownLabel>
                <MenuSwitchRow
                  testId="sidebar-toggle-status-section"
                  label={t("showStatusSection")}
                  tip={t("showStatusSectionHint")}
                  on={showStatusSection}
                  onToggle={() => setShowStatusSection(!showStatusSection)}
                />
                <MenuSwitchRow
                  label={t("collapseInactive")}
                  tip={t("collapseInactiveHint")}
                  on={hideInactiveProjects}
                  onToggle={() => setHideInactiveProjects(!hideInactiveProjects)}
                />
                {/* Mirrored in Settings > Appearance > Sidebar (GH #506). */}
                <MenuSwitchRow
                  testId="sidebar-toggle-uppercase-names"
                  label={t("uppercaseNames")}
                  tip={t("uppercaseNamesHint")}
                  on={uppercaseNames}
                  onToggle={() => setUppercaseNames(!uppercaseNames)}
                />
                {/* Mirrored in Settings > Appearance > Sidebar, which writes
                    the same pref. */}
                <DropdownSub>
                  <DropdownSubTrigger data-testid="sidebar-task-git-icon" className="justify-between">
                    <span>{t("taskGitIcon")}</span>
                    {/* The current choice, as the glyphs it draws: the row
                        says what is on without opening the submenu. */}
                    <span className="flex items-center gap-2">
                      <TaskLocationSamples value={taskLocationIcon} />
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
                    </span>
                  </DropdownSubTrigger>
                  <DropdownSubContent>
                    {([
                      ["both",     "taskGitIconBoth"],
                      ["main",     "taskGitIconMain"],
                      ["worktree", "taskGitIconWorktree"],
                      ["none",     "taskGitIconNone"],
                    ] as const).map(([id, labelKey]) => (
                      <DropdownItem key={id} data-value={id} onSelect={(e) => { e.preventDefault(); setTaskLocationIcon(id); }} className="items-center">
                        <Check className={cn("h-4 w-4 shrink-0 text-[var(--color-accent)]", taskLocationIcon === id ? "opacity-100" : "opacity-0")} />
                        <span className="flex-1">{t(labelKey)}</span>
                        <span className="ml-4 flex items-center"><TaskLocationSamples value={id} /></span>
                      </DropdownItem>
                    ))}
                  </DropdownSubContent>
                </DropdownSub>
                {/* The New task row under a project's tasks, as REMOTE's display
                    menu has it for remote projects. Mirrored in Settings >
                    Appearance > Sidebar, which writes the same pref. */}
                <DropdownSub>
                  <DropdownSubTrigger data-testid="sidebar-new-task-button" className="justify-between">
                    <span>{tSettings("appearance.newTaskButton.label")}</span>
                    <span className="flex items-center gap-2 text-[var(--color-fg-faint)]">
                      {tSettings(`appearance.newTaskButton.${newTaskButtonMode}`)}
                      <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                    </span>
                  </DropdownSubTrigger>
                  <DropdownSubContent>
                    {(["empty", "auto", "always"] as const).map(m => (
                      <DropdownItem key={m} data-testid={`sidebar-new-task-button-${m}`} onSelect={e => { e.preventDefault(); setNewTaskButton(m); }}>
                        <span className="flex w-4 justify-center">{newTaskButtonMode === m && <Check className="h-3.5 w-3.5" />}</span>
                        <span className="flex-1">{tSettings(`appearance.newTaskButton.${m}`)}</span>
                      </DropdownItem>
                    ))}
                  </DropdownSubContent>
                </DropdownSub>
                {/* The branch text, a separate choice from the glyph above.
                    Mirrored in Settings > Appearance > Sidebar. */}
                <DropdownSub>
                  <DropdownSubTrigger data-testid="sidebar-task-branch-name" className="justify-between">
                    <span>{t("taskBranchName")}</span>
                    <span className="flex items-center gap-2">
                      <span className="text-[12px] text-[var(--color-fg-faint)]">{t(TASK_BRANCH_NAME_LABELS[taskBranchName])}</span>
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
                    </span>
                  </DropdownSubTrigger>
                  <DropdownSubContent>
                    {(["none", "inline", "right", "below"] as const).map(id => (
                      <DropdownItem key={id} data-branch-value={id} onSelect={(e) => { e.preventDefault(); setTaskBranchName(id); }} className="items-center">
                        <Check className={cn("h-4 w-4 shrink-0 text-[var(--color-accent)]", taskBranchName === id ? "opacity-100" : "opacity-0")} />
                        <span className="flex-1">{t(TASK_BRANCH_NAME_LABELS[id])}</span>
                      </DropdownItem>
                    ))}
                  </DropdownSubContent>
                </DropdownSub>
                {/* The same shape for the row's PR mark. Mirrored in Settings
                    > Appearance > Sidebar, which writes the same pref. */}
                <DropdownSub>
                  <DropdownSubTrigger data-testid="sidebar-task-pr-badge" className="justify-between">
                    <span>{t("taskPrBadge")}</span>
                    <span className="flex items-center gap-2">
                      <TaskPrSamples value={taskPrBadge} />
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
                    </span>
                  </DropdownSubTrigger>
                  <DropdownSubContent>
                    {([
                      ["both",   "taskPrBadgeBoth"],
                      ["icon",   "taskPrBadgeIcon"],
                      ["number", "taskPrBadgeNumber"],
                      ["none",   "taskPrBadgeNone"],
                    ] as const).map(([id, labelKey]) => (
                      <DropdownItem key={id} data-pr-value={id} onSelect={(e) => { e.preventDefault(); setTaskPrBadge(id); }} className="items-center">
                        <Check className={cn("h-4 w-4 shrink-0 text-[var(--color-accent)]", taskPrBadge === id ? "opacity-100" : "opacity-0")} />
                        <span className="flex-1">{t(labelKey)}</span>
                        <span className="ml-4 flex items-center"><TaskPrSamples value={id} /></span>
                      </DropdownItem>
                    ))}
                  </DropdownSubContent>
                </DropdownSub>
                {/* Mirrored in Settings > Appearance > Sidebar. */}
                <DropdownSub>
                  <DropdownSubTrigger data-testid="sidebar-plan-badge" className="justify-between">
                    <span>{t("planBadge")}</span>
                    <span className="flex items-center gap-2">
                      <span className="text-[12px] text-[var(--color-fg-faint)]">{t(PLAN_BADGE_LABELS[planBadgeMode])}</span>
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
                    </span>
                  </DropdownSubTrigger>
                  <DropdownSubContent className="max-w-[300px]">
                    <div className="px-2 pb-1.5 pt-1 text-[12px] leading-snug text-[var(--color-fg-dim)]">{t("planBadgeAbout")}</div>
                    <DropdownSeparator />
                    {(["full", "ring", "none"] as const).map(id => (
                      <DropdownItem key={id} data-plan-value={id} onSelect={(e) => { e.preventDefault(); setPlanBadge(id); }} className="items-center">
                        <Check className={cn("h-4 w-4 shrink-0 text-[var(--color-accent)]", planBadgeMode === id ? "opacity-100" : "opacity-0")} />
                        <span className="flex-1">{t(PLAN_BADGE_LABELS[id])}</span>
                      </DropdownItem>
                    ))}
                    <DropdownSeparator />
                    <DropdownItem data-testid="sidebar-plan-copy-prompt" onSelect={() => { void copyToClipboard(t("task:plan.prompt"), t("planBadgePromptLabel")); }} className="items-center">
                      <Copy className="h-4 w-4 shrink-0" />
                      <span className="flex-1">{t("task:plan.copyPrompt")}</span>
                    </DropdownItem>
                  </DropdownSubContent>
                </DropdownSub>
                <DropdownSeparator />
                <DropdownLabel>{t("defaultExpand")}</DropdownLabel>
                {([
                  ["chevron", "expandChevron", "expandChevronHint"],
                  ["click",   "expandClick",   "expandClickHint"],
                  ["always",  "expandAlways",  "expandAlwaysHint"],
                ] as const).map(([id, labelKey, hintKey]) => (
                  <Tip key={id} content={t(hintKey)} side="left">
                    <DropdownItem
                      data-expand-mode={id}
                      onSelect={(e) => { e.preventDefault(); setTaskExpandMode(id); }}
                      className="items-center"
                    >
                      {/* A check, not a fill: the current choice should not
                          be the loudest thing in the menu. */}
                      <Check className={cn("h-4 w-4 shrink-0 text-[var(--color-accent)]", taskExpandMode === id ? "opacity-100" : "opacity-0")} />
                      <span>{t(labelKey)}</span>
                    </DropdownItem>
                  </Tip>
                ))}
              </DropdownMenu>
            </DropdownRoot>
            )}
            {/* The ONE Add project button (GH #280 removed the footer copy):
                it belongs next to the list it acts on. */}
            <Tip content={t("addProjectTip")}><Button size="icon" variant="icon" data-testid="sidebar-add-project" data-guide="add-project" onClick={() => openNewProject()}>
              <FolderPlus className={iconSize(compact)} /></Button></Tip>
          </div>
        </div>

        <div className="flex flex-col gap-0.5">
          {(() => {
          const renderProject = (p: typeof projects[number]) => {
            const taskList = tasks.filter(w => w.project_id === p.id && !w.archived);
            const pendingForProject = pendingTaskList.filter(t => t.projectId === p.id);
            // Empty projects default to collapsed (no point pinning a blank
            // expanded row). User overrides stick: explicit true / false
            // wins; undefined falls back to emptiness-based default.
            const explicit = collapsedProjects[p.id];
            // Task filter (GH #324). Turning one on expands the project once
            // (ProjectFilterBar's onActivate): results behind a chevron read
            // as "nothing matched". Once, not for as long as it is on, or the
            // chevron would stop working while a filter is up.
            const filter = taskFilters[p.id];
            // A non-empty sidebar query takes over: the project's own filter
            // is kept but not applied, its bar hidden and its icon slashed,
            // and comes back as it was when the query clears.
            const filterSet = !compact && isFilterActive(filter);
            const filterOn = filterSet && !queryOn;
            const filterPaused = filterSet && queryOn;
            const queryTasks = queryMatchIds
              ? taskList.filter(w => queryMatchIds.has(w.id) || w.id === activeTask || w.pinned)
              : taskList;
            const visibleTasks = filterOn ? filterTasks(queryTasks, filter, tabFacts, agents, activeTask) : queryTasks;
            // The inline new-task prompt. Drawn in the slot it was asked for
            // from (a row's above/below, a group's top) while that slot is
            // on screen, else at the bottom where a plain create lands.
            const place = pendingRepoRoot?.projectId === p.id ? pendingRepoRoot.place : undefined;
            const inlinePromptPlaced = !!place && (place.kind === "beside"
              ? visibleTasks.some(w => w.id === place.anchorId)
              : visibleTasks.some(w => w.group?.id === place.groupId));
            const inlinePrompt = pendingRepoRoot?.projectId === p.id ? (
              <PendingRepoRootRow
                mode={pendingRepoRoot.mode}
                cli={pendingRepoRoot.cli}
                value={pendingRepoRoot.value}
                branch={pendingRepoRoot.branch}
                onChange={(v) => setPendingRepoRoot(prev => {
                  if (!prev) return prev;
                  // Keep the branch in lock-step with the name until the
                  // user takes over the branch field.
                  const branch = prev.branchEdited ? prev.branch : derivedBranch(v.trim() || prev.fallback, branchPrefix);
                  return { ...prev, value: v, branch };
                })}
                onBranchChange={(b) => setPendingRepoRoot(prev => prev && { ...prev, branch: b, branchEdited: true })}
                onCancel={() => setPendingRepoRoot(null)}
                onCommit={async () => {
                  if (inlineCreatingRef.current) return; // double-Enter guard
                  const pr = pendingRepoRoot;
                  // Empty: the task takes the placeholder and names itself (#512).
                  const name = pr.value.trim() || pr.fallback;
                  const ui = useUI.getState();
                  inlineCreatingRef.current = true;
                  if (pr.mode === "worktree") {
                    // Same non-blocking shape as NewTaskDialog (GH #242):
                    // pre-generate the id, subscribe to its progress
                    // channel, register the pending row, THEN close the
                    // inline row and fire the create in the background —
                    // no modal, no locked window while worktree add +
                    // copy runs.
                    const id = crypto.randomUUID();
                    const uOut = await listen<{ line: string }>(`setup-output://${id}`, ev => {
                      usePendingTasks.getState().appendLine(id, ev.payload.line);
                    });
                    usePendingTasks.getState().add({
                      id, projectId: pr.projectId, name, cli: pr.cli,
                    });
                    setActive(id);
                    setPendingRepoRoot(null);
                    try {
                      await createQuickTask({
                        id, projectId: pr.projectId, mode: "worktree", cli: pr.cli,
                        name, branch: pr.branch.trim(), place: pr.place,
                      });
                      usePendingTasks.getState().remove(id);
                    } catch (err) {
                      usePendingTasks.getState().fail(id, String(err));
                    } finally {
                      uOut();
                      inlineCreatingRef.current = false;
                    }
                  } else {
                    // Main checkout is instant. On failure, toast and KEEP the
                    // row open so the user can fix the name and retry.
                    try {
                      await createQuickTask({ projectId: pr.projectId, mode: "repo_root", cli: pr.cli, name, place: pr.place });
                      setPendingRepoRoot(null);
                    } catch (err) {
                      ui.pushToast(String(err), "error");
                    } finally {
                      inlineCreatingRef.current = false;
                    }
                  }
                }}
              />
            ) : null;
            // "No matching tasks" only when the filter left the list EMPTY. The
            // active task is kept on screen even when it does not match, and a
            // hint saying nothing matched under a visible row contradicts it.
            const noMatches = (filterOn || queryOn) && taskList.length > 0 && visibleTasks.length === 0;
            const notifCount = compact ? 0 : taskList.filter(w => tabFacts[w.id]?.notification).length;
            // An active filter keeps its bar on screen on its own; otherwise
            // the bar is open only while the user put it there.
            const filterBarOpen = !compact && !queryOn && (filterSet || filterInputs[p.id] !== undefined);
            const closeFilterBar = () => setFilterInputs(prev => {
              if (prev[p.id] === undefined) return prev;
              const next = { ...prev };
              delete next[p.id];
              return next;
            });
            // Render-only fold while THIS project is being dragged: the
            // translateY rides on the header alone, so expanded task rows
            // would sit frozen in place while their header floats away.
            // Folding for the drag's duration makes the header read as
            // "picking the project up"; persisted collapse state is
            // untouched, so the rows return on drop exactly as they were.
            const collapsed = dragProjectId === p.id
              || foldOf("project", p.id, explicit !== undefined ? explicit : taskList.length === 0 && pendingForProject.length === 0);
            // Compact + collapsed: surface aggregated activity on the
            // project monogram so a collapsed project still signals that
            // something underneath wants attention (attention > done).
            const projAttention = compact && collapsed && taskList.some(w => needsAttention(w.id));
            const projDone = compact && collapsed && !projAttention && taskList.some(w => isWorkDone(w.id));
            const isMulti = (p.type ?? "single") === "multi";
            // The "New task" button under the tasks. While it is on screen
            // the header's `+` only shows on hover: two always-visible
            // buttons for one menu one row apart was noise. Ignores the armed
            // inline row on purpose, so the header `+` does not change while
            // a name is being typed.
            const bottomNewTask = !collapsed && !compact && (p.server
              ? remoteNewTask !== "never"
              : newTaskButtonShown(newTaskButtonMode, taskList.length, projects.length));
            // Only beside the quiet `+` under tasks. An empty project's dashed
            // "New task" box is its own thing, and its header `+` stays as it
            // always was (a hover-only one there also left e2e, which drives
            // the header `+` on the empty fixture project, with nothing
            // visible to press).
            const headerPlusHoverOnly = bottomNewTask && taskList.length > 0;
            return (
              <div
                key={p.id}
                data-project-wrap=""
                // A small gap between consecutive projects; each header's
                // band marks the start. Small because the `+` row above it,
                // a full task row tall, already leaves the air.
                className={cn("rounded-md", !compact && "[[data-project-wrap]+&]:mt-0.5")}
              >
                <ContextMenuRoot>
                <ContextMenuTrigger className="contents">
                <Tip content={compact ? p.name : ""}>
                  <div
                    // data-project-id lives on the HEADER (not the
                    // wrapper) because the wrapper includes all the
                    // nested task rows — its bounding rect can
                    // be 6× the header's height, putting the midpoint
                    // far below the visible row. Hit-testing against
                    // headers means the cursor only has to traverse
                    // a single header's height to trigger a swap,
                    // matching what the user sees.
                    data-project-id={p.id}
                    style={dragProjectId === p.id ? { transform: `translateY(${dragTy}px)`, position: "relative", zIndex: 20 } : undefined}
                    // Compact mode has no drag-to-reorder (the pointer
                    // handler below bails), so a plain click handles the
                    // collapse toggle the monogram represents.
                    onClick={compact ? () => setTreeFold("project", p.id, !collapsed, compact) : undefined}
                    // Project header is the drag handle. Pointer-down
                    // arms it (doesn't commit to "we're dragging" yet);
                    // a pointer-move past the threshold flips into
                    // dragging mode. Plain click → collapse toggle
                    // still fires because pointerup before threshold
                    // hits the click path normally.
                    onPointerDown={(e) => {
                      if (compact) return;
                      if (e.button !== 0) return;
                      const target = e.target as HTMLElement;
                      // Bail on interactive controls AND anything inside a
                      // portaled menu/dialog: those render to document.body but
                      // still bubble synthetic pointer events up the React tree
                      // to this header, so grabbing the `+` menu's content
                      // would otherwise start a project drag.
                      if (target.closest('button, input, a, [data-no-drag], [role="menu"], [role="dialog"]')) return;
                      dragArmed.current = {
                        id: p.id, x: e.clientX, y: e.clientY, started: false,
                        grabOffsetY: e.clientY - (e.currentTarget as HTMLElement).getBoundingClientRect().top,
                        appliedTy: 0, pointerY: e.clientY,
                        origGroup: groupOf(p),
                        // Fold rows are ungrouped inactive projects, so a drag
                        // that STARTS there must never rewrite the group: the
                        // change would be invisible until the fold is revealed
                        // (see the fold-domain note in onDragPointerMove).
                        fromFold: !!(e.currentTarget as HTMLElement).closest("[data-inactive-fold]"),
                      };
                      // Attach document-level listeners so drag
                      // tracking survives the dragged DOM node being
                      // reparented mid-drag (React reorders kill
                      // element-level pointer capture).
                      const onUp = (ev: PointerEvent) => {
                        const armed = dragArmed.current;
                        const wasStarted = armed?.started ?? false;
                        endDrag(true);
                        // Plain click (no drag past threshold) →
                        // toggle collapse, matching the original
                        // header onClick behavior we replaced.
                        if (armed && !wasStarted && ev.target instanceof Node) {
                          // Only fire collapse if pointerup is still
                          // over the same project header — same as a
                          // real click would behave.
                          const header = (ev.target as HTMLElement).closest('[data-project-id]') as HTMLElement | null;
                          if (header?.dataset.projectId === p.id) {
                            setTreeFold("project", p.id, !collapsed, compact);
                          }
                        }
                      };
                      dragListenersRef.current = { move: onDragPointerMove, up: onUp };
                      document.addEventListener("pointermove", onDragPointerMove);
                      document.addEventListener("pointerup", onUp);
                      document.addEventListener("pointercancel", onUp);
                    }}
                    className={cn(
                      "group flex items-center justify-between rounded-md text-[12px] font-semibold cursor-pointer",
                      uppercaseNames && "uppercase tracking-[0.06em]",
                      // Full mode highlights the whole row on hover; compact
                      // mode hovers the centered monogram tile instead.
                      // A light band (half the PROJECTS bar's fill) marks
                      // where each project starts.
                      !compact && "bg-[var(--color-bg-2)]/50 hover:bg-[var(--color-bg-2)]",
                      taskList.length === 0 ? "text-[var(--color-fg-faint)]" : "text-[var(--color-fg)]",
                      menuOpenProjectId === p.id && "bg-[var(--color-hover)]",
                      compact ? "px-0 py-0.5 justify-center" : "pl-2 pr-0 py-1.5",
                      dragProjectId === p.id && "bg-[var(--color-accent)]/15 text-[var(--color-accent)] shadow-lg",
                    )}
                  >
                    {compact ? (
                      // Compact mode: a project monogram tile (initials) —
                      // distinguishable at a glance, unlike a stack of
                      // identical chevrons. Dimmed when collapsed; carries
                      // an aggregated activity dot so collapsed projects
                      // still signal work underneath.
                      <div
                        className={cn(
                          "relative mx-auto flex h-8 w-8 items-center justify-center rounded-md text-[10.5px] font-semibold leading-none transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
                          collapsed ? "text-[var(--color-fg-faint)]" : "text-[var(--color-fg-dim)]",
                        )}
                      >
                        {projectMonogram(p.name)}
                        {(projAttention || projDone) && (
                          <span
                            className="absolute -right-0.5 -top-0.5 block h-2.5 w-2.5 rounded-full ring-2 ring-[var(--color-bg-1)]"
                            style={{ backgroundColor: projAttention ? "var(--color-warn)" : "var(--color-info)" }}
                          />
                        )}
                      </div>
                    ) : (
                      <>
                        <div className="flex min-w-0 items-center gap-1.5">
                          {collapsed
                            ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
                            : <ChevronDown  className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
                          }
                          {renaming && renaming.kind === "proj" && renaming.id === p.id ? (
                            <input
                              ref={renameInputRef}
                              autoFocus
                              value={renaming.value}
                              onChange={e => setRenaming({ ...renaming, value: e.target.value })}
                              onBlur={commitRename}
                              onKeyDown={e => {
                                if (e.key === "Enter") commitRename();
                                else if (e.key === "Escape") setRenaming(null);
                              }}
                              onClick={e => e.stopPropagation()}
                              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
                              className="rounded border border-[var(--color-accent)] bg-[var(--color-bg)] px-1.5 py-0.5 text-[13.5px] outline-none w-full"
                            />
                          ) : (
                            <span className="truncate">{p.name}</span>
                          )}
                          {/* Lives on a server: which one, so a project with
                              the same name here and there reads apart. */}
                          {/* Multi-repo marker sits AFTER the name so
                              project names stay vertically aligned
                              regardless of type (no snake-indent). */}
                          {(p.type ?? "single") === "multi" && (
                            <Tip content={t("multiRepoTip")}>
                              <Layers className="h-3 w-3 shrink-0 text-[var(--color-accent)]" />
                            </Tip>
                          )}
                          {/* Collapsed, the header carries what its hidden
                              rows would draw, as a folded task group's
                              caption does. After the name, not in the action
                              cluster: its hover-only menu button holds its
                              space while invisible, which would strand the
                              marks away from the edge. */}
                          {collapsed && taskList.length > 0 && (
                            <RollupMarks ids={taskList.map(w => w.id).join(",")} testId="project-marks" />
                          )}
                        </div>
                        {/* The `+`, the filter (GH #324) and the menu are drawn
                            at rest; the `+` and the filter go hover-only
                            together while the `+` under the tasks shows
                            (docs/ui.md "One glyph per meaning"). An active
                            filter pins its icon so the user can see why
                            rows are missing. */}
                        <div className="flex items-center gap-0.5">
                          {/* Order: + (create, the headline action), filter, then the
                              project menu at the far right edge, where every other row in
                              the sidebar keeps its menu. */}
                          {/* Single `+` trigger → instant dropdown with the
                              two project-level actions. Replaces the two
                              separate icons (FolderGit2 + GitBranchPlus) we
                              used to show side by side — less visual noise
                              on the row, clearer affordance (the universal
                              "+" = "create / open something here"). */}
                          {/* Hover-only while the button under the tasks shows
                              (bottomNewTask): one always-visible `+` per project, and the
                              header's still a hover away for a long list. */}
                          <ProjectNewTaskRoot
                            projectId={p.id}
                            onOpenChange={(o) => setMenuOpenProjectId(o ? p.id : null)}
                          >
                            <Tip content={t("newTaskForProjectTip")}>
                              <DropdownTrigger asChild>
                                <button
                                  onClick={e => e.stopPropagation()}
                                  // A server project has one thing to make, a
                                  // task on the box: open its dialog straight
                                  // away, not a menu of one item. Radix skips
                                  // its own handler for a prevented event.
                                  onPointerDown={p.server ? (e) => {
                                    e.preventDefault();
                                    void openNewTaskOnServer(p.server!, p.name);
                                  } : undefined}
                                  onKeyDown={p.server ? (e) => {
                                    if (e.key !== "Enter" && e.key !== " ") return;
                                    e.preventDefault();
                                    void openNewTaskOnServer(p.server!, p.name);
                                  } : undefined}
                                  // Icon-only, so there's no text for e2e to
                                  // match on. Keyed by project id because the
                                  // sidebar renders one per project.
                                  data-testid={`project-new-task-${p.id}`}
                                  data-guide="new-task"
                                  data-hover-only={headerPlusHoverOnly || undefined}
                                  className={cn(
                                    "rounded p-1 text-[var(--color-fg-faint)] hover:bg-[var(--color-bg-3)] hover:text-[var(--color-fg)] data-[state=open]:bg-[var(--color-bg-3)] data-[state=open]:text-[var(--color-fg)]",
                                    headerPlusHoverOnly && "opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100",
                                  )}
                                ><Plus className="h-4 w-4" /></button>
                              </DropdownTrigger>
                            </Tip>
                            {/* Don't hand focus back to the "+" on close, the
                                same decline the list-options and task-row menus
                                already make. Here it is not cosmetic: every item
                                in this menu either arms the inline quick-create
                                row or opens a dialog, and BOTH take focus of
                                their own. The row cancels on blur, so Radix
                                returning focus to this trigger after the row has
                                focused its input cancels the row the user just
                                asked for, and the whole gesture silently does
                                nothing.

                                The row hedges against that with a two-frame
                                delay ("matches the Radix dropdown close timing"),
                                but two frames is a bet on ordering, not a
                                barrier: a CI run with 125 tasks in the store lost
                                it, three whole-gesture retries in a row, leaving
                                no menu, no row and focus parked on this button
                                (projects.e2e "applies the YOLO default to a
                                quick-created agent task"). Declining the return
                                removes the race rather than out-running it. */}
                            <DropdownMenu
                              side="right"
                              align="start"
                              sideOffset={4}
                              className="w-[276px]"
                              onCloseAutoFocus={(e) => e.preventDefault()}
                            >
                              <ProjectActionsMenuItems
                                projectId={p.id}
                                onPick={(cli, mode) => {
                                  // The inline name prompt only renders under an
                                  // expanded project, so expand first or the row
                                  // would be invisible on a collapsed one.
                                  setTreeFold("project", p.id, false, compact);
                                  const fallback = defaultTaskName(cli, taskList);
                                  setPendingRepoRoot({
                                    projectId: p.id,
                                    cli,
                                    mode,
                                    // A terminal has no agent to name it: it keeps its old prefilled name.
                                    value: cli === "shell" ? fallback : "",
                                    fallback,
                                    branch: mode === "worktree" ? derivedBranch(fallback, branchPrefix) : "",
                                    branchEdited: false,
                                  });
                                }}
                              />
                            </DropdownMenu>
                          </ProjectNewTaskRoot>
                          <ProjectFilterToggle
                            projectId={p.id}
                            active={filterOn}
                            paused={filterPaused}
                            revealed={menuOpenProjectId === p.id || filterBarOpen || filterPaused}
                            hoverOnly={headerPlusHoverOnly}
                            // Open (or re-focus) the bar; an open bar with
                            // nothing filtering closes instead.
                            onToggle={() => {
                              if (filterBarOpen && !filterOn) closeFilterBar();
                              else setFilterInputs(prev => ({ ...prev, [p.id]: (prev[p.id] ?? 0) + 1 }));
                            }}
                          />
                          <Tip content={t("projectMenuTip")}>
                            <button
                              data-testid={`project-menu-${p.id}`}
                              className={cn(
                                "rounded p-1 text-[var(--color-fg-faint)] hover:bg-[var(--color-bg-3)] hover:text-[var(--color-fg)]",
                              )}
                              // The row's right-click menu IS the project
                              // menu; open that one at the button rather
                              // than keeping a second copy of its items.
                              onClick={(e) => {
                                e.stopPropagation();
                                const r = e.currentTarget.getBoundingClientRect();
                                e.currentTarget.dispatchEvent(new MouseEvent("contextmenu", {
                                  bubbles: true, cancelable: true, clientX: r.left, clientY: r.bottom,
                                }));
                              }}
                            ><MoreVertical className="h-4 w-4" /></button>
                          </Tip>
                        </div>
                      </>
                    )}
                  </div>
                </Tip>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuLabel>{p.name}</ContextMenuLabel>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    disabled={!!p.non_git}
                    onSelect={() => requestAnimationFrame(() => openNewTask(p.id))}
                  >
                    <Plus />
                    {t("ctxNewTask")}
                  </ContextMenuItem>
                  {/* Broadcast to the MAIN agent of every task in this
                      project. Count = live main agents; disabled when there is
                      nothing to fan out to (0 or 1). Computed here so it only
                      runs when the menu is actually open. */}
                  {(() => {
                    const n = taskList.filter(w => tabFacts[w.id]?.liveDefault).length;
                    return (
                      <ContextMenuItem
                        disabled={n <= 1}
                        onSelect={() => requestAnimationFrame(() => useUI.getState().openProjectBroadcast(p.id))}
                      >
                        <Megaphone />
                        {t("broadcast", { count: n })}
                      </ContextMenuItem>
                    );
                  })()}
                  {/* Stop every live task in this project without archiving
                      (GH #119) — the issue's original ask. */}
                  {(() => {
                    const live = taskList.filter(w => mountedTasks.has(w.id));
                    if (live.length === 0) return null;
                    return (
                      <ContextMenuItem
                        onSelect={() => {
                          const st = useApp.getState();
                          for (const w of live) st.stopTask(w.id);
                          useUI.getState().pushToast(
                            live.length === 1 ? t("stoppedOne", { name: live[0].name }) : t("stoppedMany", { count: live.length }),
                            "success",
                          );
                        }}
                      >
                        <CircleStop />
                        {t("stopAll", { count: live.length })}
                      </ContextMenuItem>
                    );
                  })()}
                  {/* The view menu's Expand / Collapse all for this project
                      only. Collapse leaves the project open, or it would be
                      the chevron again and hide what it tidied. */}
                  {!compact && taskList.length > 0 && (() => {
                    const ids = taskList.map(w => w.id);
                    const groupIds = [...new Set(taskList.flatMap(w => (w.group ? [w.group.id] : [])))];
                    return (
                      <>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          data-testid="project-menu-expand-all"
                          onSelect={() => { setTreeFold("project", p.id, false, compact); setSubtreeFolded(ids, groupIds, false); }}
                        >
                          <ChevronsUpDown />
                          {t("expandAll")}
                        </ContextMenuItem>
                        <ContextMenuItem
                          data-testid="project-menu-collapse-all"
                          onSelect={() => setSubtreeFolded(ids, groupIds, true)}
                        >
                          <ChevronsDownUp />
                          {t("collapseAll")}
                        </ContextMenuItem>
                      </>
                    );
                  })()}
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => openSettings("repositories", p.id)}>
                    <Cog />
                    {t("ctxSettings")}
                  </ContextMenuItem>
                  {!compact && (
                    <ContextMenuItem onSelect={() => {
                      setTreeFold("project", p.id, false, compact);
                      setRenaming({ kind: "proj", id: p.id, value: p.name });
                    }}>
                      <Pencil />
                      {t("rename", { ns: "common" })}
                    </ContextMenuItem>
                  )}
                  <ContextMenuSub>
                    <ContextMenuSubTrigger>
                      <Folder />
                      {t("moveToGroup")}
                    </ContextMenuSubTrigger>
                    <ContextMenuSubContent>
                      {allGroups.map(g => (
                        <ContextMenuItem
                          key={g}
                          onSelect={() => { if (g !== groupOf(p)) moveToGroup(p, g); }}
                        >
                          {groupOf(p) === g
                            ? <Check className="text-[var(--color-accent)]" />
                            : <span className="h-3.5 w-3.5 shrink-0" />}
                          <span className="truncate">{g}</span>
                        </ContextMenuItem>
                      ))}
                      {allGroups.length > 0 && <ContextMenuSeparator />}
                      <ContextMenuItem onSelect={() => createGroupWith(p)}>
                        <FolderPlus />
                        {t("newGroup")}
                      </ContextMenuItem>
                      {!!groupOf(p) && (
                        <ContextMenuItem onSelect={() => moveToGroup(p, null)}>
                          <FolderMinus />
                          {t("removeFromGroup")}
                        </ContextMenuItem>
                      )}
                    </ContextMenuSubContent>
                  </ContextMenuSub>
                  {isMulti && (
                    <ContextMenuItem onSelect={async () => {
                      await projectUpdate({ ...p, spotlight_enabled: !p.spotlight_enabled });
                      await loadAll();
                    }}>
                      <Radio />
                      {p.spotlight_enabled ? t("spotlightDisable") : t("spotlightEnable")}
                    </ContextMenuItem>
                  )}
                  {/* A server project's folder is on the box: no Finder here. */}
                  {!p.server && (
                    <ContextMenuItem onSelect={() => openPath(p.root_path).catch(() => {})}>
                      <FolderOpen />
                      {t("revealInFinder", { manager: FILE_MANAGER })}
                    </ContextMenuItem>
                  )}
                  <ContextMenuItem onSelect={() => copyToClipboard(p.root_path, "path")}>
                    <Copy />
                    {t("copyPath")}
                  </ContextMenuItem>
                  {/* A server project's tasks run on the box, on its logins. */}
                  {!p.server && <CredentialsMenuItems projectId={p.id} />}
                  <ContextMenuSeparator />
                  <ContextMenuItem destructive onSelect={async () => {
                    const ui = useUI.getState();
                    const ok = await ui.askConfirm({
                      title: t("removeProjectTitle", { name: p.name }),
                      message: t("removeProjectMessage"),
                      confirmLabel: t("remove", { ns: "common" }),
                      destructive: true,
                    });
                    const confirmed = typeof ok === "boolean" ? ok : ok.confirmed;
                    if (!confirmed) return;
                    ui.setBusy(t("removingBusy", { name: p.name }));
                    try {
                      await projectRemove(p.id);
                      await loadAll();
                    } finally {
                      ui.setBusy(null);
                    }
                  }}>
                    <Trash2 />
                    {t("removeProject")}
                  </ContextMenuItem>
                </ContextMenuContent>
                </ContextMenuRoot>
                {/* The filter bar's own line (GH #324), under the header and
                    above the rows it filters. Shown collapsed or not: the
                    first filter to go on expands the project. */}
                {filterBarOpen && (
                  <ProjectFilterBar
                    projectId={p.id}
                    notifCount={notifCount}
                    focusKey={filterInputs[p.id] ?? 0}
                    onClose={closeFilterBar}
                    onActivate={() => { if (collapsed) setTreeFold("project", p.id, false, compact); }}
                  />
                )}

                {/* Store order IS display order. Rust sorts the task list by
                    manual `order` then `created` (so a project nobody has
                    dragged still reads oldest-first, and new tasks append at
                    the bottom), and a live drag splices the same array — an
                    extra sort here would fight the drag. */}
                <Expand open={!collapsed}>
                {layoutTaskList(visibleTasks, groupFor).map(seg => {
                  const slot = (w: Task) => (
                    <TaskRowSlot
                      key={w.id}
                      w={w}
                      compact={compact}
                      dragging={dragTaskIds.has(w.id)}
                      // Only the dragged rows read it; a shared value would
                      // re-render every memoized row on every pointermove.
                      dragTy={dragTaskIds.has(w.id) ? dragTaskTy : 0}
                      onDragPointerDown={onTaskDragPointerDownStable}
                      clickSuppressed={taskClickSuppressed}
                    />
                  );
                  const row = (w: Task) => (inlinePromptPlaced && place?.kind === "beside" && place.anchorId === w.id
                    ? (
                      <Fragment key={w.id}>
                        {place.side === "above" && inlinePrompt}
                        {slot(w)}
                        {place.side === "below" && inlinePrompt}
                      </Fragment>
                    )
                    : slot(w));
                  // Task groups (src/lib/taskGroups.ts): a drawn group is one
                  // contiguous block at its first member's position.
                  if (seg.kind === "task") return row(seg.task);
                  // Collapse is ignored on the icon rail, which has no caption
                  // to expand it from. A collapsed group still shows the row
                  // of the task you are on, whatever route got you there.
                  // A filter shows its matches even inside a collapsed group:
                  // otherwise searching for a task that sits in one would
                  // leave the match hidden behind the caption. (The layout
                  // already runs over the FILTERED rows, so a group with no
                  // matches is not drawn at all.) The sidebar query does it
                  // the way it opens projects, through foldOf: the group
                  // draws open unless folded during this query.
                  //
                  // Two facts, kept apart: `groupCollapsed` is the fold the
                  // chevron shows and toggles (stored, or the query's);
                  // `rowsHidden` is whether this render hides members. For
                  // the per-project filter they differ. Folding the filter into
                  // the first made the chevron point "expanded" while filtering,
                  // so a click collapsed the group invisibly and it snapped shut
                  // the moment the filter cleared, looking like lost tasks.
                  const groupCollapsed = !compact && foldOf("taskGroup", seg.group.id, !!collapsedTaskGroups[seg.group.id]);
                  const rowsHidden = groupCollapsed && !filterOn;
                  // (And the row being dragged: it must not vanish from under
                  // the cursor while it hovers a collapsed group.)
                  const shown = rowsHidden
                    ? seg.tasks.filter(t => t.id === activeTask || dragTaskIds.has(t.id))
                    : seg.tasks;
                  return (
                    <TaskGroupBlock
                      key={`group:${seg.group.id}`}
                      group={seg.group}
                      projectId={p.id}
                      label={groupLabel(seg.group, tasks, t)}
                      compact={compact}
                      count={seg.tasks.length}
                      memberIds={seg.tasks.map(t => t.id)}
                      // Collapse all keeps the group open, like the project's.
                      onExpandAll={() => setSubtreeFolded(seg.tasks.map(t => t.id), [seg.group.id], false)}
                      onCollapseAll={() => setSubtreeFolded(seg.tasks.map(t => t.id), [], true)}
                      broadcastCount={seg.tasks.filter(t => tabFacts[t.id]?.liveDefault).length}
                      liveMemberIds={seg.tasks.filter(t => mountedTasks.has(t.id)).map(t => t.id)}
                      onNewTask={(cli, mode) => startInlineNewTask(p.id, cli, mode, { kind: "groupTop", groupId: seg.group.id })}
                      collapsed={groupCollapsed}
                      summarized={rowsHidden}
                      onToggleCollapsed={() => {
                        if (blockClickSuppressed.current) { blockClickSuppressed.current = false; return; }
                        const id = seg.group.id;
                        setTreeFold("taskGroup", id, !foldOf("taskGroup", id, !!useApp.getState().collapsedTaskGroups[id]), compact);
                      }}
                      dragging={dragBlockId === seg.group.id && blockDragArmed.current?.projectId === p.id}
                      dragTy={dragBlockTy}
                      onDragPointerDown={onBlockDragPointerDown}
                    >
                      {inlinePromptPlaced && place?.kind === "groupTop" && place.groupId === seg.group.id && inlinePrompt}
                      {seg.tasks.map(w => <Expand key={w.id} open={shown.includes(w)}>{row(w)}</Expand>)}
                    </TaskGroupBlock>
                  );
                })}
                {noMatches && (
                  <div
                    data-testid={`project-filter-empty-${p.id}`}
                    className="ml-3 mr-1 mb-px flex h-[var(--task-row-h)] items-center justify-center gap-1.5 px-2 text-[13px] text-[var(--color-fg-faint)]"
                  >
                    <span className="truncate">{t("taskFilter.noMatches")}</span>
                    <button
                      className="shrink-0 rounded px-1 text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
                      onClick={() => {
                        // The project's own filter is the nearer cause when
                        // both are on; clear that first.
                        if (!filterOn) { setSidebarQuery(""); return; }
                        setTaskFilterText(p.id, "");
                        if (filter?.bell) toggleTaskFilterBell(p.id);
                        closeFilterBar();
                      }}
                    >{t("taskFilter.clear")}</button>
                  </div>
                )}
                {/* Tasks mid-creation (GH #242) — a real Task doesn't exist
                    yet, so these come from pendingTaskList, not taskList.
                    Rendered after the real rows, compact mode excluded (same
                    as TaskRow's own compact branch: no room for a labeled
                    row on the icon rail). */}
                {!compact && pendingForProject.map(t => (
                  <PendingTaskRow key={t.id} pending={t} />
                ))}
                {/* Inline name prompt renders at the BOTTOM — that's
                    where a newly-created repo-root task lands in
                    the sort order, so the row physically appears in
                    the spot it'll occupy after Enter. Unless it was asked
                    for beside a row or at a group's top (`inlinePrompt`). */}
                {inlinePrompt && !inlinePromptPlaced && inlinePrompt}
                </Expand>
                {/* "New task" under the project's tasks: the SAME dropdown
                    as the row's `+` icon, at the bottom where the new task
                    lands (the inline name row renders just above). Always on
                    an empty project; with tasks, per the newTaskButton pref
                    (auto: while there are two or fewer projects, where one
                    long list puts the header's `+` far from its result). */}
                {bottomNewTask && pendingRepoRoot?.projectId !== p.id && pendingForProject.length === 0 && (
                  <div
                    className="ml-3 mr-1 mb-px"
                    onClick={e => e.stopPropagation()}
                  >
                    <ProjectNewTaskRoot projectId={p.id}>
                      <DropdownTrigger asChild>
                        <button
                          data-testid={`project-empty-new-task-${p.id}`}
                          data-guide="new-task-empty"
                          data-variant={taskList.length === 0 ? "empty" : "quiet"}
                          // Empty project: a dashed box at the task row's height
                          // (--task-row-h), standing in for the missing row.
                          // Under tasks: a lone centered `+` on a borderless
                          // row the height of a task row (--task-row-h), so it does not read as one more
                          // task; the row highlights on hover and while open.
                          aria-label={taskList.length === 0 ? undefined : t("ctxNewTask")}
                          title={taskList.length === 0 ? undefined : t("ctxNewTask")}
                          className={taskList.length === 0
                            ? "flex h-[var(--task-row-h)] w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-[var(--color-border)] bg-transparent px-2 text-[13px] text-[var(--color-fg-dim)] hover:border-[var(--color-accent-soft)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)] data-[state=open]:border-[var(--color-accent-soft)] data-[state=open]:bg-[var(--color-hover)] data-[state=open]:text-[var(--color-fg)]"
                            : "flex h-[var(--task-row-h)] w-full items-center justify-center rounded-md bg-transparent px-2 text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)] data-[state=open]:bg-[var(--color-hover)] data-[state=open]:text-[var(--color-fg)]"}
                        >
                          <Plus className={taskList.length === 0 ? "h-3.5 w-3.5 shrink-0" : "h-4 w-4 shrink-0"} />
                          {taskList.length === 0 && <span>{t("ctxNewTask")}</span>}
                        </button>
                      </DropdownTrigger>
                      <DropdownMenu side="right" align="start" sideOffset={4} className="w-[276px]">
                        <ProjectActionsMenuItems
                                projectId={p.id}
                                onPick={(cli, mode) => {
                                  // The inline name prompt only renders under an
                                  // expanded project, so expand first or the row
                                  // would be invisible on a collapsed one.
                                  setTreeFold("project", p.id, false, compact);
                                  const fallback = defaultTaskName(cli, taskList);
                                  setPendingRepoRoot({
                                    projectId: p.id,
                                    cli,
                                    mode,
                                    // A terminal has no agent to name it: it keeps its old prefilled name.
                                    value: cli === "shell" ? fallback : "",
                                    fallback,
                                    branch: mode === "worktree" ? derivedBranch(fallback, branchPrefix) : "",
                                    branchEdited: false,
                                  });
                                }}
                              />
                      </DropdownMenu>
                    </ProjectNewTaskRoot>
                  </div>
                )}

              </div>
            );
          };
          // Collapsible group folder wrapping its member projects. Groups
          // are pure UI (a label on Project) — this renders the header +
          // indented members, with collapse state keyed by group NAME.
          const renderGroup = (name: string, members: typeof projects) => {
            // `name` is the key (groupOf, upper case); the header shows the label.
            const label = projectGroupLabel(members, name);
            // Object.hasOwn: the record round-trips through JSON.parse, so a
            // group named "toString"/"constructor" would otherwise read an
            // inherited function off the prototype and render collapsed.
            const collapsed = foldOf("folder", name, Object.hasOwn(collapsedGroups, name) && collapsedGroups[name] === true);
            const toggleGroup = () => setTreeFold("folder", name, !collapsed, compact);
            // Count ALL members (hidden inactive ones included) — the header
            // count is also what Rename/Ungroup operate on, so it must not
            // understate the group while "Hide inactive projects" is on.
            const totalCount = projects.filter(x => groupOf(x) === name).length;
            // Aggregated activity for a collapsed folder, so hidden members
            // can still call for the user. The rail has room for one corner
            // dot (attention > done), the signal the compact project
            // monogram carries; the full header carries the marks.
            const memberIds = new Set(members.map(m => m.id));
            const grpWs = collapsed
              ? tasks.filter(w => memberIds.has(w.project_id) && !w.archived)
              : [];
            const grpAttention = compact && collapsed && grpWs.some(w => needsAttention(w.id));
            const grpDone = compact && collapsed && !grpAttention && grpWs.some(w => isWorkDone(w.id));
            // User-assigned accent (Object.hasOwn: JSON-parsed record, see
            // `collapsed` above). Unknown keys resolve to undefined = default.
            const accent = groupColorCss(
              Object.hasOwn(groupColors, name) ? groupColors[name] : undefined,
            );
            if (compact) {
              // Compact rail: a chevron-only divider row (no room for a
              // label — the tooltip carries name + count). Members render
              // as regular monogram tiles below, hidden when collapsed.
              return (
                <div key={`group:${name}`}>
                  <Tip content={`${label} (${totalCount})`}>
                    <button
                      type="button"
                      aria-expanded={!collapsed}
                      onClick={() => setTreeFold("folder", name, !collapsed, compact)}
                      // Inline color deliberately beats the hover class — a
                      // colored folder stays its color under the cursor.
                      style={accent ? { color: accent } : undefined}
                      className="relative mx-auto flex h-6 w-8 items-center justify-center rounded-md text-[var(--color-fg-faint)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
                    >
                      {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      {(grpAttention || grpDone) && (
                        <span
                          className="absolute -right-0.5 -top-0.5 block h-2 w-2 rounded-full ring-2 ring-[var(--color-bg-1)]"
                          style={{ backgroundColor: grpAttention ? "var(--color-warn)" : "var(--color-info)" }}
                        />
                      )}
                    </button>
                  </Tip>
                  <Expand open={!collapsed}>{members.map(renderProject)}</Expand>
                </div>
              );
            }
            const isGroupRenaming = renaming?.kind === "group" && renaming.id === name;
            return (
              <div
                key={`group:${name}`}
                data-group-section={name}
                style={dragGroupName === name ? { transform: `translateY(${dragGroupTy}px)`, position: "relative", zIndex: 20 } : undefined}
              >
                <ContextMenuRoot>
                  <ContextMenuTrigger className="contents">
                    <div
                      data-group-name={name}
                      role="button"
                      tabIndex={0}
                      aria-expanded={!collapsed}
                      // The rename input's blur (→ commitRename → renaming
                      // cleared) fires between pointerdown and click, so a
                      // click that merely dismisses the input would ALSO
                      // toggle collapse if we checked state in onClick.
                      // Capture "was renaming" at pointerdown instead.
                      // The header doubles as the folder's DRAG HANDLE —
                      // same arm-on-pointerdown / start-past-threshold
                      // pattern as project rows, so a plain click still
                      // toggles collapse.
                      onPointerDown={(ev) => {
                        if (ev.button !== 0) return;
                        suppressGroupToggle.current = isGroupRenaming;
                        if (isGroupRenaming) return;
                        const target = ev.target as HTMLElement;
                        if (target.closest("button, input, a, [data-no-drag]")) return;
                        const section = (ev.currentTarget as HTMLElement).closest("[data-group-section]");
                        if (!section) return;
                        groupDragArmed.current = {
                          name, x: ev.clientX, y: ev.clientY, started: false,
                          grabOffsetY: ev.clientY - section.getBoundingClientRect().top,
                          appliedTy: 0, pointerY: ev.clientY,
                        };
                        const onUp = () => {
                          const wasStarted = groupDragArmed.current?.started ?? false;
                          endGroupDrag(true);
                          if (wasStarted) {
                            // The click that follows pointerup must not
                            // collapse the folder that was just dragged.
                            // Reset on a macrotask in case no click fires
                            // (pointerup landed off the header).
                            suppressGroupToggle.current = true;
                            setTimeout(() => { suppressGroupToggle.current = false; }, 0);
                          }
                        };
                        groupDragListenersRef.current = { move: onGroupDragPointerMove, up: onUp };
                        document.addEventListener("pointermove", onGroupDragPointerMove);
                        document.addEventListener("pointerup", onUp);
                        document.addEventListener("pointercancel", onUp);
                      }}
                      onClick={() => {
                        if (suppressGroupToggle.current) { suppressGroupToggle.current = false; return; }
                        toggleGroup();
                      }}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter" || ev.key === " ") {
                          ev.preventDefault();
                          toggleGroup();
                        }
                      }}
                      // Accent yields to the drag/drop states below — their
                      // classes lose to an inline style, so skip it while
                      // this header is a drop target or being dragged.
                      style={accent && dragOverGroup !== name && dragGroupName !== name
                        ? { color: accent }
                        : undefined}
                      className={cn(
                        // Same size/weight as project rows (an 11.5px header
                        // read weaker than its members), but the DEFAULT
                        // color is the muted fg-faint of inactive projects —
                        // folders are structure, not content, and only an
                        // assigned accent should make one loud. Matches the
                        // Default swatch in the color picker.
                        "flex cursor-pointer items-center gap-1.5 rounded-md py-1 pl-2 pr-2 text-[12px] font-semibold text-[var(--color-fg-faint)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
                        uppercaseNames && "uppercase tracking-[0.06em]",
                        // Drop target while a project drag hovers this header.
                        dragOverGroup === name && "bg-[var(--color-accent)]/15 text-[var(--color-accent)] ring-1 ring-inset ring-[var(--color-accent)]",
                        // The folder itself is being dragged.
                        dragGroupName === name && "bg-[var(--color-accent)]/15 text-[var(--color-accent)] shadow-lg",
                      )}
                    >
                      {collapsed
                        ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
                        : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />}
                      {/* No own color class when accented — inherits the
                          header's currentColor so glyph + name match. */}
                      <Folder className={cn("h-3.5 w-3.5 shrink-0", !accent && "text-[var(--color-fg-faint)]")} />
                      {renaming?.kind === "group" && renaming.id === name ? (
                        <input
                          ref={renameInputRef}
                          autoFocus
                          value={renaming.value}
                          // Stored as typed (GH #506); the header's case is
                          // the uppercaseNames pref, and groupOf keys the
                          // group case-insensitively.
                          onChange={e => setRenaming({ ...renaming, value: e.target.value })}
                          onBlur={commitRename}
                          onKeyDown={e => {
                            if (e.key === "Enter") commitRename();
                            else if (e.key === "Escape") setRenaming(null);
                            // Don't leak Enter/Space to the header's own
                            // keydown toggle.
                            e.stopPropagation();
                          }}
                          onClick={e => e.stopPropagation()}
                          onPointerDown={e => e.stopPropagation()}
                          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
                          className="w-full min-w-0 flex-1 rounded border border-[var(--color-accent)] bg-[var(--color-bg)] px-1.5 py-0.5 text-[12px] normal-case tracking-normal outline-none"
                        />
                      ) : (
                        <span className="truncate">{label}</span>
                      )}
                      {/* One of each mark its hidden rows would draw, the
                          collapsed project's own rule. It used to be one dot
                          (attention, else done), which said nothing about an
                          agent still working in there. */}
                      {collapsed && grpWs.length > 0 && (
                        <RollupMarks ids={grpWs.map(w => w.id).join(",")} testId="folder-marks" />
                      )}
                      {!isGroupRenaming && (
                        <span className="ml-auto shrink-0 tabular-nums text-[11px] text-[var(--color-fg-faint)]">{totalCount}</span>
                      )}
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <GroupActionsMenuItems
                      name={name}
                      accent={accent}
                      onSetColor={key => setGroupColor(name, key)}
                      onUngroup={() => dissolveGroup(name)}
                      onRename={() => setRenaming({ kind: "group", id: name, value: label })}
                    />
                  </ContextMenuContent>
                </ContextMenuRoot>
                {/* Indented members with a tree guide line — reads as
                    "inside the folder" without stealing much width. */}
                <Expand open={!collapsed}>
                  <div
                    // Tint the guide line toward the group's accent so a
                    // long member list stays attributable mid-scroll. If
                    // color-mix is unavailable the invalid value is dropped
                    // and the class's border color applies.
                    style={accent ? { borderColor: `color-mix(in srgb, ${accent} 45%, transparent)` } : undefined}
                    className="ml-[13px] flex flex-col gap-0.5 border-l border-[var(--color-border-soft)] pl-1"
                  >
                    {members.map(renderProject)}
                  </div>
                </Expand>
              </div>
            );
          };
          // Section the inline-shown projects (shownInline: active, plus ANY
          // grouped project since folders never fold). Ungrouped active
          // projects render in place; a group renders as one folder at its
          // FIRST member's position with all its members. Only ungrouped
          // inactive projects drop to the flat fold below. Keyboard nav
          // (useShortcuts) walks the same visualProjectOrder.
          // A server's projects live under it in SERVERS (the rail keeps
          // them inline: it draws no section headers).
          const sections = projectSections(compact ? activeProjects : activeProjects.filter(p => !p.server));
          return (
            <>
              {/* Active projects render in place (original order). */}
              {sections.map(s => s.kind === "loose" ? renderProject(s.p) : renderGroup(s.name, s.members))}
              {/* "INACTIVE PROJECTS" section header — same type treatment as
                  the PROJECTS header above. Clicking it toggles the fold; the
                  inactive group renders BELOW it so revealing never reshuffles
                  the active rows. */}
              {!queryOn && hideInactiveProjects && inactiveCount > 0 && (
                <button
                  key="inactive-header"
                  type="button"
                  onClick={() => setShowInactive(v => !v)}
                  title={compact ? t(inactiveCount === 1 ? "inactiveTipOne" : "inactiveTipMany", { count: inactiveCount }) : undefined}
                  className={cn(
                    "flex items-center text-[12px] uppercase tracking-wider text-[var(--color-fg-dim)] hover:text-[var(--color-fg)] transition-colors",
                    compact ? "flex-col gap-1 py-1" : "justify-between px-2 py-1 mt-1",
                  )}
                >
                  {compact ? (
                    <>
                      {showInactive
                        ? <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                        : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                      <span className="tabular-nums normal-case">{inactiveCount}</span>
                    </>
                  ) : (
                    <>
                      <span className="flex items-center gap-1">
                        {showInactive
                          ? <ChevronDown className="h-3 w-3 shrink-0" />
                          : <ChevronRight className="h-3 w-3 shrink-0" />}
                        {t("inactiveHeader")}
                      </span>
                      <span className="tabular-nums">{inactiveCount}</span>
                    </>
                  )}
                </button>
              )}
              {/* data-inactive-fold marks this as a separate drag domain:
                  rows here are ungrouped inactive projects, so drags across
                  the fold reorder only and never touch group labels. */}
              {!queryOn && hideInactiveProjects && (
                <Expand open={showInactive}>
                  <div data-inactive-fold className="flex flex-col gap-0.5">
                    {inactiveProjects.map(renderProject)}
                  </div>
                </Expand>
              )}
              {/* What the filter took away, said once at the bottom instead
                  of as a row of empty project headers. */}
              {queryOn && activeProjects.length === 0 && (
                <div
                  data-testid="sidebar-filter-empty"
                  className="flex h-[var(--task-row-h)] items-center justify-center gap-1.5 px-2 text-[13px] text-[var(--color-fg-faint)]"
                >
                  <span className="truncate">{t("filterBar.noMatches")}</span>
                  <button
                    className="shrink-0 rounded px-1 text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
                    onClick={() => setSidebarQuery("")}
                  >{t("filterBar.clear")}</button>
                </div>
              )}
              {/* How much of the list the filter left, and how many projects
                  it folded away. Down here rather than beside the chips: see
                  the note on the chips row. */}
              {queryOn && activeProjects.length > 0 && (
                <div className="flex flex-col gap-0.5 px-2 pt-1.5 text-[11.5px] tabular-nums text-[var(--color-fg-faint)]">
                  <span data-testid="sidebar-filter-count">
                    {t("filterBar.count", { shown: queryMatchIds?.size ?? 0, total: queryLiveTasks.length })}
                  </span>
                  {projects.length > activeProjects.length && (
                    <span data-testid="sidebar-filter-hidden">
                      {t("filterBar.hidden", { count: projects.length - activeProjects.length })}
                    </span>
                  )}
                </div>
              )}
              {/* Other computers, inline at the end of the list: local work
                  keeps the top, and they scroll with it. */}
              {!compact && (
                <div data-testid="remote-inline" className="mt-4 empty:hidden">
                  <RemoteSidebarSection projects={projects.filter(p => !!p.server)} renderProject={renderProject} isActive={projectIsActive} />
                </div>
              )}
            </>
          );
          })()}
        </div>
      </div>
      </div>
        {/* The compact rail scrolls with no visible bar (a 10px bar is a sixth
            of a 56px rail), so the fade is what says there is more below. */}
        {compact && moreBelow && (
          <div
            aria-hidden
            data-testid="sidebar-more-below"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-[var(--color-bg-1)] to-transparent"
          />
        )}
      </div>

      {/* The bottom stack: profile strip (conditional) + footer, in ONE
          positioned container so UpdateCard can anchor to its top edge.
          Deliberately NOT `bottom-[calc(var(--bottom-bar-h)*2)]` or similar:
          the strip is conditional, so any arithmetic offset is wrong half the
          time, and it would silently drift the moment either bar changed
          height. `bottom-full` is the same answer in both states. */}
      <div className="relative">

        {/* The profile indicator, above the footer and below the project
            list. Renders nothing until a profile exists. */}

        {/* Footer */}
        <div className={cn(
          "flex border-t border-[var(--color-border-soft)] gap-1 [&_button]:shrink-0",
          // --bottom-bar-h (expanded) is the shared height for every bottom
          // bar. Compact mode stays a vertical icon stack with its own padding.
          compact ? "flex-col items-center gap-1 p-2" : "items-center h-[var(--bottom-bar-h)] px-2",
          !compact && sidebarWidth < 212 && "gap-0 [&_button]:w-[20px]",
        )} data-testid="sidebar-footer">
          {/* Left cluster (full mode): support — bug + contact. The bug
              button opens a prefilled GitHub issue (public tracker, better
              than email for triage + dedupe); Contact stays a mailto: that
              opens the user's default mail client. Compact mode is
              flex-col, so left/right ordering collapses into a top/bottom
              stack. */}
          {/* Coffee leads the row: it is the one footer control with live
              state (keeping the Mac awake), so it gets the corner. */}
          <CaffeinateControl compact={compact} />
          {/* Theme, next in the row. It came down from the title bar when the
              profile chip took that space: it is a set-once preference, not a
              thing you reach for while driving an agent, and this footer is
              where the other set-once affordances already live. */}
          <ThemePicker />
          <Tip content={t("reportBug")}>
            <Button size="icon" variant="icon" aria-label={t("reportBug")} data-testid="sidebar-report-bug"
              onClick={() => { void reportBug(); }}>
              <Bug className={iconSize(compact)} />
            </Button>
          </Tip>
          <Tip content={t("contact")}>
            <Button size="icon" variant="icon" aria-label={t("contact")} data-testid="sidebar-contact"
              onClick={() => openMailto("contact@termic.dev", t("contactSubject"), "")}>
              <Mail className={iconSize(compact)} />
            </Button>
          </Tip>
          <Tip content={t("shortcuts")}>
            <Button size="icon" variant="icon" aria-label={t("shortcuts")} data-testid="sidebar-shortcuts" onClick={() => useUI.getState().openShortcutsHelp()}>
              <Keyboard className={iconSize(compact)} />
            </Button>
          </Tip>
          {/* Activity monitor: per-agent CPU / memory. Opens a SEPARATE
              window (not a dialog) so it keeps updating while you drive the
              agent it is measuring. Sampling starts with that window and
              stops when it closes. */}
          <Tip content={t("activityTip")}>
            <Button
              size="icon"
              variant="icon"
              data-testid="open-activity"
              aria-label={t("activityTip")}
              onClick={() => { void procmonOpenWindow().catch(() => {}); }}
            >
              <Activity className={iconSize(compact)} />
            </Button>
          </Tip>
          {/* Token usage, beside the activity monitor: tokens per task. */}
          <Tip content={t("dialogs:tokenUsage.title")}>
            <Button size="icon" variant="icon" data-testid="open-token-usage" aria-label={t("dialogs:tokenUsage.title")}
              onClick={() => useUI.getState().openTokenUsage()}>
              <Gauge className={iconSize(compact)} />
            </Button>
          </Tip>
          <RemoteFooterButton className={iconSize(compact)} />
          {/* Settings sits alone on the right.

              The PROFILE control that used to sit beside it moved to the title
              bar with the rest of the profile UI (GH #280). "Add project" was
              removed earlier for a different reason: it duplicated the button
              in the PROJECTS header, which is where the action belongs, next
              to the list it acts on. */}
          <Tip content={t("settingsTip", { combo: kbd("⌘,") })}>
            <Button size="icon" variant="icon" data-testid="sidebar-settings" aria-label={t("settingsTip", { combo: kbd("⌘,") })} className={compact ? undefined : "ml-auto"}
                    onClick={() => openSettings()}>
              <Settings className={iconSize(compact)} />
            </Button>
          </Tip>
        </div>
      </div>

      </aside>
    </InlineNewTaskContext.Provider>

      {/* Drag handle on the sidebar's right edge — disabled in compact mode
          (compact has a fixed 56px width that's the whole point of the mode). */}
      {!compact && (
        <ResizeHandle
          direction="x"
          label="sidebar-width"
          anchor="right"
          onDrag={(dx) => {
            // Read the CURRENTLY RENDERED width via DOM measurement, not
            // the stored preferred — when the window is narrow the clamp
            // in App.tsx caps the visual width below preferred, and
            // dragging from the preferred would feel disconnected.
            // Measuring from the actual element keeps the drag responsive.
            // The user's new value becomes the preferred (their ceiling
            // until the next manual drag).
            const cur = asideRef.current?.getBoundingClientRect().width
              ?? useApp.getState().sidebarWidth;
            const next = Math.round(Math.max(160, Math.min(800, cur + dx)));
            useApp.getState().setSidebarWidth(next);
          }}
        />
      )}
    </div>
  );
}

/** Tailwind size class for sidebar icons, beefier in compact mode where the
 *  56px column has the budget for it (and the icons need to be readable
 *  without text labels). */
/** Two-character monogram for the compact-rail project tile — just the
 *  first two letters of the name (`termic` → TE, `my-app` → MY). The
 *  tooltip still carries the full name. */
function projectMonogram(name: string): string {
  const cleaned = name.trim();
  return cleaned ? cleaned.slice(0, 2).toUpperCase() : "?";
}

/** An on/off row in a dropdown: label left, a small switch right, its
 *  explanation in a tooltip. Selecting it flips the value and keeps the menu
 *  open. The switch is drawn, not a <button>: the row is the control. */
function MenuSwitchRow({ label, tip, on, onToggle, testId }: {
  label: string; tip: string; on: boolean; onToggle: () => void; testId?: string;
}) {
  return (
    <Tip content={tip} side="left">
      <DropdownItem
        data-testid={testId}
        data-on={on ? "true" : "false"}
        onSelect={(e) => { e.preventDefault(); onToggle(); }}
        className="items-center justify-between gap-4"
      >
        <span>{label}</span>
        <span
          aria-hidden
          className="relative h-4 w-7 shrink-0 rounded-full"
          style={{ background: on ? "var(--color-accent)" : "var(--color-bg-3)", transition: "background-color 150ms" }}
        >
          <span
            className="absolute top-0.5 h-3 w-3 rounded-full shadow-sm"
            style={{
              left: on ? 14 : 2,
              background: on ? "var(--color-accent-knob)" : "#fff",
              transition: "left 150ms, background-color 150ms",
            }}
          />
        </span>
      </DropdownItem>
    </Tip>
  );
}

function iconSize(compact: boolean) {
  // Bumped one step in both modes. h-4 (16px) felt undersized next to
  // 14px body text; h-[18px] reads as deliberate without taking over.
  // Compact mode jumps to h-6 (24px) — icon-only mode benefits more from
  // the size since there's no label crutch.
  return compact ? "h-6 w-6" : "h-[18px] w-[18px]";
}

// Tiny status badge reused on both the task header (aggregated, when
// collapsed) and on each tab child row.
//   done      → solid blue bullet (work finished, untouched until input)
//   attention → orange bell (agent explicitly blocked on user)
// The "working" spinner is opt-in (Settings → Notifications → Work-in-progress
// indicator) and OFF by default — it can misfire on noisy TUIs (Claude
// Code's continuous redraws, Codex's status counter). The internal
// workState=="working" is always tracked so the done detector fires on
// busy→idle transitions; this badge just surfaces it when enabled.
// `data-testid="work-badge"` + `data-work-state` are the DOM hook the e2e
// suite asserts on: this badge is what a user actually sees, so specs read it
// instead of peeking at `tab.workState` in the store.
/** The right-click menu of a multi-selection: what applies to every selected
 *  task at once. Mounted only while open, anchored on the row that was
 *  right-clicked; reads the selection and the stores when it opens rather
 *  than subscribing every row to them. */
function MultiTaskMenu({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation("sidebar");
  const [ids] = useState(() => {
    const sel = useTaskSelection.getState().ids;
    return useApp.getState().tasks.filter(x => sel.includes(x.id) && !x.archived).map(x => x.id);
  });
  const st = useApp.getState();
  const live = ids.filter(id => st.mountedTasks.has(id));
  // The selected tasks a broadcast reaches: those with a live main agent.
  const broadcastIds = liveMainAgentTaskIds(ids, st.tabs);
  // The tasks markTaskUnread would mark: it picks the active terminal tab,
  // else the first. Tasks never opened have none, and one already marked
  // has nothing left to mark; both are left out of the count.
  const unreadIds = ids.filter(id => {
    const list = st.tabs[id] ?? [];
    const tab = list.find(x => x.id === st.activeTab[id] && x.type === "terminal") ?? list.find(x => x.type === "terminal");
    return !!tab && tab.type === "terminal" && !tab.markedUnread;
  });
  const done = () => { useTaskSelection.getState().clear(); onClose(); };
  return (
    <DropdownRoot open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DropdownTrigger asChild>
        <span aria-hidden className="pointer-events-none absolute inset-0" />
      </DropdownTrigger>
      <DropdownMenu side="right" align="start" onCloseAutoFocus={(e) => e.preventDefault()}>
        {/* Portal events bubble through the React tree to the row's click,
            which would end the selection and open the task. */}
        <div data-testid="multi-task-menu" onClick={(e) => e.stopPropagation()}>
          <DropdownLabel>{t("statusBucketCount", { count: ids.length })}</DropdownLabel>
          <DropdownItem
            className="items-center [&>svg]:mt-0"
            data-testid="multi-task-mark-unread"
            disabled={unreadIds.length === 0}
            onSelect={() => {
              const app = useApp.getState();
              for (const id of unreadIds) app.markTaskUnread(id);
              done();
            }}
          >
            <CircleDot className="h-4 w-4" />
            <span>{t("multiMarkUnread", { count: unreadIds.length })}</span>
          </DropdownItem>
          {/* Disabled at 0 or 1 like the project's: one main agent is the
              single-task broadcast's job. */}
          <DropdownItem
            className="items-center [&>svg]:mt-0"
            data-testid="multi-task-broadcast"
            disabled={broadcastIds.length <= 1}
            onSelect={() => {
              done();
              // After the menu has closed, so the dialog takes focus. A timer,
              // not a frame: rAF never fires on an occluded window
              // (docs/gotchas.md).
              setTimeout(() => useUI.getState().openTasksBroadcast(broadcastIds), 0);
            }}
          >
            <Megaphone className="h-4 w-4" />
            <span>{t("broadcast", { count: broadcastIds.length })}</span>
          </DropdownItem>
          {live.length > 0 && (
            <DropdownItem
              className="items-center [&>svg]:mt-0"
              data-testid="multi-task-stop"
              onSelect={() => {
                const app = useApp.getState();
                for (const id of live) app.stopTask(id);
                useUI.getState().pushToast(t("stoppedMany", { count: live.length }), "success");
                done();
              }}
            >
              <CircleStop className="h-4 w-4" />
              <span>{t("multiStopTasks", { count: live.length })}</span>
            </DropdownItem>
          )}
          <DropdownSeparator />
          <DropdownItem
            className="items-center [&>svg]:mt-0"
            data-testid="multi-task-archive"
            onSelect={() => {
              done();
              // After the menu has closed, as for the broadcast above.
              setTimeout(() => {
                void confirmAndArchiveMany(useApp.getState().tasks.filter(x => ids.includes(x.id)));
              }, 0);
            }}
          >
            <Archive className="h-4 w-4" />
            <span>{t("multiArchive", { count: ids.length })}</span>
          </DropdownItem>
        </div>
      </DropdownMenu>
    </DropdownRoot>
  );
}

/** Picks the row a real task gets: the normal one, or the inert "Archiving…"
 *  placeholder while its background archive runs (GH #246). A component, not
 *  a branch inside the project section's map, so the archiving subscription is
 *  per row: one archive re-renders one row, not every task in the project.
 *
 *  Memoized so a sidebar render re-renders only the rows whose props changed:
 *  every prop is a primitive, a stable ref, or the Task object, which keeps
 *  its identity until `tasks` is reloaded. A row's own tab writes reach it
 *  through its own subscription (useRowTabs), not through here. */
const TaskRowSlot = memo(function TaskRowSlot(props: React.ComponentProps<typeof TaskRow>) {
  const archiving = useIsArchiving(props.w.id);
  if (archiving) return <ArchivingTaskRow w={props.w} compact={props.compact} />;
  return <TaskRow {...props} />;
});

/** A task with an archive in flight (GH #246). The Task is still in the store
 *  (it only leaves on the post-archive loadAll), but its worktree is being
 *  torn down and its agents killed, so the row is inert: no click, no menu,
 *  no tab children, nothing to drag. It reads as "on its way out" rather than
 *  disappearing the moment the user confirms, which would leave a multi-second
 *  gap where the archive silently might not have worked. */
function ArchivingTaskRow({ w, compact }: { w: Task; compact: boolean }) {
  const { t } = useTranslation("sidebar");
  const label = useTaskLabel(w);
  if (compact) {
    return (
      <Tip content={t("archivingTask", { name: label })} side="right">
        <div
          data-sidebar-task-id={w.id}
          data-task-archiving="true"
          className="relative mx-auto flex h-8 w-8 items-center justify-center rounded-md text-[var(--color-fg-faint)] opacity-60"
        >
          <Spinner size={14} />
        </div>
      </Tip>
    );
  }
  return (
    <div className="mb-px" data-sidebar-task-row={w.id}>
      <div
        data-sidebar-task-id={w.id}
        data-sidebar-task-project-id={w.project_id}
        data-task-archiving="true"
        className="ml-3 flex h-[var(--task-row-h)] items-center gap-1.5 rounded-md px-1 text-[13px] select-none text-[var(--color-fg-faint)] opacity-70"
      >
        <span className="shrink-0 h-3.5 w-3.5 mx-0.5" />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 truncate font-medium line-through">{label}</span>
        </div>
        <Tip content={t("archiving")}>
          <span
            data-testid="archiving-badge"
            aria-label={t("archivingAria")}
            className="relative flex h-[18px] w-[18px] shrink-0 items-center justify-center text-[var(--color-fg-faint)]"
          >
            <Spinner size={12} />
          </span>
        </Tip>
      </div>
    </div>
  );
}

/** Sidebar row for a task still being created (GH #242). No real Task
 *  exists yet — clicking it just activates the pending id, which MainArea
 *  resolves to CreatingTaskPane (see usePendingTask there). No tabs, no
 *  chevron, no menu: there's nothing to expand or act on until the worktree
 *  is ready and the real TaskRow takes over (same id, so the click target
 *  doesn't move under the user). */
function PendingTaskRow({ pending }: { pending: import("@/store/pendingTasks").PendingTask }) {
  const { t } = useTranslation("sidebar");
  const activeTaskId = useApp(s => s.activeTaskId);
  const setActive = useApp(s => s.setActiveTask);
  const isActive = activeTaskId === pending.id;
  const isError = pending.phase === "error";
  return (
    <div className="mb-px" data-sidebar-task-row={pending.id}>
      <div
        data-sidebar-task-id={pending.id}
        data-sidebar-task-project-id={pending.projectId}
        data-pending-task-phase={pending.phase}
        onClick={() => setActive(pending.id)}
        className={cn(
          "ml-3 flex items-center gap-1.5 rounded-md px-1 py-1 text-[13px] cursor-pointer select-none transition-colors",
          isActive
            ? "bg-[var(--color-sel)] text-[var(--color-fg)]"
            : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
        )}
      >
        <span className="shrink-0 h-3.5 w-3.5 mx-0.5" />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 truncate font-medium">{pending.name}</span>
        </div>
        <Tip content={isError ? (pending.err ?? t("creationFailed")) : t("creatingWorktree")}>
          <span className="relative flex h-[18px] w-[18px] shrink-0 items-center justify-center">
            {isError ? <TaskWorkBadge reason="attention" /> : <TaskWorkBadge reason="working" />}
          </span>
        </Tip>
      </div>
    </div>
  );
}

/** The two controls a run tab carries in the sidebar tree (GH #54): a red Stop
 *  while its PTY is up, a quiet Play once it is not. `ptyId`, which
 *  TerminalPane clears on process exit, is what "running" means here and in
 *  the tab pill alike.
 *
 *  One component, two places: the run tab's own child row, and the task header
 *  row while it is COLLAPSED, where that child row is not rendered and a live
 *  run would otherwise be invisible (and unstoppable) from anywhere but the
 *  task that owns it. Only ever ONE of the two is on screen for a given tab,
 *  so the testids stay unique.
 *
 *  Actions come from `useApp.getState()` inside the handlers rather than
 *  subscriptions: this renders once per run row, and a store action's identity
 *  never changes anyway. `isMounted` is a prop because the caller already
 *  subscribes to it. */
function RunTabControl({ taskId, tab, title, isMounted }: {
  taskId: string;
  tab: TerminalTab;
  title: string;
  isMounted: boolean;
}) {
  if (tab.ptyId) {
    return (
      // An instant Tip, not a native `title`: on the collapsed header the
      // button is the ONLY thing naming the process it kills, and a tooltip
      // that arrives a second later is no use to a cursor already on its way
      // to the click. `delay` defaults to 0, hence no wait.
      //
      // The tab's name and nothing else. A verb in front reads "Run Run" on
      // the tab that is actually called Run, and the icon (red square vs
      // triangle) already says which of the two this is.
      <Tip content={title} side="right">
        <button
          data-no-drag
          data-testid={`sidebar-run-stop-${tab.id}`}
          onClick={(e) => {
            e.stopPropagation();
            const ptyId = tab.ptyId;
            if (ptyId) ptyKill(ptyId).catch(() => {});
          }}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--color-err)] hover:bg-[var(--color-bg-3)] hover:opacity-80"
        >
          <Square className="h-2.5 w-2.5" fill="currentColor" />
        </button>
      </Tip>
    );
  }
  return (
    <Tip content={title} side="right">
    <button
      data-no-drag
      data-testid={`sidebar-run-play-${tab.id}`}
      onClick={(e) => {
        e.stopPropagation();
        // RunPane owns the restart and only exists under a mounted TaskView,
        // so bring the task up first and put the run tab in front, exactly as
        // clicking the row would. Fronting the tab is also what makes this
        // safe from the COLLAPSED header: the run the user just started is on
        // screen, not hidden behind a chevron they never opened.
        const wasMounted = isMounted;
        const app = useApp.getState();
        app.setActiveTask(taskId);
        app.setActiveTabId(taskId, tab.id);
        // An already-mounted task needs the event: its RunPane is sitting on a
        // finished run and only a remount respawns it. A task that was NOT
        // mounted spawns the run as RunPane mounts, so firing as well would
        // kill that spawn and redo it. The exception is a tab restored idle,
        // whose pane shows a play placeholder and waits for exactly this
        // event. Deferred to a macrotask so a just-mounted listener is
        // attached first, and a timer rather than rAF because rAF is frozen on
        // an occluded window (docs/gotchas.md).
        if (wasMounted || tab.runTab?.idle) {
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent(
              "termic-run-tab-restart", { detail: { tabId: tab.id } },
            ));
          }, 0);
        }
      }}
      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--color-fg-faint)] hover:bg-[var(--color-bg-3)] hover:text-[var(--color-fg)]"
    >
      <Play className="h-2.5 w-2.5" />
    </button>
    </Tip>
  );
}

/** How many run buttons a COLLAPSED task header will carry inline. Three fits
 *  next to a name in a narrow sidebar; past that the row reads as a toolbar,
 *  and the task expands to reach them instead. */
const COLLAPSED_RUN_BUTTON_CAP = 3;

// ─── TaskRow ────────────────────────────────────────────────────────────
// Extracted component so each task subscribes only to its own tab state
// (isolated re-renders). Handles expand/collapse, task rename, tab rename, and
// shows all terminal tabs as indented children.

/** Opens the inline new-task prompt (Sidebar owns it) from a memoized row. */
type StartInlineNewTask = (projectId: string, cli: string, mode: NewTaskMode, place?: TaskPlacement) => void;
const InlineNewTaskContext = createContext<StartInlineNewTask>(() => {});

function TaskRow({ w, compact, dragging = false, dragTy = 0, onDragPointerDown, clickSuppressed }: {
  w: Task;
  compact: boolean;
  /** This row is the one being dragged: it follows the cursor and folds. */
  dragging?: boolean;
  dragTy?: number;
  onDragPointerDown?: (e: React.PointerEvent, w: Task) => void;
  /** Set by the drop so the click that follows pointerup doesn't also
   *  activate the task the user was only moving. Read + cleared here. */
  clickSuppressed?: React.RefObject<boolean>;
}) {
  const startInlineNewTask = useContext(InlineNewTaskContext);
  const { t } = useTranslation("sidebar");
  // Sandbox mode names live in the chrome namespace (SandboxIcon's table).
  const { t: tChrome } = useTranslation("chrome");
  // Its own tabs, but not re-rendered for the timestamps a streaming agent
  // rewrites and no row draws (ROW_HIDDEN_TAB_FIELDS).
  const tabs = useRowTabs(w.id);
  const activeTabId = useActiveTabId(w.id);
  // a boolean out of the selector, so flipping the pref re-renders only the
  // rows whose glyph comes or goes
  const showLocation = usePrefs(s => taskLocationIconShown(s.taskLocationIcon, w.is_main_checkout));
  const prBadgeMode = usePrefs(s => s.taskPrBadge);
  const planBadge = usePrefs(s => s.planBadge);
  // A boolean, so a switch re-renders the two rows it touches, not all of them.
  const isActiveTask = useApp(s => s.activeTaskId === w.id);
  const setActive = useApp(s => s.setActiveTask);
  const setActiveTabId = useApp(s => s.setActiveTabId);
  const loadAll = useApp(s => s.loadAll);
  const taskProjectType = useApp(s => s.projects.find(p => p.id === w.project_id)?.type ?? "single");
  const terminalTabCount = useApp(s => (s.tabs[w.id] ?? []).filter(t => t.type === "terminal").length);
  const agents = useApp(s => s.agents);
  const expandMode = usePrefs(s => s.taskExpandMode);
  // Default collapsed state varies with the user's chosen expand mode.
  // The user can still override per-row via the chevron — once they
  // explicitly toggle, `collapsedTasks[w.id]` holds and the mode
  // default is ignored for that task.
  //   chevron → start collapsed; row click never toggles.
  //   click   → legacy behavior: collapsed when ≤1 tab, auto-expanded at 2+.
  //   always  → start expanded; chevron-collapsed sticks.
  const defaultCollapsed =
    expandMode === "always"  ? false :
    expandMode === "chevron" ? true  :
    /* click */                terminalTabCount <= 1;
  const storeCollapsed = useApp(s => s.collapsedTasks[w.id] ?? defaultCollapsed);
  // Render-only fold while THIS row is dragged: the translateY rides on the
  // header alone, so expanded tab rows would sit frozen in place while their
  // header floats away. Persisted collapse state is untouched, so the tabs
  // come back on drop exactly as they were. Same trick as the project drag.
  const collapsed = dragging || storeCollapsed;
  const setTaskCollapsed = useApp(s => s.setTaskCollapsed);
  const setTaskYolo = useApp(s => s.setTaskYolo);
  const setTaskPinned = useApp(s => s.setTaskPinned);
  const ensureDefaultTab = useApp(s => s.ensureDefaultTab);
  const addTab = useApp(s => s.addTab);
  const resumeClosedTab = useApp(s => s.resumeClosedTab);
  const markTabUnread = useApp(s => s.markTabUnread);
  const setView = useApp(s => s.setView);
  const renameTab = useApp(s => s.renameTab);
  const clearTabCustomTitle = useApp(s => s.clearTabCustomTitle);
  const settledHighlight = usePrefs(s => s.settledHighlight);
  const workingIndicator = usePrefs(s => s.workingIndicator);
  const attentionIndicator = usePrefs(s => s.attentionIndicator);
  // Row label: the typed name, or the branch when the pref is on (GH #260).
  // The typed name is still what rename edits and what the row tooltip shows,
  // so switching the pref on never hides which task this is.
  const useBranchAsTaskName = usePrefs(s => s.useBranchAsTaskName);
  const autoNameIcon = usePrefs(s => s.autoNameIcon);
  const label = taskLabel(w, useBranchAsTaskName);
  const labelIsBranch = taskLabelIsBranch(w, useBranchAsTaskName);

  const project = useApp(s => s.projects.find(p => p.id === w.project_id) ?? null);
  // The branch text is its own pref, apart from the location glyph. A
  // branch-labelled row already shows it, and a plain folder has none.
  const branchMode = usePrefs(s => s.taskBranchName);
  const branchText = branchMode !== "none" && w.branch && w.branch !== "HEAD" && !labelIsBranch ? w.branch : null;
  const branchBelow = branchMode === "below" && !!branchText;
  const spotlightTaskId = useApp(s => s.spotlightTaskId[w.project_id] ?? null);
  const isSpotlighted = spotlightTaskId === w.id;
  // Spotlight is worktree-only: non-repo-root, single-repo, git, spotlight_enabled.
  const spotlightAvailable = !w.is_main_checkout && !!project?.spotlight_enabled && project?.type !== "multi" && !project?.non_git;

  // A server task open in the main area is the active row then, not this
  // one (it stayed highlighted underneath: two active rows).
  const remoteOpen = useRemote(s => s.open !== null);
  const isActive = isActiveTask && !remoteOpen;
  // In a multi-selection. A boolean, so a ⌘-click re-renders only the rows
  // whose answer changed.
  const multiSelected = useTaskSelection(s => s.ids.includes(w.id));
  const [multiMenuOpen, setMultiMenuOpen] = useState(false);
  // Live this session = mounted (its TaskView is rendered and owns PTYs).
  // Gates the Stop menu item; a never-visited or already-stopped task has
  // nothing to stop.
  const isMounted = useApp(s => s.mountedTasks.has(w.id));
  const stopTask = useApp(s => s.stopTask);
  // Sidebar only shows main-pane terminal tabs; split-pane tabs live in SplitView.
  const terminalTabs = tabs.filter((t): t is TerminalTab => t.type === "terminal" && !t.paneId);
  // Drag a tab row to reorder it (docs/ui.md "The sidebar's tab rows"). Keyed
  // on the joined id string, never the array: see the hook.
  const tabDrag = useSidebarTabDrag(w.id, terminalTabs.map(t => t.id).join(" "));
  const collectedProps = collectTaskProps(tabs);
  // A server project's task runs on the box: its state comes from the
  // server's own rows (server_projects.rs), there is no local PTY.
  const serverId = project?.server;
  const boxRowState = useRemote(s => serverId ? s.machines.find(m => m.id === serverId)?.tasks.find(t => t.id === w.id)?.state : undefined);
  // A server task's tabs run on the box and read state like local ones once
  // this desktop has them open; until then (a fresh start, another
  // desktop's agent) the box's own reading of its agent stands in.
  const hasLivePty = terminalTabs.some(t => t.ptyId);
  const remoteState = serverId && !hasLivePty ? boxRowState : undefined;
  const isLoaded = hasLivePty || (!!remoteState && remoteState !== "inactive" && remoteState !== "unknown");
  // The run controls the COLLAPSED header row carries, mirroring the child rows
  // that are not rendered while collapsed: one button per run tab, each with
  // the same Stop-while-live / Play-once-finished pair its own row would have
  // had. Capped at 3, because a task can hold more than one run (a multi-repo
  // task runs one per member, custom run commands add their own, and a setup
  // tab is a third kind) and a header row that fills with icons stops being a
  // name. Past the cap the task expands to reach them, which is what the tab
  // strip makes it do anyway.
  const runRowTabs = terminalTabs.filter(t => !!t.runTab);
  const waitedForUser = usePhoneTip(x => x.waited === w.id);
  const collapsedRunTabs = runRowTabs.length <= COLLAPSED_RUN_BUTTON_CAP ? runRowTabs : [];
  // The sidebar only renders terminal tabs as child rows; edit/diff tabs
  // are transient file views with no row. When the active tab is one of
  // those (or there's no active tab), no child row carries the selection,
  // so the task HEADER must show it instead.
  const activeTabIsTerminalChild = terminalTabs.some(
    t => t.id === activeTabId,
  );

  // Task actions menu — controlled so a right-click on the row can
  // open the same menu the kebab button triggers.
  const [menuOpen, setMenuOpen] = useState(false);
  // Task rename
  const [taskRenaming, setTaskRenaming] = useState<string | null>(null);
  const taskRenameInputRef = useRef<HTMLInputElement | null>(null);
  // External rename trigger (⇧⌘P command palette → "Rename task"). The
  // palette can't reach into this row's local state, so it bumps a nonce on
  // the UI store; we start the inline rename when it targets us, then clear
  // it so a later collapse/expand re-mount doesn't re-fire. The palette
  // expands the row's project first, so by the time we mount this runs.
  const renameReq = useUI(s => s.renameRequest);
  useEffect(() => {
    if (renameReq && renameReq.taskId === w.id) {
      setTaskRenaming(w.name);
      useUI.setState({ renameRequest: null });
    }
  }, [renameReq?.nonce, w.id, w.name]);
  // Radix DropdownMenu closes AFTER onSelect fires and asynchronously
  // restores focus; autoFocus on the freshly-mounted input loses the race.
  // Re-focus on the next two frames to land after Radix's restore tick.
  useEffect(() => {
    if (taskRenaming === null) return;
    let cancelled = false;
    const r1 = requestAnimationFrame(() => {
      const r2 = requestAnimationFrame(() => {
        if (cancelled) return;
        const el = taskRenameInputRef.current;
        if (el && document.activeElement !== el) {
          el.focus();
          el.select();
        }
      });
      if (cancelled) cancelAnimationFrame(r2);
    });
    return () => { cancelled = true; cancelAnimationFrame(r1); };
  }, [taskRenaming !== null]);
  // Tab rename — per-tab id + draft value
  const [tabRenaming, setTabRenaming] = useState<{ id: string; value: string } | null>(null);
  // The tab child row whose right-click menu is open, if any. One id rather
  // than a flag per row: only one menu is ever open.
  const [tabMenuId, setTabMenuId] = useState<string | null>(null);

  // Auto-expand rules per mode:
  //   "click"  — auto-expand 1→2+ (legacy behavior).
  //   "always" — on wake (0→1+), clear any prior chevron-collapse so
  //              the mode default (expanded) wins again. Users who
  //              collapse a task and then put it to sleep
  //              shouldn't return to a still-collapsed row when they
  //              wake the agent — that contradicts "Auto open".
  //   "chevron"— never auto-expand (the whole point: predictability).
  // Auto-collapse on going to 0 stays in all modes — an empty
  // task has nothing to expand.
  const prevCountRef = useRef(terminalTabCount);
  useEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = terminalTabCount;
    if (expandMode === "click" && prev <= 1 && terminalTabCount >= 2) {
      setTaskCollapsed(w.id, false);
    } else if (expandMode === "always" && prev === 0 && terminalTabCount > 0) {
      setTaskCollapsed(w.id, false);
    } else if (prev > 0 && terminalTabCount === 0) {
      setTaskCollapsed(w.id, true);
    }
  }, [terminalTabCount, w.id, setTaskCollapsed, expandMode]);

  // Aggregated work status shown on the row header when collapsed.
  // Priority: attention > done. ("working" intentionally not surfaced.)
  // Shared with the dashboard (src/lib/taskWorkState.ts) so the two surfaces
  // showing one task can never disagree about its badge.
  const workPrefs = { settledHighlight, workingIndicator, attentionIndicator };
  const hasAttention = remoteState === "waiting" || taskNeedsAttention(tabs, workPrefs);
  // an agent in this task asked to create one and is blocked on the Ask
  // prompt (lib/cagedAsk.ts): it rings like any agent waiting on you, even
  // expanded. A boolean selector, so only the asking row re-renders.
  const askPending = useCagedAsks(s => s.queue.some(a => a.caller.taskId === w.id));
  const hasDone = !hasAttention && (remoteState === "done" || taskWorkDone(tabs, workPrefs));
  // Working aggregate is independent of settledHighlight (it's its own
  // opt-in pref) but yields to attention/done — a finished or blocked agent
  // is more actionable than one still chugging.
  // A tab the user marked unread by hand: under done, over working (the
  // precedence in taskWorkBadge).
  const hasMarked = !hasAttention && !hasDone && taskMarkedUnread(tabs);
  const hasWorking = !hasAttention && !hasDone && !hasMarked && (remoteState === "working" || taskWorking(tabs, workPrefs));
  // Lowest rung: something the agent started is still running, and nothing
  // else wanted the slot. `rowDelegated` is the report itself, for the
  // tooltip; the first tab that has one speaks for the row, which matches how
  // every other aggregate here works.
  const hasDelegated = !hasAttention && !hasDone && !hasMarked && !hasWorking
    && taskDelegated(tabs, workPrefs);
  const rowDelegated = (tabs.find(
    t => t.type === "terminal" && !!(t as TerminalTab).delegatedWork,
  ) as TerminalTab | undefined)?.delegatedWork;
  // Why no badge is drawn, which the work-state trace cannot answer: it records
  // DETECTION, and a correct `working` can still render nothing here. Four
  // independent ways that happens (the pref is off, attention or done outranks
  // it, or the row is expanded and delegates to per-tab badges) and they are
  // indistinguishable from the outside. Logged on CHANGE only, so this is a
  // handful of lines per session and not a per-render cost.
  const badgeInputs = `${collapsed}|${hasAttention}|${hasDone}|${hasWorking}|${workingIndicator}|${settledHighlight}`;
  useEffect(() => {
    logWorkState("row-badge", `task=${JSON.stringify(w.name)}`
      + ` drawn=${collapsed && (hasAttention || hasDone || hasWorking)}`
      + ` collapsed=${collapsed} attention=${hasAttention} done=${hasDone}`
      + ` working=${hasWorking} prefWorking=${workingIndicator}`
      + ` prefSettled=${settledHighlight}`
      + ` states=[${tabs.filter(t => t.type === "terminal").map(t => t.workState ?? "idle").join(",")}]`);
    // Deliberately keyed on the joined string: the individual flags are the
    // whole point, and re-running per render would flood the log.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [badgeInputs]);

  async function commitTaskRename() {
    if (taskRenaming === null) return;
    const trimmed = taskRenaming.trim();
    setTaskRenaming(null);
    // Empty → reset to the branch name (clears any custom label).
    const next = trimmed || w.branch;
    if (next === w.name) return;
    // Behind the create lock: task_rename's duplicate check is
    // load-then-save, and a create landing inside that window could
    // mint the twin the check refuses.
    try { await withCreateLock(async () => { await taskRename(w.id, next); await loadAll(); }); }
    // task_rename refuses duplicates within the project; without a toast
    // the input just snaps back to the old name with no explanation.
    catch (e) { useUI.getState().pushToast(String(e), "error"); }
  }

  // ─ New terminal / agent, from the row's own menu (GH #197) ─
  // People kept right-clicking the sidebar row hunting for "add another agent
  // to this task" and never found the tab strip's "+". Same menu, same rows
  // (NewTabMenuItems), one difference: picking here also ACTIVATES the task,
  // because an unmounted task has no TaskView and so nothing would spawn the
  // PTY the user just asked for. `addTab` self-focuses the new terminal, and
  // the menu's onCloseAutoFocus already declines Radix's focus-return, so the
  // focus lands in the new tab rather than snapping back to the kebab.
  //
  // ensureDefaultTab FIRST, exactly like the row-click path: on a task that
  // was never opened (or was stopped) the seed/restore is what brings its
  // persisted agent tabs back, and it bails the moment a main tab exists — so
  // adding ours first would silently cost the user their restored session.
  function spawnIntoTask(tab: Tab) {
    setActive(w.id);
    ensureDefaultTab(w.id, w.cli || "claude");
    addTab(w.id, tab);
    setMenuOpen(false);
  }

  // The tab row's "New above" / "New below": the same activate-first dance
  // as spawnIntoTask, but the new tab lands right next to the row that was
  // right-clicked instead of at the end of the list.
  function spawnNextToTab(anchorId: string, where: "above" | "below", tab: Tab) {
    setActive(w.id);
    ensureDefaultTab(w.id, w.cli || "claude");
    addTab(w.id, tab, where === "above" ? { beforeTabId: anchorId } : { afterTabId: anchorId });
    setTabMenuId(null);
  }

  function commitTabRename() {
    if (!tabRenaming) return;
    const trimmed = tabRenaming.value.trim();
    if (trimmed) renameTab(w.id, tabRenaming.id, trimmed);
    else clearTabCustomTitle(w.id, tabRenaming.id);
    setTabRenaming(null);
  }

  // Compact mode: render a minimal icon-only row (no tree, no children).
  if (compact) {
    return (
      <Tip content={<CompactTaskTip name={labelIsBranch ? `${label} (${w.name})` : w.name} tabs={terminalTabs} />} side="right" align="start" pointer>
        <div
          data-rail-task-id={w.id}
          onClick={() => setActive(w.id)}
          className={cn(
            "relative mx-auto flex h-8 w-8 items-center justify-center rounded-md cursor-pointer transition-colors",
            isActive
              ? "bg-[var(--color-sel)] text-[var(--color-fg)]"
              : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
            !isLoaded && "opacity-60",
          )}
        >
          <CliIcon cli={resolveIconId(w.cli, agents)} className="h-4 w-4" />
          {/* Activity dot in the corner — the compact rail has no room
              for the full bell/check badge, so color carries meaning:
              warm = needs you, blue = work done. The ring lifts it off
              the icon regardless of the tile's background. */}
          {(hasAttention || hasDone || hasMarked) ? (
            <span
              className="absolute -right-0.5 -top-0.5 block h-2.5 w-2.5 rounded-full ring-2 ring-[var(--color-bg-1)]"
              style={{ backgroundColor: hasAttention ? "var(--color-warn)" : hasDone ? "var(--color-info)" : "var(--color-marked)" }}
            />
          ) : hasWorking ? (
            // No room for a full spinner on the rail; a faint pulsing dot
            // carries "still working" without competing with the bold
            // attention/done colors.
            <span className="absolute -right-0.5 -top-0.5 block h-2.5 w-2.5 animate-pulse rounded-full bg-[var(--color-fg-faint)] ring-2 ring-[var(--color-bg-1)]" />
          ) : null}
        </div>
      </Tip>
    );
  }

  // Move to group: the project row's menu, for tasks (both a local and a
  // server task's menu; groups are the desktop's). The group list is READ
  // while the menu is open rather than subscribed: a subscription here
  // would re-render every row on every task change, for a menu nobody has
  // open.
  const groupMenu = menuOpen ? (() => {
                const all = useApp.getState().tasks;
                const strays = crossProjectStrays(all);
                const groups = liveGroups(all.filter(t => t.project_id === w.project_id && !strays.has(t.id)));
                const run = (p: Promise<void>) => { void p.finally(() => loadAll()); };
                return (
                  <DropdownSub>
                    <DropdownSubTrigger className="justify-between" data-testid={`task-move-to-group-${w.id}`}>
                      <span className="flex items-center gap-2">
                        <Folder className="h-4 w-4" />
                        <span>{t("taskGroup.moveToGroup")}</span>
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
                    </DropdownSubTrigger>
                    <DropdownSubContent className="max-h-80 overflow-y-auto">
                      {groups.map(g => {
                        // Join through a live member, not the group id: that is
                        // the lead's task id, and the lead may be archived.
                        const via = all.find(t => !t.archived && t.id !== w.id && t.group?.id === g.id && t.project_id === w.project_id)?.id;
                        const current = w.group?.id === g.id;
                        return (
                          <DropdownItem
                            key={g.id}
                            className="items-center [&>svg]:mt-0"
                            data-testid={`task-move-to-group-${w.id}-${g.id}`}
                            onSelect={() => {
                              if (current || !via) return;
                              // Open it so the moved task stays in view.
                              setTreeFold("taskGroup", g.id, false, compact);
                              run(taskGroupJoin(w.id, via));
                            }}
                          >
                            {current
                              ? <Check className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                              : <span className="block h-2.5 w-2.5 shrink-0 rounded-full mx-0.5" style={{ backgroundColor: taskGroupColorCss(g) }} />}
                            <span className="truncate">{groupLabel(g, all, t)}</span>
                          </DropdownItem>
                        );
                      })}
                      {groups.length > 0 && <DropdownSeparator />}
                      <DropdownItem
                        className="items-center [&>svg]:mt-0"
                        data-testid={`task-new-group-${w.id}`}
                        onSelect={() => {
                          void taskGroupNew(w.id, nextGroupColor(all))
                            .then(() => loadAll())
                            .then(() => {
                              // Offer the real name straight away, like a new
                              // project folder. The id is read back because a
                              // task already leading a group gets a fresh one.
                              // The draft starts as the label the group shows:
                              // the task's name either way (followed or stored).
                              const gid = useApp.getState().tasks.find(t => t.id === w.id)?.group?.id;
                              if (gid && !compact) useUI.setState({ groupRenaming: { groupId: gid, value: w.name } });
                            })
                            .catch(() => loadAll());
                        }}
                      >
                        <FolderPlus className="h-4 w-4" />
                        <span>{t("taskGroup.newGroup")}</span>
                      </DropdownItem>
                      {w.group && (
                        <DropdownItem
                          className="items-center [&>svg]:mt-0"
                          data-testid={`task-leave-group-${w.id}`}
                          onSelect={() => run(taskGroupLeave(w.id))}
                        >
                          <FolderMinus className="h-4 w-4" />
                          <span>{t("taskGroup.removeFromGroup")}</span>
                        </DropdownItem>
                      )}
                    </DropdownSubContent>
                  </DropdownSub>
                );
              })() : null;

  return (
    // `data-sidebar-task-row` spans the header AND every expanded tab row, so
    // an e2e spec can scope "the work badge the sidebar shows for this task"
    // with one selector regardless of collapse state. Deliberately a distinct
    // attribute from `data-sidebar-task-id` below, which the reorder drag
    // hit-tests and must stay on the header alone.
    <div className="mb-px" data-sidebar-task-row={w.id}>
      {/* Task header row. Also the drag handle and the hit-test target:
          data-sidebar-task-id lives HERE, not on the wrapper, because the wrapper
          spans every expanded tab row — its midpoint can sit far below the
          visible header, so swaps would trigger nowhere near the cursor.
          NOT `data-task-id`: MainArea already puts that on the mounted
          TaskView container, and every visited task stays mounted. */}
      <div
        data-sidebar-task-id={w.id}
        data-sidebar-task-project-id={w.project_id}
        // A server task's state as the row shows it, from its tabs once
        // open here, else the box's own reading (e2e reads this).
        data-remote-state={serverId ? (hasAttention ? "waiting" : hasDone ? "done" : hasWorking ? "working" : isLoaded ? "idle" : "inactive") : undefined}
        data-guide={guideNames(isActive && "active-task-row", waitedForUser && "phoneWaited")}
        style={dragging ? { transform: `translateY(${dragTy}px)`, position: "relative", zIndex: 20 } : undefined}
        onPointerDown={onDragPointerDown ? (e) => onDragPointerDown(e, w) : undefined}
        onClick={(e) => {
          // The click that trails a drop is not a selection.
          if (clickSuppressed?.current) { clickSuppressed.current = false; return; }
          // ⌘-click toggles the row in the multi-selection, ⇧-click takes the
          // range from the last ⌘-clicked row (or the task you are on). Neither
          // opens the task. A plain click ends the selection. A server task
          // stays out: what the menu does is the desktop's own.
          // Ctrl does what ⌘ does off the Mac, where Super+click is the window
          // manager's (on a Mac, Ctrl+click is a right-click).
          const toggles = e.metaKey || (!IS_MAC && e.ctrlKey);
          if ((toggles || e.shiftKey) && !serverId) {
            const st = useApp.getState();
            const seed = st.tasks.find(t => t.id === st.activeTaskId)?.project_id === w.project_id ? st.activeTaskId : null;
            if (toggles) {
              useTaskSelection.getState().toggle(w.project_id, w.id, seed);
            } else {
              const ordered = Array.from(document.querySelectorAll<HTMLElement>(
                `[data-sidebar-task-id][data-sidebar-task-project-id="${CSS.escape(w.project_id)}"]`,
              )).map(el => el.dataset.sidebarTaskId!);
              useTaskSelection.getState().range(w.project_id, w.id, ordered, seed);
            }
            return;
          }
          useTaskSelection.getState().clear();
          setActive(w.id);
          // Picked here, so used here: no "Continue here" to click.
          claimTerminal(w.id);
          // Leave a paired computer's task open over the main area. Its own
          // close rule (RemoteGlobal) fires on a CHANGE of active task, so
          // clicking the task that was already active underneath did nothing.
          if (useRemote.getState().open) useRemote.getState().openTask(null);
          if (terminalTabs.length === 0) {
            // No terminals yet — wake the task through the store's
            // restore/seed path. MUST be ensureDefaultTab, not an inline
            // addTab: the durable agent tabs (persisted_tabs) are keyed by
            // tab id, so minting a fresh id here would orphan every stored
            // session and break auto-resume (it also no-ops ensureDefaultTab
            // in TaskView, which mounts after this click).
            ensureDefaultTab(w.id, w.cli || "claude");
          } else {
            if (activeTabId) setActiveTabId(w.id, activeTabId);
            // Only the "click" mode treats a row click on the already
            // active task as a collapse toggle. The other modes
            // require the explicit chevron, which removed the "random
            // expand" feel users complained about.
            if (isActive && expandMode === "click") setTaskCollapsed(w.id, !collapsed);
          }
        }}
        // Right-click anywhere on the row opens the same actions menu as
        // the kebab button (which it anchors to).
        // On a row of a multi-selection it opens the selection's menu instead;
        // on any other row it ends the selection, as the Finder does.
        onContextMenu={(e) => {
          e.preventDefault();
          if (selectionWith(w.id)) { setMultiMenuOpen(true); return; }
          useTaskSelection.getState().clear();
          setMenuOpen(true);
        }}
        data-multi-selected={multiSelected ? "" : undefined}
        className={cn(
          // Fixed height rather than padding around a line box: the line box
          // is the system's to decide (see --task-row-h) and the rows have to
          // stay level with each other and with the empty-project placeholder.
          "group/wsrow relative ml-3 flex items-center gap-1 rounded-md px-1 text-[13px] cursor-pointer select-none transition-colors",
          // "Below" is a two-line row by choice; every other row keeps the fixed height.
          branchBelow ? "min-h-[var(--task-row-h)] py-1" : "h-[var(--task-row-h)]",
          // Strong selection on the header when active AND no child row
          // carries it: collapsed (children hidden) OR the active tab is an
          // edit/diff view (no row). Expanded with an active terminal tab
          // delegates the highlight to that child row instead.
          isActive && (collapsed || !activeTabIsTerminalChild)
            ? "bg-[var(--color-sel)] text-[var(--color-fg)]"
            : isActive
            ? "text-[var(--color-fg)] hover:bg-[var(--color-hover)]"
            // Idle (not loaded) rows take their own token instead of
            // `opacity-60` over fg-dim: an opacity multiplies whatever the
            // theme sets, so no theme could make these rows readable.
            : !isLoaded
            ? "text-[var(--color-fg-idle)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
            : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
          // A softer tint than the active row's, so the two read apart. No
          // transition: WKWebView left some rows parked part way through the
          // fade (measured 0.03 of 0.1 alpha), so a selected row looked
          // unselected.
          multiSelected && !(isActive && (collapsed || !activeTabIsTerminalChild))
            && "transition-none bg-[var(--color-accent)]/10 text-[var(--color-fg)] hover:bg-[var(--color-accent)]/15",
          // Lifted look while dragging, mirroring the project header.
          dragging && "bg-[var(--color-accent)]/15 text-[var(--color-accent)] shadow-lg",
        )}
      >
        {multiMenuOpen && <MultiTaskMenu onClose={() => setMultiMenuOpen(false)} />}
        {terminalTabs.length === 0
          ? <Moon className="shrink-0 h-3.5 w-3.5 mx-0.5 text-[var(--color-mark-idle)]" />
          : <button
              onClick={(e) => { e.stopPropagation(); setTaskCollapsed(w.id, !collapsed); }}
              className="shrink-0 rounded p-0.5 hover:bg-[var(--color-bg-3)] transition-colors"
              data-no-drag
              aria-expanded={!collapsed}
            >
              {collapsed
                ? <ChevronRight className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
                : <ChevronDown  className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
              }
            </button>
        }

        <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5">
          {taskRenaming !== null ? (
            <input
              ref={taskRenameInputRef}
              autoFocus
              value={taskRenaming}
              onChange={e => setTaskRenaming(e.target.value)}
              onBlur={commitTaskRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitTaskRename();
                else if (e.key === "Escape") setTaskRenaming(null);
                e.stopPropagation();
              }}
              onClick={e => e.stopPropagation()}
              onDoubleClick={e => e.stopPropagation()}
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
              className="min-w-0 flex-1 rounded border-0 bg-[var(--color-bg-2)] px-1 py-[3px] text-[13px] text-[var(--color-fg)] outline-none ring-1 ring-inset ring-[var(--color-accent)]"
            />
          ) : (
            <>
              {/* Branch-labelled rows keep the typed name reachable: it is the
                  one thing the pref would otherwise hide, and it is still what
                  a rename edits. A plain `title`, not a Radix Tip: a tooltip
                  per row would add a provider each and put its own pointer
                  handlers between the row and the drag that starts on it.
                  Mono matches how a branch reads everywhere else. */}
              <TaskLabelText
                task={w}
                useBranch={useBranchAsTaskName}
                title={labelIsBranch ? t("taskNameTitle", { name: w.name }) : undefined}
                className={cn("font-medium", labelIsBranch && "font-mono text-[12px]",
                  !labelIsBranch && justNamed(w.id) && "termic-name-landed")}
              />
              {/* #512: the name is still automatic, taken from the agent's session. */}
              {!labelIsBranch && w.auto_name && autoNameIcon && (
                <span data-testid="task-name-auto" title={t("taskNameAuto")} className="flex shrink-0">
                  <Sparkles aria-hidden className="h-3 w-3 text-[var(--color-fg-faint)]" />
                </span>
              )}
              {/* Which locations get a glyph is the taskLocationIcon pref
                  (docs/ui.md "One glyph per meaning"). */}
              {showLocation && <TaskLocationIcon isMainCheckout={w.is_main_checkout} branch={w.branch} size="h-3.5 w-3.5" />}
              {branchMode === "inline" && branchText && <TaskBranchText branch={branchText} placement="inline" />}
              {(w.spawned_by || w.created_by) && <SpawnedFromMark task={w} />}
              {/* Why this row ignores the filters (GH #458): a pinned task stays
                  listed whatever they say, so say so, or it reads as a match. */}
              {w.pinned && (
                <span data-testid="task-pinned-mark" title={t("pinnedMark")} className="flex shrink-0 items-center">
                  <Pin className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                </span>
              )}
              {/* Mode (sandbox, docker, dangerous YOLO; absent when there is
                  none), inline with the name's other marks. It had a trailing
                  slot of its own, and an OPTIONAL trailing slot cannot line
                  up: left of the PR it sat at whatever x the number's width
                  left it, right of the PR it pushed the number out of line
                  with every row that had no mark. Marks beside the name are
                  ragged by nature, so here there is nothing to align. */}
              {(() => {
                const wMode = effectiveSandboxMode(w);
                const isLaunched = terminalTabs.length > 0;
                // A LIVE pty, not merely "this task has tabs": a tab outlives its
                // process, and the YOLO mark must not warn about an agent that is
                // gone. The board's badge uses the same signal.
                const hasLivePty = terminalTabs.some(t => t.ptyId);
                // Docker stores sandbox_mode as off (the cages are exclusive), so
                // it is checked first or a Docker task would show no mark.
                const mark = w.docker_sandbox_enabled
                  ? <DockerSandboxIcon active={isLaunched} className="h-3.5 w-3.5" />
                  : !!w.yolo && !isSandboxEnforced(wMode) && hasLivePty
                    ? <Zap data-testid="task-yolo-badge" className="h-3.5 w-3.5 text-[var(--color-err)]" fill="none" />
                    : wMode !== "off" ? <SandboxIcon mode={wMode} active={isLaunched} className="h-3.5 w-3.5" /> : null;
                return mark && (
                  <span data-testid="task-mode-slot" className="flex shrink-0 items-center">{mark}</span>
                );
              })()}
              {/* Secrets role key. Its own component with its own narrow
                  selectors: nothing here polls, and a role change re-renders
                  only the key, never the row. */}
              <TaskRoleKey task={w} />
              {/* The task's tab properties, collected (GH #358): after the
                  name on the LEFT, never in the trailing badge/kebab slot.
                  Shrinks before the name does; the title lists every value
                  with the tab it came from. */}
              {collectedProps.length > 0 && (
                <span
                  data-testid="task-props"
                  title={tabs
                    .filter((x): x is TerminalTab => x.type === "terminal" && !!x.props?.length)
                    .flatMap(x => x.props!.map(p => `${p.key}: ${p.value} (${x.title || x.cli})`))
                    .join("\n")}
                  className="min-w-0 shrink-[3] truncate text-[11px] text-[var(--color-fg-dim)]"
                >{collectedText(collectedProps)}</span>
              )}
            </>
          )}
          {/* Spotlight active indicator: just the animated wave icon.
              No branch text — avoids any truncation of the task name. */}
          {!taskRenaming && isSpotlighted ? (
            <Tip content={t("spotlightTip", { branch: project?.base_branch?.replace(/^[^/]+\//, "") ?? "main" })} delay={0}>
              <AudioWaveform className="termic-spotlight-wave h-3 w-3 shrink-0 text-[var(--color-accent)]" />
            </Tip>
          ) : (
            /* Terminal count — only shown when >1. Was fg-faint which
               vanished on warm-dark surfaces; bump to fg-dim + tabular
               nums so the digit stays legible at small sizes. */
            !taskRenaming && terminalTabs.length > 1 && (
              <span className="shrink-0 text-[11px] font-medium tabular-nums text-[var(--color-fg-dim)]">
                ({terminalTabs.length})
              </span>
            )
          )}
          {/* Collapsed rows carry each run tab's own control, inline after the
              name and count. A collapsed task hides the child rows that would
              otherwise offer them, which is precisely when a run is hardest to
              notice and to stop. NOT in the trailing slot: that column is the
              badge and the kebab, and a third icon there reads as one of them.
              Expanded rows leave it to the child rows instead of showing it
              twice. Each carries an instant tooltip naming its tab, since the
              icon alone cannot say which run of several it belongs to. */}
          {!taskRenaming && collapsed && <CallBadge taskId={w.id} />}
          {!taskRenaming && collapsed && collapsedRunTabs.map(rt => (
            <RunTabControl
              key={rt.id}
              taskId={w.id}
              tab={rt}
              title={rt.customTitle ? rt.title : (rt.liveTitle || rt.title)}
              isMounted={isMounted}
            />
          ))}
          {!taskRenaming && branchMode === "right" && branchText && <TaskBranchText branch={branchText} placement="right" />}
        </div>
        {!taskRenaming && branchBelow && <TaskBranchText branch={branchText!} placement="below" />}
        </div>

        {/* PR/MR state, carrying its number so it reads as a link and not one
            more icon. Falls back to the persisted pr_url for tasks not
            visited this session. Click opens the PR. Directly against the
            trailing slot and nothing optional between them, so the numbers
            share one right edge down the tree. */}
        {!taskRenaming && planBadge !== "none" && <PlanBadge taskId={w.id} ringOnly={planBadge === "ring"} />}
        {!taskRenaming && prBadgeMode !== "none" && (
          <TaskPrBadge task={w} showNumber={prBadgeMode !== "icon"} showIcon={prBadgeMode !== "number"} />
        )}
        {/* ONE fixed trailing slot (docs/ui.md "One glyph per meaning"): work
            state at rest (the badge while collapsed; expanded rows put it on
            their children) and the task menu on hover. The menu used to get
            a slot of its own, reserved and empty at rest: every row paid
            22px of nothing for a button that only exists under the pointer.
            The slot is always rightmost, so state lines up down the tree,
            and nothing shifts on hover. */}
        <span className="relative flex h-[18px] w-[18px] shrink-0 items-center justify-center">
          <DropdownRoot open={menuOpen} onOpenChange={setMenuOpen}>
            <Tip content={t("taskMenu")}>
            <DropdownTrigger asChild>
              <button
                data-no-drag
                data-testid="task-menu-trigger"
                onClick={(e) => e.stopPropagation()}
                className={cn(
                  "absolute inset-0 flex items-center justify-center rounded hover:bg-[var(--color-bg-3)]",
                  menuOpen
                    ? "opacity-100"
                    : "opacity-0 group-hover/wsrow:opacity-100 pointer-events-none group-hover/wsrow:pointer-events-auto",
                  taskRenaming !== null && "pointer-events-none",
                )}
              >
                <MoreVertical className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
              </button>
            </DropdownTrigger>
            </Tip>
            <DropdownMenu
              side="right"
              align="start"
              // Don't return focus to the trigger on close — the user
              // walks away from the cog after picking an item; leaving
              // the trigger highlighted with a focus ring is just noise.
              onCloseAutoFocus={(e) => e.preventDefault()}
            >
              {/* One menu for every task. A server project's task
                  (docs/remote.md, Servers) leaves out what acts only on
                  this Mac (sandbox, YOLO, resume override, schedules, the CLI
                  briefing) and gains what only a box has (its path there, Stop
                  and Start of an agent that outlives any tab). */}
              <>
              {/* Leads the menu: "what else can I put in this task" is the
                  question people bring to a task row (GH #197). A submenu,
                  not a flat section, so the row's own actions stay one
                  glance tall. */}
              <DropdownSub>
                <DropdownSubTrigger className="justify-between">
                  <span className="flex items-center gap-2">
                    <Plus className="h-4 w-4" />
                    <span>{t("menuNew")}</span>
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
                </DropdownSubTrigger>
                <DropdownSubContent>
                  <NewTabMenuItems
                    taskId={w.id}
                    onSpawnCli={(cli) => spawnIntoTask({
                      id: crypto.randomUUID(),
                      type: "terminal",
                      title: agentDisplayName(cli, agents),
                      cli,
                    })}
                    onSpawnShell={() => spawnIntoTask({
                      id: crypto.randomUUID(),
                      type: "terminal",
                      title: t("terminalTabTitle"),
                      cli: "shell",
                    })}
                    onScratchpad={(scope) => {
                      // Same activate-first rule as spawnIntoTask: an
                      // unmounted task has no TaskView, so nothing would
                      // restore its other pads or render this one.
                      setActive(w.id);
                      ensureDefaultTab(w.id, w.cli || "claude");
                      if (scope === "global" || scope === "profile" || scope === "project") {
                        void openOrCreateScopedScratchTab(w.id, scope, scope === "project" ? w.project_id : undefined);
                      } else {
                        void newScratchTab(w.id);
                      }
                      setMenuOpen(false);
                    }}
                    onResume={(entryId) => {
                      setActive(w.id);
                      ensureDefaultTab(w.id, w.cli || "claude");
                      resumeClosedTab(w.id, entryId);
                      setMenuOpen(false);
                    }}
                    onMore={() => { setMenuOpen(false); setView("history", { projectId: w.project_id }); }}
                  />
                </DropdownSubContent>
              </DropdownSub>
              <DropdownSeparator />
              {/* A new task beside this one: the project `+`'s launcher,
                  whose pick opens the inline name prompt in the slot above
                  or below this row, in this row's group. Not on a server
                  task: that launcher creates on the box, which has no
                  say in where the row lands here. */}
              {!serverId && (
                <>
                  {(["above", "below"] as const).map(side => (
                    <DropdownSub key={side}>
                      <DropdownSubTrigger className="justify-between" data-testid={`task-menu-new-task-${side}`}>
                        <span className="flex items-center gap-2">
                          <Plus className="h-4 w-4" />
                          <span>{t(side === "above" ? "taskMenuNewTaskAbove" : "taskMenuNewTaskBelow")}</span>
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
                      </DropdownSubTrigger>
                      <DropdownSubContent className="w-[276px]">
                        <ProjectActionsMenuItems
                          projectId={w.project_id}
                          onPick={(cli, mode) => startInlineNewTask(w.project_id, cli, mode, { kind: "beside", anchorId: w.id, side })}
                          place={{ kind: "beside", anchorId: w.id, side }}
                        />
                      </DropdownSubContent>
                    </DropdownSub>
                  ))}
                  <DropdownSeparator />
                </>
              )}
              {spotlightAvailable && !serverId && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  onSelect={async () => {
                    if (isSpotlighted) {
                      try { await stopSpotlight(w.id); }
                      catch (e) { useUI.getState().pushToast(String(e), "error"); }
                    } else {
                      try {
                        await startSpotlight(w.project_id, w.id);
                        setActive(w.id);
                      } catch (e) { useUI.getState().pushToast(String(e), "error"); }
                    }
                  }}
                >
                  <AudioWaveform className={cn("h-4 w-4", isSpotlighted && "text-[var(--color-accent)]")} />
                  <span>{isSpotlighted ? t("stopSpotlight") : t("startSpotlight")}</span>
                </DropdownItem>
              )}
              {!serverId && <DropdownItem
                // items-center + no top-nudge: these rows are single-line
                // so the default two-line layout offsets the icon visually.
                className="items-center [&>svg]:mt-0"
                onSelect={() => useUI.getState().openSandbox(w.id)}
              >
                {w.docker_sandbox_enabled
                  ? <DockerSandboxIcon className="h-4 w-4" />
                  : <SandboxIcon mode={effectiveSandboxMode(w)} className="h-4 w-4" />}
                <span>
                  {w.docker_sandbox_enabled ? t("dockerContainer")
                    : effectiveSandboxMode(w) === "off" ? t("sandboxSettings")
                    : sandboxModeText(effectiveSandboxMode(w), tChrome).shortLabel}
                </span>
              </DropdownItem>}
              {/* Per-task YOLO toggle. Disabled (auto-on) under Enforcing
                  OR Docker mode - whichever cage mechanism, it's the real
                  boundary there. Red when on without EITHER cage
                  (dangerous). */}
              {!serverId && <DropdownItem
                className="items-center [&>svg]:mt-0"
                disabled={isTaskCaged(w)}
                onSelect={() => {
                  if (isTaskCaged(w)) return;
                  const next = !w.yolo;
                  setTaskYolo(w.id, next);
                  void taskSetYolo(w.id, next);
                }}
              >
                <Zap
                  className={cn(
                    "h-4 w-4 text-[var(--color-fg-faint)]",
                    (!!w.yolo && !isTaskCaged(w)) && "text-[var(--color-err)]",
                    effectiveSandboxMode(w) === "enforce" && "text-[var(--color-ok)]",
                    effectiveSandboxMode(w) === "enforce-fs" && "text-[var(--color-ok)]",
                    w.docker_sandbox_enabled && "text-[var(--color-ok)]",
                  )}
                  fill="none"
                />
                <span>
                  {w.docker_sandbox_enabled
                    ? t("yoloAutoDocker")
                    : effectiveSandboxMode(w) === "enforce"
                    ? t("yoloAutoEnforce")
                    : effectiveSandboxMode(w) === "enforce-fs"
                    ? t("yoloAutoEnforceFs")
                    : w.yolo ? t("yoloOn") : t("yoloOff")}
                </span>
              </DropdownItem>}
              {/* Pin (GH #458): a pinned task stays listed whatever the sidebar
                  query or the project's filter says. Mirrors the store first,
                  like the YOLO toggle, so the row reacts before the write. */}
              <DropdownItem
                className="items-center [&>svg]:mt-0"
                data-testid="task-menu-pin"
                onSelect={() => {
                  const next = !w.pinned;
                  setTaskPinned(w.id, next);
                  taskSetPinned(w.id, next).catch(e => {
                    setTaskPinned(w.id, !next);
                    useUI.getState().pushToast(String(e), "error");
                  });
                }}
              >
                {w.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                <span>{w.pinned ? t("unpinTask") : t("pinTask")}</span>
              </DropdownItem>
              {/* GH #473: undo an accidental visit. Read from the store at
                  click time rather than subscribed, so no row grows a
                  selector for a menu that is almost never open. */}
              {!serverId && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  data-testid="task-menu-mark-unread"
                  onSelect={() => { useApp.getState().markTaskUnread(w.id); }}
                >
                  <CircleDot className="h-4 w-4" />
                  <span>{t("tabMenuMarkUnread")}</span>
                </DropdownItem>
              )}
              <DropdownItem
                className="items-center [&>svg]:mt-0"
                onSelect={() => setTaskRenaming(w.name)}
              >
                <Pencil className="h-4 w-4" />
                <span>{t("rename", { ns: "common" })}</span>
              </DropdownItem>
              {/* Custom-command tasks carry an editable launch
                  script (agent / shell tasks resolve their command
                  from the registry, so there's nothing to edit). */}
              {w.cli === "custom" && !serverId && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  onSelect={() => useUI.getState().openEditCommand(w.id)}
                >
                  <SquareChevronRight className="h-4 w-4" />
                  <span>{t("editCommand")}</span>
                </DropdownItem>
              )}
              {/* Member composition editing is a multi-repo-only thing —
                  single-repo tasks have nothing but the name to edit,
                  which Rename above already covers. */}
              {taskProjectType === "multi" && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  data-testid={`task-edit-${w.id}`}
                  onSelect={() => requestAnimationFrame(() => useUI.getState().openEditTask(w.id))}
                >
                  <Layers className="h-4 w-4" />
                  <span>{t("editTask")}</span>
                </DropdownItem>
              )}
              {/* Resume override: only for agent tasks (shell / custom
                  tabs don't resume an agent session). Lets a task
                  resume a named session instead of termic's auto-managed
                  uuid, e.g. `--resume {WORKSPACE_NAME}`. */}
              {w.cli !== "custom" && w.cli !== "shell" && !serverId && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  onSelect={() => useUI.getState().openResumeOverride(w.id)}
                >
                  <History className={cn("h-4 w-4", w.resume_override && "text-[var(--color-accent)]")} />
                  <span>{w.resume_override ? t("resumeOverrideOn") : t("resumeOverride")}</span>
                </DropdownItem>
              )}
              {w.branch && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  onSelect={() => copyToClipboard(w.branch, `"${w.branch}"`)}
                >
                  <Copy className="h-4 w-4" />
                  <span>{t("copyBranch")}</span>
                </DropdownItem>
              )}
              {serverId && w.path && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  data-testid={`task-copy-path-${w.id}`}
                  onSelect={() => copyToClipboard(w.path, w.path)}
                >
                  <FolderOpen className="h-4 w-4" />
                  <span>{t("remote:task.copyPath")}</span>
                </DropdownItem>
              )}
              {/* Paste-ready briefing that teaches ANOTHER agent to drive
                  THIS task over the CLI, so two agents can hand each other
                  work. See lib/agentBriefing for why the block steers both
                  sides off `--wait` and onto prompting each other. */}
              {/* A server task too: the CLI drives it like a local one. */}
              <DropdownItem
                className="items-center [&>svg]:mt-0"
                data-testid={`task-copy-briefing-${w.id}`}
                onSelect={() => { void copyAgentBriefing(w, project?.name); }}
              >
                <Waypoints className="h-4 w-4" />
                <span>{t("copyBriefing")}</span>
              </DropdownItem>
              {/* Schedule (GH #300): this task becomes a schedule's parent, or
                  edits the one it already is. Only for an agent that can say
                  it finished, or a run could never end. Disabled on a Docker
                  task rather than hidden, with the reason on it: its runs must
                  never quietly fall back to the host. */}
              {workDoneCapable(w.cli) && !serverId && (w.schedule ? (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  data-testid={`task-schedule-${w.id}`}
                  onSelect={() => requestAnimationFrame(() => useUI.getState().openScheduleDialog({ parentTaskId: w.id, edit: true }))}
                >
                  <CalendarClock className="h-4 w-4" />
                  <span>{t("editSchedule")}</span>
                </DropdownItem>
              ) : (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  data-testid={`task-schedule-${w.id}`}
                  disabled={!!w.docker_sandbox_enabled}
                  onSelect={() => requestAnimationFrame(() => useUI.getState().openScheduleDialog({ parentTaskId: w.id }))}
                >
                  <CalendarClock className="h-4 w-4" />
                  <span className="flex flex-col">
                    <span>{t("scheduleTask")}</span>
                    {w.docker_sandbox_enabled && (
                      <span className="text-[11px] text-[var(--color-fg-faint)]" data-testid={`task-schedule-docker-${w.id}`}>
                        {t("scheduleDocker")}
                      </span>
                    )}
                  </span>
                </DropdownItem>
              ))}
              {groupMenu}
              {/* Duplicate: only for worktree tasks (the repo-root
                  entry IS the project's checkout, can't be branched
                  off cleanly). Pre-fills the New worktree dialog with
                  the source branch as the `base` so the new worktree
                  branches off this one's current tip. */}
              {!w.is_main_checkout && w.branch && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  // Defer one frame so the dropdown's focus-teardown
                  // doesn't steal focus from the dialog's autofocused name
                  // input (see ProjectActionsMenuItems for the full why).
                  onSelect={() => requestAnimationFrame(() => useUI.getState().openNewTask(w.project_id, {
                    baseBranch: w.branch,
                    // Keep the member subset too — the dialog defaults
                    // all-in. Legacy composition records predate repo_path:
                    // a member that can't be pinned must not silently
                    // uncheck, so bail to the default if any is missing.
                    memberPaths: (w.composition ?? []).every(m => m.repo_path)
                      ? (w.composition ?? []).map(m => m.repo_path!)
                      : undefined,
                  }))}
                  data-testid={`task-duplicate-${w.id}`}
                >
                  <GitBranchPlus className="h-4 w-4" />
                  <span>{t("duplicateWorktree")}</span>
                </DropdownItem>
              )}
              <DropdownSeparator />
              {/* Stop without archiving (GH #119): kill the agents, free
                  the memory, keep the session. Opening the task again
                  respawns with resume — same lifecycle as restarting
                  termic, scoped to one task. */}
              {isMounted && (
                <DropdownItem
                  className="items-center [&>svg]:mt-0"
                  onSelect={() => {
                    stopTask(w.id);
                    useUI.getState().pushToast(t("stoppedOne", { name: label }), "success");
                  }}
                >
                  <CircleStop className="h-4 w-4" />
                  <span>{t("stopTask")}</span>
                </DropdownItem>
              )}
              <DropdownItem
                className="items-center [&>svg]:mt-0"
                onSelect={async () => {
                  if (taskRenaming !== null) return;
                  await confirmAndArchive(w);
                }}
              >
                <Archive className="h-4 w-4" />
                <span>{t("archiveTask")}</span>
              </DropdownItem>
              </>
            </DropdownMenu>
          </DropdownRoot>
          {/* `translate3d(0,0,0)` pins it to its own compositing layer for
              good. Without it the layer exists only WHILE the opacity
              transition runs, and WebKit pixel-snaps a layer, so the badge
              jumped on hover and back on leave. */}
          <span
            data-testid="task-state-slot"
            className={cn(
              // pointer-events-none is load-bearing: this sits OVER the menu
              // trigger in the same box, and an invisible element still takes
              // the click. Without it the three dots could not be pressed.
              "pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity group-hover/wsrow:opacity-0 [transform:translate3d(0,0,0)]",
              menuOpen && "opacity-0",
            )}
          >
          {askPending ? <TaskWorkBadge reason="attention" testId="caged-ask-bell" />
            : collapsed && (hasAttention ? <TaskWorkBadge reason="attention" />
            : hasDone ? <TaskWorkBadge reason="done" delegated={rowDelegated} />
            : hasMarked ? <TaskWorkBadge reason="marked" />
            : hasWorking ? <TaskWorkBadge reason="working" delegated={rowDelegated} />
            : hasDelegated ? <TaskWorkBadge reason="delegated" delegated={rowDelegated} />
            : null)}
          </span>
        </span>
      </div>

      {/* Tab children — terminal tabs only; edit/diff are transient file views */}
      <Expand open={!collapsed}>{terminalTabs.map(tab => {
        const isTabActive = isActive && tab.id === activeTabId;
        const isTabHot = isTabActive;
        const showBell    = attentionIndicator && tab.unread?.reason === "attention";
        const showDone    = settledHighlight && !showBell && tab.workState === "done";
        // Marked unread by hand: under done, over working (taskWorkBadge).
        const showMarked  = !showBell && !showDone && !!tab.markedUnread;
        const showWorking = workingIndicator && !showBell && !showDone && !showMarked && tab.workState === "working";
        // An idle tab that still has something running. Lowest priority: it
        // only ever draws in the slot nothing else wanted.
        const showDelegated = workingIndicator && !showBell && !showDone && !showMarked && !showWorking
          && !!tab.delegatedWork;
        const rawTitle = tab.customTitle ? tab.title : (tab.liveTitle || tab.title);
        const title = tab.customTitle
          ? rawTitle
          : formatTerminalTitle(rawTitle, resolveIconId(tab.cli, agents), workingIndicator);
        const isTabRenaming = tabRenaming?.id === tab.id;
        const isTabDragging = tabDrag.dragTabId === tab.id;

        return (
          <div
            key={tab.id}
            data-testid="sidebar-tab-row"
            // Not `data-tab-id`: the tab strip's pills carry that, and the
            // sidebar comes first in the DOM, so a spec's bare
            // `[data-tab-id=...]` query would grab this row instead.
            data-sidebar-tab-id={tab.id}
            data-active={isTabActive ? "" : undefined}
            data-dragging={isTabDragging ? "" : undefined}
            // The drag's translateY is written to this element directly
            // (useSidebarTabDrag), so the row must not take a `style` prop.
            onPointerDown={isTabRenaming ? undefined : (e) => tabDrag.onRowPointerDown(e, tab.id)}
            onClick={() => {
              // The click that trails a drop is not a selection.
              if (tabDrag.clickSuppressed.current) { tabDrag.clickSuppressed.current = false; return; }
              // Tab first: activating the task reads its CURRENT active tab
              // as seen, which must be this row's tab, not the one the task
              // last showed (a manual unread mark on that one would go).
              setActiveTabId(w.id, tab.id);
              claimTerminal(w.id);
              setActive(w.id);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (!isTabRenaming) setTabRenaming({ id: tab.id, value: title });
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!isTabRenaming) setTabMenuId(tab.id);
            }}
            className={cn(
              "group/tab relative ml-8 flex items-center gap-1.5 rounded-md px-1.5 py-[3px] text-[12.5px] cursor-pointer select-none transition-colors",
              // Lifted look while dragged, the same as a dragged task header.
              // Its own branch so a hover colour cannot override it.
              isTabDragging
                ? "z-20 bg-[var(--color-accent)]/15 text-[var(--color-accent)] shadow-lg"
                : isTabHot
                ? "bg-[var(--color-sel)] text-[var(--color-fg)]"
                : isTabActive
                  ? "bg-[var(--color-bg-2)] text-[var(--color-fg)]"
                  : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
            )}
          >
            {/* Brand icon stays at the start; the work-state badge moves
                to the end of the row (after the title) per iTerm2's
                tab-bullet placement. */}
            <span className={cn("shrink-0", CLI_BRAND_COLOR[resolveIconId(tab.cli, agents)] || "text-[var(--color-fg-dim)]")}>
              <CliIcon cli={resolveIconId(tab.cli, agents)} className="h-3.5 w-3.5" />
            </span>

            {isTabRenaming ? (
              <input
                autoFocus
                value={tabRenaming!.value}
                onChange={e => setTabRenaming(r => r ? { ...r, value: e.target.value } : r)}
                onBlur={commitTabRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); commitTabRename(); }
                  else if (e.key === "Escape") { e.preventDefault(); setTabRenaming(null); }
                  e.stopPropagation();
                }}
                onClick={e => e.stopPropagation()}
                onDoubleClick={e => e.stopPropagation()}
                autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
                // No `py-*`: the parent row already has py-[3px]; doubling
                // pads the input up to a taller row than the static span
                // (the row jumped a few px when entering rename mode).
                // `leading-tight` keeps the text vertically centred against
                // the surrounding non-renaming rows.
                className="min-w-0 flex-1 rounded border-0 bg-[var(--color-bg-2)] px-1 py-0 leading-tight text-[12.5px] text-[var(--color-fg)] outline-none ring-1 ring-inset ring-[var(--color-accent)]"
              />
            ) : (
              // Same reason as the tab pill: the badge slot is taken over by
              // the row's kebab on hover, so the state has to be on the name
              // to be reachable at all.
              <span
                data-testid="sidebar-tab-title"
                className="min-w-0 flex-1 truncate"
                title={tab.delegatedWork ? delegatedTitle(tab.delegatedWork, tChrome) : undefined}
              >{title}</span>
            )}
            {/* This tab's own properties (GH #358), so it is visible which
                agent set what; the task row above shows them collected. */}
            {!isTabRenaming && !!tab.props?.length && (
              <span
                data-testid="tab-props"
                title={tab.props.map(p => `${p.key}: ${p.value}`).join("\n")}
                className="min-w-0 max-w-[45%] shrink truncate text-[11px] text-[var(--color-fg-dim)]"
              >{tab.props.map(p => p.value).join(" · ")}</span>
            )}
            {/* Run tabs (GH #54): the same two controls the tab pill carries,
                because a run is otherwise invisible (and unstoppable) from
                anywhere but the task that owns it. The collapsed task header
                renders the identical control (see `collapsedRunTabs`), so this
                pair lives in one component. */}
            {!isTabRenaming && tab.runTab && (
              <RunTabControl taskId={w.id} tab={tab} title={title} isMounted={isMounted} />
            )}
            {!isTabRenaming && <CallBadge taskId={w.id} tabId={tab.id} />}
            {/* Trailing slot — status badge by default. Close × only
                appears when hovering the badge itself, not the whole
                row — row hover keeps the badge visible. */}
            <span className="group/badge relative flex h-4 w-4 shrink-0 items-center justify-center">
              {(showBell || showDone || showMarked || showWorking || showDelegated) && (
                // Pinned to its own layer, same reason as the task row's
                // badge above: a transition-only layer gets snapped into
                // existence and the mark jumps a pixel on hover.
                <span className="absolute inset-0 flex items-center justify-center transition-opacity group-hover/badge:opacity-0 [transform:translate3d(0,0,0)]">
                  {showBell ? <TaskWorkBadge reason="attention" />
                    : showDone ? <TaskWorkBadge reason="done" delegated={tab.delegatedWork} />
                    : showMarked ? <TaskWorkBadge reason="marked" />
                    : showWorking ? <TaskWorkBadge reason="working" delegated={tab.delegatedWork} />
                    : <TaskWorkBadge reason="delegated" delegated={tab.delegatedWork} />}
                </span>
              )}
              <button
                title={t("closeTab")}
                onClick={(e) => { e.stopPropagation(); requestCloseTab(w.id, tab.id); }}
                className={cn(
                  "absolute inset-0 flex items-center justify-center rounded p-0.5 text-[var(--color-fg-faint)] hover:bg-[var(--color-bg-3)] hover:text-[var(--color-fg)]",
                  (showBell || showDone || showMarked || showWorking || showDelegated)
                    // Badge visible: X only on badge-slot hover
                    ? "opacity-0 group-hover/badge:opacity-100 pointer-events-none group-hover/badge:pointer-events-auto"
                    // No badge: X on row hover (original behaviour)
                    : "opacity-0 group-hover/tab:opacity-100 pointer-events-none group-hover/tab:pointer-events-auto",
                )}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
            {/* Right-click menu. Mounted only while open, so a long tab list
                costs no Radix tree per row. The trigger is an inert overlay
                that just gives the menu something to anchor to; the row's
                own clicks still pass through it. */}
            {tabMenuId === tab.id && (
              <DropdownRoot open onOpenChange={(open) => { if (!open) setTabMenuId(null); }}>
                <DropdownTrigger asChild>
                  <span aria-hidden className="pointer-events-none absolute inset-0" />
                </DropdownTrigger>
                <DropdownMenu
                  side="right"
                  align="start"
                  onCloseAutoFocus={(e) => e.preventDefault()}
                >
                  {/* React bubbles portal events through the component tree,
                      so without this a pick would reach the row's onClick
                      and re-activate the anchor tab over the new one. */}
                  <div data-testid="sidebar-tab-menu" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
                  <DropdownSub>
                    <DropdownSubTrigger className="justify-between" data-testid="sidebar-tab-menu-new-above">
                      <span className="flex items-center gap-2">
                        <Plus className="h-4 w-4" />
                        <span>{t("tabMenuNewAbove")}</span>
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
                    </DropdownSubTrigger>
                    <DropdownSubContent>
                      <NewTabMenuItems
                        taskId={w.id}
                        onSpawnCli={(cli) => spawnNextToTab(tab.id, "above", {
                          id: crypto.randomUUID(),
                          type: "terminal",
                          title: agentDisplayName(cli, agents),
                          cli,
                        })}
                        onSpawnShell={() => spawnNextToTab(tab.id, "above", {
                          id: crypto.randomUUID(),
                          type: "terminal",
                          title: t("terminalTabTitle"),
                          cli: "shell",
                        })}
                        onResume={(entryId) => {
                          setActive(w.id);
                          ensureDefaultTab(w.id, w.cli || "claude");
                          resumeClosedTab(w.id, entryId, { beforeTabId: tab.id });
                          setTabMenuId(null);
                        }}
                        onMore={() => { setTabMenuId(null); setView("history", { projectId: w.project_id }); }}
                      />
                    </DropdownSubContent>
                  </DropdownSub>
                  <DropdownSub>
                    <DropdownSubTrigger className="justify-between" data-testid="sidebar-tab-menu-new-below">
                      <span className="flex items-center gap-2">
                        <Plus className="h-4 w-4" />
                        <span>{t("tabMenuNewBelow")}</span>
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
                    </DropdownSubTrigger>
                    <DropdownSubContent>
                      <NewTabMenuItems
                        taskId={w.id}
                        onSpawnCli={(cli) => spawnNextToTab(tab.id, "below", {
                          id: crypto.randomUUID(),
                          type: "terminal",
                          title: agentDisplayName(cli, agents),
                          cli,
                        })}
                        onSpawnShell={() => spawnNextToTab(tab.id, "below", {
                          id: crypto.randomUUID(),
                          type: "terminal",
                          title: t("terminalTabTitle"),
                          cli: "shell",
                        })}
                        onResume={(entryId) => {
                          setActive(w.id);
                          ensureDefaultTab(w.id, w.cli || "claude");
                          resumeClosedTab(w.id, entryId, { afterTabId: tab.id });
                          setTabMenuId(null);
                        }}
                        onMore={() => { setTabMenuId(null); setView("history", { projectId: w.project_id }); }}
                      />
                    </DropdownSubContent>
                  </DropdownSub>
                  <DropdownItem
                    data-testid="sidebar-tab-menu-mark-unread"
                    disabled={!!tab.markedUnread}
                    onSelect={() => { setTabMenuId(null); markTabUnread(w.id, tab.id); }}
                  >
                    <CircleDot className="h-4 w-4" />
                    <span>{t("tabMenuMarkUnread")}</span>
                  </DropdownItem>
                  <DropdownItem
                    data-testid="sidebar-tab-menu-rename"
                    onSelect={() => { setTabMenuId(null); setTabRenaming({ id: tab.id, value: tab.customTitle ? title : lockableTitle(rawTitle, resolveIconId(tab.cli, agents)) }); }}
                  >
                    <Pencil className="h-4 w-4" />
                    <span>{t("tabMenuRename")}</span>
                  </DropdownItem>
                  {/* A locked title (`customTitle`) ignores the agent's OSC
                      title, so a session renamed inside the agent never shows.
                      Unlock is the same as submitting an empty rename; lock
                      freezes the name shown right now, minus any spinner frame. */}
                  <DropdownItem
                    data-testid="sidebar-tab-menu-title-lock"
                    data-locked={tab.customTitle ? "" : undefined}
                    onSelect={() => {
                      setTabMenuId(null);
                      if (tab.customTitle) clearTabCustomTitle(w.id, tab.id);
                      else renameTab(w.id, tab.id, lockableTitle(rawTitle, resolveIconId(tab.cli, agents)));
                    }}
                  >
                    {tab.customTitle ? <LockOpen className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
                    <span>{t(tab.customTitle ? "tabMenuUnlockTitle" : "tabMenuLockTitle")}</span>
                  </DropdownItem>
                  <DropdownSeparator />
                  <DropdownItem
                    data-testid="sidebar-tab-menu-close"
                    onSelect={() => { setTabMenuId(null); requestCloseTab(w.id, tab.id); }}
                  >
                    <X className="h-4 w-4" />
                    <span>{t("tabMenuClose")}</span>
                  </DropdownItem>
                  </div>
                </DropdownMenu>
              </DropdownRoot>
            )}
          </div>
        );
      })}</Expand>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

/** The glyphs a `taskLocationIcon` choice puts on task rows, as a sample
 *  beside the option that picks it: link for the main checkout, branch for a
 *  worktree, both split by a hairline. A drawn rule and not a "/" character,
 *  so the row's text stays its label alone (specs and screen readers match on
 *  it). "none" draws nothing, which is the sample. */
function TaskLocationSamples({ value }: { value: "both" | "main" | "worktree" | "none" }) {
  if (value === "none") return null;
  return (
    <span data-testid="task-location-samples" data-value={value} className="flex shrink-0 items-center gap-1.5">
      {value !== "worktree" && <TaskLocationIcon isMainCheckout size="h-3.5 w-3.5" />}
      {value === "both" && <span aria-hidden className="h-3 w-px bg-[var(--color-border)]" />}
      {value !== "main" && <TaskLocationIcon isMainCheckout={false} size="h-3.5 w-3.5" />}
    </span>
  );
}

const PLAN_BADGE_LABELS = { full: "planBadgeFull", ring: "planBadgeRing", none: "planBadgeNone" } as const;
const TASK_BRANCH_NAME_LABELS = {
  none: "taskBranchNameNone",
  inline: "taskBranchNameInline",
  right: "taskBranchNameRight",
  below: "taskBranchNameBelow",
} as const;


/** The same for a `taskPrBadge` choice: the glyph, the number, or both, drawn
 *  the way a row draws them. The number is a sample, not a real PR, and it is
 *  generated content for the reason above: the row's text stays its label. */
function TaskPrSamples({ value }: { value: "both" | "icon" | "number" | "none" }) {
  if (value === "none") return null;
  return (
    <span data-testid="task-pr-samples" data-value={value} aria-hidden className="flex shrink-0 items-center gap-0.5 text-[var(--color-fg-dim)]">
      {value !== "number" && <GitPullRequest className="h-3 w-3" />}
      {value !== "icon" && <span className="text-[11px] tabular-nums leading-none after:content-['#12']" />}
    </span>
  );
}

function NavItem({ icon, label, active, compact, onClick, testId }: {
  icon: React.ReactNode; label: string; active?: boolean; compact: boolean; onClick: () => void; testId?: string;
}) {
  // In compact mode we use a fixed-size square button (h-9 w-9) centered in
  // the column (mx-auto) so every left-rail icon sits at the exact same x —
  // otherwise NavItem's `w-full` paints a wider highlight that visually shifts
  // it left of the project/task icons below it.
  // font-medium (500) gives the sidebar labels enough weight to read crisp
  // against the bg without looking shouty.
  // Icon-only in both modes; the label is the tooltip, and stays in the DOM
  // for screen readers (and for anything that finds the entry by its name).
  const btn = (
    <button
      onClick={onClick}
      data-testid={testId}
      aria-label={label}
      className={cn(
        "flex items-center justify-center rounded-md",
        compact ? "mx-auto h-9 w-9" : "h-[30px] flex-1",
        active ? "bg-[var(--color-sel)] text-[var(--color-fg)]" : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
      )}
    >
      {icon}
      <span className="sr-only">{label}</span>
    </button>
  );
  return <Tip content={label} side={compact ? "right" : "bottom"}>{btn}</Tip>;
}

/** Inline name-prompt row rendered above the task list while the
 *  user is creating a new repo-root task. Mirrors the geometry of
 *  the rename input (py-[3px], no border, accent ring) so the row
 *  doesn't jump vertically when the input mounts. Auto-focused +
 *  pre-selected so the user can hit Enter to accept the default
 *  ("claude-1") or just start typing to replace. */
function PendingRepoRootRow({ mode, cli, value, branch, onChange, onBranchChange, onCommit, onCancel }: {
  mode: NewTaskMode;
  cli: string;
  value: string;
  branch: string;
  onChange: (v: string) => void;
  onBranchChange: (v: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("sidebar");
  const ref = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isWorktree = mode === "worktree";
  // Show the picked agent's brand icon (or the terminal glyph for a shell) as
  // the leading marker, so the row confirms which CLI is about to launch.
  const agents = useApp(s => s.agents);
  const iconId = resolveIconId(cli, agents);
  useEffect(() => {
    // Two-frame focus matches the Radix dropdown close timing — same
    // workaround used by the task rename input. autoFocus alone
    // races the menu's focus restoration.
    let cancelled = false;
    const r1 = requestAnimationFrame(() => {
      const r2 = requestAnimationFrame(() => {
        if (cancelled) return;
        const el = ref.current;
        if (el) { el.focus(); el.select(); }
      });
      if (cancelled) cancelAnimationFrame(r2);
    });
    return () => { cancelled = true; cancelAnimationFrame(r1); };
  }, []);
  const keyHandler = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); onCommit(); }
    else if (e.key === "Escape") { e.preventDefault(); onCancel(); }
    e.stopPropagation();
  };
  // Cancel only when focus leaves the WHOLE row — tabbing name → branch must
  // not dismiss it (single-field rows never had a second focus target).
  const handleBlur = (e: ReactFocusEvent) => {
    if (!containerRef.current?.contains(e.relatedTarget as Node | null)) onCancel();
  };
  const inputCls =
    "min-w-0 flex-1 rounded border-0 bg-[var(--color-bg-2)] px-1 py-[3px] text-[13px] text-[var(--color-fg)] outline-none ring-1 ring-inset ring-[var(--color-accent)]";
  return (
    <div
      ref={containerRef}
      onBlur={handleBlur}
      className="ml-3 mr-1 flex flex-col gap-1 rounded-md px-1 py-1"
    >
      {/* Both rows share an identical leading-icon column (same glyph box +
          same gap) so the name and branch inputs left-align exactly. */}
      <div className="flex items-center gap-1.5">
        <span className={cn("shrink-0", CLI_BRAND_COLOR[iconId] || "text-[var(--color-fg-dim)]")}>
          <CliIcon cli={iconId} className="h-3.5 w-3.5" />
        </span>
        {/* #512: the placeholder is what an empty Enter creates, and the
            sparkle is the mark the task's automatic name will carry. */}
        <div className="relative flex min-w-0 flex-1">
          <input
            ref={ref}
            data-guide="task-name"
            data-testid="inline-task-name"
            value={value}
            onChange={e => onChange(e.target.value)}
            onKeyDown={keyHandler}
            placeholder={t("taskNamePlaceholder")}
            autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
            className={cn(inputCls, !value && "pr-5")}
          />
          {!value && (
            <span title={t("taskNameAutoHint")} className="absolute inset-y-0 right-1.5 flex items-center">
              <Sparkles aria-hidden className="h-3 w-3 text-[var(--color-fg-faint)]" />
            </span>
          )}
        </div>
      </div>
      {isWorktree && (
        // Auto-derived branch, editable. Indented by one icon column (pl-5 =
        // name icon 14px + gap 6px) so the GitBranch glyph lines up with the
        // START of the name input above it, reading as a child of the name.
        <div className="flex items-center gap-1.5 pl-5">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
          <input
            value={branch}
            onChange={e => onBranchChange(e.target.value)}
            onKeyDown={keyHandler}
            placeholder={t("branchPlaceholder")}
            autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
            className={cn(inputCls, "font-mono text-[12px] text-[var(--color-fg-dim)] ring-[var(--color-border)]")}
          />
        </div>
      )}
    </div>
  );
}


/** Tiny PR/MR state glyph on a task row. Live state when this session
 *  has polled the task (colored), otherwise the persisted identity only
 *  (muted glyph - "there is a PR, state unknown"). Click opens it on the
 *  forge; that's the sidebar's link-out (issue #21). */

/** The compact rail's tooltip for one task: its name, then every terminal it
 *  holds (agents, shells, run tabs) with the title the expanded tree would
 *  show and its state. The rail is one icon per task, so without this a task
 *  running claude AND codex AND a shell read as just "claude-1", and the user
 *  could not tell which task they were about to open. */
function CompactTaskTip({ name, tabs }: { name: string; tabs: TerminalTab[] }) {
  const { t } = useTranslation("sidebar");
  const agents = useApp(s => s.agents);
  const workingIndicator = usePrefs(s => s.workingIndicator);
  return (
    <div data-testid="compact-task-tip" className="flex max-w-[320px] flex-col gap-1">
      <div className="truncate font-medium">{name}</div>
      {tabs.map(tab => {
        const rawTitle = tab.customTitle ? tab.title : (tab.liveTitle || tab.title);
        const title = tab.customTitle ? rawTitle : formatTerminalTitle(rawTitle, resolveIconId(tab.cli, agents), workingIndicator);
        // A KEY, not the rendered word: the colour logic below compares it.
        const stateKey = tab.unread?.reason === "attention" ? "compactNeedsYou"
          : tab.workState === "done" ? "compactDone"
          : tab.workState === "working" ? "compactWorking"
          : "";
        return (
          <div key={tab.id} data-testid="compact-task-tip-tab" className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-[var(--color-fg-dim)]">
            <CliIcon cli={resolveIconId(tab.cli, agents)} className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{title}</span>
            {stateKey && (
              <span className={cn("ml-auto shrink-0 pl-2",
                stateKey === "compactNeedsYou" ? "text-[var(--color-warn)]" : "text-[var(--color-fg-faint)]")}>
                {t(stateKey)}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
