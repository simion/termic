import { describe, expect, it } from "vitest";
import type { CagedSpawn } from "./types";
import {
  reachOf,
  assignProject, deleteGroup, groupList, nextGroupName, parseBudget, reachRows, renameGroup,
  unassignProject, withDefaults,
} from "./cagedSpawn";

const known = ["web", "api", "infra", "cli", "docs"];
const groups = { web: "Product", api: "Product", infra: "Platform", cli: "Platform" };

describe("caged spawn groups (a partition)", () => {
  it("lists groups by name with their projects, in project order", () => {
    expect(groupList(groups, known)).toEqual([
      { name: "Platform", projectIds: ["infra", "cli"] },
      { name: "Product", projectIds: ["web", "api"] },
    ]);
  });

  it("drops stale project ids, and an empty pending group follows the named ones", () => {
    const g = { ...groups, gone: "Ghost" };
    expect(groupList(g, known, ["New"]).map(x => x.name)).toEqual(["Platform", "Product", "New"]);
    // a pending group that gained a project is listed once, by name
    expect(groupList({ docs: "New" }, known, ["New"])).toEqual([{ name: "New", projectIds: ["docs"] }]);
  });

  it("adding a project to a group moves it out of the other one", () => {
    const next = assignProject(groups, "infra", "Product");
    expect(groupList(next, known)).toEqual([
      { name: "Platform", projectIds: ["cli"] },
      { name: "Product", projectIds: ["web", "api", "infra"] },
    ]);
    // no project appears in two groups
    const all = groupList(next, known).flatMap(g => g.projectIds);
    expect(new Set(all).size).toBe(all.length);
    expect(groups.infra).toBe("Platform"); // input untouched
  });

  it("removing a project leaves it ungrouped", () => {
    expect(unassignProject(groups, "web")).toEqual({ api: "Product", infra: "Platform", cli: "Platform" });
  });

  it("renames every member, and refuses a blank or taken name", () => {
    expect(renameGroup(groups, "Product", " Apps ")).toEqual({ web: "Apps", api: "Apps", infra: "Platform", cli: "Platform" });
    expect(renameGroup(groups, "Product", "Product")).toBe(groups);
    expect(renameGroup(groups, "Product", "  ")).toBeNull();
    expect(renameGroup(groups, "Product", "Platform")).toBeNull(); // would merge two groups
    expect(renameGroup(groups, "Product", "New", ["New"])).toBeNull();
  });

  it("deleting a group ungroups its projects only", () => {
    expect(deleteGroup(groups, "Platform")).toEqual({ web: "Product", api: "Product" });
  });

  it("names a new group after the first free number", () => {
    expect(nextGroupName(["Group 1", "Group 3"], n => `Group ${n}`)).toBe("Group 2");
  });
});

describe("caged spawn reach readout", () => {
  it("is empty under Isolated", () => {
    expect(reachRows("isolated", groups, known)).toEqual([]);
  });

  it("is each project alone under Own project", () => {
    expect(reachRows("own_project", groups, known)).toEqual(known.map(id => [id]));
  });

  it("is each group, then each ungrouped project alone, under Groups", () => {
    expect(reachRows("groups", groups, known)).toEqual([["infra", "cli"], ["web", "api"], ["docs"]]);
  });

  it("is one row of everything under Whole profile", () => {
    expect(reachRows("whole_profile", groups, known)).toEqual([known]);
    expect(reachRows("whole_profile", {}, [])).toEqual([]);
  });
});

describe("caged spawn values", () => {
  it("fills the Rust defaults under a missing or partial value", () => {
    expect(withDefaults(undefined)).toEqual({
      boundary: "isolated", groups: {}, approval: "ask", max_children: 5, max_depth: 2, per_minute: 5, limits: true, archive: false,
    });
    expect(withDefaults({ boundary: "groups" }).max_depth).toBe(2);
    expect(withDefaults({ limits: false }).limits).toBe(false);
  });

  it("takes a budget only as a whole number of at least 1", () => {
    expect(parseBudget(" 3 ")).toBe(3);
    for (const bad of ["0", "-1", "2.5", "", "x"]) expect(parseBudget(bad)).toBeNull();
  });

  it("names what one project's caged agent reaches, its own first", () => {
    const cfg = (boundary: CagedSpawn["boundary"], groups = {}) => ({ ...withDefaults(undefined), boundary, groups });
    const known = ["a", "b", "c"];
    expect(reachOf(cfg("isolated"), "a", known)).toBeNull();
    expect(reachOf(cfg("own_project"), "b", known)).toEqual(["b"]);
    expect(reachOf(cfg("whole_profile"), "b", known)).toEqual(["b", "a", "c"]);
    expect(reachOf(cfg("groups", { a: "G", c: "G" }), "c", known)).toEqual(["c", "a"]);
    // a project in no group acts as Own project
    expect(reachOf(cfg("groups", { a: "G", c: "G" }), "b", known)).toEqual(["b"]);
  });
});
