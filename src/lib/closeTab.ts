// Tab-close with an unsaved-changes guard.
//
// EVERY close path — the main strip's "×", a pane pill's "×", and ⌘W in
// either pane — routes through here so a dirty editor buffer or a live agent
// session can never be discarded without the user explicitly confirming.
// termic never auto-saves, so closing a dirty `edit` tab is genuinely
// destructive.

import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { usePrefs } from "@/store/prefs";
import { i18n } from "@/lib/i18n";
import type { ScratchTab, Tab } from "@/lib/types";
import { agentDisplayName, isTerminalCli } from "@/lib/agents";
import { discardScratchPad } from "@/lib/scratchTabs";
import { isScheduled } from "@/lib/scheduledQueue";
import { kbd } from "@/lib/platform";
import { shownHide } from "@/lib/ipc";
import { formatTerminalTitle } from "@/lib/terminalTitle";
import { resolveIconId } from "@/icons/cli";

/** Scheduled queue messages (GH #300) this close would delete. They live on
 *  the tab's durable record, so a close that keeps the record (the MAIN strip
 *  tab, which stays durable when closed) loses nothing; every other agent
 *  tab close drops the record and them with it. */
function scheduledLostOnClose(tab: Tab | undefined, paneTab: boolean): number {
  if (tab?.type !== "terminal") return 0;
  if (!paneTab && tab.is_default) return 0;
  return (tab.queue ?? []).filter(isScheduled).length;
}

const scheduledPhrase = (n: number) =>
  i18n.t(n === 1 ? "backend:closeTab.scheduledPhraseOne" : "backend:closeTab.scheduledPhraseOther", { count: n });

/** The scratchpad close prompt (GH #244), resolving true when the pad's tab
 *  may close. A pad has never been written anywhere the user chose, so
 *  closing it is destructive in a way quitting is not: a relaunch restores
 *  every pad untouched, an explicit close asks. Three outcomes, so it gets its
 *  own prompt rather than a fourth overload on askConfirm.
 *
 *  Used by the single-tab path AND by the bulk paths, one prompt per pad: a
 *  pad closed inside "Close others" is exactly as unsaved as one closed by its
 *  own ×, and folding several into one confirm would mean one click deciding
 *  the fate of several notes. */
async function confirmScratchClose(taskId: string, tab: ScratchTab): Promise<boolean> {
  // Named scratchpad files from the tree (tab.path): closing a dirty buffer warns before discarding changes.
  if (tab.path) {
    if (tab.dirty) {
      const name = tab.path.split("/").pop() || tab.path;
      const ok = await useUI.getState().askConfirm({
        title: i18n.t("backend:closeTab.unsavedTitle"),
        message: i18n.t("backend:closeTab.unsavedMessage", { name, combo: kbd("⌘S") }),
        confirmLabel: i18n.t("backend:closeTab.unsavedConfirm"),
        destructive: true,
      });
      return ok === true;
    }
    return true;
  }
  // Global, Profile, and Project scratchpads without a path are persistent notes in the scope;
  // closing their tab simply closes the editor view without discarding the pad.
  if (tab.scope === "global" || tab.scope === "project" || tab.scope === "profile") return true;
  const choice = await useUI.getState().askScratchClose(tab.liveTitle || tab.title);
  if (choice === "cancel") return false;
  if (choice === "discard") {
    await discardScratchPad(taskId, tab.scratchId);
    return true;
  }
  // "Save…": the close only happens if the promote actually goes through.
  // Backing out of the picker must leave the pad AND the tab alone, not
  // silently fall through to discarding it.
  return await useUI.getState().askScratchSave(taskId, tab.id);
}

/** Shared confirm gate: resolves true when closing `tab` is safe (nothing to
 *  lose, or the user confirmed). `paneTab` tweaks the agent copy — pane tabs
 *  are never durable, so closing an agent there always forgets the session. */
/** Does the task own a main-strip tab OTHER than `tabId`? That is the whole
 *  difference between a close that puts the task to sleep (and so auto-resumes
 *  on the next wake) and one that does not. */
function otherMainTabsOpen(taskId: string, tabId: string): boolean {
  return (useApp.getState().tabs[taskId] ?? [])
    .some(t => t.id !== tabId && !(t as { paneId?: string }).paneId);
}

