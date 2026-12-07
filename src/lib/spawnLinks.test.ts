import { describe, expect, it } from "vitest";
import { cagedDepth, readSpawnMark, spawnLinkPairs, spawnMarkKey, spawnMarkParent } from "./spawnLinks";
import type { Project, Task, TaskGroup } from "./types";

const t = (id: string, extra: Partial<Task> = {}): Task =>
  ({ id, name: id, project_id: "p", archived: false, ...extra }) as Task;
const G = (id: string): TaskGroup => ({ id });

describe("spawnMarkParent", () => {
  it("marks a child in another project, not one inside its parent's group", () => {
    const orch = t("orch", { group: G("orch") });
    const near = t("near", { group: G("orch"), spawned_by: "orch" });
    const far = t("far", { project_id: "q", spawned_by: "orch" });
    const tasks = [orch, near, far];
    expect(spawnMarkParent(near, tasks)).toBeNull();
    expect(spawnMarkParent(far, tasks)?.id).toBe("orch");
  });

  it("marks a same-project child the user dragged out of the group", () => {
    const orch = t("orch", { group: G("orch") });
    const out = t("out", { spawned_by: "orch" });
    expect(spawnMarkParent(out, [orch, out])?.id).toBe("orch");
  });

  it("marks a legacy cross-project group member drawn as a plain row", () => {
    const orch = t("orch", { group: G("orch") });
    const far = t("far", { project_id: "q", group: G("orch"), spawned_by: "orch" });
    expect(spawnMarkParent(far, [orch, far])?.id).toBe("orch");
  });

  it("draws nothing for an unlinked task or an archived parent", () => {
    const orch = t("orch", { archived: true });
    const far = t("far", { project_id: "q", spawned_by: "orch" });
    expect(spawnMarkParent(t("x"), [t("x")])).toBeNull();
    expect(spawnMarkParent(far, [orch, far])).toBeNull();
  });

  // The dashboard's rule: it draws no group rail, so nothing else on that
  // surface says who started whom and every spawned child is marked — the
  // exact pair the sidebar suppresses.
  it("marks a same-group child when the surface draws no rail", () => {
    const orch = t("orch", { group: G("orch") });
    const near = t("near", { group: G("orch"), spawned_by: "orch" });
    expect(spawnMarkParent(near, [orch, near], { suppressInGroup: false })?.id).toBe("orch");
    // The sidebar rule still suppresses the same pair.
    expect(spawnMarkParent(near, [orch, near])).toBeNull();
  });

  it("with no rail, an unlinked task or an archived parent still draws nothing", () => {
    const orch = t("orch", { archived: true });
    const far = t("far", { project_id: "q", spawned_by: "orch" });
    expect(spawnMarkParent(t("x"), [t("x")], { suppressInGroup: false })).toBeNull();
    expect(spawnMarkParent(far, [orch, far], { suppressInGroup: false })).toBeNull();
  });
});

describe("spawnLinkPairs", () => {
  const tasks = [
    t("root"),
    t("orch", { spawned_by: "root" }),
    t("w1", { spawned_by: "orch" }),
    t("w2", { project_id: "q", spawned_by: "orch" }),
    t("gone", { spawned_by: "orch", archived: true }),
    t("leaf", { spawned_by: "w1" }),
  ];

  it("links one level up and one level down, never the whole tree", () => {
    expect(spawnLinkPairs("orch", tasks)).toEqual([["root", "orch"], ["orch", "w1"], ["orch", "w2"]]);
  });

  it("is empty for an unlinked or unknown task", () => {
    expect(spawnLinkPairs("nope", tasks)).toEqual([]);
    expect(spawnLinkPairs("x", [t("x")])).toEqual([]);
  });

  it("draws no line inside one group block, where the rail says it", () => {
    const G = { id: "o" };
    const tasks = [
      t("o", { group: G }),
      t("in", { group: G, spawned_by: "o" }),
      t("out", { spawned_by: "o" }), // dragged out of the group
      t("far", { project_id: "q", group: G, spawned_by: "o" }), // legacy span
    ];
    expect(spawnLinkPairs("o", tasks)).toEqual([["o", "out"], ["o", "far"]]);
    expect(spawnLinkPairs("in", tasks)).toEqual([]);
  });

  it("skips a parent that is archived", () => {
    expect(spawnLinkPairs("c", [t("p", { archived: true }), t("c", { spawned_by: "p" })])).toEqual([]);
  });
});

// A task a CAGED agent created carries `created_by` (cli_policy.rs). Its mark
// says so, and stays where the plain spawn mark would hide: the cage origin is
// the cue a person reads before running the child's run or archive script.
describe("caged spawn mark", () => {
  const P = [{ id: "p", name: "web" }, { id: "q", name: "api" }] as Project[];
  const root = t("root", { group: G("root") });
  const child = t("child", { project_id: "q", spawned_by: "root", created_by: { task_id: "root", floor: "enforce" } });
  const grand = t("grand", { project_id: "q", created_by: { task_id: "child" } });

  it("counts created_by hops back to a person's task", () => {
    expect(cagedDepth(root, [root, child, grand])).toBe(0);
    expect(cagedDepth(child, [root, child, grand])).toBe(1);
    expect(cagedDepth(grand, [root, child, grand])).toBe(2);
    // a gone link ends the walk, and a cycle cannot hang it
    expect(cagedDepth(grand, [grand])).toBe(1);
    const a = t("a", { created_by: { task_id: "b" } });
    const b = t("b", { created_by: { task_id: "a" } });
    expect(cagedDepth(a, [a, b])).toBe(2);
  });

  it("names the parent, its project, the floor and the depth", () => {
    expect(readSpawnMark(spawnMarkKey(child, [root, child], P))).toEqual({
      parentId: "root", name: "root", project: "web", caged: true, depth: 1, floor: "enforce", live: true,
    });
    const m = readSpawnMark(spawnMarkKey(grand, [root, child, grand], P))!;
    expect([m.parentId, m.project, m.depth, m.floor]).toEqual(["child", "", 2, ""]);
  });

  it("is drawn inside the parent's group, where a plain spawn mark is not", () => {
    const near = t("near", { group: G("root"), spawned_by: "root", created_by: { task_id: "root" } });
    expect(readSpawnMark(spawnMarkKey(near, [root, near], P))?.caged).toBe(true);
    const plain = t("plain", { group: G("root"), spawned_by: "root" });
    expect(spawnMarkKey(plain, [root, plain], P)).toBe("");
  });

  it("outlives an archived or missing parent, with no click target", () => {
    const gone = readSpawnMark(spawnMarkKey(child, [t("root", { archived: true }), child], P))!;
    expect([gone.caged, gone.live, gone.name]).toEqual([true, false, "root"]);
    const missing = readSpawnMark(spawnMarkKey(child, [child], P))!;
    expect([missing.caged, missing.live, missing.name]).toEqual([true, false, ""]);
  });

  it("keeps the plain spawn mark for a child no cage created", () => {
    const far = t("far", { project_id: "q", spawned_by: "root" });
    expect(readSpawnMark(spawnMarkKey(far, [root, far], P))).toMatchObject({ parentId: "root", project: "web", caged: false, live: true });
    expect(readSpawnMark(spawnMarkKey(t("x"), [t("x")], P))).toBeNull();
  });
});
