import { describe, it, expect } from "vitest";
import { notificationWantsAttention, BUILTIN_OUTPUT_SIGNALS, compileSignals } from "@/lib/agents";
import { HOOK_OSC_BODY } from "@/lib/agentHooks";

// Measured off a live Copilot CLI 1.0.119 in Termic (agent-lab). Copilot sends
// no notification of its own: its OSC 9 is only the ConEmu progress form
// (`9;4;3;0` working, `9;4;0;0` idle), which TerminalPane reads as progress
// before any body filter. Needs-you comes from termic's hook (OSC 777 titled
// "termic"), at a command or file-edit approval.
describe("copilot notifications", () => {
  it("the hook's needs-you at an approval rings", () => {
    expect(notificationWantsAttention("copilot", HOOK_OSC_BODY, [])).toBe(true);
  });

  // FAILS TODAY. At an ask_user question Copilot fires no hook and no OSC, so
  // the tab (and the phone) read "working" for as long as the question waits,
  // and the phone's card is gated on not-working. Its screen is the only
  // signal: this line heads the question.
  it("an ask_user question is read off the screen as needs-you", () => {
    const attn = compileSignals(BUILTIN_OUTPUT_SIGNALS.copilot?.attention);
    expect(attn.some(re => re.test("Copilot needs information."))).toBe(true);
    expect(attn.some(re => re.test("The capital of France is Paris."))).toBe(false);
  });
});
