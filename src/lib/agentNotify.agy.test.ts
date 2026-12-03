import { describe, it, expect } from "vitest";
import { notificationWantsAttention, BUILTIN_OUTPUT_SIGNALS, compileSignals } from "@/lib/agents";
import { HOOK_OSC_BODY } from "@/lib/agentHooks";

// Measured off a live Antigravity CLI 1.5.23 in Termic (agent-lab): agy writes
// no OSC 9 / OSC 777 body and no title of its own in any case (plain reply,
// command approval, deny, ask_question, file edit). Only termic's hook reports
// (working, done, session, ctx) and its screen exist, so needs-you is read off
// output lines (BUILTIN_OUTPUT_SIGNALS.agy).
const attn = () => compileSignals(BUILTIN_OUTPUT_SIGNALS.agy?.attention);
const hit = (line: string) => attn().some(re => re.test(line));

describe("agy notifications", () => {
  it("the hook's needs-you body rings", () => {
    expect(notificationWantsAttention("agy", HOOK_OSC_BODY, [])).toBe(true);
  });

  it("a command approval is read off the screen", () => {
    expect(hit("Requesting permission for:")).toBe(true);
  });

  // FAILS TODAY. At its ask_question and file-edit prompts agy reads
  // "working" for as long as they wait (no hook, no OSC, and no pattern for
  // these lines), so the phone, which only shows a card when not working,
  // shows none.
  it("an ask_question and a file-edit approval are read off the screen", () => {
    expect(hit("Question 1/1: Which colour: red, green or blue?")).toBe(true);
    expect(hit("Accept this file edit?")).toBe(true);
  });

  it("ordinary output is not", () => {
    expect(hit("The capital of France is Paris.")).toBe(false);
    expect(hit("You chose green as your colour.")).toBe(false);
    expect(hit("> Add a line `# lab` to the top of calc.py")).toBe(false);
  });
});
