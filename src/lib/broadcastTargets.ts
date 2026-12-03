// Who a multi-task broadcast reaches: the MAIN agent of each task, i.e. its
// default, main-pane (non-split) terminal tab with a live PTY. Never a Run or
// Setup tab: text typed into a dev server's stdin is never what a broadcast
// means. One rule for the project, task-group and multi-selection broadcasts,
// and for the sidebar fact that counts them, so the count in a menu and the
// list in the dialog cannot disagree.

import type { Tab, TerminalTab } from "@/lib/types";

export function isLiveMainAgent(t: Tab): t is TerminalTab {
  return t.type === "terminal"
    && !!(t as TerminalTab).is_default
    && !(t as TerminalTab).paneId
    && !(t as TerminalTab).runTab
    && !!(t as TerminalTab).ptyId;
}

export function liveMainAgent(tabs: readonly Tab[] | undefined): TerminalTab | undefined {
  return tabs?.find(isLiveMainAgent);
}

/** What a SINGLE task's broadcast reaches: every live terminal tab of it,
 *  agents and shells, split panes included, never Run/Setup. The dialog
 *  pre-ticks the agents; the task row's menu counts all of them. */
export function taskBroadcastTabs(tabs: readonly Tab[] | undefined): TerminalTab[] {
  return (tabs ?? []).filter((t): t is TerminalTab =>
    t.type === "terminal" && !!(t as TerminalTab).ptyId && !(t as TerminalTab).runTab);
}

/** The subset of `ids` whose task has a live main agent, in `ids`' order. */
export function liveMainAgentTaskIds(
  ids: readonly string[],
  tabs: Readonly<Record<string, readonly Tab[] | undefined>>,
): string[] {
  return ids.filter(id => !!liveMainAgent(tabs[id]));
}
