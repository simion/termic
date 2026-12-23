// Start a PR review from the GUI (the Review a PR dialog). The CLI and MCP
// reach the same result through `new_task` with a `pr` (lib/cliRpc.ts),
// which shares every step below except the existing-task shortcut and the
// untracked prompt seed.

import { listen } from "@tauri-apps/api/event";
import type { TaskPlacement } from "@/lib/taskPlacement";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { usePendingTasks } from "@/store/pendingTasks";
import { i18n } from "@/lib/i18n";
import { createQuickTask } from "@/lib/quickTask";
import { seedPromptWhenReady, SETUP_SPAWN_DEADLINE_MS } from "@/lib/seedPrompt";
import { agentDisplayName } from "@/lib/agents";
import { fetchPrForReview, checkoutPrInMain, prReviewPrompt, reviewTaskName } from "@/lib/prReview";
import { taskGroupJoin, taskGroupNew, taskGroupUpdate } from "@/lib/ipc";
import type { Prompt } from "@/store/prompts";
import type { ForgePr, Task } from "@/lib/types";

export type ReviewWhere = "worktree" | "main";

/** The sidebar group review tasks go into unless the user names another
 *  (or none) in the dialog. */
export const DEFAULT_REVIEW_GROUP = "Review";

/** The task already open for this PR, if any. Not by name alone, since the
 *  user names review tasks now: the PR's branch (one branch, one checkout,
 *  which git enforces anyway), the PR a task's poll resolved, or the
 *  `review-pr-<n>` name the CLI and older reviews use. */
export function existingReviewTask(projectId: string, n: number, branch?: string | null): Task | undefined {
  const legacy = reviewTaskName(n).toLowerCase();
  return useApp.getState().tasks.find(
    t => !t.archived && t.project_id === projectId
      && (t.name.toLowerCase() === legacy || t.pr_number === n || (!!branch && t.branch === branch)),
  );
}

/** Put `task` in the project's group called `label`: join it if a task
 *  already carries one by that name, else found it with `task` as the lead.
 *  A grouping failure leaves an ungrouped review, never a failed one. */
async function groupReview(task: Task, label: string) {
  const name = label.trim();
  if (!name) return;
  try {
    const peer = useApp.getState().tasks.find(
      t => !t.archived && t.id !== task.id && t.project_id === task.project_id
        && t.group?.name?.toLowerCase() === name.toLowerCase(),
    );
    if (peer) await taskGroupJoin(task.id, peer.id);
    else {
      await taskGroupNew(task.id);
      // A new group's id is its lead's: this task.
      await taskGroupUpdate(task.id, name, null);
    }
    await useApp.getState().loadAll();
  } catch (e) {
    console.warn("[review] could not group the review task", e);
  }
}

interface ReviewOpts {
  projectId: string;
  number: number;
  where: ReviewWhere;
  /** Who reviews, at least one. Each works alone: its own tab of the one
   *  task (git checks a branch out once), its own copy of the prompt, and
   *  nothing said about the others. The first is the task's agent. */
  clis: string[];
  prompt: Prompt;
  /** The task's name; empty or absent = the PR's branch. */
  name?: string;
  /** The PR's branch, when the dialog already knows it. */
  branch?: string | null;
  /** The sidebar group to put it in; empty or absent = none. */
  group?: string;
  /** Where the task lands (beside a row, the top of a group). A review
   *  group named above still wins over the slot's group: it is the
   *  dialog's explicit choice. */
  place?: TaskPlacement;
}

const says = (e: unknown) => String(e).replace(/^Error:\s*/, "");

/** Start a review and return at once: the dialog closes, and the task opens
 *  on the screen a New Task has while it is created (CreatingTaskPane), which
 *  says what is happening, or what failed with a way to try again. Fetching
 *  a PR takes seconds, and used to hold the whole window behind the dialog. */
