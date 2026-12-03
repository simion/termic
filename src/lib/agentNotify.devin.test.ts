import { describe, it, expect } from "vitest";
import { notificationWantsAttention, classifyAgentTitle } from "@/lib/agents";

// OSC 9 / OSC 777 bodies measured off a live devin 3000.16.11 in Termic
// (agent-lab, 2026-12). Devin sends each body twice, as `9;<body>` and as
// `777;notify;Devin;<body>`.
describe("devin notifications", () => {
  it("the end-of-turn body is not needs-you", () => {
    // After every finished turn: plain reply, approved command, answered question, edit.
    expect(notificationWantsAttention("devin", "Devin finished", [])).toBe(false);
  });

  it("a prompt waiting on the user is needs-you", () => {
    // At a command approval, an edit approval and an ask_user_question menu.
    expect(notificationWantsAttention("devin", "Devin needs input", [])).toBe(true);
    // termic's own hook bodies at the same moments.
    expect(notificationWantsAttention("devin", "needs your permission: exec", [])).toBe(true);
    expect(notificationWantsAttention("devin", "needs your permission: edit", [])).toBe(true);
    expect(notificationWantsAttention("devin", "needs your answer: ask_user_question", [])).toBe(true);
  });

  it("its title carries no state", () => {
    expect(classifyAgentTitle("devin", "devin: lab-devin-perm", [])).toBe(null);
    expect(classifyAgentTitle("devin", "devin: Run Shell Command and Report Its Output", [])).toBe(null);
  });
});
