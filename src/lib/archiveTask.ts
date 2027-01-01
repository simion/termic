// Archive-a-task flow, shared by the sidebar row menu and the unified
// bar button so the post-archive state refresh can't drift between them.
//
// Issue #24: the sidebar didn't update after archiving until an app reload.
// Cause: `task_archive` marks the task `archived` and SAVES it
// before its best-effort cleanup (git worktree remove / rmdir / branch -D /
// symlink unlink). Any of those steps failing makes the command reject —
// even though the archive itself already happened. The call sites awaited it
// inside a try/catch and let that rejection skip the `loadAll()` refetch, so
// the now-archived task lingered in the sidebar until the next reload.

import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { usePrefs } from "@/store/prefs";
import { useArchivingTasks } from "@/store/archivingTasks";
import { taskArchive, taskGitStatus } from "@/lib/ipc";
import { i18n } from "@/lib/i18n";
import { openPrArchiveWarning } from "@/store/pr";
import type { ConfirmCheckbox, ConfirmRequest } from "@/store/ui";
import type { Task } from "@/lib/types";
import { taskLabel } from "@/lib/taskLabel";

/** Archive `taskId`, then ALWAYS refresh the store — even if the IPC rejects on
 *  a best-effort cleanup error, because the task is already persisted as
 *  archived and the sidebar must reflect that immediately (issue #24). A
 *  cleanup failure is reported as a toast, never as a rejection (issue #246).
 *  The caller owns the confirm dialog and the "archiving" row state. */
export async function archiveAndRefresh(taskId: string, deleteBranch: boolean, skipScripts = false): Promise<void> {
  try {
    await (skipScripts ? taskArchive(taskId, deleteBranch, true) : taskArchive(taskId, deleteBranch));
  } catch (err) {
    // Cleanup warning (the archive flag is still persisted). Surface it for
    // debugging but don't let it strand the sidebar.
    console.error("archive cleanup reported errors:", err);
    // ...and tell the user, because nothing else will (GH #246). The archive
    // runs in the background now, so a worktree that failed to remove would
    // otherwise just vanish from the sidebar with the directory still on
    // disk and no sign anything went wrong. Read the name BEFORE loadAll
    // drops the task.
    const name = useApp.getState().tasks.find(t => t.id === taskId)?.name;
    useUI.getState().pushToast(
      name
        ? i18n.t("backend:archiveTask.cleanupFailedNamed", { name, error: String(err) })
        : i18n.t("backend:archiveTask.cleanupFailed", { error: String(err) }),
      "error",
      { ttlMs: 10000 },
    );
  }
  // The archived task's view is going away — deselect it if it was active
  // so the main pane falls back to the dashboard.
  if (useApp.getState().activeTaskId === taskId) {
    useApp.getState().setActiveTask(null);
  }
  await useApp.getState().loadAll();
}

/** The prompt copy for archiving `w`, split out so the three shapes an archive
 *  can take (main checkout, multi-repo composition, plain worktree) are
 *  readable side by side. Main-checkout entries get NO checkbox: nothing about
 *  them is a worktree branch, so there is no branch to offer deleting.
 *
 *  `deleteBranchDefault` is the Settings toggle. It seeds the checkbox rather
 *  than deciding anything: the dialog is still the answer for THIS archive, so
 *  a user who keeps branches by default can tick the box once without changing
 *  the setting, and one who deletes them by default does not have to re-tick it
 *  every time. */
function archivePrompt(w: Task, deleteBranchDefault: boolean): { message: string; confirmLabel: string; checkbox?: ConfirmCheckbox } {
  // Open-PR warning leads the copy (empty string for a task with no PR, or
  // one already merged/closed) so the user sees it before the worktree
  // removal details - archiving never touches the remote PR/MR.
  const prWarning = openPrArchiveWarning(w.id);
  if (w.is_main_checkout) {
    return {
      message: prWarning + i18n.t("backend:archiveTask.mainMessage"),
      confirmLabel: i18n.t("backend:archiveTask.mainConfirm"),
    };
  }
  if ((w.composition?.length ?? 0) > 0) {
    const members = (w.composition ?? []).filter(m => m.mode === "worktree").map(m => m.dir_name);
    return {
      message: prWarning + i18n.t("backend:archiveTask.compositionMessage", {
        members: members.join(", ") || i18n.t("backend:archiveTask.compositionNone"),
      }),
      confirmLabel: i18n.t("backend:archiveTask.compositionConfirm"),
      checkbox: { label: i18n.t("backend:archiveTask.deleteBranches"), defaultValue: deleteBranchDefault },
    };
  }
  return {
    message: prWarning + i18n.t("backend:archiveTask.worktreeMessage"),
    confirmLabel: i18n.t("backend:archiveTask.worktreeConfirm"),
    checkbox: { label: i18n.t("backend:archiveTask.deleteBranch"), branchName: w.branch || undefined, defaultValue: deleteBranchDefault },
  };
}

