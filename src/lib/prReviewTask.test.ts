import { describe, it, expect, vi, beforeEach } from "vitest";

// Mocks must be declared before the module under test is imported.
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/ipc", () => ({
  taskGroupJoin: vi.fn().mockResolvedValue(undefined),
  taskGroupNew: vi.fn().mockResolvedValue(undefined),
  taskGroupUpdate: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/quickTask", () => ({ createQuickTask: vi.fn() }));
vi.mock("@/lib/seedPrompt", () => ({ seedPromptWhenReady: vi.fn(), SETUP_SPAWN_DEADLINE_MS: 1 }));
vi.mock("@/lib/prReview", () => ({
  fetchPrForReview: vi.fn(),
  checkoutPrInMain: vi.fn(),
  prReviewPrompt: (_pr: unknown, body: string) => body,
  reviewTaskName: (n: number) => `review-pr-${n}`,
}));

import { createReview, startPrReview, existingReviewTask, DEFAULT_REVIEW_GROUP } from "@/lib/prReviewTask";
import { taskGroupJoin, taskGroupNew, taskGroupUpdate } from "@/lib/ipc";
import { createQuickTask } from "@/lib/quickTask";
import { seedPromptWhenReady } from "@/lib/seedPrompt";
import { usePendingTasks } from "@/store/pendingTasks";
import { fetchPrForReview } from "@/lib/prReview";
import { useApp } from "@/store/app";
import type { Task, TerminalTab } from "@/lib/types";
import type { Prompt } from "@/store/prompts";
import type { TaskPlacement } from "@/lib/taskPlacement";

const PROMPT = { id: "builtin:review", title: "Review", body: "review it", builtin: true, enabled: true, modified: false } as Prompt;

function task(over: Partial<Task>): Task {
  return { id: "t", project_id: "p", name: "x", branch: "x", base_branch: "main", path: "/x", cli: "claude", port: 0, created: "", archived: false, ...over } as Task;
}

const OPTS = { projectId: "p", number: 7, where: "worktree" as const, clis: ["claude"], prompt: PROMPT };
function review(over: { name?: string; group?: string; place?: TaskPlacement; clis?: string[] } = {}) {
  return createReview("pend", { ...OPTS, ...over });
}
const added = () => vi.mocked(useApp.getState().addTab).mock.calls.map(([task, tab, o]) => [task, (tab as TerminalTab).cli, o?.focus]);
const pending = () => usePendingTasks.getState().pending;

beforeEach(() => {
  vi.clearAllMocks();
  usePendingTasks.setState({ pending: {} });
  useApp.setState({
    tasks: [], activeTaskId: null, loadAll: vi.fn().mockResolvedValue(undefined),
    setActiveTask: vi.fn((id: string | null) => useApp.setState({ activeTaskId: id } as never)),
    addTab: vi.fn(), ensureDefaultTab: vi.fn(), mountTasks: vi.fn(),
  } as never);
  vi.mocked(fetchPrForReview).mockResolvedValue({ pr: { number: 7 } as never, branch: "alice/fix-login" });
  vi.mocked(createQuickTask).mockImplementation(async o => task({ id: "new", name: o.name, branch: o.branch ?? "" }));
});

describe("naming a review task", () => {
  it("is named after the PR's branch, as is", async () => {
    await review();
    expect(vi.mocked(createQuickTask).mock.calls[0][0].name).toBe("alice/fix-login");
  });

  it("takes the name typed in the dialog instead", async () => {
    await review({ name: "  login review  " });
    expect(vi.mocked(createQuickTask).mock.calls[0][0].name).toBe("login review");
  });
});

describe("grouping a review task", () => {
  it("founds the group, named, when no task carries it yet", async () => {
    await review({ group: DEFAULT_REVIEW_GROUP });
    expect(taskGroupNew).toHaveBeenCalledWith("new");
    expect(taskGroupUpdate).toHaveBeenCalledWith("new", "Review", null);
    expect(taskGroupJoin).not.toHaveBeenCalled();
  });

  it("joins the one an earlier review founded, whatever its case", async () => {
    useApp.setState({ tasks: [task({ id: "old", name: "earlier", branch: "b", group: { id: "old", name: "review" } })] } as never);
    await review({ group: "Review" });
    expect(taskGroupJoin).toHaveBeenCalledWith("new", "old");
    expect(taskGroupNew).not.toHaveBeenCalled();
  });

  it("does not join a group of that name in another project", async () => {
    useApp.setState({ tasks: [task({ id: "old", project_id: "other", group: { id: "old", name: "Review" } })] } as never);
    await review({ group: "Review" });
    expect(taskGroupJoin).not.toHaveBeenCalled();
    expect(taskGroupNew).toHaveBeenCalledWith("new");
  });

  it("puts it in no group when the group is left empty", async () => {
    await review({ group: "  " });
    expect(taskGroupNew).not.toHaveBeenCalled();
    expect(taskGroupJoin).not.toHaveBeenCalled();
  });

  it("still starts the review when grouping fails", async () => {
    vi.mocked(taskGroupNew).mockRejectedValueOnce(new Error("disk full"));
    const r = await review({ group: "Review" });
    expect(r.reused).toBe(false);
    expect(r.task.id).toBe("new");
  });
});