async function confirmTabClose(taskId: string, tab: Tab | undefined, paneTab: boolean): Promise<boolean> {
  if (tab?.type === "scratch") return confirmScratchClose(taskId, tab);
  if (tab?.type === "edit" && tab.dirty) {
    const name = tab.path.split("/").pop() || tab.path;
    // No checkbox in the request → askConfirm resolves a plain boolean; the
    // === true keeps TS happy across its overloads.
    const ok = await useUI.getState().askConfirm({
      title: i18n.t("backend:closeTab.unsavedTitle"),
      message: i18n.t("backend:closeTab.unsavedMessage", { name, combo: kbd("⌘S") }),
      confirmLabel: i18n.t("backend:closeTab.unsavedConfirm"),
      destructive: true,
    });
    return ok === true;
  }
  // Scheduled messages outrank the close-confirm opt-out: that opt-out was
  // about stopping a process the Resume list can bring back, and the Resume
  // list does not bring these back.
  const lost = scheduledLostOnClose(tab, paneTab);
  if (lost) {
    const ok = await useUI.getState().askConfirm({
      title: i18n.t("backend:closeTab.scheduledTitle"),
      message: i18n.t(lost === 1 ? "backend:closeTab.scheduledMessageOne" : "backend:closeTab.scheduledMessageOther", { phrase: scheduledPhrase(lost) }),
      confirmLabel: i18n.t("backend:closeTab.closeTabConfirm"),
      destructive: true,
    });
    return ok === true;
  }
  // Agent-tab close semantics (issue #23): the MAIN agent tab stays durable
  // — closing it just ends the process and the session auto-resumes when the
  // task wakes, so it's not destructive. A SECONDARY ("+") agent tab or
  // a split-pane agent tab is FORGOTTEN on close — X is the way to get rid
  // of it for good — so that close is destructive and the copy says so.
  // Plain shells (cli === "shell") close instantly; there's nothing to lose.
  if (tab?.type === "terminal" && tab.cli !== "shell") {
    // Custom-command and registry-terminal tabs have no agent session to
    // end or resume — the confirm is only about killing the live process.
    const termLike = isTerminalCli(tab.cli, useApp.getState().agents);
    // Process already exited (ptyId cleared on exit) → nothing to stop, and
    // terminal-like tabs have no session to lose either. Close silently
    // instead of a fake "Stops the running process" confirm.
    if (termLike && !tab.ptyId) return true;
    // Fast path: the user opted out by unticking "Show this every time" in
    // the dialog below. The "+" menu's Resume section (backed by closedTabs)
    // makes undoing a close one click away, so a blocking modal on every
    // close is no longer the only safety net. requestCloseTab toasts an
    // Undo once the close lands.
    if (!usePrefs.getState().confirmBeforeCloseAgentTab) return true;
    const label = tab.cli === "custom"
      ? (tab.title || i18n.t("backend:closeTab.thisCommand"))
      : agentDisplayName(tab.cli, useApp.getState().agents);
    const isMain = !paneTab && !!tab.is_default;
    // "The session resumes when you reopen the task" is only true when this
    // close EMPTIES the task: waking is what restores a durable tab, and a
    // task with another main tab still open never sleeps, so nothing wakes it.
    // Closing the main agent next to a shell puts it in the Resume list
    // instead (see ClosedTabEntry), and the copy has to say which.
    const sleeps = isMain && !otherMainTabsOpen(taskId, tab.id);
    // Only a PANE tab close is genuinely one-way: pane tabs are never
    // snapshotted into closedTabs (see app.ts's closeTab), so there is no
    // Resume entry to click afterwards. The main tab auto-resumes and a
    // secondary strip tab is one click away in the "+" menu, so neither
    // gets the red button or copy that implies loss (issue #102).
    const gone = !isMain && !termLike && paneTab;
    const ok = await useUI.getState().askConfirm({
      title: i18n.t("backend:closeTab.agentCloseTitle", { label }),
      message: termLike
        ? i18n.t("backend:closeTab.stopsProcess")
        : sleeps
          ? i18n.t("backend:closeTab.stopsProcessResumes")
          : gone
            ? i18n.t("backend:closeTab.endsSessionPane")
            : i18n.t("backend:closeTab.endsSessionResume"),
      confirmLabel: i18n.t("backend:closeTab.closeTabConfirm"),
      destructive: gone,
      dontAskAgain: true,
    });
    // Only persist the opt-out when the user actually confirmed the close —
    // unticking the box then backing out (Escape / Cancel / click-outside)
    // still resolves with dontAskAgain=true (ConfirmDialog reports whatever
    // the checkbox state was at dismissal), so gating on confirmed too
    // stops a cancelled close from silently disabling future confirmations.
    if (ok.confirmed && ok.dontAskAgain) usePrefs.getState().setConfirmBeforeCloseAgentTab(false);
    return ok.confirmed;
  }
  return true;
}

