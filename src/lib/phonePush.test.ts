// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pushPhones = vi.fn();
vi.mock("@/lib/ipc", () => ({ pushPhones: (...a: unknown[]) => pushPhones(...a), ptyDebugAppend: () => Promise.resolve() }));
vi.mock("@/lib/schedules/runner", () => ({ isRunInFlight: (id: string) => id === "scheduled" }));

import { useApp } from "@/store/app";
import { DONE_HOLD_MS, holdDonePush, pushPhonesForTask } from "./phonePush";

describe("pushPhonesForTask", () => {
  beforeEach(() => {
    pushPhones.mockClear();
    useApp.setState({
      projects: [{ id: "p1", name: "web" }] as never,
      tasks: [{ id: "t1", project_id: "p1", name: "fix-login" }] as never,
    });
  });

  it("sends the banner's own title and the agent's words, flagged needs-you", () => {
    pushPhonesForTask("t1", true, "Allow Bash(npm test)?");
    expect(pushPhones).toHaveBeenCalledWith("web · fix-login", "Allow Bash(npm test)?", "t1", true);
  });

  it("falls back to a phrase for a finished turn with nothing said", () => {
    pushPhonesForTask("t1", false);
    const [title, body, task, attention] = pushPhones.mock.calls[0];
    expect([title, task, attention]).toEqual(["web · fix-login", "t1", false]);
    expect(String(body).length).toBeGreaterThan(0);
  });
});

describe("holdDonePush", () => {
  let n = 0;
  let id = "";
  const set = (patch: object, task = "t1") => useApp.setState({ tabs: { [task]: [{ id, type: "terminal", workState: "done", lastInputAt: 1, ...patch }] } as never });
  const end = () => vi.advanceTimersByTime(DONE_HOLD_MS);
  beforeEach(() => { vi.useFakeTimers(); pushPhones.mockClear(); id = `tab${n++}`; set({}); });
  afterEach(() => { vi.useRealTimers(); });

  it("pushes after the hold, and not before", () => {
    holdDonePush("t1", id);
    vi.advanceTimersByTime(DONE_HOLD_MS - 1);
    expect(pushPhones).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(pushPhones).toHaveBeenCalledTimes(1);
  });

  it("pushes a done that was seen here (idle by then)", () => {
    holdDonePush("t1", id);
    set({ workState: "idle" });
    end();
    expect(pushPhones).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["working again", { workState: "working" }],
    ["it needs you", { unread: { reason: "attention" } }],
    ["a new prompt", { workState: "idle", lastInputAt: 2 }],
  ])("clears it when, at the end, the state is another: %s", (_why, patch) => {
    holdDonePush("t1", id);
    set(patch);
    end();
    expect(pushPhones).not.toHaveBeenCalled();
  });

  it("clears it when the tab is gone, and for a scheduled run", () => {
    holdDonePush("t1", id);
    useApp.setState({ tabs: {} });
    end();
    set({}, "scheduled");
    holdDonePush("scheduled", id);
    end();
    expect(pushPhones).not.toHaveBeenCalled();
  });

  it("pushes the real done of a turn whose first one was cleared, once", () => {
    holdDonePush("t1", id);
    set({ workState: "working" });
    end();
    set({});
    holdDonePush("t1", id);
    end();
    holdDonePush("t1", id);
    end();
    expect(pushPhones).toHaveBeenCalledTimes(1);
  });
});
