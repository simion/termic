// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", async (orig) => ({
  ...(await orig<typeof import("@/lib/ipc")>()),
  taskCreate: vi.fn().mockResolvedValue(undefined),
  taskSetYolo: vi.fn().mockResolvedValue(undefined),
  settingsLoad: vi.fn().mockResolvedValue({ agents: [] }),
}));
vi.mock("@/lib/quickTask", () => ({ applyPlacement: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/runTabs", () => ({ launchSetupTab: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/seedPrompt", () => ({ seedPromptWhenReady: vi.fn() }));

import { startRace } from "./agentRace";
import { applyPlacement } from "@/lib/quickTask";
import { taskCreate } from "@/lib/ipc";
import { useApp } from "@/store/app";

describe("startRace placement", () => {
  const calls: string[] = [];
  beforeEach(() => {
    calls.length = 0;
    vi.mocked(applyPlacement).mockClear();
    vi.mocked(applyPlacement).mockImplementation(async () => { calls.push("place"); });
    useApp.setState({
      loadAll: vi.fn(async () => { calls.push("loadAll"); }),
      mountTasks: vi.fn(),
      setActiveTask: vi.fn(),
    } as never);
  });

  it("places every racer, in its order, before the reload", async () => {
    const place = { kind: "beside", anchorId: "a", side: "below" } as const;
    const ids = await startRace({
      projectId: "p", prompt: "go", place,
      racers: [{ cli: "claude", n: 1 }, { cli: "codex", n: 1 }],
    });
    expect(ids).toHaveLength(2);
    expect(vi.mocked(taskCreate).mock.calls.map(c => c[0].id)).toEqual(ids);
    expect(applyPlacement).toHaveBeenCalledWith("p", ids, place);
    expect(calls).toEqual(["place", "loadAll"]);
  });

  it("asks for no placement when the race was started without a slot", async () => {
    await startRace({ projectId: "p", prompt: "go", racers: [{ cli: "claude", n: 1 }, { cli: "claude", n: 2 }] });
    expect(vi.mocked(applyPlacement).mock.calls[0][2]).toBeUndefined();
  });
});
