import { describe, expect, it, vi } from "vitest";
const { preview, askConfirm } = vi.hoisted(() => ({ preview: vi.fn(), askConfirm: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ brokerRolePreview: preview }));
vi.mock("@/store/ui", () => ({ useUI: { getState: () => ({ askConfirm }) } }));
import { checkRoleSwitch, switchNoteText } from "./RolePicker";
import en from "@/locales/en/secretsTask";
import type { Role, SecretDef } from "@/lib/types";

// renders the en string with its {{vars}} filled, so a row reads as the line.
const t = (k: string, o: Record<string, unknown> = {}) =>
  (en as Record<string, string>)[k.replace("secrets:task.", "")].replace(/\{\{(\w+)\}\}/g, (_, v) => String(o[v]));
const secrets = [{ id: "gh", name: "gh-review" }, { id: "oa", name: "openai" }] as SecretDef[];

describe("switchNoteText", () => {
  it.each([
    ["all of it now", { kind: "now", live: 2 }, "Applies to 2 running agents now."],
    ["part waits, the rest is live", { kind: "restart", secrets: ["oa"], some: [], partial: true, live: 1 },
      "openai applies when the agent restarts. The rest applies now."],
    ["nothing live: says the agent has no secrets until then", { kind: "restart", secrets: ["gh"], some: [], partial: false, live: 1 },
      "gh-review applies when the agent restarts. Until then the running agent has no secrets."],
    ["live for some agents or hosts", { kind: "restart", secrets: ["oa"], some: ["gh"], partial: false, live: 2 },
      "gh-review applies now for some agents or hosts, and fully after a restart. openai applies when the agent restarts."],
  ] as const)("%s", (_n, note, want) => {
    expect(switchNoteText(note as Parameters<typeof switchNoteText>[0], secrets, t)).toBe(want);
  });
});

describe("checkRoleSwitch", () => {
  const roles = [{ id: "maint", name: "Maintainer", secrets: ["gh", "oa"] }] as Role[];
  const check = () => checkRoleSwitch("t", "maint", "Maintainer", ["gh"], roles, secrets, t);

  it("asks the preview again at the click, not the draft's reply", async () => {
    preview.mockReset().mockResolvedValue({ live: 1, now: ["oa"], some: [], restart: [] });
    askConfirm.mockReset().mockResolvedValue(true);
    expect((await check()).ok).toBe(true);
    expect(preview).toHaveBeenCalledWith("t", "maint");
    expect(askConfirm.mock.calls[0][0].title).toBe("Give the running agent openai now?");
  });

  it("a secret only some agents or hosts carry: no count, no promise of no restart", async () => {
    preview.mockReset().mockResolvedValue({ live: 2, now: [], some: ["oa"], restart: ["oa"] });
    askConfirm.mockReset().mockResolvedValue(true);
    expect((await check()).ok).toBe(true);
    expect(askConfirm.mock.calls[0][0].title).toBe("Give running agents openai now?");
    expect(askConfirm.mock.calls[0][0].message).toBe(
      "Maintainer applies from their next request to the agents and hosts that can carry it, the rest after a restart.");
  });

  it("an agent that stopped since the draft: nothing to confirm", async () => {
    preview.mockReset().mockResolvedValue({ live: 0, now: [], some: [], restart: [] });
    askConfirm.mockReset();
    expect(await check()).toEqual({ ok: true, plan: { note: null, confirm: null } });
    expect(askConfirm).not.toHaveBeenCalled();
  });

  it("a failed preview fails closed: asks about what the role adds", async () => {
    preview.mockReset().mockRejectedValue(new Error("boom"));
    askConfirm.mockReset().mockResolvedValue(false);
    expect(await check()).toEqual({ ok: false, plan: null });
    expect(askConfirm.mock.calls[0][0].title).toBe("Give running agents openai now?");
  });
});
