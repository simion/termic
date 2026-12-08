// Relinking a task to the worktree its agent works in (task_relink.rs is the
// Rust half). Three things start it: claude's done hook reporting a cwd in
// another worktree (it ran `EnterWorktree`), a `/resume` of a conversation
// that last worked elsewhere, and the task menu's "Link to worktree…". Every
// one of them only ASKS; the rewrite happens on the user's click.
//
// After the rewrite each agent tab of the task decides on its own whether it
// has to move. A claude that already works inside the new path keeps running,
// which is the whole point of the `EnterWorktree` case. Any other claude tab is
// restarted there with `--resume <id>`: claude finds a conversation by id from
// any directory (measured, see docs/data-model.md "Relinking a task").

import * as ipc from "@/lib/ipc";
import { pathWithin } from "@/lib/agentHooks";
import { isAgentTab } from "@/lib/footerAgents";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { i18n } from "@/lib/i18n";
import type { Tab, Task, WorktreeOffer } from "@/lib/types";

/** Fired on `window` after a relink landed. TerminalPane listens. */
export const TASK_RELINKED_EVENT = "termic-task-relinked";
export type TaskRelinkedDetail = { taskId: string; path: string; oldPath: string };

/** Where each claude tab last said it works (its done hook's `cwd`), by tab
 *  id. Module state rather than store state on purpose: it changes on every
 *  turn and nothing renders it, so a store write would re-run every task's
 *  selectors for nothing (docs/performance.md bear trap 8). */
const agentCwd = new Map<string, string>();
export const setAgentCwd = (tabId: string, cwd: string) => { agentCwd.set(tabId, cwd); };
export const getAgentCwd = (tabId: string) => agentCwd.get(tabId);
export const forgetAgentCwd = (tabId: string) => { agentCwd.delete(tabId); };

/** May this tab's cwd report put the relink question to the user? Only the
 *  task's default tab speaks for the task, or the one agent tab of a task
 *  that has no other. A task can run several agents on purpose, each in a
 *  worktree of its own; a second tab moving into one is not the task moving,
 *  and asking every time would teach the user to click the strip away. The
 *  report still counts for the restart decision after a relink (setAgentCwd),
 *  it just never asks. */
export function tabMayOfferRelink(tabId: string, tabs: readonly Tab[]): boolean {
  const agents = tabs.filter(isAgentTab);
  const me = agents.find(t => t.id === tabId);
  if (!me) return false;
  return !!me.is_default || agents.length === 1;
}

/** Does a tab whose agent works in `cwd` have to restart after its task moved
 *  from `oldPath` to `path`? Only when it is not already there. Being below
 *  `path` is not enough when the OLD worktree is itself below it: claude's
 *  worktrees live inside the main checkout, so an agent still in one of them
 *  is not in the main checkout the task moved back to. */
export function mustMoveAfterRelink(cwd: string, path: string, oldPath: string): boolean {
  if (!pathWithin(cwd, path)) return true;
  return oldPath !== path && pathWithin(oldPath, path) && pathWithin(cwd, oldPath);
}

/** What the banner over an agent tab offers. `resume` marks an offer that came
 *  from a `/resume`: the process is still in the old directory, so saying yes
 *  also restarts the agent. */
export type LinkOffer =
  | { kind: "free"; path: string; branch: string; mainCheckout: boolean; resume: boolean }
  | { kind: "held-path"; path: string; taskId: string; taskName: string }
  | { kind: "held-session"; taskId: string; taskName: string; tabId: string };

/** Turn Rust's classification into a banner, or null when there is nothing to
 *  ask: same place, a directory outside the repo, or a worktree the user
 *  already said "Not now" to for this task. */
export function offerToBanner(offer: WorktreeOffer, task: Pick<Task, "dismissed_worktree_offers">, resume: boolean): LinkOffer | null {
  if (offer.kind === "free") {
    if (task.dismissed_worktree_offers?.includes(offer.path)) return null;
    return { kind: "free", path: offer.path, branch: offer.branch, mainCheckout: offer.main_checkout, resume };
  }
  if (offer.kind === "held") {
    if (task.dismissed_worktree_offers?.includes(offer.path)) return null;
    return { kind: "held-path", path: offer.path, taskId: offer.task_id, taskName: offer.task_name };
  }
  return null;
}

/** The last path segment, which is what a banner can fit. */
export const shortDir = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

/** Is `task` on a worktree Termic cut for it? Relinking away leaves that
 *  worktree on disk with no task (nothing deletes it unasked), so the user is
 *  told where it is. claude's own worktrees (`checkout_existing`, the task
 *  was linked into them) and the main checkout are not Termic's to mention. */
export const leavesWorktreeBehind = (task: Pick<Task, "is_main_checkout" | "checkout_existing">) =>
  !task.is_main_checkout && !task.checkout_existing;

/** Rewrite the task, mirror it into the store, and tell its tabs. Errors are
 *  shown as a toast and returned as false; nothing is half-applied, because
 *  Rust writes the record in one save. */
export async function relinkTask(taskId: string, path: string): Promise<boolean> {
  const before = useApp.getState().tasks.find(t => t.id === taskId);
  try {
    await relinkTaskOrThrow(taskId, path);
    if (before && leavesWorktreeBehind(before)) {
      useUI.getState().pushToast(
        i18n.t("task:worktreeLink.leftBehind", { dir: shortDir(before.path) }),
        "info",
      );
    }
    return true;
  } catch (e) {
    useUI.getState().pushToast(String(e), "error");
    return false;
  }
}

/** The relink itself, for callers that report the error themselves (the
 *  `termic link` verb answers its caller instead of toasting). */
export async function relinkTaskOrThrow(taskId: string, path: string): Promise<Task> {
  const oldPath = useApp.getState().tasks.find(t => t.id === taskId)?.path ?? "";
  const task = await ipc.taskRelinkWorktree(taskId, path);
  const app = useApp.getState();
  app.applyTaskRecord(task);
  // The file tree and open editors were showing the old checkout.
  app.bumpFsRevision(taskId);
  useUI.getState().reloadFileTree();
  window.dispatchEvent(new CustomEvent<TaskRelinkedDetail>(TASK_RELINKED_EVENT, {
    detail: { taskId, path: task.path, oldPath },
  }));
  return task;
}

/** "Not now": remembered per task and worktree, across restarts. */
export async function dismissOffer(taskId: string, path: string): Promise<void> {
  try {
    useApp.getState().applyTaskRecord(await ipc.taskDismissWorktreeOffer(taskId, path));
  } catch (e) {
    useUI.getState().pushToast(String(e), "error");
  }
}