/** One confirm for a whole set (the context menu's "Close others" / "Close to
 *  the right"). A per-tab confirm would stack five modals on one gesture, so
 *  this dialog counts the losses and asks once. */
async function confirmBulkClose(tabs: Tab[]): Promise<boolean> {
  const agents = useApp.getState().agents;
  const dirty = tabs.filter(t => t.type === "edit" && t.dirty);
  // Same rule as confirmTabClose: an already-exited terminal-like tab has
  // neither a process to stop nor a session to lose.
  const live = tabs.filter(t =>
    t.type === "terminal" && t.cli !== "shell"
    && !(isTerminalCli(t.cli, agents) && !t.ptyId));
  // Pads are absent from this dialog on purpose: each one gets its OWN
  // three-way prompt afterwards (see closeSetWithScratchPrompts), because
  // "discard" on a pad is a per-note decision and there is no file to go back
  // to. A set of nothing BUT pads therefore skips this confirm entirely.
  // Bulk closes are main-strip or pane sets; either way the per-tab rule holds.
  const scheduled = tabs.reduce((n, t) => n + scheduledLostOnClose(t, !!(t as { paneId?: string }).paneId), 0);
  if (!dirty.length && !scheduled && (!live.length || !usePrefs.getState().confirmBeforeCloseAgentTab)) return true;
  const parts: string[] = [];
  if (dirty.length) {
    parts.push(i18n.t(dirty.length === 1 ? "backend:closeTab.bulkDirtyOne" : "backend:closeTab.bulkDirtyOther", { count: dirty.length }));
  }
  if (live.length) {
    parts.push(i18n.t(live.length === 1 ? "backend:closeTab.bulkLiveOne" : "backend:closeTab.bulkLiveOther", { count: live.length }));
  }
  if (scheduled) {
    parts.push(i18n.t("backend:closeTab.bulkScheduled", { phrase: scheduledPhrase(scheduled) }));
  }
  const ok = await useUI.getState().askConfirm({
    title: i18n.t(tabs.length === 1 ? "backend:closeTab.bulkTitleOne" : "backend:closeTab.bulkTitleOther", { count: tabs.length }),
    message: parts.join(" "),
    confirmLabel: i18n.t("backend:closeTab.closeTabsConfirm"),
    destructive: true,
  });
  return ok === true;
}

/** After a fast-path close of a PANE agent tab (confirm skipped, see above),
 *  confirm it landed. Pane tabs are never snapshotted into closedTabs (see
 *  app.ts's closeTab), so there is nothing to undo or point back to. Main
 *  strip closes get the undo toast instead (`toastUndoClose`). */
function toastClosedPaneTab(tab: Tab) {
  if (tab.type !== "terminal" || tab.cli === "shell") return;
  const label = tab.cli === "custom"
    ? (tab.title || i18n.t("backend:closeTab.thisCommand"))
    : agentDisplayName(tab.cli, useApp.getState().agents);
  useUI.getState().pushToast(i18n.t("backend:closeTab.closedToast", { label }), "info");
}

const UNDO_TTL_MS = 5000;

/** What a closed main-strip tab needs to come back where it was: the tab
 *  itself, its neighbours, and whether its task was the one on screen, all
 *  read BEFORE the close. `stayed` is true while the user has not left the
 *  empty view that closing the on-screen task left behind (`watchStay`). */
interface ClosedSnapshot { tab: Tab; prevId?: string; nextId?: string; wasActive: boolean; stayed?: boolean }

