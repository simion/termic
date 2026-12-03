// OpenCode 1.18.32 in Termic tasks (agent-lab): plain turn, approved and
// rejected shell command, question tool, approved edit. opencode itself sent
// no OSC 9 or OSC 777 body in any of them: every OSC 777 seen was termic's
// own plugin (`notify;termic;agent working|done|needs your input|ctx ...`),
// which is trusted and never reaches notificationWantsAttention. Its titles
// were "OpenCode" and "OC | <session title>", which carry no state.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({ ptyWrite: vi.fn(), projectsList: vi.fn(), taskList: vi.fn() }));
vi.mock("@/store/app", () => ({ useApp: { getState: () => ({ agents: [] }) } }));

import { notificationWantsAttention, classifyAgentTitle } from "@/lib/agents";

describe("opencode titles", () => {
  it("never reads a state from the title", () => {
    for (const t of ["OpenCode", "OC | echo lab-ok command output"]) {
      expect(classifyAgentTitle("opencode", t, [])).toBeNull();
    }
  });
});

describe("opencode notifications", () => {
  it("has no built-in filter, so any body opencode might send still rings", () => {
    expect(notificationWantsAttention("opencode", "OpenCode needs your permission", [])).toBe(true);
  });
});
