// Landing on ONE tab of a task from outside the window (GH #518):
// `termic open --tab` and `termic://open?tab=`.
//
// Resolved here rather than by the CLI server's resolver, for two reasons: a
// link never passes through that server, and a task nobody has opened this
// session has no reported strip to resolve against, which is the usual case
// for a dashboard's link. The rules are the server's (`resolve_tab_selector`):
// an exact id, then a 1-based strip index, then a title or agent name.

import { useApp } from "@/store/app";
import { tabLabel } from "@/lib/agents";
import { getAllLeaves } from "@/lib/splitTree";
import type { Task, TerminalTab } from "@/lib/types";

interface Candidate { id: string; cli: string; title: string; pane: boolean }

export type TabPick =
  | { ok: true; id: string }
  | { ok: false; code: "unknown_tab" | "ambiguous_tab"; error: string };

/** The task's terminal tabs: as loaded, else as they will be restored. */
function candidates(task: Task): Candidate[] {
  const live = (useApp.getState().tabs[task.id] ?? []).filter((t): t is TerminalTab => t.type === "terminal");
  if (live.length) return live.map(t => ({ id: t.id, cli: t.cli, title: tabLabel(t), pane: !!t.paneId }));
  return (task.persisted_tabs ?? []).map(p => ({ id: p.id, cli: p.cli, title: p.title || p.cli, pane: !!p.pane_leaf_id }));
}

export function pickTab(task: Task, selector: string): TabPick {
  const all = candidates(task);
  const strip = all.filter(t => !t.pane);
  const want = selector.trim();
  const list = (ts: Candidate[]) => ts.map(t => `[${strip.indexOf(t) + 1}] ${t.title}`).join(", ");
  const unknown = (): TabPick => ({
    ok: false, code: "unknown_tab",
    error: `No tab "${want}" in ${task.name}. ${strip.length ? `Its tabs: ${list(strip)}` : "It has no tabs yet"}.`,
  });

  const byId = all.find(t => t.id === want);
  if (byId) return { ok: true, id: byId.id };
  if (/^\d+$/.test(want)) {
    const t = strip[Number(want) - 1];
    return t ? { ok: true, id: t.id } : unknown();
  }
  const low = want.toLowerCase();
  const named = strip.filter(t => t.title.toLowerCase() === low || t.cli.toLowerCase() === low);
  if (named.length > 1) {
    return { ok: false, code: "ambiguous_tab", error: `"${want}" matches more than one tab in ${task.name}: ${list(named)}. Use the number or the tab id.` };
  }
  return named.length ? { ok: true, id: named[0].id } : unknown();
}

/** Select the task with `selector`'s tab in front. On a failed pick nothing
 *  moves: the user stays where they were. */
export function openTaskTab(taskId: string, selector: string): TabPick {
  const task = useApp.getState().tasks.find(t => t.id === taskId);
  if (!task) return { ok: false, code: "unknown_tab", error: "No such task." };
  const pick = pickTab(task, selector);
  if (!pick.ok) return pick;
  // Restores the strip of a task not opened yet; a no-op on any other.
  useApp.getState().ensureDefaultTab(taskId, task.cli || "claude");
  const s = useApp.getState();
  const tab = (s.tabs[taskId] ?? []).find(t => t.id === pick.id);
  const pane = tab?.type === "terminal" ? tab.paneId : undefined;
  if (tab && pane) {
    s.setPaneActiveTab(taskId, pane, tab.id);
    s.setActivePaneId(taskId, pane);
  } else if (tab) {
    // Tab first, as the sidebar's row does: activating the task marks its
    // CURRENT active tab as seen, which must be this one.
    s.setActiveTabId(taskId, tab.id);
    const tree = s.splitTree[taskId];
    const main = tree && getAllLeaves(tree).find(l => l.isMain);
    if (main) s.setActivePaneId(taskId, main.id);
  }
  s.setActiveTask(taskId);
  return pick;
}