function snapshotForUndo(taskId: string, tab: Tab): ClosedSnapshot {
  const st = useApp.getState();
  const main = (st.tabs[taskId] ?? []).filter(t => !(t as { paneId?: string }).paneId);
  const i = main.findIndex(t => t.id === tab.id);
  return { tab, prevId: main[i - 1]?.id, nextId: main[i + 1]?.id, wasActive: st.activeTaskId === taskId };
}

/** Bottom-left "Closed "X". Undo" for every single main-strip close. It
 *  replaces the stack's old fast-path notices for a main-strip agent close
 *  ("Resume it from the + menu", "It resumes automatically"), so a close
 *  reports itself once, in one place. Left out:
 *  - a scratch pad: its close already asked Save / Discard, and either
 *    answer leaves no pad to put back;
 *  - the "shown" tab: its close is recorded on the Rust side (`shown_hide`)
 *    and it comes back by itself the next time an agent shows something;
 *  - a shell: the close killed its process, and with it the running job,
 *    the exported variables and the directory it was in. A fresh shell in
 *    the slot is not that shell, so an Undo would promise what it cannot
 *    give. A shell close stays silent, as it was before the undo. */
function toastUndoClose(taskId: string, snap: ClosedSnapshot) {
  const { tab } = snap;
  if (tab.type === "scratch" || tab.type === "shown") return;
  if (tab.type === "terminal" && tab.cli === "shell") return;
  // Bind THIS close's entry now (we run synchronously right after closeTab)
  // rather than "the latest entry" at click time, so a second close within
  // the toast's life cannot make this one reopen the wrong tab.
  const entryId = tab.type === "terminal"
    ? useApp.getState().closedTabs[taskId]?.find(e => e.tabId === tab.id)?.id
    : undefined;
  // What the sidebar row shows: a locked title as written, else the live
  // title with claude's brand and spinner glyphs stripped the same way.
  const label = tab.type === "terminal" && !tab.customTitle
    ? formatTerminalTitle(tab.liveTitle || tab.title || "", resolveIconId(tab.cli, useApp.getState().agents), usePrefs.getState().workingIndicator)
    : tab.title;
  const stopWatching = watchStay(snap);
  useUI.getState().pushToast(i18n.t("backend:closeTab.closedToast", { label }), "info", {
    corner: "undo",
    ttlMs: UNDO_TTL_MS,
    action: {
      label: i18n.t("backend:closeTab.undo"),
      onClick: () => { stopWatching(); undoClose(taskId, snap, entryId); },
    },
  });
}

/** Mark `snap.stayed` while the user stays on the empty view a close of the
 *  on-screen task left, and clear it for good on the first change of the
 *  active task or the view. Comparing the view at click time cannot tell
 *  that empty view from coming back to it (away to task B and back to the
 *  dashboard reads the same), so the first move is what counts. The
 *  listener drops itself on that move or on the click; one whose toast
 *  expired untouched goes at the user's next move. */
function watchStay(snap: ClosedSnapshot): () => void {
  if (!snap.wasActive) return () => {};
  snap.stayed = true;
  const stop = useApp.subscribe((s, prev) => {
    if (s.activeTaskId === prev.activeTaskId && s.view === prev.view) return;
    snap.stayed = false;
    stop();
  });
  return stop;
}

export function undoClose(taskId: string, snap: ClosedSnapshot, entryId: string | undefined) {
  const st = useApp.getState();
  const task = st.tasks.find(w => w.id === taskId);
  if (!task) return;
  const list = st.tabs[taskId] ?? [];
  // Already back (the + menu's Resume beat the toast to it): nothing to do.
  if (list.some(t => t.id === snap.tab.id)) return;
  // A close that emptied the main strip put the task to sleep. Waking it
  // restores the durable main agent, which for a closed main tab IS the undo.
  // It goes back on screen only if the user is on it, or has not moved off
  // the empty view its close left behind (`watchStay`); someone who went
  // elsewhere stays where they are and the task wakes in the background.
  if (!list.some(t => !(t as { paneId?: string }).paneId)) {
    const stillHere = st.activeTaskId === taskId || snap.stayed === true;
    if (stillHere) st.setActiveTask(taskId);
    else st.mountTasks([taskId]);
    st.ensureDefaultTab(taskId, task.cli || "claude");
  }
  const now = useApp.getState().tabs[taskId] ?? [];
  if (now.some(t => t.id === snap.tab.id)) return;
  const at = snap.nextId && now.some(t => t.id === snap.nextId)
    ? { beforeTabId: snap.nextId }
    : snap.prevId && now.some(t => t.id === snap.prevId) ? { afterTabId: snap.prevId } : {};
  const tab = snap.tab;
  if (tab.type === "terminal") {
    // Shells never get here (no toast); an agent without an entry has
    // nothing left to resume.
    if (entryId) st.resumeClosedTab(taskId, entryId, at);
    return;
  }
  // File, diff, folder and outside-file tabs reopen as they were. A dirty
  // buffer was discarded on purpose, so it comes back as the file on disk.
  st.addTab(taskId, (tab.type === "edit" ? { ...tab, dirty: false } : tab), at);
}