/** Confirm + archive a task. The ONLY archive entry point in the UI
 *  (sidebar row menu, unified bar button, command palette) so
 *  the copy, the delete-branch checkbox and the "Show this every time" opt-out
 *  can't drift between them. No-op if the user cancels. */
/** `quiet`: no "Archived" toast, for a click on a notice that already said
 *  what would happen (the merged-PR notice's Archive button). */
export async function confirmAndArchive(w: Task, opts?: { quiet?: boolean }): Promise<void> {
  const ui = useUI.getState();
  const prefs = usePrefs.getState();
  // Name the task the way the UI the user clicked from names it (GH #260).
  const label = taskLabel(w, prefs.useBranchAsTaskName);
  const { message, confirmLabel, checkbox } = archivePrompt(w, prefs.archiveDeleteBranch);

  // Fast path: confirmation is off, so the Settings toggle IS the answer -
  // never for a main checkout, which has no worktree branch and never showed
  // the checkbox.
  if (!prefs.confirmBeforeArchiveTask) {
    const done = startArchive(w.id, !w.is_main_checkout && prefs.archiveDeleteBranch);
    // No dialog was shown, so the toast is the only feedback that anything
    // happened — and the only pointer back to where the task went. Pushed
    // BEFORE awaiting: the archive can take tens of seconds (script +
    // node_modules rmdir) and the confirmation belongs to the click.
    if (!opts?.quiet) ui.pushToast(i18n.t("backend:archiveTask.archivedToast", { name: label }), "info", {
      ttlMs: 6000,
      action: { label: i18n.t("backend:archiveTask.history"), onClick: () => useApp.getState().setView("history") },
    });
    await done;
    return;
  }

  const ok = await ui.askConfirm({
    title: i18n.t("backend:archiveTask.confirmTitle", { name: label }),
    message,
    confirmLabel,
    // Not red: archiving is recoverable (History keeps the task, git keeps
    // the branch). The red button is reserved for the genuinely one-way
    // actions, e.g. History's "Empty archive" (issue #102).
    destructive: false,
    checkbox,
    dontAskAgain: true,
  });
  const res = typeof ok === "boolean" ? { confirmed: ok, checked: false, dontAskAgain: false } : ok;
  // Persist the opt-out only when the user actually went through with the
  // archive. ConfirmDialog reports the checkbox state at dismissal, so ticking
  // a box and then hitting Escape / Cancel still arrives as checked=true;
  // gating on `confirmed` stops a backed-out archive from silently disabling
  // every future confirmation (and arming a branch delete with it).
  if (res.confirmed && res.dontAskAgain) {
    prefs.setConfirmBeforeArchiveTask(false);
    // A main-checkout dialog has no checkbox, so its `checked` is a
    // meaningless false - leave the remembered branch choice alone.
    if (!w.is_main_checkout) prefs.setArchiveDeleteBranch(res.checked);
  }
  if (!res.confirmed) return;
  await startArchive(w.id, res.checked);
}

/** How many files each task's worktrees hold that git has no commit of: what
 *  an archive throws away. A main checkout stays on disk, and so do the live
 *  repos a multi-repo task links to (`repo_root`), so those have none.
 *
 *  Fills `out` as answers come (null: git could not say) and resolves once all
 *  have. A task not in it yet is still being asked about, and the dialog says
 *  so: left out, work about to be thrown away would read as safely committed. */
type Uncommitted = Map<string, number | null>;
async function uncommittedFiles(tasks: Task[], out: Uncommitted): Promise<void> {
  await Promise.all(tasks.map(async w => {
    if (w.is_main_checkout) { out.set(w.id, 0); return; }
    const st = await taskGitStatus(w.id).catch(() => null);
    out.set(w.id, st && st.repos.filter(r => r.kind !== "repo_root").reduce((sum, r) => sum + r.changed, 0));
  }));
}

const ARCHIVE_MANY_KEY = "archive-many";

/** Confirm + archive several tasks, with ONE dialog for all of them (the
 *  sidebar's multi-selection). Always asks, "confirm before archiving" off or
 *  not: that opt-out was given for one task at a time, and this removes many
 *  worktrees on one click.
 *
 *  One after the other, not at once: they are usually worktrees of one repo,
 *  and git takes a lock on it to remove each. Every row still shows
 *  "Archiving…" from the click. Resolves true once confirmed AND done. */
