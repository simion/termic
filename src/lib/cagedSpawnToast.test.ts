import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  pushToast: vi.fn(),
  setActiveTask: vi.fn(),
  listen: vi.fn(),
  tasks: [{ id: "web/fix-login", name: "fix-login" }] as { id: string; name: string }[],
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ listen: h.listen }) }));
vi.mock("@/store/app", () => ({
  useApp: { getState: () => ({ tasks: h.tasks, setActiveTask: h.setActiveTask }) },
}));
// the real ui store touches `document` on import
vi.mock("@/store/ui", () => ({ useUI: { getState: () => ({ pushToast: h.pushToast }) } }));

import { CAGED_PARTIAL_EVENT, CAGED_SPAWN_CREATED_EVENT, listenCagedPartial, listenCagedSpawn, toastCagedPartial, toastCagedSpawn } from "./cagedSpawnToast";

const payload = { parentTaskId: "web/fix-login", childTaskId: "api/session-ttl", childName: "session-ttl", projectName: "api" };

describe("caged spawn toast", () => {
  beforeEach(() => { h.pushToast.mockReset(); h.setActiveTask.mockReset(); h.listen.mockReset(); });

  it("names the parent task, the child and its project, and moves nothing", () => {
    toastCagedSpawn(payload);
    expect(h.pushToast).toHaveBeenCalledTimes(1);
    const [msg, kind, opts] = h.pushToast.mock.calls[0];
    expect(msg).toBe("An agent in fix-login created session-ttl in api.");
    expect(kind).toBe("info");
    expect(opts.title).toBe("Task created by an agent");
    // no focus steal: the active task changes only on the explicit Open
    expect(h.setActiveTask).not.toHaveBeenCalled();
    opts.action.onClick();
    expect(h.setActiveTask).toHaveBeenCalledWith("api/session-ttl");
  });

  it("falls back to the parent's id when its row is not loaded", () => {
    toastCagedSpawn({ ...payload, parentTaskId: "web/gone" });
    expect(h.pushToast.mock.calls[0][0]).toContain("An agent in web/gone created");
  });

  it("subscribes once, on its own window, to the event Rust emits", () => {
    void listenCagedSpawn();
    expect(h.listen).toHaveBeenCalledTimes(1);
    const [event, cb] = h.listen.mock.calls[0];
    expect(event).toBe(CAGED_SPAWN_CREATED_EVENT);
    cb({ payload });
    expect(h.pushToast).toHaveBeenCalledTimes(1);
  });
});

describe("a caged create refused part way", () => {
  beforeEach(() => { h.pushToast.mockReset(); h.listen.mockReset(); });

  it("says the prune is the user's to run, and stays until dismissed", () => {
    toastCagedPartial({ repo: "/Users/u/src/api", path: "/Users/u/tasks/api/kid", removed: true });
    const [msg, kind, opts] = h.pushToast.mock.calls[0];
    expect(msg).toContain("removed the half-made folder /Users/u/tasks/api/kid");
    expect(msg).toContain("run `git worktree prune` there yourself");
    expect([kind, opts.sticky]).toEqual(["error", true]);
    toastCagedPartial({ repo: "/Users/u/src/api", path: "/Users/u/tasks/api/kid", removed: false });
    expect(h.pushToast.mock.calls[1][0]).toContain("could not remove the half-made folder");
  });

  it("listens on its own window for the event Rust emits", () => {
    void listenCagedPartial();
    expect(h.listen.mock.calls[0][0]).toBe(CAGED_PARTIAL_EVENT);
  });
});
