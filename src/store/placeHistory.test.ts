// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ptyWrite: vi.fn(),
  ptyKill: vi.fn().mockResolvedValue(undefined),
  taskSetTabs: vi.fn().mockResolvedValue(undefined),
  taskSetTabSessionId: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/tabFocus", () => ({ focusTerminalTab: vi.fn(), focusMainTab: vi.fn(), focusPaneTab: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

import { useApp } from "@/store/app";
import { usePlaceHistory } from "@/store/placeHistory";
import { goPlace, placeTarget, type PlaceDir } from "@/lib/placeNav";
import { currentPlace, installRecentPlacesTracker } from "@/lib/recentPlacesTracker";
import { makeTask, makeTerminalTab, resetAppStore, seedTab } from "@/test-utils/store";

const settle = () => Promise.resolve();
const at = () => { const p = currentPlace(); return p ? `${p.taskId}/${p.tabId}` : null; };
const go = async (dir: PlaceDir) => { const went = goPlace(dir); await settle(); return went; };
const can = (dir: PlaceDir) => {
  const { stack, index } = usePlaceHistory.getState();
  return placeTarget(useApp.getState(), stack, index, dir) >= 0;
};
/** Bring a tab to the front, as a click on it does. */
const visit = async (taskId: string, tabId: string) => {
  useApp.getState().setActiveTask(taskId);
  useApp.getState().setActiveTabId(taskId, tabId);
  await settle();
};

let stop: () => void;
beforeEach(() => {
  resetAppStore();
  usePlaceHistory.setState({ stack: [], index: -1 });
  useApp.setState({ tasks: ["A", "B", "C"].map(id => makeTask({ id })) });
  for (const [task, tab] of [["A", "1"], ["A", "2"], ["B", "1"], ["C", "1"]]) seedTab(task, makeTerminalTab({ id: `${task}${tab}` }));
  stop = installRecentPlacesTracker();
});
afterEach(() => stop());

describe("back and forward through the tabs you had in front", () => {
  it("retraces the way walked, across tasks, and back again", async () => {
    await visit("A", "A1"); await visit("B", "B1"); await visit("A", "A2");
    expect(await go(-1)).toBe(true); expect(at()).toBe("B/B1");
    expect(await go(-1)).toBe(true); expect(at()).toBe("A/A1");
    expect(await go(-1)).toBe(false); expect(at()).toBe("A/A1");
    await go(1); await go(1);
    expect(at()).toBe("A/A2");
    expect(can(1)).toBe(false);
  });

  it("drops the way ahead when you go somewhere new from the middle", async () => {
    await visit("A", "A1"); await visit("B", "B1");
    await go(-1);
    await visit("C", "C1");
    expect(can(1)).toBe(false);
    await go(-1);
    expect(at()).toBe("A/A1");
  });

  it("steps over a tab closed since, and a task that was stopped", async () => {
    await visit("A", "A1"); await visit("B", "B1"); await visit("C", "C1"); await visit("A", "A2");
    useApp.setState(s => ({ tabs: { ...s.tabs, C: [] } }));
    useApp.getState().stopTask("B");
    expect(await go(-1)).toBe(true);
    expect(at()).toBe("A/A1");
  });

  it("goes back to the tab that was left when no task is open", async () => {
    await visit("A", "A1"); await visit("B", "B1");
    useApp.getState().setActiveTask(null);
    await settle();
    expect(can(1)).toBe(false);
    await go(-1);
    expect(at()).toBe("B/B1");
  });

  it("forgets a task that is gone, and keeps its place among the rest", async () => {
    await visit("A", "A1"); await visit("B", "B1"); await visit("A", "A2"); await visit("C", "C1");
    await go(-1);
    usePlaceHistory.getState().pruneTo(["A", "C"]);
    expect(usePlaceHistory.getState().stack.map(p => p.tabId)).toEqual(["A1", "A2", "C1"]);
    expect(usePlaceHistory.getState().index).toBe(1);
    await go(1);
    expect(at()).toBe("C/C1");
  });
});
