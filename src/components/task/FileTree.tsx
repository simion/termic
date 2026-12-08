// Lazy-loading file tree for the "All files" panel.
// - Initial render fetches the task root only.
// - Clicking a dir expands it and fetches its entries on demand (cached by rel-path).
// - Clicking a file opens/selects an edit tab in the task.
// - Indentation reflects depth; chevrons rotate to indicate expansion state.

import { useContext, useEffect, useState, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Pencil, Trash2, Play, Plus, Minus, Pin, PinOff } from "lucide-react";
import type { FileEntry } from "@/lib/types";
import { taskDirList, taskPathRename, taskPathDelete } from "@/lib/ipc";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { usePinnedFolders, EMPTY_PINS } from "@/store/pinnedFolders";
import { cn } from "@/lib/utils";
import { fileIconUrl, folderIconUrl } from "@/lib/explorer/iconResolver";
import { ROOT, sameChildren, mergeReload, dirsNeedingLoad, without, withoutKey } from "@/lib/explorer/dirCache";
import { explainDirError } from "@/lib/explorer/dirError";
import { ContextMenuRoot, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from "@/components/ui/ContextMenu";
import { CopyPathItems } from "./CopyPathItems";
import { startPathDrag } from "@/lib/terminalDrop";
import { absUnder } from "@/lib/osPath";
import { launchCustomRun } from "@/lib/runTabs";
import { resolveCustomCommands, removeCommandByCommand, defaultCommandFor } from "@/lib/runCommands";
import { FileSearchContext, orderForSearch } from "@/lib/fileSearch";
import { Highlighted } from "@/lib/fuzzy";

interface Props {
  taskId: string;
  /** Bump to force a re-read from disk (e.g. the header refresh button).
   *  Preserves the expanded folder set: root + every open dir is
   *  re-fetched, the rest of the cache is dropped. */
  reloadToken?: number;
  /** The manual-refresh counter alone (a subset of `reloadToken`). When it
   *  changes, the root re-read also restores any missing repo-root member
   *  symlink. Agent-settle reloads bump `reloadToken` but not this, so they
   *  skip the heal. */
  refreshToken?: number;
}

// Expanded folders, kept per task across switches. FileTree is a single
// shared instance (lives under RightPanel, not per-task), so its local
// `expanded` state would be wiped every time `taskId` changes. This module-level
// map survives the swap so re-selecting a task restores its open folders.
const expandedByTask = new Map<string, Set<string>>();

// One automatic retry before a directory read is called failed (GH #159).
// The common failure is transient: the dir is momentarily gone while a build
// or a generator rewrites it, and `task_dir_list` canonicalizes the path.
const RETRY_DELAY_MS = 200;

export function FileTree({ taskId, reloadToken = 0, refreshToken = 0 }: Props) {
  const { t } = useTranslation("task");
  // Absolute task root, used to build the "Copy path" (absolute) item.
  // Tree `rel` paths are task-root-relative, so absolute = root/rel.
  const root = useApp(s => s.tasks.find(w => w.id === taskId)?.path ?? "");
  const projectId = useApp(s => s.tasks.find(w => w.id === taskId)?.project_id ?? "");
  // Commands already saved to this repo's Run-scripts list (personal +
  // committed), as a Set of command strings. Drives the per-file "Add" vs
  // "Remove" toggle in the context menu (GH #124).
  const [savedCmds, setSavedCmds] = useState<Set<string>>(new Set());
  const reloadCmds = useCallback(() => {
    if (!projectId) return;
    resolveCustomCommands(projectId)
      .then(cmds => setSavedCmds(new Set(cmds.map(c => c.command))))
      .catch(() => {});
  }, [projectId]);
  // Re-resolve when the personal list changes (store) and when the Run
  // commands dialog closes (which may have edited the committed list).
  const projectRunScripts = useApp(s => s.tasks.find(w => w.id === taskId) && s.projects.find(p => p.id === projectId)?.run_scripts);
  const rcDialogOpen = useUI(s => !!s.runCommandsDialog);
  useEffect(() => { reloadCmds(); }, [reloadCmds, projectRunScripts, rcDialogOpen]);
  const [rootEntries, setRootEntries] = useState<FileEntry[] | null>(null);
  // Per-dir cache of children, keyed by rel-path ("" = root).
  const [children, setChildren] = useState<Record<string, FileEntry[]>>({});
  // Expanded set keyed by rel-path. Seeded from (and mirrored back to) the
  // per-task map so switching away and back keeps the tree open.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(expandedByTask.get(taskId)));
  // Tracks in-flight dir loads so we don't double-fetch.
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  // Dirs whose read failed twice, mapped to the error that failed them. They
  // render a retry row instead of a "Loading…" that would never resolve, and
  // the reconcile effect leaves them alone so a genuinely unreadable dir isn't
  // re-read on every render. The message is kept (not just the fact of the
  // failure) because a row saying only "Couldn't read this folder" is not
  // reportable: that is #250.
  const [failed, setFailed] = useState<Map<string, string>>(() => new Map());
  const [err, setErr] = useState<string | null>(null);

  // Dirs with a read in flight, tracked imperatively. `loading` is state (the
  // rows read it), and state lags: `toggle` starts a load from inside a
  // setExpanded updater, so the reconcile effect below can run against a
  // `loading` that doesn't have it yet and fire a duplicate read.
  const inFlight = useRef<Set<string>>(new Set());

  // A late `taskDirList` resolve must not write into the next task's cache.
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;

  // Mirror the expanded set in a ref so the reload effect can re-fetch
  // currently-open dirs without depending on `expanded` (which would
  // make it re-run on every expand/collapse).
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  // Mirror children too: the reload effect (driven by an agent settling)
  // compares the fresh listing against this to avoid a setState — and the
  // whole-tree re-render it triggers — when nothing on disk actually changed.
  const childrenRef = useRef(children);
  childrenRef.current = children;

  const treeRef = useRef<HTMLDivElement>(null);
  // Path briefly highlighted after a reveal-in-tree.
  const [revealedRel, setRevealedRel] = useState<string | null>(null);
  const revealFile = useApp(s => s.revealFile);
  const clearReveal = useApp(s => s.clearReveal);

  // Folders pinned for this task's project. The record slice is ref-stable
  // (EMPTY_PINS for a project with no pins), so the memo — and every row —
  // only sees a new Set when a pin actually changes.
  const pinRecord = usePinnedFolders(s => s.byProject[projectId] ?? EMPTY_PINS);
  const togglePin = usePinnedFolders(s => s.toggle);
  const pins = useMemo(() => new Set(pinRecord), [pinRecord]);
  // The search field's marks (FileSearch), null while it is empty.
  const marks = useContext(FileSearchContext);

  // Load root on mount / taskId change. Restore this task's previously
  // expanded folders (empty on first visit) and re-fetch them so they show
  // their contents; the stale cache for the old task is dropped.
  useEffect(() => {
    const saved = new Set(expandedByTask.get(taskId));
    setRootEntries(null); setChildren({}); setExpanded(saved); setFailed(new Map()); setErr(null);
    let alive = true;
    // Launch is an intentional moment — heal missing member symlinks here.
    const toLoad = ["", ...saved];
    Promise.all(toLoad.map(rel =>
      taskDirList(taskId, rel, rel === "")
        .then(list => [rel, list, ""] as const)
        .catch(e => [rel, null, String(e)] as const),
    )).then(results => {
      if (!alive) return;
      const patch: Record<string, FileEntry[]> = {};
      for (const [rel, list] of results) if (list) patch[rel] = list;
      // Show WHY the root read failed, not just that it did (GH #250).
      if (!patch[""]) { setErr(results.find(r => r[0] === "")?.[2] || "unknown error"); return; }
      setRootEntries(patch[""]);
      // Merge (not replace) so a reveal-in-tree that expanded ancestor dirs
      // while this load was in flight doesn't get its children clobbered.
      // The synchronous reset above already dropped stale entries.
      setChildren(c => ({ ...c, ...patch }));
    });
    return () => { alive = false; };
  }, [taskId]);

  // Manual refresh: re-read root + every expanded dir from disk, keeping
  // the expansion state. Skips the initial render (token starts at 0).
  const firstRef = useRef(true);
  const prevRefresh = useRef(refreshToken);
  useEffect(() => {
    if (firstRef.current) { firstRef.current = false; return; }
    let alive = true;
    // Heal member symlinks only when THIS reload was the manual refresh
    // button (refreshToken bumped), not an agent-settle / settings re-read.
    const heal = refreshToken !== prevRefresh.current;
    prevRefresh.current = refreshToken;
    const toLoad = ["", ...Array.from(expandedRef.current)];
    Promise.all(toLoad.map(rel =>
      taskDirList(taskId, rel, heal && rel === "").then(list => [rel, list] as const).catch(() => [rel, null] as const),
    )).then(results => {
      if (!alive) return;
      const fresh: Record<string, FileEntry[]> = {};
      for (const [rel, list] of results) if (list) fresh[rel] = list;
      // A dir whose read just failed gets another chance: clear it from
      // `failed` so the reconcile effect picks it up again.
      setFailed(f => (f.size ? new Map() : f));
      // Skip the update (and the tree-wide re-render) if every re-fetched
      // dir is byte-identical to what we already have. The common case after
      // an agent turn is "nothing in the visible tree changed".
      if (sameChildren(childrenRef.current, fresh)) return;
      // Merge, never replace: a failed read must not take the cached listing
      // with it, and a folder expanded while this was in flight must survive
      // (GH #159). `expandedRef` is read HERE, not when the effect started.
      const merged = mergeReload(childrenRef.current, fresh, expandedRef.current);
      setChildren(merged);
      setRootEntries(merged[ROOT] ?? []);
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadToken]);

  const ensureLoaded = useCallback(async (rel: string) => {
    if (children[rel] || inFlight.current.has(rel)) return;
    inFlight.current.add(rel);
    setLoading(s => { const n = new Set(s); n.add(rel); return n; });
    setFailed(f => withoutKey(f, rel));
    try {
      let list: FileEntry[];
      try {
        list = await taskDirList(taskId, rel);
      } catch (first) {
        // One retry: the usual cause is the dir being briefly absent while
        // something rewrites it, which is gone by the next read (GH #159).
        console.warn("dir list failed, retrying", rel, first);
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
        list = await taskDirList(taskId, rel);
      }
      if (taskIdRef.current !== taskId) return;
      setChildren(c => ({ ...c, [rel]: list }));
    } catch (e) {
      console.error("dir list failed", rel, e);
      if (taskIdRef.current !== taskId) return;
      // Mark it failed rather than leaving an expanded dir with no listing:
      // that state renders "Loading…" with nothing coming (GH #159). The
      // message rides along so the row can show it (GH #250).
      setFailed(f => { const n = new Map(f); n.set(rel, String(e)); return n; });
    }
    finally { inFlight.current.delete(rel); setLoading(s => without(s, rel)); }
  }, [taskId, children, loading]);

  // Force a re-read of one dir from disk + update the cache. Used after a
  // context-menu rename/delete mutates that directory's contents, and on
  // re-expand so a reopened folder reflects on-disk changes. "" = root.
  // Diff against the cache first: an unchanged dir keeps its array refs so its
  // rows don't re-render (sidebar re-render churn is a real regression).
  // A pinned node is resolved from its parent's listing (see the root render),
  // so read the parents that are not loaded yet. `ensureLoaded` dedupes.
  useEffect(() => {
    for (const rel of pinRecord) {
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      if (parent && !children[parent] && !failed.has(parent)) void ensureLoaded(parent);
    }
  }, [pinRecord, children, failed, ensureLoaded]);

  const refetchDir = useCallback(async (rel: string) => {
    try {
      const list = await taskDirList(taskId, rel);
      if (sameChildren(childrenRef.current, { [rel]: list })) return;
      setChildren(c => ({ ...c, [rel]: list }));
      if (rel === "") setRootEntries(list);
    } catch (e) { console.error("refetch dir failed", rel, e); }
  }, [taskId]);

  // Invariant: every expanded dir has a listing, a read in flight, or a
  // failed mark. Anything else renders a "Loading…" row that never resolves.
  // Restoring the invariant here heals a dropped listing whatever dropped it,
  // which matters because #159 had three candidate causes and no repro.
  useEffect(() => {
    for (const rel of dirsNeedingLoad(expanded, children, loading, failed)) ensureLoaded(rel);
  }, [expanded, children, loading, failed, ensureLoaded]);

  const toggle = useCallback((rel: string) => {
    // Collapsing clears the failed mark, so re-opening always retries.
    if (expandedRef.current.has(rel)) setFailed(f => withoutKey(f, rel));
    setExpanded(s => {
      const n = new Set(s);
      if (n.has(rel)) n.delete(rel);
      else {
        n.add(rel);
        // First open loads (with a spinner); re-opening an already-cached dir
        // silently re-reads it from disk so it reflects on-disk changes.
        (childrenRef.current[rel] ? refetchDir : ensureLoaded)(rel);
      }
      expandedByTask.set(taskId, n);
      return n;
    });
  }, [ensureLoaded, refetchDir, taskId]);

  // Reveal-in-tree: expand the path's ancestors, scroll to it, highlight it.
  // Driven by the store (set by the editor breadcrumb / locate button) so it
  // works even after the panel is un-hidden and switched to the files view.
  useEffect(() => {
    if (!revealFile || revealFile.taskId !== taskId || !revealFile.path) return;
    let alive = true;
    const { path, isDir } = revealFile;
    (async () => {
      const parts = path.split("/").filter(Boolean);
      const upto = isDir ? parts.length : parts.length - 1;
      const dirs: string[] = [];
      for (let i = 0; i < upto; i++) dirs.push(parts.slice(0, i + 1).join("/"));
      const patch: Record<string, FileEntry[]> = {};
      await Promise.all(dirs.map(async d => {
        try { patch[d] = await taskDirList(taskId, d); } catch {}
      }));
      if (!alive) return;
      if (Object.keys(patch).length) setChildren(c => ({ ...c, ...patch }));
      setExpanded(s => { const n = new Set(s); dirs.forEach(d => n.add(d)); expandedByTask.set(taskId, n); return n; });
      setRevealedRel(path);
      // Two rAFs so the freshly-expanded rows have laid out before scrolling.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        treeRef.current
          ?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)
          ?.scrollIntoView({ block: "center" });
      }));
      clearReveal();
    })();
    return () => { alive = false; };
  }, [revealFile, taskId, clearReveal]);

  // Fade the reveal highlight after a moment.
  useEffect(() => {
    if (!revealedRel) return;
    const t = setTimeout(() => setRevealedRel(null), 1600);
    return () => clearTimeout(t);
  }, [revealedRel]);

  if (err) {
    // The raw message under the headline, not only in a tooltip: this panel is
    // where a user copies the errno into a bug report (GH #250).
    const { short, detail } = explainDirError(err);
    return (
      <div data-testid="tree-root-failed" className="px-3 py-2 text-[12.5px]">
        <div className="text-[var(--color-err)]">{t("fileTree.rootFailed", { short })}</div>
        {detail !== short && (
          <div className="mt-1 break-all text-[11.5px] text-[var(--color-fg-faint)]">{detail}</div>
        )}
      </div>
    );
  }
  if (!rootEntries) return <div className="px-3 py-2 text-[13.5px] text-[var(--color-fg-faint)]">Loading…</div>;
  if (rootEntries.length === 0) return <div className="px-3 py-2 text-[13.5px] text-[var(--color-fg-faint)]">{t("fileTree.empty")}</div>;

  return (
    <div ref={treeRef} className="flex flex-col select-none">
      {/* Pinned entries first, as ORDINARY nodes: same row, same expand, the
          pin glyph on, labelled with the task-relative path so a nested pin
          says where it lives. Not a section of jump links (the first design):
          a pin is quick access to the thing itself, and a row that has to
          scroll you somewhere else is not that. The node is resolved from its
          parent's listing when that is loaded (so a pinned FILE is a file);
          until then, or once the thing is gone, a folder-shaped placeholder,
          since a missing pinned folder is usually a build dir coming back. */}
      {pinRecord.map(rel => {
        const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
        const base = rel.slice(parent ? parent.length + 1 : 0);
        const entry = (parent ? children[parent] : rootEntries)?.find(e => e.name === base)
          ?? ({ name: base, is_dir: true } as FileEntry);
        return (
          <TreeNode
            key={`pin:${rel}`} taskId={taskId} entry={entry} depth={0} rel={rel} root={root} pinnedRoot
            expanded={expanded} children_={children} toggle={toggle} revealed={revealedRel} refetch={refetchDir}
            loading={loading} failed={failed} retry={ensureLoaded}
            projectId={projectId} pins={pins} togglePin={togglePin} savedCmds={savedCmds} reloadCmds={reloadCmds}
          />
        );
      })}
      {/* MOVED to the top, not copied: a pinned entry leaves its place in the
          listing (here for a root entry, in TreeNode for a nested one). */}
      {orderForSearch(rootEntries.filter(e => !pins.has(e.name)), "", marks).map(e => (
        <TreeNode
          key={e.name} taskId={taskId} entry={e} depth={0} rel={e.name} root={root}
          expanded={expanded} children_={children} toggle={toggle} revealed={revealedRel} refetch={refetchDir}
          loading={loading} failed={failed} retry={ensureLoaded}
          projectId={projectId} pins={pins} togglePin={togglePin} savedCmds={savedCmds} reloadCmds={reloadCmds}
        />
      ))}
    </div>
  );
}

