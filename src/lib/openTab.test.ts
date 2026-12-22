// @vitest-environment happy-dom
//
// `termic open --tab` and `termic://open?tab=` (GH #518): the same selector
// rules as the other tab verbs, on a task that may never have been opened.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

import { openTaskTab, pickTab } from "./openTab";
import { useApp } from "@/store/app";
import type { Task } from "./types";

const live = (id: string, title: string, over = {}) => ({ id, type: "terminal", cli: "claude", title, customTitle: true, ...over });
const saved = (id: string, title: string | null, over = {}) =>
  ({ id, cli: "claude", title, custom_title: !!title, is_default: false, ...over });
const task = (over = {}) => ({ id: "t1", project_id: "p", name: "fix-login", cli: "claude", archived: false, ...over }) as unknown as Task;

function seed(t: Task, tabs?: unknown[], more = {}) {
  useApp.setState({ tasks: [t], tabs: tabs ? { t1: tabs } : {}, activeTab: {}, activeTaskId: null, splitTree: {}, activePaneId: {}, ...more } as never);
}

beforeEach(() => seed(task()));

describe("pickTab", () => {
  const ids = (sel: string) => { const p = pickTab(useApp.getState().tasks[0], sel); return p.ok ? p.id : p.code; };

  it("takes an id, a strip number or a title, counting terminal tabs of the strip only", () => {
    seed(task(), [live("a", "claude"), { id: "f", type: "edit", path: "x", title: "x" }, live("pane", "Logs", { paneId: "l2" }), live("b", "Dev Server", { cli: "custom" })]);
    expect(ids("b")).toBe("b");
    expect(ids("2")).toBe("b");
    expect(ids("dev server")).toBe("b");
    expect(ids("pane")).toBe("pane"); // a pane tab, by exact id only
    expect(ids("Logs")).toBe("unknown_tab");
    expect(ids("0")).toBe("unknown_tab");
    expect(ids("3")).toBe("unknown_tab");
  });

  it("lists the candidates when a title fits two tabs, or none", () => {
    seed(task(), [live("a", "Review"), live("b", "review")]);
    const two = pickTab(useApp.getState().tasks[0], "review");
    expect(two).toMatchObject({ ok: false, code: "ambiguous_tab" });
    expect(!two.ok && two.error).toContain("[1] Review, [2] review");
    const none = pickTab(useApp.getState().tasks[0], "nope");
    expect(!none.ok && none.error).toContain("[1] Review");
  });

  it("answers for a task not opened this session, from its saved tabs", () => {
    seed(task({ persisted_tabs: [saved("d", null, { is_default: true }), saved("r", "Review")] }));
    expect(ids("review")).toBe("r");
    expect(ids("2")).toBe("r");
  });
});

describe("openTaskTab", () => {
  it("restores an unopened task's strip and lands on the tab", () => {
    seed(task({ persisted_tabs: [saved("d", null, { is_default: true }), saved("r", "Review")] }));
    expect(openTaskTab("t1", "Review")).toEqual({ ok: true, id: "r" });
    const s = useApp.getState();
    expect(s.activeTaskId).toBe("t1");
    expect(s.activeTab.t1).toBe("r");
    expect(s.tabs.t1.map(t => t.id)).toEqual(["d", "r"]);
  });

  it("moves nothing when there is no such tab", () => {
    seed(task(), [live("a", "claude")], { activeTaskId: "other", activeTab: { t1: "a" } });
    expect(openTaskTab("t1", "nope").ok).toBe(false);
    expect(useApp.getState().activeTaskId).toBe("other");
  });

  it("fronts a split-pane tab in its own pane, and a strip tab in the main one", () => {
    const leaf = (id: string, tabIds: string[], isMain: boolean) => ({ type: "pane", id, tabIds, activeTabId: tabIds[0] ?? "", isMain });
    const tree = { type: "split", id: "s", dir: "h", ratio: 0.5, a: leaf("l1", [], true), b: leaf("l2", ["x", "y"], false) };
    seed(task(), [live("a", "claude"), live("x", "X", { paneId: "l2" }), live("y", "Y", { paneId: "l2" })],
      { splitTree: { t1: tree }, activePaneId: { t1: "l1" } });
    openTaskTab("t1", "y");
    expect(useApp.getState().activePaneId.t1).toBe("l2");
    expect(JSON.stringify(useApp.getState().splitTree.t1)).toContain('"activeTabId":"y"');
    openTaskTab("t1", "1");
    expect(useApp.getState().activePaneId.t1).toBe("l1");
    expect(useApp.getState().activeTab.t1).toBe("a");
  });
});
