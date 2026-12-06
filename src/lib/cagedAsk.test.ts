import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  pushToast: vi.fn(),
  setActiveTask: vi.fn(),
  answer: vi.fn(),
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    listen: (ev: string, cb: (e: { payload: unknown }) => void) => { h.listeners.set(ev, cb); return Promise.resolve(() => {}); },
  }),
}));
vi.mock("@/lib/ipc", () => ({ cagedSpawnAnswer: h.answer }));
vi.mock("@/store/app", () => ({ useApp: { getState: () => ({ setActiveTask: h.setActiveTask }) } }));
vi.mock("@/store/ui", () => ({ useUI: { getState: () => ({ pushToast: h.pushToast }) } }));

import { ASK_ARM_MS, CAGED_ASK_CLOSED_EVENT, CAGED_ASK_EVENT, answerAsk, askArmed, askingTaskIds, listenCagedAsk, useCagedAsks, visible } from "./cagedAsk";

const ask = (id: string) => ({
  requestId: id, timeoutMs: 120_000, approval: "ask",
  caller: { taskId: "t-caller", name: "fix-login", project: "web" },
  child: { name: "kid", project: "api", projectId: "p2", group: null, agent: "claude", base: "main", checkout: null, pr: null, members: [], resume: null, wait: false, waitTimeoutMs: null },
  cage: { mode: "enforce", callerMode: "enforce", targetDefault: "off", keychainBlocked: true },
  role: null, setup: { scripts: [], caged: false, choose: false },
  budget: { live: 0, maxChildren: 5, depth: 1, maxDepth: 2 }, prompt: null,
});

describe("caged ask queue", () => {
  beforeEach(async () => {
    h.pushToast.mockReset(); h.answer.mockReset(); h.setActiveTask.mockReset();
    useCagedAsks.setState({ queue: [] });
    await listenCagedAsk();
  });

  it("queues asks in arrival order and answers the one asked about", async () => {
    h.listeners.get(CAGED_ASK_EVENT)!({ payload: ask("a") });
    h.listeners.get(CAGED_ASK_EVENT)!({ payload: ask("b") });
    expect(useCagedAsks.getState().queue.map(a => a.requestId)).toEqual(["a", "b"]);
    h.answer.mockResolvedValue(undefined);
    await answerAsk("a", false);
    expect(h.answer).toHaveBeenCalledWith("a", false, false, false);
    expect(useCagedAsks.getState().queue.map(a => a.requestId)).toEqual(["b"]);
    expect(h.pushToast).not.toHaveBeenCalled();
  });

  it("carries the setup choice of a Never project, and defaults it to skip", async () => {
    h.answer.mockResolvedValue(undefined);
    await answerAsk("x", true);
    expect(h.answer).toHaveBeenLastCalledWith("x", true, false, false);
    await answerAsk("y", true, false, true);
    expect(h.answer).toHaveBeenLastCalledWith("y", true, false, true);
  });

  it("names the tasks whose agent waits on a prompt", () => {
    h.listeners.get(CAGED_ASK_EVENT)!({ payload: ask("a") });
    h.listeners.get(CAGED_ASK_EVENT)!({ payload: ask("b") });
    expect([...askingTaskIds(useCagedAsks.getState())]).toEqual(["t-caller"]);
  });

  it("an expired answer closes the prompt and says it did not count", async () => {
    h.listeners.get(CAGED_ASK_EVENT)!({ payload: ask("a") });
    h.answer.mockRejectedValue("no pending request");
    await answerAsk("a", true, true);
    expect(useCagedAsks.getState().queue).toEqual([]);
    expect(h.pushToast.mock.calls[0][1]).toBe("warning");
  });

  it("a timeout closes the prompt with a toast; a hang-up closes it quietly", () => {
    h.listeners.get(CAGED_ASK_EVENT)!({ payload: ask("a") });
    h.listeners.get(CAGED_ASK_EVENT)!({ payload: ask("b") });
    const closed = { callerTaskId: "t-caller", callerName: "fix-login", projectName: "api", waitedMs: 120_000 };
    h.listeners.get(CAGED_ASK_CLOSED_EVENT)!({ payload: { ...closed, requestId: "a", reason: "timeout" } });
    expect(h.pushToast).toHaveBeenCalledTimes(1);
    const [msg, , opts] = h.pushToast.mock.calls[0];
    expect(msg).toBe("fix-login asked for a task in api and waited 2 minutes. The agent was told it was refused.");
    expect(opts.title).toBe("Request refused: no answer");
    opts.action.onClick();
    expect(h.setActiveTask).toHaveBeenCalledWith("t-caller");
    h.listeners.get(CAGED_ASK_CLOSED_EVENT)!({ payload: { ...closed, requestId: "b", reason: "gone" } });
    expect(h.pushToast).toHaveBeenCalledTimes(1);
    expect(useCagedAsks.getState().queue).toEqual([]);
  });

  it("dropping an ask that is not queued writes nothing", () => {
    const before = useCagedAsks.getState();
    h.listeners.get(CAGED_ASK_CLOSED_EVENT)!({ payload: { requestId: "nope", reason: "gone" } });
    expect(useCagedAsks.getState()).toBe(before);
  });

  it("Allow takes no click for 700ms after a prompt mounts, by the clock", () => {
    expect(ASK_ARM_MS).toBe(700);
    const mounted = 1_000_000;
    expect(askArmed(mounted, mounted)).toBe(false);
    expect(askArmed(mounted, mounted + 699)).toBe(false);
    expect(askArmed(mounted, mounted + 700)).toBe(true);
    // a clock that went backwards never arms early
    expect(askArmed(mounted, mounted - 5_000)).toBe(false);
  });

  it("shows bidi controls in agent text instead of obeying them", () => {
    expect(visible("ok‮txt.exe")).toBe("ok�txt.exe");
    expect(visible("plain <b>text</b>")).toBe("plain <b>text</b>");
  });
});