interface NodeProps {
  taskId: string;
  entry: FileEntry;
  depth: number;
  rel: string;
  /** Absolute task root, for the "Copy path" context item. */
  root: string;
  expanded: Set<string>;
  children_: Record<string, FileEntry[]>;
  toggle: (rel: string) => void;
  revealed: string | null;
  /** Re-read a directory after a rename/delete mutates its contents. */
  refetch: (rel: string) => void;
  /** Dir reads in flight, and dirs whose read failed twice (GH #159). An open
   *  dir with no listing is only "Loading…" when it is in one of these. */
  loading: Set<string>;
  failed: Map<string, string>;
  /** Retry a failed dir read (the retry row's click handler). */
  retry: (rel: string) => void;
  /** Project id, for the "Add to Run scripts" actions (GH #124). */
  projectId: string;
  /** Rel paths pinned for this project; drives the folder pin affordance. */
  pins: Set<string>;
  /** Flip one pin (zustand action, ref-stable). */
  togglePin: (projectId: string, rel: string) => void;
  /** Commands already saved to the repo's Run-scripts list. */
  savedCmds: Set<string>;
  /** Refresh `savedCmds` after an add/remove. */
  reloadCmds: () => void;
  /** One of the pinned entries drawn at the top of the tree: labelled with
   *  its whole task-relative path, and marked for the specs. */
  pinnedRoot?: boolean;
}

