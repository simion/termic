import { describe, it, expect } from "vitest";
import { notificationWantsAttention } from "@/lib/agents";

// OSC 9 bodies measured off a live cursor-agent 2026.12.02 in Termic (agent-lab).
describe("cursor notifications", () => {
  it("the end-of-turn body is not needs-you", () => {
    // Sent at the end of EVERY turn, at the idle "→ Add a follow-up" prompt
    // (plain reply, after an approved command, after a denied one).
    expect(notificationWantsAttention("cursor", "Cursor is waiting for you", [])).toBe(false);
  });

  it("a command approval is needs-you", () => {
    // Sent once when its "Run this command?" menu opens; the body names the command.
    expect(notificationWantsAttention("cursor", "Approve command: echo lab-ok", [])).toBe(true);
    expect(notificationWantsAttention("cursor", "Approve command: printf lab-deny", [])).toBe(true);
  });
});
