import { describe, it, expect } from "vitest";
import { liveMainAgent, liveMainAgentTaskIds, taskBroadcastTabs } from "@/lib/broadcastTargets";
import type { Tab } from "@/lib/types";

const term = (id: string, extra: Record<string, unknown>) =>
  ({ id, type: "terminal", title: id, cli: "claude", ...extra }) as unknown as Tab;

describe("broadcast targets", () => {
  it("takes the default main-pane terminal with a live PTY, never a split, Run tab or dead one", () => {
    expect(liveMainAgent([term("x", { is_default: true })])).toBeUndefined();
    expect(liveMainAgent([term("x", { is_default: true, ptyId: 1, paneId: "p2" })])).toBeUndefined();
    expect(liveMainAgent([term("x", { is_default: true, ptyId: 1, runTab: true })])).toBeUndefined();
    expect(liveMainAgent([term("x", { ptyId: 1 })])).toBeUndefined();
    expect(liveMainAgent([term("x", { ptyId: 1 }), term("m", { is_default: true, ptyId: 2 })])?.id).toBe("m");
    expect(liveMainAgent(undefined)).toBeUndefined();
  });

  it("keeps the asked order and drops tasks without one, including never-loaded ones", () => {
    const tabs = {
      a: [term("a", { is_default: true, ptyId: 1 })],
      b: [term("b", { is_default: true })],
      c: [term("c", { is_default: true, ptyId: 3 })],
    };
    expect(liveMainAgentTaskIds(["c", "b", "a", "z"], tabs)).toEqual(["c", "a"]);
  });

  it("a single task's broadcast takes every live terminal tab, splits included, never Run or dead ones", () => {
    const tabs = [
      term("main", { is_default: true, ptyId: 1 }),
      term("shell", { cli: "shell", ptyId: 2, paneId: "p2" }),
      term("run", { ptyId: 3, runTab: true }),
      term("dead", {}),
      { id: "ed", type: "editor" } as unknown as Tab,
    ];
    expect(taskBroadcastTabs(tabs).map(t => t.id)).toEqual(["main", "shell"]);
    expect(taskBroadcastTabs(undefined)).toEqual([]);
  });
});
