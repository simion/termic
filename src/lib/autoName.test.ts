// @vitest-environment happy-dom
// #512: when a task takes its agent's session title, the session is recorded
// as already carrying it, so the next resume does not pass `--name` over the
// agent's own title; only a later user rename does.
import { describe, it, expect, vi, beforeEach } from "vitest";

const taskAutoName = vi.fn();
vi.mock("@/lib/ipc", async (orig) => ({ ...(await orig<object>()), taskAutoName: (id: string) => taskAutoName(id) }));

import { useApp } from "@/store/app";
import { startAutoName } from "@/lib/autoName";
import { lastSessionName, sessionNameFor, spawnArgsForCli } from "@/lib/agents";

const base = { id: "t1", project_id: "p", name: "claude-1", branch: "claude-1", path: "/w", cli: "claude", port: 1, auto_name: true } as any;

describe("auto naming", () => {
  beforeEach(() => {
    localStorage.clear();
    taskAutoName.mockReset();
    useApp.setState({
      tasks: [base],
      tabs: { t1: [{ id: "tab", type: "terminal", cli: "claude", sessionId: "sid-1", title: "", workState: "idle" } as any] },
    });
  });

  it("names the task, and leaves the agent's title alone on the next resume", async () => {
    const named = { ...base, name: "Fix login redirect", auto_name: false };
    taskAutoName.mockResolvedValue(named);
    const stop = startAutoName();
    await vi.waitFor(() => expect(useApp.getState().tasks[0].name).toBe("Fix login redirect"));
    stop();
    expect(useApp.getState().tasks[0].auto_name).toBe(false);
    expect(lastSessionName("sid-1")).toBe(sessionNameFor("claude", named));
    const resume = { yolo: false, resume: true, isPrimary: true, sessionUuid: "sid-1", resumeKnown: true };
    expect(spawnArgsForCli("claude", { ...resume, task: named, lastName: lastSessionName("sid-1") })).not.toContain("--name");
    // The user's later rename does reach the agent.
    expect(spawnArgsForCli("claude", { ...resume, task: { ...named, name: "login" }, lastName: lastSessionName("sid-1") })).toContain("--name");
  });

  it("asks when a turn ends on screen, which goes to idle and not done", async () => {
    taskAutoName.mockResolvedValue(null);
    const stop = startAutoName();
    await vi.waitFor(() => expect(taskAutoName).toHaveBeenCalledTimes(1)); // the start-up catch-up
    const setState = (workState: string) => useApp.setState(s => ({ tabs: { t1: s.tabs.t1.map(x => ({ ...x, workState }) as any) } }));
    setState("working");
    setState("idle");
    await vi.waitFor(() => expect(taskAutoName).toHaveBeenCalledTimes(2));
    stop();
  });

  it("reads a placeholder task's first prompt a few seconds into the turn", async () => {
    taskAutoName.mockResolvedValue(null);
    vi.useFakeTimers();
    try {
      const stop = startAutoName();
      await vi.waitFor(() => expect(taskAutoName).toHaveBeenCalledTimes(1)); // catch-up
      useApp.setState(s => ({ tabs: { t1: s.tabs.t1.map(x => ({ ...x, workState: "working" }) as any) } }));
      await vi.advanceTimersByTimeAsync(2_900);
      expect(taskAutoName).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(taskAutoName).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps waiting while the agent has not titled the session", async () => {
    taskAutoName.mockResolvedValue(null);
    const stop = startAutoName();
    await vi.waitFor(() => expect(taskAutoName).toHaveBeenCalled());
    stop();
    expect(useApp.getState().tasks[0]).toMatchObject({ name: "claude-1", auto_name: true });
    expect(lastSessionName("sid-1")).toBeUndefined();
  });
});
