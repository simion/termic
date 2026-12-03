import { describe, it, expect } from "vitest";
import { notificationWantsAttention, classifyAgentTitle } from "@/lib/agents";
import { HOOK_OSC_BODY } from "@/lib/agentHooks";

// Measured off a live pi 0.85.1 in Termic (agent-lab, 2026-12): pi wrote no
// OSC 9 / OSC 777 body of its own (plain reply, a command, an edit: it asks no
// permission) and set its title once at boot. Only termic's extension reports
// (working, done, ctx; needs-you only for an extension's own ctx.ui prompt).
describe("pi notifications", () => {
  it("the extension's needs-you body rings", () => {
    expect(notificationWantsAttention("pi", HOOK_OSC_BODY, [])).toBe(true);
  });

  it("its title carries no state", () => {
    expect(classifyAgentTitle("pi", "π - lab-pi-plain - lab-pi-plain", [])).toBe(null);
  });
});
