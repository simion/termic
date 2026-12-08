import { describe, expect, it } from "vitest";
import { placementGroupId, placementPlan } from "./taskPlacement";
import type { Task, TaskGroup } from "./types";

const t = (id: string, group?: TaskGroup, extra: Partial<Task> = {}): Task =>
  ({ id, name: id, project_id: "p", archived: false, group, ...extra }) as Task;
const G = (id: string): TaskGroup => ({ id });

describe("placementPlan", () => {
  // Store order: a, g1, b, g2, new. The group is drawn as one block at g1.
  const tasks = [t("a"), t("g1", G("g1")), t("b"), t("g2", G("g1")), t("new")];

  it("puts the task above or below an ungrouped anchor, without a group", () => {
    expect(placementPlan(tasks, "p", "new", { kind: "beside", anchorId: "a", side: "above" }))
      .toEqual({ ids: ["new", "a", "g1", "g2", "b"], joinVia: null });
    expect(placementPlan(tasks, "p", "new", { kind: "beside", anchorId: "b", side: "below" }))
      .toEqual({ ids: ["a", "g1", "g2", "b", "new"], joinVia: null });
  });

  it("puts it in the anchor's group, in DISPLAY order rather than store order", () => {
    // g2 sits after b in the store but is drawn right under g1.
    expect(placementPlan(tasks, "p", "new", { kind: "beside", anchorId: "g2", side: "below" }))
      .toEqual({ ids: ["a", "g1", "g2", "new", "b"], joinVia: "g2" });
    expect(placementPlan(tasks, "p", "new", { kind: "beside", anchorId: "g1", side: "above" }))
      .toEqual({ ids: ["a", "new", "g1", "g2", "b"], joinVia: "g1" });
  });

  it("puts it at the top of a group, joining through its first drawn member", () => {
    expect(placementPlan(tasks, "p", "new", { kind: "groupTop", groupId: "g1" }))
      .toEqual({ ids: ["a", "new", "g1", "g2", "b"], joinVia: "g1" });
  });

  it("ignores other projects and archived rows", () => {
    const mixed = [t("x", undefined, { project_id: "q" }), t("old", undefined, { archived: true }), ...tasks];
    expect(placementPlan(mixed, "p", "new", { kind: "beside", anchorId: "a", side: "below" })?.ids)
      .toEqual(["a", "new", "g1", "g2", "b"]);
  });

  it("treats a cross-project stray as the plain row the sidebar draws", () => {
    // Pre-link data: s is the only member of group "x" in project p, the
    // rest of the group lives in project q, so the sidebar draws s loose.
    const withStray = [...tasks, t("s", G("x")), t("x1", G("x"), { project_id: "q" }), t("x2", G("x"), { project_id: "q" })];
    expect(placementPlan(withStray, "p", "new", { kind: "beside", anchorId: "s", side: "below" }))
      .toEqual({ ids: ["a", "g1", "g2", "b", "s", "new"], joinVia: null });
    expect(placementPlan(withStray, "p", "new", { kind: "beside", anchorId: "s", side: "above" }))
      .toEqual({ ids: ["a", "g1", "g2", "b", "new", "s"], joinVia: null });
    expect(placementPlan(withStray, "p", "new", { kind: "groupTop", groupId: "x" })).toBeNull();
  });

  it("puts several new tasks into the slot together, in their order", () => {
    expect(placementPlan(tasks, "p", ["r1", "r2"], { kind: "beside", anchorId: "g1", side: "below" }))
      .toEqual({ ids: ["a", "g1", "r1", "r2", "g2", "b", "new"], joinVia: "g1" });
  });

  it("gives up when the anchor or the group is gone", () => {
    expect(placementPlan(tasks, "p", "new", { kind: "beside", anchorId: "gone", side: "above" })).toBeNull();
    expect(placementPlan(tasks, "p", "new", { kind: "groupTop", groupId: "gone" })).toBeNull();
  });
});

describe("placementGroupId", () => {
  const tasks = [t("a"), t("g1", G("g1")), t("g2", G("g1")),
    t("s", G("x")), t("x1", G("x"), { project_id: "q" }), t("x2", G("x"), { project_id: "q" })];

  it("is the group a prompt draws inside", () => {
    expect(placementGroupId(tasks, { kind: "groupTop", groupId: "g1" })).toBe("g1");
    expect(placementGroupId(tasks, { kind: "beside", anchorId: "g2", side: "below" })).toBe("g1");
    expect(placementGroupId(tasks, { kind: "beside", anchorId: "a", side: "above" })).toBeUndefined();
  });

  it("is none for a cross-project stray, whose group is a caption in another project", () => {
    expect(placementGroupId(tasks, { kind: "beside", anchorId: "s", side: "below" })).toBeUndefined();
  });
});
