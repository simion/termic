import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks so the vi.mock factories can reference them.
const h = vi.hoisted(() => ({
  askConfirm: vi.fn(),
  pushToast: vi.fn(),
  closeTab: vi.fn(),
  closePaneTab: vi.fn(),
  resumeClosedTab: vi.fn(),
  addTab: vi.fn(),
  setActiveTask: vi.fn(),
  ensureDefaultTab: vi.fn(),
  mountTasks: vi.fn(),
  activeTaskId: "t1" as string | null,
  view: { page: "dashboard" } as { page: string },
  listeners: [] as ((s: any, prev: any) => void)[],
  setConfirmBeforeCloseAgentTab: vi.fn(),
  tabs: [] as any[],
  closedTabs: {} as Record<string, any[]>,
  prefs: { confirmBeforeCloseAgentTab: true, workingIndicator: true },
}));

vi.mock("@/store/app", () => ({
  useApp: {
    subscribe: (fn: (s: any, prev: any) => void) => {
      h.listeners.push(fn);
      return () => { h.listeners = h.listeners.filter(l => l !== fn); };
    },
    getState: () => ({
      tabs: { t1: h.tabs },
      agents: [],
      closedTabs: h.closedTabs,
      tasks: [{ id: "t1", cli: "claude" }],
      activeTaskId: h.activeTaskId,
      view: h.view,
      closeTab: h.closeTab,
      closePaneTab: h.closePaneTab,
      resumeClosedTab: h.resumeClosedTab,
      addTab: h.addTab,
      setActiveTask: h.setActiveTask,
      ensureDefaultTab: h.ensureDefaultTab,
      mountTasks: h.mountTasks,
    }),
  },
}));
// The real ui/prefs stores touch `document` on import (theme application),
// which the node test environment has no answer for.
vi.mock("@/store/ui", () => ({
  useUI: { getState: () => ({ askConfirm: h.askConfirm, pushToast: h.pushToast }) },
}));
vi.mock("@/store/prefs", () => ({
  usePrefs: {
    getState: () => ({
      ...h.prefs,
      setConfirmBeforeCloseAgentTab: h.setConfirmBeforeCloseAgentTab,
    }),
  },
}));
vi.mock("@/icons/cli", () => ({ resolveIconId: (cli: string) => cli }));
vi.mock("@/lib/ipc", () => ({ shownHide: vi.fn(() => Promise.resolve()) }));
vi.mock("@/lib/agents", () => ({
  agentDisplayName: (cli: string) => cli,
  // Only "term" stands in for a registry terminal here; claude is an agent.
  isTerminalCli: (cli: string) => cli === "term",
}));

import { requestCloseTab, requestClosePaneTab } from "@/lib/closeTab";
import type { Tab } from "@/lib/types";

/** Move the user the way the store does: a new activeTaskId and/or a new
 *  view object, reported to every subscriber. */
function navigate(activeTaskId: string | null, page = "dashboard") {
  const prev = { activeTaskId: h.activeTaskId, view: h.view };
  h.activeTaskId = activeTaskId;
  h.view = { page };
  for (const l of [...h.listeners]) l({ activeTaskId: h.activeTaskId, view: h.view }, prev);
}

/** A terminal tab shaped enough for the confirm gate. */
const agentTab = (over: Partial<Tab> = {}): any => ({
  id: "tab1", type: "terminal", cli: "claude", ptyId: 7, is_default: true, ...over,
});

beforeEach(() => {
  h.askConfirm.mockReset().mockResolvedValue({ confirmed: true, checked: false, dontAskAgain: false });
  h.pushToast.mockReset();
  // Closing really removes the tab, so the undo sees the strip as it is.
  h.closeTab.mockReset().mockImplementation((_task: string, id: string) => {
    h.tabs = h.tabs.filter(t => t.id !== id);
    // Like the store: emptying the active task's strip sleeps it and leaves
    // no task active.
    if (!h.tabs.some(t => !t.paneId) && h.activeTaskId === _task) h.activeTaskId = null;
  });
  h.closePaneTab.mockReset();
  h.resumeClosedTab.mockReset();
  h.addTab.mockReset();
  h.setActiveTask.mockReset();
  h.ensureDefaultTab.mockReset();
  h.mountTasks.mockReset();
  h.activeTaskId = "t1";
  h.view = { page: "dashboard" };
  h.listeners = [];
  h.setConfirmBeforeCloseAgentTab.mockReset();
  h.closedTabs = {};
  h.prefs.confirmBeforeCloseAgentTab = true;
  h.tabs = [agentTab()];
});

