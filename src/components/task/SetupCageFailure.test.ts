import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  askConfirm: vi.fn(),
  pushToast: vi.fn(),
  grant: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({ setupRerunUncaged: h.grant }));
vi.mock("@/store/app", () => ({
  useApp: { getState: () => ({ tasks: [{ id: "web/fix-login", name: "fix-login" }] }) },
}));
// the real ui store touches `document` on import
vi.mock("@/store/ui", () => ({ useUI: { getState: () => ({ askConfirm: h.askConfirm, pushToast: h.pushToast }) } }));

import { confirmRerunUncaged, setupKey } from "./SetupCageFailure";
import type { Task } from "@/lib/types";

const task = { id: "api/kid", name: "kid", created_by: { task_id: "web/fix-login" } } as unknown as Task;

describe("rerun setup uncaged", () => {
  beforeEach(() => { h.askConfirm.mockReset(); h.pushToast.mockReset(); h.grant.mockReset(); });

  it("names who wrote the code and what it reaches, focuses Cancel, and never offers don't-ask-again", async () => {
    h.askConfirm.mockResolvedValue(false);
    expect(await confirmRerunUncaged(task, "npm ci\nnpm run db:migrate")).toBe(false);
    const req = h.askConfirm.mock.calls[0][0];
    expect(req.title).toBe("Run kid's setup without the sandbox?");
    expect(req.message).toContain("An agent in fix-login created this task.");
    expect(req.message).toContain("they run as you");
    expect(req.message).toContain("This run only.");
    expect(req.preview).toBe("npm ci\nnpm run db:migrate");
    expect([req.destructive, req.focusCancel, req.dontAskAgain, req.checkbox]).toEqual([true, true, undefined, undefined]);
    // cancelled: nothing is granted
    expect(h.grant).not.toHaveBeenCalled();
  });

  it("grants this task's next setup once confirmed", async () => {
    h.askConfirm.mockResolvedValue(true);
    h.grant.mockResolvedValue(undefined);
    expect(await confirmRerunUncaged(task, "npm ci")).toBe(true);
    expect(h.grant).toHaveBeenCalledWith("api/kid", "npm ci");
  });

  it("a refused grant says why and does not rerun", async () => {
    h.askConfirm.mockResolvedValue(true);
    h.grant.mockRejectedValue("task is archived");
    expect(await confirmRerunUncaged(task, "npm ci")).toBe(false);
    expect(h.pushToast).toHaveBeenCalledWith("task is archived", "error");
  });

  it("reads the setup's own denies, apart from the agent's", () => {
    expect(setupKey("api/kid")).toBe("api/kid:setup");
  });
});
