// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: unknown) => undefined as unknown));
vi.mock("@tauri-apps/api/core", async orig => ({ ...(await orig<object>()), invoke }));

import { kitAgents, startServerKit } from "@/lib/serverKit";
import { spawnArgsForCli } from "@/lib/agents";
import { useRemote, type MachineView } from "@/lib/remote";
import type { Agent, Project, Task } from "@/lib/types";
import { useApp } from "@/store/app";

const agent = (id: string, more: Partial<Agent> = {}) => ({ id, display_name: id, command: id, args: [], ...more }) as Agent;
const box = (state: MachineView["state"]) => ({ id: "box", kind: "server", name: "box", state, tasks: [], caps: [] }) as unknown as MachineView;
const kits = () => invoke.mock.calls.filter(c => c[0] === "server_kit");

describe("server kit", () => {
  const AGENTS = [agent("claude"), agent("mine", { extends: "claude", env: { KEY: "v" } }), agent("off", { disabled: true }), agent("sh", { kind: "terminal" })];
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockClear();
    useApp.setState({ agents: AGENTS, projects: [{ id: "p", server: "box" } as Project] });
    useRemote.setState({ machines: [] });
  });
  afterEach(() => vi.useRealTimers());

  it("starts an agent the way this window would, filled in", () => {
    const [claude, mine, ...rest] = kitAgents(AGENTS);
    expect(rest).toEqual([]);
    expect(mine.base).toBe("claude");
    expect(Object.fromEntries(mine.env)).toMatchObject({ KEY: "v", TERMIC_TASK: "{WORKSPACE_NAME}" });
    const task = { id: "t", name: "Fix it", path: "/w", branch: "b", cli: "claude", port: 0 } as Task;
    const fill = (xs: string[]) => xs.map(x => x.replace("{UUID}", "u-1").replace(/\{(WORKSPACE|workspace|task)_(NAME|name)\}/, "Fix it"));
    expect(fill([...claude.argv.slice(1), ...claude.name, ...claude.yolo])).toEqual(
      spawnArgsForCli("claude", { yolo: true, resume: false, isPrimary: true, sessionUuid: "u-1", task }));
    // A task waiting for its agent's title is not named.
    expect(fill(claude.argv.slice(1))).toEqual(
      spawnArgsForCli("claude", { yolo: false, resume: false, isPrimary: true, sessionUuid: "u-1", task: { ...task, auto_name: true } }));
  });

  it("goes to a server once it is online, again when something changed, and again on a reconnect", () => {
    const stop = startServerKit();
    vi.runAllTimers();
    expect(kits()).toHaveLength(0);
    useRemote.setState({ machines: [box("online")] });
    vi.runAllTimers();
    expect(kits()).toHaveLength(1);
    useRemote.setState({ machines: [box("online")] });
    vi.runAllTimers();
    expect(kits()).toHaveLength(1);
    useApp.setState({ agents: [...AGENTS, agent("codex")] });
    vi.runAllTimers();
    expect(kits()).toHaveLength(2);
    useRemote.setState({ machines: [box("offline")] });
    vi.runAllTimers();
    useRemote.setState({ machines: [box("online")] });
    vi.runAllTimers();
    expect(kits()).toHaveLength(3);
    stop();
  });

  it("goes again after a restart too quick to be seen settled, and after a refusal", async () => {
    useRemote.setState({ machines: [box("online")] });
    invoke.mockRejectedValueOnce("unknown variant `kit`");
    const stop = startServerKit();
    await vi.runAllTimersAsync();
    expect(kits()).toHaveLength(1);
    useRemote.setState({ machines: [box("online")] });
    await vi.runAllTimersAsync();
    expect(kits()).toHaveLength(2);
    useRemote.setState({ machines: [box("offline")] });
    useRemote.setState({ machines: [box("online")] });
    await vi.runAllTimersAsync();
    expect(kits()).toHaveLength(3);
    stop();
  });

  it("leaves alone a server it has no project on, and sends nothing before the agents load", () => {
    useRemote.setState({ machines: [{ ...box("online"), id: "other" }] });
    const stop = startServerKit();
    vi.runAllTimers();
    useApp.setState({ agents: [] });
    useRemote.setState({ machines: [box("online")] });
    vi.runAllTimers();
    expect(kits()).toHaveLength(0);
    stop();
  });
});
