// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the IPC the placement and the import touch; the store's loadAll is
// stubbed below so nothing else is reached.
vi.mock("@/lib/ipc", async (orig) => ({
  ...(await orig<typeof import("@/lib/ipc")>()),
  taskReorder: vi.fn().mockResolvedValue(undefined),
  taskGroupJoin: vi.fn().mockResolvedValue(undefined),
  taskImportWorktree: vi.fn(),
  settingsLoad: vi.fn().mockResolvedValue({ agents: [] }),
}));

import { taskGroupJoin, taskImportWorktree, taskReorder } from "@/lib/ipc";
import { applyPlacement, importQuickWorktree } from "./quickTask";
import { useApp } from "@/store/app";
import type { Task, TaskGroup } from "./types";

const t = (id: string, group?: TaskGroup): Task =>
  ({ id, name: id, project_id: "p", archived: false, group }) as Task;

describe("applyPlacement", () => {
  beforeEach(() => {
    vi.mocked(taskReorder).mockClear();
    vi.mocked(taskGroupJoin).mockClear();
    useApp.setState({ tasks: [t("a"), t("g1", { id: "g1" }), t("g2", { id: "g1" })] });
  });

  it("reorders the project and joins the anchor's group", async () => {
    await applyPlacement("p", "new", { kind: "beside", anchorId: "g1", side: "below" });
    expect(taskReorder).toHaveBeenCalledWith(["a", "g1", "new", "g2"]);
    expect(taskGroupJoin).toHaveBeenCalledWith("new", "g1");
  });

  it("joins every one of several tasks, after one reorder", async () => {
    await applyPlacement("p", ["r1", "r2"], { kind: "groupTop", groupId: "g1" });
    expect(taskReorder).toHaveBeenCalledTimes(1);
    expect(taskReorder).toHaveBeenCalledWith(["a", "r1", "r2", "g1", "g2"]);
    expect(vi.mocked(taskGroupJoin).mock.calls).toEqual([["r1", "g1"], ["r2", "g1"]]);
  });

  it("does nothing without a placement, or when the anchor is gone", async () => {
    await applyPlacement("p", "new", undefined);
    await applyPlacement("p", "new", { kind: "beside", anchorId: "gone", side: "above" });
    expect(taskReorder).not.toHaveBeenCalled();
    expect(taskGroupJoin).not.toHaveBeenCalled();
  });

  it("leaves the task where it is when the reorder fails", async () => {
    vi.mocked(taskReorder).mockRejectedValueOnce(new Error("boom"));
    await expect(applyPlacement("p", "new", { kind: "groupTop", groupId: "g1" })).resolves.toBeUndefined();
    expect(taskGroupJoin).not.toHaveBeenCalled();
  });
});

describe("importQuickWorktree", () => {
  it("places the adopted task before its reload", async () => {
    const calls: string[] = [];
    vi.mocked(taskReorder).mockImplementationOnce(async () => { calls.push("reorder"); });
    vi.mocked(taskImportWorktree).mockResolvedValueOnce(t("imp"));
    useApp.setState({
      tasks: [t("a"), t("b")],
      projects: [],
      loadAll: vi.fn(async () => { calls.push("loadAll"); }),
      setActiveTask: vi.fn(),
    } as never);
    await importQuickWorktree("p", "/Users/u/wt", { kind: "beside", anchorId: "a", side: "below" });
    expect(taskReorder).toHaveBeenCalledWith(["a", "imp", "b"]);
    expect(calls).toEqual(["reorder", "loadAll"]);
  });
});