// Issue #102: the close confirm carries the same opt-out as the archive one,
// and its copy stops implying loss for the closes that are one click from
// coming back.
describe("agent tab close confirm", () => {
  it("offers the opt-out and closes on confirm", async () => {
    await requestCloseTab("t1", "tab1");
    const req = h.askConfirm.mock.calls[0][0];
    expect(req.dontAskAgain).toBe(true);
    // The old flow put the opt-out in the generic `checkbox` slot, which the
    // archive dialog uses for "delete the branch" — one meaning per slot.
    expect(req.checkbox).toBeUndefined();
    expect(h.closeTab).toHaveBeenCalledWith("t1", "tab1");
  });

  it("does not close when the user backs out", async () => {
    h.askConfirm.mockResolvedValue({ confirmed: false, checked: false, dontAskAgain: true });
    await requestCloseTab("t1", "tab1");
    expect(h.closeTab).not.toHaveBeenCalled();
    // Backing out with the box unticked must not disable future confirms:
    // the dialog reports the checkbox state at dismissal either way.
    expect(h.setConfirmBeforeCloseAgentTab).not.toHaveBeenCalled();
  });

  it("stores the opt-out only when the close went through", async () => {
    h.askConfirm.mockResolvedValue({ confirmed: true, checked: false, dontAskAgain: true });
    await requestCloseTab("t1", "tab1");
    expect(h.setConfirmBeforeCloseAgentTab).toHaveBeenCalledWith(false);
    expect(h.closeTab).toHaveBeenCalledWith("t1", "tab1");
  });

  it("skips the dialog once opted out and still offers the undo", async () => {
    h.prefs.confirmBeforeCloseAgentTab = false;
    h.tabs = [agentTab({ is_default: false })];
    h.closedTabs = { t1: [{ id: "entry1", tabId: "tab1" }] };
    await requestCloseTab("t1", "tab1");
    expect(h.askConfirm).not.toHaveBeenCalled();
    expect(h.closeTab).toHaveBeenCalledWith("t1", "tab1");
    expect(h.pushToast.mock.calls[0][2].action.label).toBe("Undo");
  });

  it("keeps the main tab's close soft: it auto-resumes", async () => {
    await requestCloseTab("t1", "tab1");
    const req = h.askConfirm.mock.calls[0][0];
    expect(req.destructive).toBe(false);
    expect(req.message).toContain("resumes when you reopen the task");
  });

  it("points a secondary tab's close at the Resume list, not at loss", async () => {
    h.tabs = [agentTab({ is_default: false })];
    await requestCloseTab("t1", "tab1");
    const req = h.askConfirm.mock.calls[0][0];
    expect(req.destructive).toBe(false);
    expect(req.message).toContain("Resume list");
  });

  it("still warns on a PANE tab, the one close with no way back", async () => {
    // Pane tabs are never snapshotted into closedTabs, so there is no Resume
    // entry afterwards — this close really is one-way.
    h.tabs = [agentTab({ id: "p1", is_default: false, paneId: "pane1" })];
    expect(await requestClosePaneTab("t1", "pane1", "p1")).toBe(true);
    const req = h.askConfirm.mock.calls[0][0];
    expect(req.destructive).toBe(true);
    expect(req.message).toContain("can't be resumed");
    expect(h.closePaneTab).toHaveBeenCalledWith("t1", "pane1", "p1");
  });

  it("asks nothing for a shell tab", async () => {
    h.tabs = [agentTab({ cli: "shell" })];
    await requestCloseTab("t1", "tab1");
    expect(h.askConfirm).not.toHaveBeenCalled();
    expect(h.closeTab).toHaveBeenCalledWith("t1", "tab1");
  });

  it("asks nothing for a registry terminal whose process already exited", async () => {
    h.tabs = [agentTab({ cli: "term", ptyId: undefined })];
    await requestCloseTab("t1", "tab1");
    expect(h.askConfirm).not.toHaveBeenCalled();
    expect(h.closeTab).toHaveBeenCalledWith("t1", "tab1");
  });
});

