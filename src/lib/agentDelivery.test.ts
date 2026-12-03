// A first-run dialog that "painted and went quiet" is not an input box:
// typing a prompt into it answers the dialog (codex 0.173's folder access
// took `n` as "Back to Agent Command Center" and the prompt was lost).
import { describe, it, expect, vi, beforeEach } from "vitest";

const { question, deliverMessage, state } = vi.hoisted(() => ({
  question: vi.fn(),
  deliverMessage: vi.fn(async () => {}),
  state: { ready: "settled" as "ready" | "settled" },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: (cmd: string) => (cmd === "attention_question" ? question() : Promise.resolve(null)) }));
vi.mock("@/lib/agentReady", () => ({ waitForAgentReady: async () => state.ready, hooksOwnStartupReadiness: () => false }));
vi.mock("@/lib/ipc", () => ({ ptyAlive: async () => true }));
vi.mock("@/lib/agentSend", () => ({ deliverMessage }));
vi.mock("@/lib/agents", () => ({ isTerminalCli: () => false, builtinBaseId: (c: string) => c }));
vi.mock("@/store/app", () => ({
  useApp: { getState: () => ({ tabs: { w1: [{ id: "t1", type: "terminal", cli: "codex", ptyId: "pty-1", is_default: true }] }, agents: [], agentHooksInstalled: {}, patchTab: () => {} }) },
}));

import { deliverPromptWhenReady } from "@/lib/agentDelivery";

describe("deliverPromptWhenReady", () => {
  beforeEach(() => { question.mockReset(); deliverMessage.mockClear(); state.ready = "settled"; });

  it("does not type into a menu on the agent's screen", async () => {
    question.mockResolvedValue({ title: "Trust this folder?" });
    const r = await deliverPromptWhenReady("w1", "hello", true);
    expect(r).toEqual({ ok: false, error: "a menu is on the agent's screen (Trust this folder?); not typing" });
    expect(deliverMessage).not.toHaveBeenCalled();
  });

  it("types when the screen holds no menu", async () => {
    question.mockResolvedValue(null);
    expect(await deliverPromptWhenReady("w1", "hello", true)).toEqual({ ok: true, tabId: "t1" });
    expect(deliverMessage).toHaveBeenCalledOnce();
  });

  it("trusts an agent that said it is ready itself", async () => {
    state.ready = "ready";
    question.mockResolvedValue({ title: "anything" });
    expect((await deliverPromptWhenReady("w1", "hello", true)).ok).toBe(true);
    expect(question).not.toHaveBeenCalled();
  });
});
