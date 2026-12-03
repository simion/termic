// Claude Code v2.1.335 in Termic tasks (agent-lab): every OSC 9 body it sent
// across a plain turn, a Bash and an Edit permission prompt, a deny and an
// AskUserQuestion. (Its OSC 777 `notify;termic;...` bodies are Termic's own
// hooks, trusted, and never reach notificationWantsAttention.)
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({ ptyWrite: vi.fn(), projectsList: vi.fn(), taskList: vi.fn() }));
vi.mock("@/store/app", () => ({ useApp: { getState: () => ({ agents: [] }) } }));

import { notificationWantsAttention } from "@/lib/agents";

describe("claude notifications", () => {
  it("rings for a permission prompt (Bash, Edit and AskUserQuestion all send it)", () => {
    expect(notificationWantsAttention("claude", "Claude needs your permission", [])).toBe(true);
  });

  it("does not ring for the idle nudge a minute after a finished turn", () => {
    expect(notificationWantsAttention("claude", "Claude is waiting for your input", [])).toBe(false);
  });
});
