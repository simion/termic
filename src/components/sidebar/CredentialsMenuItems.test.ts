import { describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/ipc", () => ({
  taskSetAccount: vi.fn((id: string) => id === "gone" ? Promise.reject(new Error("no task")) : Promise.resolve()),
}));
import * as ipc from "@/lib/ipc";
import { emit } from "@tauri-apps/api/event";
import { hasChoice, setCredentialsFor } from "./CredentialsMenuItems";
import type { AgentAccountsView } from "@/lib/types";

describe("setCredentialsFor", () => {
  it("writes every task, counts the ones that took it, and tells the footers", async () => {
    expect(await setCredentialsFor(["a", "b", "gone"], "claude", "work")).toBe(2);
    expect(ipc.taskSetAccount).toHaveBeenCalledWith("a", "claude", "work");
    expect(emit).toHaveBeenCalledWith("termic://agent-accounts-changed");
  });
  it("null puts the tasks back on the agent's default", async () => {
    await setCredentialsFor(["a"], "codex", null);
    expect(ipc.taskSetAccount).toHaveBeenLastCalledWith("a", "codex", null);
  });
});

describe("hasChoice", () => {
  const view = (accounts: { name: string; isDefault: boolean }[], supported = true) =>
    ({ agentId: "claude", supported, accounts: accounts.map(a => ({ ...a, signedIn: true })) }) as unknown as AgentAccountsView;
  it("needs two places a task could point", () => {
    expect(hasChoice(view([]))).toBe(false);
    expect(hasChoice(view([{ name: "work", isDefault: true }]))).toBe(false);
    expect(hasChoice(view([{ name: "work", isDefault: false }]))).toBe(true);
    expect(hasChoice(view([{ name: "a", isDefault: true }, { name: "b", isDefault: false }]))).toBe(true);
    expect(hasChoice(view([{ name: "a", isDefault: false }, { name: "b", isDefault: false }], false))).toBe(false);
  });
});