function TreeNode({ taskId, entry, depth, rel, root, expanded, children_, toggle, revealed, refetch, loading, failed, retry, projectId, pins, togglePin, savedCmds, reloadCmds, pinnedRoot }: NodeProps) {
  const { t } = useTranslation("task");
  const openPreviewTab = useApp(s => s.openPreviewTab);
  const persistTab = useApp(s => s.persistTab);
  const closeTab = useApp(s => s.closeTab);
  const tabs = useApp(s => s.tabs[taskId] || []);
  const activeTabId = useApp(s => s.activeTab[taskId]);
  const isOpen = expanded.has(rel);
  const kids = children_[rel];
  // Search marks: a direct hit (its name carries the match) is marked
  // strongly, a folder holding hits faintly; neither opens anything.
  const marks = useContext(FileSearchContext);
  const hitIdx = marks?.hits.get(rel);
  const holdsHits = !hitIdx && !!marks?.within.has(rel);

  // Inline rename state. While renaming the row swaps to a text input.
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(entry.name);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  // Mirrors `renaming` for the menu's onCloseAutoFocus handler, whose closure
  // was captured on the last render BEFORE the rename flipped the flag.
  const renamingRef = useRef(false);
  useEffect(() => { renamingRef.current = renaming; }, [renaming]);
  useEffect(() => {
    if (!renaming) return;
    const el = renameInputRef.current;
    if (el) { el.focus(); el.select(); }
  }, [renaming]);

  // The directory this entry lives in (re-read after a mutation).
  const parentRel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";

  // Close any open edit/diff tabs pointing at a path that just moved or was
  // deleted (the entry itself, or anything beneath it when it's a folder).
  function closeStaleTabs(p: string) {
    for (const t of tabs) {
      // "dir" included (issue #151): a folder listing is just as stale as an
      // editor once its folder is renamed or deleted, and leaving it open
      // parks the tab on a path that no longer resolves.
      if ((t.type === "edit" || t.type === "diff" || t.type === "dir")
          && (t.path === p || t.path.startsWith(`${p}/`))) {
        closeTab(taskId, t.id);
      }
    }
  }

  // Enter and the input's onBlur both fire submit; this guard keeps the
  // rename from running twice (the second call would hit the old, now
  // missing path and toast a spurious error).
  const submittingRef = useRef(false);
  async function submitRename() {
    if (submittingRef.current) return;
    const name = draft.trim();
    if (!name || name === entry.name) { setRenaming(false); return; }
    submittingRef.current = true;
    setRenaming(false);
    try {
      await taskPathRename(taskId, rel, name);
      closeStaleTabs(rel);
      // A pinned folder follows its rename (pin + every pin beneath it), so
      // the chip keeps pointing at the folder the user marked.
      if (entry.is_dir && projectId) {
        usePinnedFolders.getState().remap(projectId, rel, parentRel ? `${parentRel}/${name}` : name);
      }
      refetch(parentRel);
      // The tree just refetched itself; git status still shows the old
      // path until the Git tab hears about it.
      useApp.getState().bumpGitRevision(taskId);
    } catch (e) {
      useUI.getState().pushToast(String(e), "error");
      submittingRef.current = false;
    }
  }

  async function remove() {
    const ok = await useUI.getState().askConfirm({
      title: t("fileTree.deleteTitle", { name: entry.name }),
      message: entry.is_dir
        ? t("fileTree.deleteDirMessage")
        : t("fileTree.deleteFileMessage"),
      confirmLabel: t("common:delete"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await taskPathDelete(taskId, rel);
      closeStaleTabs(rel);
      // Any pin on a deleted folder is kept on purpose: the common delete is
      // a build output dir that comes straight back, and a chip pointing at a
      // missing folder reveal-no-ops silently. See store/pinnedFolders.ts.
      refetch(parentRel);
      // Same as rename: tree is fresh, tell the Git tab.
      useApp.getState().bumpGitRevision(taskId);
    } catch (e) {
      useUI.getState().pushToast(String(e), "error");
    }
  }

  // ── Custom run commands (GH #124). Right-clicking a file offers "Run"
  // (one-off) plus an Add/Remove toggle onto the repo's Run-scripts list.
  // The seeded command runs the file relative to the repo root; editable
  // afterward in Settings. Membership is detected by that exact command,
  // so editing the text in settings makes the file show "Add" again. ──
  const cmdString = defaultCommandFor(rel);
  const isSavedCmd = savedCmds.has(cmdString);
  function runOnce() {
    launchCustomRun(taskId, { label: entry.name, command: cmdString });
  }
  // Open the Run commands manager with this file pre-filled as a new personal
  // command (./file, editable + testable there before saving).
  function addRun() {
    useUI.getState().openRunCommands(projectId, { label: entry.name, command: cmdString });
  }
  async function removeRun() {
    try { await removeCommandByCommand(projectId, cmdString); reloadCmds(); }
    catch (e) { useUI.getState().pushToast(String(e), "error"); }
  }

  const activeTab = tabs.find(t => t.id === activeTabId);
  const isActive = activeTab?.type === "edit" && activeTab.path === rel;

  function onClick() {
    if (entry.is_dir) {
      toggle(rel);
    } else {
      openPreviewTab(taskId, { type: "edit", path: rel, title: entry.name });
    }
  }

  // Double-click pins the preview tab, the Sublime/VS Code/JetBrains gesture
  // (single click = temporary preview, double = keep). Opening the file in its
  // OS default app lives in the right-click menu instead (CopyPathItems), where
  // every one of those editors also puts it. See the discussion on GH #147.
  function onDoubleClick() {
    if (entry.is_dir) return;
    const existing = tabs.find(t => t.type === "edit" && t.path === rel);
    if (existing) {
      persistTab(taskId, existing.id);
    }
  }

  const iconUrl = entry.is_dir ? folderIconUrl(entry.name, isOpen) : fileIconUrl(entry.name);

  return (
    <>
      {renaming ? (
        <div
          className="flex h-[26px] w-full min-w-0 items-center gap-2 rounded-sm px-2 text-[13px]"
          style={{ paddingLeft: 6 + depth * 12 }}
        >
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center" />
          {iconUrl ? <img src={iconUrl} alt="" className="h-4 w-4 shrink-0 file-icon" /> : <span className="h-4 w-4 shrink-0" />}
          <input
            ref={renameInputRef}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter") { e.preventDefault(); submitRename(); }
              else if (e.key === "Escape") { e.preventDefault(); setRenaming(false); setDraft(entry.name); }
            }}
            onBlur={submitRename}
            autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
            className="min-w-0 flex-1 rounded border border-[var(--color-accent)] bg-[var(--color-bg)] px-1 py-[1px] text-[13px] text-[var(--color-fg)] outline-none"
          />
        </div>
      ) : (
      <ContextMenuRoot>
      <ContextMenuTrigger asChild>
      <button
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        // Drag a row onto a terminal to type its path at the prompt (GH #136),
        // the same affordance as dragging a file in from Finder. Pointer-based,
        // not HTML5 DnD — see the note in lib/terminalDrop.
        onPointerDown={e => startPathDrag(e, { taskId, rel, abs: absUnder(root, rel) }, entry.name)}
        title={rel}
        data-pinned-root={pinnedRoot || undefined}
        data-path={rel}
        data-search={hitIdx ? "hit" : holdsHits ? "within" : undefined}
        className={cn(
          "group flex h-[26px] w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-[13px] select-none",
          // No colour transition while a search is on: a transitioned colour
          // that React state flips freezes at its old value in WKWebView
          // (docs/gotchas.md "transition-colors freezes"), and the marks are
          // exactly such a flip. The hover fade comes back with the tree.
          !marks && "transition-colors duration-150",
          rel === revealed && "ring-1 ring-inset ring-[var(--color-accent)]",
          // While this row's context menu is open, keep it visibly marked so
          // it's clear which item the actions apply to (Radix sets
          // data-state="open" on the trigger).
          "data-[state=open]:bg-[var(--color-hover)] data-[state=open]:text-[var(--color-fg)] data-[state=open]:ring-1 data-[state=open]:ring-inset data-[state=open]:ring-[var(--color-border)]",
          isActive
            ? "bg-[var(--color-sel)] text-[var(--color-fg)]"
            // Idle rows: a NEUTRAL dimmed foreground (fg at 85%), not
            // --color-fg-dim. fg-dim is a warm clay tone reserved for
            // genuine muted text; on a long file list it reads as
            // "brown". terax dims its file tree the same way — the
            // plain foreground knocked back, hue untouched.
            : "text-[var(--color-fg)]/85 hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
          // Search marks (see FileSearch). Strong: a tinted row with an accent
          // bar on its left edge, the matched letters in accent. Faint: a
          // lighter tint and the name at full strength, no bar. 5% was
          // measurably there and invisible on the dark themes. The active
          // file's selection wins over both.
          !isActive && hitIdx && "bg-[var(--color-accent)]/[0.16] text-[var(--color-fg)] shadow-[inset_2px_0_0_var(--color-accent)]",
          !isActive && holdsHits && "bg-[var(--color-accent)]/[0.08] text-[var(--color-fg)]",
        )}
        style={{ paddingLeft: 6 + depth * 12 }}
      >
        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[var(--color-fg-faint)]">
          {entry.is_dir ? (
            <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-150", isOpen && "rotate-90")} />
          ) : null}
        </span>
        {iconUrl ? (
          <img src={iconUrl} alt="" className="h-4 w-4 shrink-0 file-icon" />
        ) : (
          <span className="h-4 w-4 shrink-0" />
        )
      }
        <span className="truncate flex-1 min-w-0 font-medium">
          {hitIdx
            ? <Highlighted text={pinnedRoot ? rel : entry.name} matches={pinnedRoot ? hitIdx.map(i => i + rel.length - entry.name.length) : hitIdx} />
            : pinnedRoot ? rel : entry.name}
        </span>
        {projectId && (
          // Pin affordance, not a <button>: nested buttons are invalid HTML,
          // and the row's own handlers own keyboard focus anyway (the context
          // menu is the keyboard path to pinning). Every handler stops
          // propagation: onPointerDown especially, or the row's drag-to-type
          // (startPathDrag) fires before click ever does.
          //
          // PINNED entries only. The first version also drew it, faint, on
          // every folder the pointer crossed, as an invitation to pin; a pin
          // appearing on each row you hover reads as clutter, not an offer.
          // Pinning is the context menu's job; this is the indicator, and
          // the way back out.
          pins.has(rel) && <span
            role="button"
            tabIndex={-1}
            aria-label={pins.has(rel) ? t("fileTree.unpinFolder") : t("fileTree.pinFolder")}
            data-testid="pin-folder"
            data-path={rel}
            data-pinned={pins.has(rel)}
            title={pins.has(rel) ? t("fileTree.unpinFolder") : t("fileTree.pinFolder")}
            onPointerDown={e => e.stopPropagation()}
            onDoubleClick={e => e.stopPropagation()}
            onClick={e => { e.stopPropagation(); togglePin(projectId, rel); }}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-[var(--color-accent)] opacity-60 hover:bg-[var(--color-hover)] hover:opacity-100"
          >
            <Pin className="h-3 w-3" />
          </span>
        )}
      </button>
      </ContextMenuTrigger>
      <ContextMenuContent
        // Renaming from the menu mounts the inline input in the same tick the
        // menu unmounts, and Radix's close-time focus restore would then land
        // on the pre-menu element (the terminal, usually) — blurring the
        // input, whose onBlur cancels the rename outright. While the flag is
        // up, keep focus in the input instead.
        onCloseAutoFocus={(e) => { if (renamingRef.current) e.preventDefault(); }}
      >
        <CopyPathItems rel={rel} root={root} isDir={entry.is_dir} />
        {!entry.is_dir && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={runOnce}>
              <Play /> {t("fileTree.run")}
            </ContextMenuItem>
            {isSavedCmd ? (
              <ContextMenuItem onSelect={removeRun}>
                <Minus /> {t("fileTree.removeFromRun")}
              </ContextMenuItem>
            ) : (
              <ContextMenuItem onSelect={addRun}>
                <Plus /> {t("fileTree.addToRun")}
              </ContextMenuItem>
            )}
          </>
        )}
        {projectId && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => togglePin(projectId, rel)}>
              {pins.has(rel) ? <PinOff /> : <Pin />} {pins.has(rel) ? t("fileTree.unpinFolder") : t("fileTree.pinFolder")}
            </ContextMenuItem>
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => { setDraft(entry.name); setRenaming(true); }}>
          <Pencil /> {t("common:rename")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem destructive onSelect={remove}>
          <Trash2 /> {t("common:remove")}
        </ContextMenuItem>
      </ContextMenuContent>
      </ContextMenuRoot>
      )}
      {/* A pinned child is drawn at the top of the tree instead, never here too. */}
      {entry.is_dir && isOpen && kids && orderForSearch(kids.filter(c => !pins.has(`${rel}/${c.name}`)), rel, marks).map(c => (
        <TreeNode
          key={c.name} taskId={taskId} entry={c} depth={depth + 1} rel={`${rel}/${c.name}`} root={root}
          expanded={expanded} children_={children_} toggle={toggle} revealed={revealed} refetch={refetch}
          loading={loading} failed={failed} retry={retry}
          projectId={projectId} pins={pins} togglePin={togglePin} savedCmds={savedCmds} reloadCmds={reloadCmds}
        />
      ))}
      {entry.is_dir && isOpen && !kids && (
        failed.has(rel) ? (
          <DirReadFailed rel={rel} depth={depth} raw={failed.get(rel) ?? ""} retry={retry} />
        ) : (
          <div
            className="h-[22px] flex items-center text-[12px] text-[var(--color-fg-faint)] italic"
            style={{ paddingLeft: 6 + (depth + 1) * 12 + 22 }}
          >
            Loading…
          </div>
        )
      )}
    </>
  );
}

/** The row an expanded directory shows when its read failed twice: the actual
 *  error, not a generic sentence (GH #250). Split out of TreeNode so the
 *  message formatting stays out of the hot render path every row runs. */
function DirReadFailed(
  { rel, depth, raw, retry }: { rel: string; depth: number; raw: string; retry: (rel: string) => void },
) {
  const { t } = useTranslation("task");
  const { short, detail } = explainDirError(raw);
  return (
    <div
      data-testid="dir-read-failed"
      data-dir={rel}
      data-reason={short}
      onClick={() => retry(rel)}
      role="button"
      tabIndex={0}
      onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); retry(rel); } }}
      className="cursor-pointer py-[2px] pr-2 text-left text-[12px] leading-[15px] text-[var(--color-err)]"
      style={{ paddingLeft: 6 + (depth + 1) * 12 + 22 }}
      title={t("fileTree.retryTip", { detail })}
    >
      <span className="break-words">{short}.</span>{" "}
      <span className="underline">{t("common:retry")}</span>
      {detail !== short && (
        <div className="line-clamp-2 break-all text-[11px] leading-[14px] text-[var(--color-fg-faint)]">{detail}</div>
      )}
    </div>
  );
}
