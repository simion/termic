import { describe, it, expect } from "vitest";
import { notificationWantsAttention, classifyAgentTitle } from "@/lib/agents";
import { HOOK_OSC_BODY } from "@/lib/agentHooks";

// Measured off a live grok 1.0.100 in Termic (agent-lab, 2026-12): it wrote no
// OSC 9 / OSC 777 body of its own in any case (plain reply, command approval,
// deny, ask_user_question, file edit). termic's hook reported working, done,
// ctx and, at a command or edit approval, the needs-you body. Its OSC 0 title
// carries the state, and is what these pin.
describe("grok notifications", () => {
  it("the hook's needs-you body rings", () => {
    expect(notificationWantsAttention("grok", HOOK_OSC_BODY, [])).toBe(true);
  });

  it("the end-of-turn body is not needs-you", () => {
    // Not seen on 1.0.100, measured on an earlier build (BUILTIN_NOTIFY_IGNORE).
    expect(notificationWantsAttention("grok", "Turn complete in 3.5s. · Capital of France", [])).toBe(false);
  });
});

describe("grok titles", () => {
  const title = (t: string) => classifyAgentTitle("grok", t, []);

  it("working and finished turns", () => {
    expect(title("⠹ - Waiting for response… - grok")).toBe("busy");
    expect(title("⠴ - Responding - Capital of France one-sentence answer q… - grok")).toBe("busy");
    expect(title("Capital of France one-sentence answer q… - grok")).toBe("idle");
    expect(title("grok")).toBe("idle");
  });

  // FAILS TODAY. 1.0.100 writes "Action required" (lower-case r) at a command
  // or edit approval, and the pattern wants "Required": the title reads as
  // nothing at all (the hook's needs-you is what badged it).
  it("a command or edit approval is attention", () => {
    expect(title("⚠ Action required - ⠧ - Remove lab-ok.txt and print example.com… - France capital answer and echo lab-ok - grok")).toBe("attention");
    expect(title("⚠ Action required - ⠦ - Running Edit `/Users/u/tasks/agent-lab/l… - Lab checks - grok")).toBe("attention");
  });

  // FAILS TODAY. At its ask_user_question menu grok sends no hook and keeps a
  // spinner in the title, so the task reads "working" for as long as it waits,
  // and the phone, which shows a card only when not working, shows none.
  it("an ask_user_question waiting for its answer is attention", () => {
    expect(title("⠙ - Waiting for answers: Which colour: red, green or blue?… - France capital answer and echo lab-ok - grok")).toBe("attention");
  });
});