/** The toast the last close pushed, and a click on it. */
const lastToast = () => h.pushToast.mock.calls.at(-1)!;
const clickUndo = () => lastToast()[2].action.onClick();

describe("undo toast after a close", () => {
  it("strips claude's title glyphs the way the sidebar row does", async () => {
    h.prefs.workingIndicator = true;
    h.tabs = [agentTab({ is_default: false, title: "Claude", liveTitle: "✳ Fix the parser" })];
    await requestCloseTab("t1", "tab1");
    expect(lastToast()[0]).toBe('Closed "Fix the parser".');
  });

  it("names the tab by what the sidebar shows and sits in the undo corner", async () => {
    h.tabs = [agentTab({ is_default: false, title: "Claude", liveTitle: "Fix the parser" })];
    await requestCloseTab("t1", "tab1");
    const [msg, , opts] = lastToast();
    expect(msg).toBe('Closed "Fix the parser".');
    expect(opts.corner).toBe("undo");
    expect(opts.ttlMs).toBe(5000);
  });

  it("resumes the closed agent in its old place", async () => {
    h.tabs = [
      agentTab({ id: "a", cli: "shell" }),
      agentTab({ id: "tab1", is_default: false }),
      agentTab({ id: "c", cli: "shell" }),
    ];
    h.closedTabs = { t1: [{ id: "entry1", tabId: "tab1" }] };
    await requestCloseTab("t1", "tab1");
    clickUndo();
    expect(h.resumeClosedTab).toHaveBeenCalledWith("t1", "entry1", { beforeTabId: "c" });
    expect(h.setActiveTask).not.toHaveBeenCalled();
  });

  it("binds its own entry, not the newest one at click time", async () => {
    h.tabs = [agentTab({ id: "x", cli: "shell" }), agentTab({ id: "tab1", is_default: false })];
    // A later close put its entry in front; this toast must still find tab1's.
    h.closedTabs = { t1: [{ id: "later", tabId: "other" }, { id: "entry1", tabId: "tab1" }] };
    await requestCloseTab("t1", "tab1");
    clickUndo();
    expect(h.resumeClosedTab).toHaveBeenCalledWith("t1", "entry1", { afterTabId: "x" });
  });

  it("wakes a task the close put to sleep instead of resuming an entry", async () => {
    // The only main tab, and the task's agent: closing it sleeps the task and
    // takes no closedTabs entry, because waking restores it.
    await requestCloseTab("t1", "tab1");
    clickUndo();
    expect(h.setActiveTask).toHaveBeenCalledWith("t1");
    expect(h.ensureDefaultTab).toHaveBeenCalledWith("t1", "claude");
    expect(h.resumeClosedTab).not.toHaveBeenCalled();
  });

  it("wakes a slept task in the background once the user has moved on", async () => {
    await requestCloseTab("t1", "tab1");
    // Another task picked between the close and the click: stay on it.
    navigate("t2");
    clickUndo();
    expect(h.setActiveTask).not.toHaveBeenCalled();
    expect(h.mountTasks).toHaveBeenCalledWith(["t1"]);
    expect(h.ensureDefaultTab).toHaveBeenCalledWith("t1", "claude");
  });

  it("does not switch back after a trip elsewhere ends on the dashboard again", async () => {
    await requestCloseTab("t1", "tab1");
    // Away to task B and back to the dashboard within the toast's life: the
    // view reads exactly like the empty one the close left, but it is not.
    navigate("t2");
    navigate(null, "dashboard");
    clickUndo();
    expect(h.setActiveTask).not.toHaveBeenCalled();
    expect(h.mountTasks).toHaveBeenCalledWith(["t1"]);
    expect(h.ensureDefaultTab).toHaveBeenCalledWith("t1", "claude");
  });

  it("stops watching the user's moves once Undo is clicked", async () => {
    await requestCloseTab("t1", "tab1");
    expect(h.listeners).toHaveLength(1);
    clickUndo();
    expect(h.listeners).toHaveLength(0);
  });

  it("does not pull a slept task on screen that was not on screen at the close", async () => {
    // Closed from the sidebar while another task was showing.
    h.activeTaskId = "t2";
    await requestCloseTab("t1", "tab1");
    clickUndo();
    expect(h.setActiveTask).not.toHaveBeenCalled();
    expect(h.mountTasks).toHaveBeenCalledWith(["t1"]);
  });

  it("offers no undo for a shell: its process, variables and directory are gone", async () => {
    h.tabs = [agentTab({ id: "a" }), agentTab({ id: "s", cli: "shell", title: "Terminal" })];
    await requestCloseTab("t1", "s");
    expect(h.closeTab).toHaveBeenCalledWith("t1", "s");
    expect(h.pushToast).not.toHaveBeenCalled();
  });

  it("offers no undo for a shell whose close put the task to sleep", async () => {
    h.tabs = [agentTab({ id: "s", cli: "shell", is_default: false })];
    await requestCloseTab("t1", "s");
    expect(h.pushToast).not.toHaveBeenCalled();
  });

  it("reopens a discarded file as it is on disk", async () => {
    h.tabs = [agentTab({ id: "a" }), { id: "e", type: "edit", path: "src/x.ts", title: "x.ts", dirty: true }];
    // The unsaved-changes confirm has no checkbox, so it resolves a boolean.
    h.askConfirm.mockResolvedValue(true);
    await requestCloseTab("t1", "e");
    expect(lastToast()[0]).toBe('Closed "x.ts".');
    clickUndo();
    expect(h.addTab).toHaveBeenCalledWith("t1", expect.objectContaining({ id: "e", path: "src/x.ts", dirty: false }), { afterTabId: "a" });
  });

  it("does nothing when the tab is already back", async () => {
    h.tabs = [agentTab({ id: "a", cli: "shell" }), agentTab({ id: "tab1", is_default: false })];
    h.closedTabs = { t1: [{ id: "entry1", tabId: "tab1" }] };
    await requestCloseTab("t1", "tab1");
    h.tabs = [...h.tabs, agentTab({ id: "tab1", is_default: false })];
    clickUndo();
    expect(h.resumeClosedTab).not.toHaveBeenCalled();
    expect(h.addTab).not.toHaveBeenCalled();
  });

  it("reports a fast main-strip close once, as the undo, never in the stack too", async () => {
    h.prefs.confirmBeforeCloseAgentTab = false;
    // A close that sleeps the task, and one that puts an entry in the Resume
    // list: upstream's stack used to say each of these in its own words.
    for (const tabs of [
      [agentTab()],
      [agentTab({ id: "a", cli: "shell" }), agentTab({ is_default: false })],
    ]) {
      h.pushToast.mockReset();
      h.tabs = tabs;
      h.closedTabs = { t1: [{ id: "entry1", tabId: "tab1" }] };
      await requestCloseTab("t1", "tab1");
      expect(h.pushToast).toHaveBeenCalledTimes(1);
      expect(lastToast()[2].corner).toBe("undo");
    }
  });

  it("leaves a pane close to the stack: nothing brings a pane tab back", async () => {
    h.prefs.confirmBeforeCloseAgentTab = false;
    h.tabs = [agentTab({ paneId: "p1", is_default: false })];
    await requestClosePaneTab("t1", "p1", "tab1");
    expect(h.pushToast).toHaveBeenCalledTimes(1);
    const [msg, , opts] = lastToast();
    expect(msg).toBe('Closed "claude".');
    expect(opts?.corner).toBeUndefined();
    expect(opts?.action).toBeUndefined();
  });

  it("offers no undo for the shown tab, which comes back by itself", async () => {
    h.tabs = [agentTab({ id: "a" }), { id: "sh", type: "shown", title: "Shown" }];
    await requestCloseTab("t1", "sh");
    expect(h.closeTab).toHaveBeenCalledWith("t1", "sh");
    expect(h.pushToast).not.toHaveBeenCalled();
  });

  it("toasts nothing when the user backs out of the close", async () => {
    h.askConfirm.mockResolvedValue({ confirmed: false, checked: false, dontAskAgain: false });
    await requestCloseTab("t1", "tab1");
    expect(h.pushToast).not.toHaveBeenCalled();
  });
});
