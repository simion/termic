// oh-my-pi 18.2.11 in a Termic task (agent-lab). No model credentials were
// configured ("No model selected"), so no turn ran and omp emitted no OSC 9:
// the titles are captured, the bodies are the ones agents.ts documents.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({ ptyWrite: vi.fn(), projectsList: vi.fn(), taskList: vi.fn() }));
vi.mock("@/store/app", () => ({ useApp: { getState: () => ({ agents: [] }) } }));

import { notificationWantsAttention, classifyAgentTitle } from "@/lib/agents";

describe("omp notifications", () => {
  it("does not ring for a clean finish, rings for one that died", () => {
    expect(notificationWantsAttention("omp", "omp: Complete", [])).toBe(false);
    expect(notificationWantsAttention("omp", "omp: Stopped with error", [])).toBe(true);
  });
});

describe("omp titles", () => {
  it("reads the composer title as idle, including the bare boot title", () => {
    expect(classifyAgentTitle("omp", "π > lab-omp-plain", [])).toBe("idle");
    expect(classifyAgentTitle("omp", "π >", [])).toBe("idle");
  });
});
