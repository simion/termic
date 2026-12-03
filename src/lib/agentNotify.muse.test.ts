// Muse Code 1.4.25, bodies and titles captured off live Termic PTYs (agent-lab).
// The default provider answered 402 (billing), so no tool prompt and no
// model-written reply was reachable; `--provider echo` gave a clean turn.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({ ptyWrite: vi.fn(), projectsList: vi.fn(), taskList: vi.fn() }));
vi.mock("@/store/app", () => ({ useApp: { getState: () => ({ agents: [] }) } }));

import { notificationWantsAttention, classifyAgentTitle } from "@/lib/agents";

describe("muse notifications", () => {
  it("rings for a turn that failed (OSC 9 after the model answered 402)", () => {
    expect(notificationWantsAttention("muse", "lab-muse-plain — turn failed", [])).toBe(true);
  });

  it("does not ring for its own end-of-turn announcement", () => {
    // The shape BUILTIN_NOTIFY_IGNORE was written from; not re-emitted in this run.
    expect(notificationWantsAttention("muse", "lab-muse-echo — done (18s)", [])).toBe(false);
  });

  it("rings for its approval and question notifications", () => {
    // Read out of the 1.4.25 binary (permission_prompt / question_prompt), not captured.
    expect(notificationWantsAttention("muse", "Muse Code needs approval", [])).toBe(true);
    expect(notificationWantsAttention("muse", "Muse Code needs your input", [])).toBe(true);
  });
});

describe("muse titles", () => {
  it("reads the spinner as busy and the bare workspace name as idle", () => {
    expect(classifyAgentTitle("muse", "⠹ lab-muse-plain", [])).toBe("busy");
    expect(classifyAgentTitle("muse", "lab-muse-plain", [])).toBe("idle");
  });
});
