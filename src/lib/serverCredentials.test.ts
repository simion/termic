import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn().mockResolvedValue(undefined), listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@/lib/ipc", async orig => ({ ...(await orig<object>()), taskSetAccount: vi.fn().mockResolvedValue(undefined), agentAccounts: vi.fn().mockResolvedValue({ accounts: [], local: true }) }));
vi.mock("@/lib/remote", async orig => ({ ...(await orig<object>()), remoteCall: vi.fn() }));
import * as ipc from "@/lib/ipc";
import { remoteCall, useRemote } from "@/lib/remote";
import { useApp } from "@/store/app";
import { accountNameOf, accountsView, serverAccountKey, serverAgent, setTaskAccount, toView, type ServerCredentials } from "./serverCredentials";
import type { Agent } from "@/lib/types";

const call = vi.mocked(remoteCall);
const agent = (id: string, more: Partial<Agent> = {}) => ({ id, env: {}, ...more }) as Agent;
const cred = (name: string, over = {}) => ({ name, label: name, main: name === "main", signed_in: true, is_default: name === "main", ...over });
const list: ServerCredentials = { agents: [{ agent: "claude", installed: true, credentials: [cred("main", { label: "Main login" }), cred("Work", { email: "user@example.com" })] }] };

beforeEach(() => {
  vi.clearAllMocks();
  useApp.setState({
    agents: [agent("claude")],
    projects: [{ id: "here" }, { id: "there", server: "s1" }] as never,
    tasks: [{ id: "a", project_id: "here", cli: "claude" }, { id: "b", project_id: "there", cli: "claude" }] as never,
  });
  useRemote.setState({ machines: [{ id: "s1", kind: "server", name: "Box", caps: ["credentials"] }] as never });
});

describe("serverAgent", () => {
  it("is the agent an entry runs as, unless it has a login place of its own", () => {
    const all = [agent("claude"), agent("quick", { extends: "claude" }), agent("next", { extends: "claude", env: { CLAUDE_CONFIG_DIR: "~/.next" } }), agent("grok")];
    expect(all.map(a => serverAgent(a.id, all))).toEqual(["claude", "claude", null, null]);
  });
});

describe("toView", () => {
  it("offers nothing while there is only the main login", () => {
    const one = { agents: [{ ...list.agents[0], credentials: [cred("main")] }] };
    expect(toView("s1", "claude", "claude", one)).toMatchObject({ accounts: [], supported: true, server: "s1" });
    expect(toView("s1", "claude", "claude", list).accounts.map(a => [a.name, a.label, a.email])).toEqual([["main", "Main login", null], ["Work", "Work", "user@example.com"]]);
  });
});

describe("where a task's credentials are asked", () => {
  it("reads and sets a server task's on the server, and a local one's here", async () => {
    call.mockResolvedValue({ ok: true, data: list });
    expect((await accountsView("claude", false, "s1")).accounts).toHaveLength(2);
    expect(ipc.agentAccounts).not.toHaveBeenCalled();
    await setTaskAccount("b", "claude", "Work");
    expect(call).toHaveBeenLastCalledWith("s1", { cmd: "account", task: "b", op: { op: "use", name: "Work", stage: true } });
    await setTaskAccount("b", "claude", null);
    expect(call).toHaveBeenLastCalledWith("s1", { cmd: "account", task: "b", op: { op: "use", name: "", stage: true } });
    expect(ipc.taskSetAccount).not.toHaveBeenCalled();
    call.mockClear();
    await setTaskAccount("a", "claude", "Work");
    expect(ipc.taskSetAccount).toHaveBeenCalledWith("a", "claude", "Work");
    expect(call).not.toHaveBeenCalled();
  });
  it("asks nothing of a server too old to keep any, and says a refusal", async () => {
    useRemote.setState({ machines: [{ id: "s1", kind: "server", name: "Box", caps: [] }] as never });
    expect((await accountsView("claude", false, "s1")).supported).toBe(false);
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValue({ ok: false, error: { code: "bad_request", message: "no credentials called that" } });
    await expect(setTaskAccount("b", "claude", "Nope")).rejects.toThrow("no credentials called that");
  });
});

it("files two computers' \"Work\" apart, and reads the name back", () => {
  expect(serverAccountKey("s1", "Work")).not.toBe(serverAccountKey("s2", "Work"));
  expect(accountNameOf(serverAccountKey("s1", "Work"))).toBe("Work");
  expect(accountNameOf(serverAccountKey("s1", null))).toBe("main");
  expect(accountNameOf("Work")).toBe("Work");
  expect(accountNameOf(null)).toBe(null);
});