export function startPrReview(opts: ReviewOpts): void {
  const open = existingReviewTask(opts.projectId, opts.number, opts.branch);
  if (open) {
    // Nothing to create: straight to the task, where the review's tab opens
    // once the PR's text is here.
    useApp.getState().setActiveTask(open.id);
    useUI.getState().pushToast(i18n.t("dialogs:reviewPr.starting"), "info");
    fetchPrForReview(opts.projectId, opts.number)
      .then(({ pr }) => reviewIn(open, opts.clis, opts, pr, true))
      .catch(e => useUI.getState().pushToast(says(e), "error"));
    return;
  }
  const id = crypto.randomUUID();
  const run = () => {
    usePendingTasks.getState().add({
      id, projectId: opts.projectId, cli: opts.clis[0], retry: run,
      name: opts.name?.trim() || opts.branch || `PR #${opts.number}`,
    });
    void createReview(id, opts).catch(e => usePendingTasks.getState().fail(id, says(e)));
  };
  run();
  useApp.getState().setActiveTask(id);
}

/** A tab for each of `clis` in `task`, each holding the review prompt.
 *  `focus`: bring the first one up. Seeded, not typed after a delay: a new
 *  worktree is a folder an agent may ask about first, and typing into that
 *  question answers it. */
function reviewIn(task: Task, clis: string[], { prompt }: ReviewOpts, pr: ForgePr, focus: boolean) {
  const s = useApp.getState();
  // The task's own tabs first: one added to a task with none would stand in
  // for its agent, which would then never be opened.
  s.mountTasks([task.id]);
  s.ensureDefaultTab(task.id, task.cli);
  clis.forEach((cli, i) => {
    const id = crypto.randomUUID();
    s.addTab(
      task.id,
      { id, type: "terminal", title: `${agentDisplayName(cli)} · ${prompt.title}`, cli, unattended: true },
      { focus: focus && i === 0 },
    );
    seedPromptWhenReady(task.id, prReviewPrompt(pr, prompt.body), SETUP_SPAWN_DEADLINE_MS, id);
  });
}

/** Fetch the PR, put its branch where the user asked, and seed the review
 *  prompt. A PR that turns out to have a review task gets a fresh agent tab
 *  in it instead of a second checkout of the same branch (git refuses that
 *  anyway). `id`: the pending task's, which a worktree task keeps. */
export async function createReview(id: string, opts: ReviewOpts): Promise<{ task: Task; reused: boolean }> {
  const { projectId, number, where, clis: [cli, ...others], prompt } = opts;
  const pending = usePendingTasks.getState();
  const say = (line: string) => pending.appendLine(id, line);
  /** The pending screen gives way to `task`, brought to the front only if
   *  the user stayed on it. */
  const become = (task: Task) => {
    if (useApp.getState().activeTaskId === id) useApp.getState().setActiveTask(task.id);
    pending.remove(id);
  };

  say(i18n.t("dialogs:reviewPr.starting"));
  const { pr, branch } = await fetchPrForReview(projectId, number);

  const open = existingReviewTask(projectId, number, branch);
  if (open) {
    become(open);
    reviewIn(open, opts.clis, opts, pr, true);
    return { task: open, reused: true };
  }

  say(i18n.t("dialogs:reviewPr.checkingOut", { branch }));
  if (where === "main") {
    // The live checkout itself moves, which every main-checkout task, the
    // editor and any dev server share: said out loud, like the New Task
    // dialog's PR pick.
    const res = await checkoutPrInMain(projectId, branch);
    if (res.conflicted) throw new Error(i18n.t("dialogs:newTask.prCheckedOutConflict", { branch }));
    useUI.getState().pushToast(
      i18n.t(res.stashed ? "dialogs:newTask.prCheckedOutStashed" : "dialogs:newTask.prCheckedOut", { branch }), "info",
    );
  }

  // The worktree's own progress, as New Task shows it. Before the create:
  // its first lines would be missed otherwise.
  const unlisten = await listen<{ line: string }>(`setup-output://${id}`, ev => say(ev.payload.line));
  let task: Task;
  try {
    task = await createQuickTask({
      id,
      projectId,
      mode: where === "main" ? "repo_root" : "worktree",
      cli,
      name: opts.name?.trim() || branch,
      ...(where === "worktree" ? { branch, checkoutExisting: true } : {}),
      place: opts.place,
      focus: false,
    });
  } finally {
    unlisten();
  }
  become(task);
  // A worktree runs its setup script first, so the agent may not spawn for
  // a while: the long deadline, as the issue path uses.
  seedPromptWhenReady(task.id, prReviewPrompt(pr, prompt.body), SETUP_SPAWN_DEADLINE_MS);
  // Also when the user has moved on to another task: this mounts it.
  reviewIn(task, others, opts, pr, false);
  await groupReview(task, opts.group ?? "");
  return { task, reused: false };
}