/** Close a main-pane tab, asking first when closing is destructive.
 *  Resolves once the tab is closed or the user backs out. */
export async function requestCloseTab(taskId: string, tabId: string) {
  const tab = useApp.getState().tabs[taskId]?.find(t => t.id === tabId);
  if (!(await confirmTabClose(taskId, tab, false))) return;
  const snap = tab && snapshotForUndo(taskId, tab);
  useApp.getState().closeTab(taskId, tabId);
  // Closed stays closed until something new is shown.
  if (tab?.type === "shown") void shownHide(taskId, true).catch(() => {});
  if (snap) toastUndoClose(taskId, snap);
}

/** Close a split-pane tab with the same confirm gate as the main path.
 *  Returns true when the tab was actually closed (so callers can chain a
 *  closePane when it was the pane's last tab), false when the user backed
 *  out. */
export async function requestClosePaneTab(taskId: string, paneId: string, tabId: string): Promise<boolean> {
  const tab = useApp.getState().tabs[taskId]?.find(t => t.id === tabId);
  if (!(await confirmTabClose(taskId, tab, true))) return false;
  const fastClose = tab?.type === "terminal" && tab.cli !== "shell" && !usePrefs.getState().confirmBeforeCloseAgentTab;
  useApp.getState().closePaneTab(taskId, paneId, tabId);
  if (fastClose && tab) toastClosedPaneTab(tab);
  return true;
}

/** Close every tab in `tabs`, prompting once per scratchpad. Non-pads close
 *  straight away (the ONE bulk confirm above already covered them); each pad
 *  asks, and a Cancel keeps THAT pad's tab while the rest of the set still
 *  closes. Cancel meaning "spare this one" rather than "abort the whole
 *  thing" is the only reading that survives the fact that the tabs before it
 *  are already gone by then. */
async function closeSetWithScratchPrompts(
  taskId: string, tabs: Tab[], close: (tab: Tab) => void,
) {
  for (const t of tabs) {
    if (t.type === "scratch") {
      // Re-read: an earlier pad's Save… promoted through a modal, and the
      // user could have acted on this tab while it was open.
      const live = (useApp.getState().tabs[taskId] ?? []).find(x => x.id === t.id);
      if (!live) continue;
      if (live.type === "scratch" && !(await confirmScratchClose(taskId, live))) continue;
    }
    close(t);
  }
}

/** Close a set of main-pane tabs behind ONE confirm. Secondary agent tabs still
 *  snapshot into `closedTabs`, so the "+" menu's Resume section can bring any of
 *  them back. */
export async function requestCloseTabs(taskId: string, tabIds: string[]) {
  const tabs = (useApp.getState().tabs[taskId] ?? []).filter(t => tabIds.includes(t.id));
  if (!tabs.length) return;
  if (!(await confirmBulkClose(tabs))) return;
  await closeSetWithScratchPrompts(taskId, tabs, t => useApp.getState().closeTab(taskId, t.id));
}

/** Close a set of split-pane tabs behind ONE confirm. The clicked tab always
 *  survives both menu actions, so the pane can never end up empty here. */
export async function requestClosePaneTabs(taskId: string, paneId: string, tabIds: string[]) {
  const tabs = (useApp.getState().tabs[taskId] ?? []).filter(t => tabIds.includes(t.id));
  if (!tabs.length) return;
  if (!(await confirmBulkClose(tabs))) return;
  await closeSetWithScratchPrompts(taskId, tabs, t => useApp.getState().closePaneTab(taskId, paneId, t.id));
}
