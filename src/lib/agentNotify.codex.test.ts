// Codex 0.173.0 in Termic tasks (agent-lab): every OSC 9 body it sent across
// plain turns, an escalated command approval (approved and denied), an edit
// approval and a request_user_input question in Plan mode.
//
// 0.173 DOES notify when it needs you now, with bodies of their own, and
// still sends its whole final message at the end of every turn. The "needs
// you" cases below FAIL while codex is in NOTIFY_NEVER_ATTENTION (agents.ts),
// written for builds that never used OSC 9 for a prompt.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({ ptyWrite: vi.fn(), projectsList: vi.fn(), taskList: vi.fn() }));
vi.mock("@/store/app", () => ({ useApp: { getState: () => ({ agents: [] }) } }));

import { notificationWantsAttention } from "@/lib/agents";

describe("codex notifications", () => {
  it("does not ring for a finished turn's final message", () => {
    for (const body of [
      "The capital of France is Paris.",
      "Output: ```text lab-ok ```",
      "Output: ```text touch: lab-ok.txt: Operation not permitted ```",
      "Added `# lab` to the top of [calc.py](/Users/u/lab/lab-codex-edit/calc.py).",
      "I couldn’t use the requested input tool because it’s unavailable in the current mode.",
      "You chose green.",
    ]) {
      expect(notificationWantsAttention("codex", body, [])).toBe(false);
    }
  });

  it("rings for a command approval", () => {
    expect(notificationWantsAttention("codex", "Approval requested: touch lab-ok.txt && echo lab-ok", [])).toBe(true);
  });

  it("rings for an edit approval", () => {
    expect(notificationWantsAttention("codex", "Codex wants to edit calc.py", [])).toBe(true);
  });

  it("rings for a request_user_input question", () => {
    expect(notificationWantsAttention("codex", "Plan mode prompt: Colour", [])).toBe(true);
  });
});
