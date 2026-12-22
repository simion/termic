// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ paired: vi.fn() }));
vi.mock("@/lib/remote", () => ({ anyPhonePaired: h.paired }));

import { useApp } from "@/store/app";
import { useGuide } from "@/store/guide";
import { longestWait, noteKeptAwake, noteReturn, spokenWait, usePhoneTip, WAITED_MS } from "./phoneTip";

const MIN = 60_000;
const tab = (unread: unknown) => ({ id: "t", type: "terminal", unread });
const state = (tabs: Record<string, unknown[]>, archived: string[] = []) =>
  ({ tabs, tasks: Object.keys(tabs).map(id => ({ id, archived: archived.includes(id) })) }) as never;
const settle = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => {
  h.paired.mockReset().mockResolvedValue(false);
  usePhoneTip.setState({ waited: null, awake: false });
  useGuide.setState({ seen: [], tipsEnabled: true, vars: {} });
});

describe("longestWait", () => {
  it("takes the agent blocked longest, and no turn that only finished", () => {
    const now = 100 * MIN;
    expect(longestWait(state({
      a: [tab({ reason: "attention", since: now - 6 * MIN })],
      b: [tab(null), tab({ reason: "attention", since: now - 14 * MIN })],
      c: [tab({ reason: "done" })],
      d: [tab({ reason: "attention", since: now - 90 * MIN })],
    }, ["d"]), now)).toEqual({ taskId: "b", ms: 14 * MIN });
    expect(longestWait(state({ c: [tab({ reason: "done" })] }), now)).toBeNull();
  });
});

it("says the wait in words, in the UI's language", () => {
  expect(spokenWait(14.4 * MIN, "en")).toBe("14 minutes");
  expect(spokenWait(130 * MIN, "en")).toBe("2 hours");
  expect(spokenWait(14 * MIN, "zh-CN")).toBe("14分钟");
});

describe("the moment", () => {
  const waiting = (ms: number) => useApp.setState(state({ a: [tab({ reason: "attention", since: Date.now() - ms })] }));

  it("comes on return to an agent that waited long enough", async () => {
    waiting(WAITED_MS - 5000);
    noteReturn(); await settle();
    expect(usePhoneTip.getState().waited).toBeNull();
    waiting(14 * MIN);
    noteReturn(); await settle();
    expect(usePhoneTip.getState().waited).toBe("a");
    expect(Math.round(useGuide.getState().vars.phoneWaited.waitedMs / MIN)).toBe(14);
  });

  it("comes when the computer is kept awake", async () => {
    noteKeptAwake(); await settle();
    expect(usePhoneTip.getState()).toEqual({ waited: null, awake: true });
  });

  it.each([
    ["a phone is paired", () => h.paired.mockResolvedValue(true)],
    ["that could not be read", () => h.paired.mockResolvedValue(null)],
    ["the other one was seen", () => useGuide.setState({ seen: ["phoneWaited"] })],
    ["tips are off", () => useGuide.setState({ tipsEnabled: false })],
  ])("never comes when %s", async (_why, set) => {
    set();
    noteKeptAwake(); await settle();
    expect(usePhoneTip.getState().awake).toBe(false);
  });
});

it("a wait keeps its start when the same wait is marked again", () => {
  vi.useFakeTimers({ now: 1_000_000 });
  useApp.setState(state({ a: [{ id: "t", type: "terminal" }] }));
  const mark = (r: "attention" | "done") => useApp.getState().markAttention("a", "t", r);
  const since = () => (useApp.getState().tabs.a[0] as { unread?: { since?: number } }).unread?.since;
  mark("attention"); vi.advanceTimersByTime(MIN); mark("attention");
  expect(since()).toBe(1_000_000);
  mark("done");
  expect(since()).toBeUndefined();
  vi.useRealTimers();
});