describe("a PR that already has a task", () => {
  it("reviews in the task on the PR's branch rather than checking it out twice", async () => {
    useApp.setState({ tasks: [task({ id: "mine", name: "my work", branch: "alice/fix-login" })] } as never);
    const r = await review({ name: "ignored", group: "Review" });
    expect(r).toMatchObject({ reused: true, task: { id: "mine" } });
    expect(createQuickTask).not.toHaveBeenCalled();
    expect(added()).toEqual([["mine", "claude", true]]);
    expect(taskGroupNew).not.toHaveBeenCalled();
  });

  it("finds it by branch, by the PR its poll resolved, or by the old review-pr name", () => {
    useApp.setState({ tasks: [
      task({ id: "a", branch: "alice/fix-login" }),
      task({ id: "b", branch: "z", pr_number: 9 }),
      task({ id: "c", branch: "y", name: "Review-PR-11" }),
      task({ id: "d", branch: "alice/fix-login", archived: true }),
    ] } as never);
    expect(existingReviewTask("p", 7, "alice/fix-login")?.id).toBe("a");
    expect(existingReviewTask("p", 9)?.id).toBe("b");
    expect(existingReviewTask("p", 11)?.id).toBe("c");
    expect(existingReviewTask("p", 12, "nobody")).toBeUndefined();
  });
});

describe("placing a review task", () => {
  it("hands the launcher's slot to the create, so it lands beside the row", async () => {
    const place: TaskPlacement = { kind: "beside", anchorId: "a", side: "below" };
    await review({ place });
    expect(vi.mocked(createQuickTask).mock.calls[0][0].place).toEqual(place);
  });

  it("creates at the bottom when no slot was asked for", async () => {
    await review();
    expect(vi.mocked(createQuickTask).mock.calls[0][0].place).toBeUndefined();
  });
});

describe("several agents on one PR", () => {
  it("is one task, a tab each, every one with the same prompt and none in front", async () => {
    await review({ clis: ["claude", "codex", "agy"] });
    expect(createQuickTask).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createQuickTask).mock.calls[0][0].cli).toBe("claude");
    // The task's own agent opens by itself; the tabs are the others.
    expect(useApp.getState().ensureDefaultTab).toHaveBeenCalledWith("new", "claude");
    expect(added()).toEqual([["new", "codex", false], ["new", "agy", false]]);
    const seeds = vi.mocked(seedPromptWhenReady).mock.calls;
    expect(seeds.map(c => c[1])).toEqual(["review it", "review it", "review it"]);
    // The first goes to the default tab, the rest to a tab of their own.
    expect(seeds[0][3]).toBeUndefined();
    expect(new Set(seeds.slice(1).map(c => c[3])).size).toBe(2);
  });

  it("opens a tab for every one of them in a task the PR already has", async () => {
    useApp.setState({ tasks: [task({ id: "mine", branch: "alice/fix-login" })] } as never);
    await review({ clis: ["codex", "claude"] });
    expect(added()).toEqual([["mine", "codex", true], ["mine", "claude", false]]);
  });
});

describe("while the PR is fetched", () => {
  it("returns at once, with the task on the creating screen", () => {
    vi.mocked(fetchPrForReview).mockReturnValue(new Promise(() => {}));
    startPrReview(OPTS);
    const [p] = Object.values(pending());
    expect(p).toMatchObject({ projectId: "p", name: "PR #7", cli: "claude", phase: "creating" });
    expect(p.log.length).toBe(1);
    expect(useApp.getState().activeTaskId).toBe(p.id);
  });

  it("gives way to the task, in front only if the user stayed", async () => {
    startPrReview(OPTS);
    await vi.waitFor(() => expect(pending()).toEqual({}));
    expect(useApp.getState().activeTaskId).toBe("new");

    startPrReview(OPTS);
    useApp.getState().setActiveTask("elsewhere");
    await vi.waitFor(() => expect(pending()).toEqual({}));
    expect(useApp.getState().activeTaskId).toBe("elsewhere");
    // Not opened, but running: its agent starts without being looked at.
    expect(useApp.getState().mountTasks).toHaveBeenCalledWith(["new"]);
  });

  it("keeps a failure on that screen, and tries again with the same choices", async () => {
    vi.mocked(fetchPrForReview).mockRejectedValueOnce(new Error("no pull request 7"));
    startPrReview({ ...OPTS, name: "login" });
    await vi.waitFor(() => expect(Object.values(pending())[0]?.phase).toBe("error"));
    const [p] = Object.values(pending());
    expect(p.err).toBe("no pull request 7");
    expect(createQuickTask).not.toHaveBeenCalled();
    p.retry!();
    await vi.waitFor(() => expect(createQuickTask).toHaveBeenCalled());
    expect(vi.mocked(createQuickTask).mock.calls[0][0]).toMatchObject({ id: p.id, name: "login" });
  });
});