export async function confirmAndArchiveMany(tasks: Task[]): Promise<boolean> {
  const { ids: busy } = useArchivingTasks.getState();
  const list = tasks.filter(w => !w.archived && !busy[w.id]);
  if (list.length === 0) return false;
  if (list.length === 1) { await confirmAndArchive(list[0]); return true; }

  const prefs = usePrefs.getState();
  const mains = list.filter(w => w.is_main_checkout).length;
  const dirty: Uncommitted = new Map();
  const counted = uncommittedFiles(list, dirty);
  // Usually all in by then, and the dialog opens complete. A slow git does
  // not hold it: what is missing says so, and is filled in when it lands.
  await Promise.race([counted, new Promise(r => setTimeout(r, 1500))]);
  const dirtyNote = (w: Task) => {
    const n = dirty.get(w.id);
    if (n === undefined) return i18n.t("backend:archiveTask.manyChecking");
    if (n === null) return i18n.t("backend:archiveTask.manyUnchecked");
    return n ? i18n.t("backend:archiveTask.manyDirty", { count: n }) : "";
  };
  // The names, with what makes one worth a second look beside it.
  const preview = () => list.map(w => {
    const notes = [
      dirtyNote(w),
      openPrArchiveWarning(w.id) ? (w.pr_number ? `PR #${w.pr_number}` : "PR") : "",
    ].filter(Boolean).join(", ");
    const label = taskLabel(w, prefs.useBranchAsTaskName);
    return notes ? `${label}  (${notes})` : label;
  }).join("\n");
  // A macrotask later, as askConfirm opens it: an answer in between would
  // find no dialog to fill in.
  if (dirty.size < list.length) void counted.then(() => setTimeout(() => useUI.getState().setConfirmPreview(ARCHIVE_MANY_KEY, preview()), 0));
  const parts = [i18n.t("backend:archiveTask.manyMessage")];
  if (mains) parts.push(i18n.t("backend:archiveTask.manyMains", { count: mains }));
  const res = await useUI.getState().askConfirm({
    title: i18n.t("backend:archiveTask.manyTitle", { count: list.length }),
    message: parts.join(" "),
    key: ARCHIVE_MANY_KEY,
    preview: preview(),
    confirmLabel: i18n.t("backend:archiveTask.manyConfirm", { count: list.length }),
    destructive: false,
    // Nothing but main checkouts has no worktree branch to offer.
    checkbox: mains < list.length
      ? { label: i18n.t("backend:archiveTask.deleteBranches"), defaultValue: prefs.archiveDeleteBranch }
      : undefined,
  } as ConfirmRequest);
  const ok = typeof res === "boolean" ? { confirmed: res, checked: false } : res;
  if (!ok.confirmed) return false;

  const archiving = useArchivingTasks.getState();
  // Again: one may have gone, or started going, while the dialog stood.
  const now = useApp.getState();
  const go = list.filter(w => !archiving.ids[w.id] && now.tasks.some(t => t.id === w.id && !t.archived));
  for (const w of go) archiving.begin(w.id);
  if (go.some(w => w.id === now.activeTaskId)) now.setActiveTask(null);
  for (const w of go) {
    await archiveAndRefresh(w.id, ok.checked && !w.is_main_checkout)
      .finally(() => useArchivingTasks.getState().end(w.id));
  }
  return true;
}

/** Start the archive and get out of the way (GH #246). Shared by the two
 *  confirmAndArchive paths (so they can't diverge on the refresh) and by the
 *  CLI's archive RPC, which gets the same sidebar treatment for free.
 *
 *  This used to raise `ui.setBusy`, a `fixed inset-0` click-blocker over the
 *  whole window, and hold it until `task_archive` AND the `loadAll` refetch
 *  had returned. That is the wrong blast radius for a per-task operation, and
 *  a long one: the archive script runs, then `git worktree remove`, then
 *  `fs::remove_dir_all` over a node_modules-sized tree. Agents in the other
 *  tasks keep working the whole time and the user could not see them, switch
 *  to one, or answer a permission prompt. Same fix as GH #242 at the other
 *  end of a task's life.
 *
 *  Everything the user can see now happens synchronously with the click: the
 *  task is deselected (its pane is going away, and its worktree is being
 *  deleted underneath it) and its sidebar row flips to the inert "Archiving…"
 *  spinner state until `loadAll` drops it. The returned promise settles when
 *  the archive does — for callers that care (specs, the CLI), NOT for the UI.
 *
 *  The returned promise never rejects: `archiveAndRefresh` turns a cleanup
 *  failure into a toast. */
/** `skipScripts` is the schedule runner's alone: archiving an old scheduled
 *  run must not run the project's archive script in the live checkout. */
export function startArchive(taskId: string, deleteBranch: boolean, skipScripts = false): Promise<void> {
  const archiving = useArchivingTasks.getState();
  // Double-fire guard. Without the modal overlay, the row's menu, the unified
  // bar button and the command palette are all still reachable while the
  // first archive is in flight.
  if (archiving.ids[taskId]) return Promise.resolve();
  archiving.begin(taskId);
  // Deselect NOW rather than after the IPC returns: the task's TaskView is in
  // front of the user with a worktree that is being removed under it.
  if (useApp.getState().activeTaskId === taskId) useApp.getState().setActiveTask(null);
  return archiveAndRefresh(taskId, deleteBranch, skipScripts).finally(() => {
    useArchivingTasks.getState().end(taskId);
  });
}
