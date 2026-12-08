// @vitest-environment happy-dom
// Matrix boards: which sessions a "Create matrix" collects, how boards keep
// themselves free of repeats and dead cells, the grid rules, and the
// open / back navigation the open-matrix toggle rides on.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ptyWrite: vi.fn(),
  ptyKill: vi.fn().mockResolvedValue(undefined),
  projectsList: vi.fn().mockResolvedValue([]),
  tasksList: vi.fn().mockResolvedValue([]),
  settingsLoad: vi.fn().mockResolvedValue({ agents: [] }),
  detectClis: vi.fn().mockResolvedValue([]),
  taskSetTabs: vi.fn().mockResolvedValue(undefined),
  taskSetTabSessionId: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/tabFocus", () => ({ focusTerminalTab: vi.fn(), focusMainTab: vi.fn(), focusPaneTab: vi.fn() }));
vi.mock("@/lib/agents", () => ({ agentDisplayName: vi.fn((cli: string) => cli), STICKY_DONE_MS: 8_000 }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

import { isTabOnScreenIn, useApp } from "@/store/app";
import { matrixFocus, setMatrixFocus } from "@/lib/matrixHosts";
import {
  MAX_LIVE_TILES, addAllAwake, fitCells, addTaskToBoard, applyOrder, removeTaskFromBoard, toggleSession, autoGrid, moveKey, awakeSessions, closeMatrix, createMatrixFrom, dedupeCells, isMatrixOpen,
  focusMatrixTile, moveTrackLine, openMatrix, sessionsOf, spanOf, toggleMatrix, trackWeights, useMatrix,
} from "@/store/matrix";
import { scoped } from "@/lib/profileScope";
import { useUI } from "@/store/ui";
import type { Tab, Task, TerminalTab } from "@/lib/types";

function fakeLocalStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
}

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id, project_id: "p", name: id, branch: id, base_branch: "main", path: `/Users/u/${id}`,
  cli: "claude", port: 0, created: "", archived: false, ...extra,
}) as Task;

const term = (id: string, extra: Partial<TerminalTab> = {}): TerminalTab =>
  ({ id, type: "terminal", title: id, cli: "claude", ...extra }) as TerminalTab;

beforeEach(() => {
  vi.stubGlobal("localStorage", fakeLocalStorage());
  useMatrix.setState({ boards: [], activeBoardId: null, dim: 0, returnTaskId: null, focus: null });
  useApp.setState({
    tasks: [task("a"), task("b"), task("gone", { archived: true })],
    projects: [],
    tabs: {},
    mountedTasks: new Set(),
    activeTaskId: null,
    view: { page: "dashboard" },
  });
  setMatrixFocus(null);
  useUI.setState({ toasts: [] });
});

describe("sessionsOf", () => {
  it("takes terminals only, main strip before split panes, and skips setup runs", () => {
    const tabs: Tab[] = [
      term("pane1", { paneId: "leaf" } as Partial<TerminalTab>),
      term("main1", { is_default: true }),
      { id: "ed", type: "edit", path: "x.ts" } as Tab,
      term("setup", { runTab: { kind: "setup" } } as Partial<TerminalTab>),
      term("run", { runTab: { kind: "run" } } as Partial<TerminalTab>),
    ];
    expect(sessionsOf("a", tabs).map(c => c.tabId)).toEqual(["main1", "run", "pane1"]);
  });
});

describe("pure helpers", () => {
  it("dedupes cells keeping the first", () => {
    const c = { taskId: "a", tabId: "1" };
    expect(dedupeCells([c, { taskId: "a", tabId: "2" }, { ...c }])).toEqual([c, { taskId: "a", tabId: "2" }]);
  });

  it("autoGrid is square, then wider than tall", () => {
    expect(autoGrid(0)).toEqual({ cols: 1, rows: 1 });
    expect(autoGrid(1)).toEqual({ cols: 1, rows: 1 });
    expect(autoGrid(2)).toEqual({ cols: 2, rows: 1 });
    expect(autoGrid(4)).toEqual({ cols: 2, rows: 2 });
    expect(autoGrid(5)).toEqual({ cols: 3, rows: 2 });
    expect(autoGrid(10)).toEqual({ cols: 4, rows: 3 });
  });

  it("autoGrid counts the fields big tiles cover, and fits the biggest", () => {
    // Two tiles, the first two wide: three fields, a 2×2 grid.
    expect(autoGrid(2, [{ w: 2, h: 1 }, { w: 1, h: 1 }])).toEqual({ cols: 2, rows: 2 });
    // One tile three wide on its own still gets three columns.
    expect(autoGrid(1, [{ w: 3, h: 1 }])).toEqual({ cols: 3, rows: 1 });
    // A tall tile beside one small one: two rows.
    expect(autoGrid(2, [{ w: 1, h: 2 }, { w: 1, h: 1 }])).toEqual({ cols: 2, rows: 2 });
  });
});

describe("order", () => {
  const c = (tabId: string) => ({ taskId: "a", tabId });
  it("moveKey drops the dragged tile into the target's slot, either direction", () => {
    expect(moveKey(["1", "2", "3", "4"], "1", "3")).toEqual(["2", "3", "1", "4"]);
    expect(moveKey(["1", "2", "3", "4"], "4", "2")).toEqual(["1", "4", "2", "3"]);
    expect(moveKey(["1", "2"], "1", "nope")).toEqual(["1", "2"]);
  });

  it("applyOrder sorts by the stored order and puts unnamed cells after, in order", () => {
    const cells = [c("x"), c("y"), c("z"), c("new")];
    expect(applyOrder(cells, ["a:z", "a:x"]).map(x => x.tabId)).toEqual(["z", "x", "y", "new"]);
    expect(applyOrder(cells, [])).toEqual(cells);
  });

  it("setOrder reorders a board, and writes nothing when unchanged", () => {
    const id = useMatrix.getState().createBoard("M", [c("1"), c("2"), c("3")]);
    useMatrix.getState().setOrder(id, ["a:3", "a:1", "a:2"]);
    expect(useMatrix.getState().boards[0].cells.map(x => x.tabId)).toEqual(["3", "1", "2"]);
    const before = useMatrix.getState().boards;
    useMatrix.getState().setOrder(id, ["a:3", "a:1", "a:2"]);
    expect(useMatrix.getState().boards).toBe(before);
  });
});

describe("boards", () => {
  it("create activates the new board and persists it", () => {
    const id = useMatrix.getState().createBoard("Review", [{ taskId: "a", tabId: "1" }, { taskId: "a", tabId: "1" }]);
    const s = useMatrix.getState();
    expect(s.activeBoardId).toBe(id);
    expect(s.boards[0]).toMatchObject({ name: "Review", cells: [{ taskId: "a", tabId: "1" }], grid: null });
    expect(localStorage.getItem("matrix")).toContain("Review");
  });

  it("add ignores what is already there (no churn), remove and clear take it out", () => {
    const id = useMatrix.getState().createBoard("M", [{ taskId: "a", tabId: "1" }]);
    const before = useMatrix.getState().boards;
    useMatrix.getState().addCells(id, [{ taskId: "a", tabId: "1" }]);
    expect(useMatrix.getState().boards).toBe(before);
    useMatrix.getState().addCells(id, [{ taskId: "b", tabId: "2" }]);
    expect(useMatrix.getState().boards[0].cells).toHaveLength(2);
    useMatrix.getState().removeCell(id, { taskId: "a", tabId: "1" });
    expect(useMatrix.getState().boards[0].cells).toEqual([{ taskId: "b", tabId: "2" }]);
    useMatrix.getState().clearBoard(id);
    expect(useMatrix.getState().boards[0].cells).toEqual([]);
  });

  it("rename ignores a blank name; delete lands on the neighbour, then on no board", () => {
    const a = useMatrix.getState().createBoard("A");
    const b = useMatrix.getState().createBoard("B");
    useMatrix.getState().renameBoard(a, "   ");
    expect(useMatrix.getState().boards[0].name).toBe("A");
    useMatrix.getState().deleteBoard(b);
    expect(useMatrix.getState().activeBoardId).toBe(a);
    useMatrix.getState().deleteBoard(a);
    expect(useMatrix.getState().activeBoardId).toBeNull();
  });

  it("moveBoard drops a board into the target's place, keeps the active one, and writes nothing when unchanged", () => {
    const a = useMatrix.getState().createBoard("A");
    const b = useMatrix.getState().createBoard("B");
    const c3 = useMatrix.getState().createBoard("C");
    useMatrix.getState().moveBoard(c3, a);
    expect(useMatrix.getState().boards.map(x => x.name)).toEqual(["C", "A", "B"]);
    expect(useMatrix.getState().activeBoardId).toBe(c3);
    expect(JSON.parse(localStorage.getItem("matrix")!).boards.map((x: { name: string }) => x.name)).toEqual(["C", "A", "B"]);
    const before = useMatrix.getState().boards;
    useMatrix.getState().moveBoard(b, b);
    useMatrix.getState().moveBoard(b, "nope");
    expect(useMatrix.getState().boards).toBe(before);
  });

  it("grid: a board keeps its own, null is automatic", () => {
    const id = useMatrix.getState().createBoard("M");
    useMatrix.getState().setGrid(id, { cols: 3, rows: 2 });
    expect(useMatrix.getState().boards[0].grid).toEqual({ cols: 3, rows: 2 });
    useMatrix.getState().setGrid(id, null);
    expect(useMatrix.getState().boards[0].grid).toBeNull();
  });

  it("span: a tile covers more fields, 1×1 takes the entry off, and nothing is written when unchanged", () => {
    const c = { taskId: "a", tabId: "1" };
    const id = useMatrix.getState().createBoard("M", [c, { taskId: "a", tabId: "2" }]);
    const board = () => useMatrix.getState().boards[0];
    expect(spanOf(board(), c)).toEqual({ w: 1, h: 1 });
    useMatrix.getState().setSpan(id, c, { w: 2, h: 1 });
    expect(spanOf(board(), c)).toEqual({ w: 2, h: 1 });
    const before = useMatrix.getState().boards;
    useMatrix.getState().setSpan(id, c, { w: 2, h: 1 });
    expect(useMatrix.getState().boards).toBe(before);
    useMatrix.getState().setSpan(id, c, null);
    expect(board().spans).toBeUndefined();
    // Clamped to the grid's limits, and a cell the board does not hold is ignored.
    useMatrix.getState().setSpan(id, c, { w: 99, h: 0 });
    expect(spanOf(board(), c)).toEqual({ w: 6, h: 1 });
    useMatrix.getState().setSpan(id, { taskId: "b", tabId: "x" }, { w: 2, h: 2 });
    expect(Object.keys(board().spans ?? {})).toEqual(["a:1"]);
  });

  it("span goes with its tile: remove, prune and clear drop it", () => {
    const c = { taskId: "a", tabId: "1" };
    const d = { taskId: "b", tabId: "2" };
    const id = useMatrix.getState().createBoard("M", [c, d]);
    useMatrix.getState().setSpan(id, c, { w: 2, h: 2 });
    useMatrix.getState().setSpan(id, d, { w: 1, h: 2 });
    useMatrix.getState().removeCell(id, c);
    expect(useMatrix.getState().boards[0].spans).toEqual({ "b:2": { w: 1, h: 2 } });
    useMatrix.getState().pruneBoard(id, x => x.taskId !== "b");
    expect(useMatrix.getState().boards[0].spans).toBeUndefined();
    useMatrix.getState().addCells(id, [c]);
    useMatrix.getState().setSpan(id, c, { w: 2, h: 1 });
    useMatrix.getState().clearBoard(id);
    expect(useMatrix.getState().boards[0].spans).toBeUndefined();
  });

  it("spans and tracks survive a reload, and broken ones are dropped", async () => {
    const c = { taskId: "a", tabId: "1" };
    const id = useMatrix.getState().createBoard("M", [c]);
    useMatrix.getState().setSpan(id, c, { w: 3, h: 2 });
    useMatrix.getState().setTracks(id, "cols", [1.5, 0.5]);
    const key = scoped("matrix");
    const raw = JSON.parse(localStorage.getItem(key)!);
    raw.boards[0].spans["a:9"] = { w: "x", h: 2 };
    raw.boards[0].tracks.rows = [1, -2];
    localStorage.setItem(key, JSON.stringify(raw));
    vi.resetModules();
    const fresh = await import("@/store/matrix");
    expect(fresh.useMatrix.getState().boards[0].spans).toEqual({ "a:1": { w: 3, h: 2 } });
    expect(fresh.useMatrix.getState().boards[0].tracks).toEqual({ cols: [1.5, 0.5] });
  });

  it("moveTrackLine trades size between the two tracks beside the line, never below the minimum", () => {
    // Two 500px columns, the line moved 100px right: 600 / 400, as weights.
    expect(moveTrackLine([1, 1], 0, 100, 1000, 160)).toEqual([1.2, 0.8]);
    // Too far: the right column stops at 160px.
    expect(moveTrackLine([1, 1], 0, 900, 1000, 160)).toEqual([1.68, 0.32]);
    // Only the tracks beside the line change.
    expect(moveTrackLine([1, 1, 1], 1, -50, 900, 100)).toEqual([1, 0.833, 1.167]);
  });

  it("tracks: stored per axis, used only for a grid of that size, equal clears them", () => {
    const id = useMatrix.getState().createBoard("M");
    const board = () => useMatrix.getState().boards[0];
    useMatrix.getState().setTracks(id, "cols", [1.2, 0.8]);
    expect(trackWeights(board(), "cols", 2)).toEqual([1.2, 0.8]);
    // A grid of three columns starts equal; rows were never set.
    expect(trackWeights(board(), "cols", 3)).toEqual([1, 1, 1]);
    expect(trackWeights(board(), "rows", 2)).toEqual([1, 1]);
    const before = useMatrix.getState().boards;
    useMatrix.getState().setTracks(id, "cols", [1.2, 0.8]);
    expect(useMatrix.getState().boards).toBe(before);
    useMatrix.getState().setTracks(id, "rows", [0.5, 1.5]);
    useMatrix.getState().setTracks(id, "cols", null);
    expect(board().tracks).toEqual({ rows: [0.5, 1.5] });
    useMatrix.getState().setTracks(id, "rows", [1, 1]);
    expect(board().tracks).toBeUndefined();
  });

  it("dim is clamped", () => {
    useMatrix.getState().setDim(5);
    expect(useMatrix.getState().dim).toBe(0.8);
    useMatrix.getState().setDim(-1);
    expect(useMatrix.getState().dim).toBe(0);
  });
});

describe("createMatrixFrom", () => {
  it("wakes every task, collects its sessions and opens the new board", () => {
    useApp.setState({ tabs: { a: [term("a1", { is_default: true }), term("a2")], b: [term("b1", { is_default: true })] } });
    createMatrixFrom("Group", ["a", "b", "gone"]);
    const m = useMatrix.getState();
    expect(m.boards[0].name).toBe("Group");
    expect(m.boards[0].cells.map(c => c.tabId)).toEqual(["a1", "a2", "b1"]);
    expect(m.activeBoardId).toBe(m.boards[0].id);
    const app = useApp.getState();
    expect([...app.mountedTasks].sort()).toEqual(["a", "b"]);
    expect(isMatrixOpen()).toBe(true);
  });

  it("seeds the main agent of a task never opened", () => {
    createMatrixFrom("Task", ["a"]);
    const cells = useMatrix.getState().boards[0].cells;
    expect(cells).toHaveLength(1);
    const tab = useApp.getState().tabs.a?.find(t => t.id === cells[0].tabId) as TerminalTab;
    expect(tab.is_default).toBe(true);
  });
});

describe("Add all", () => {
  it("takes the sessions of awake tasks only", () => {
    useApp.setState({
      tabs: { a: [term("a1")], b: [term("b1")] },
      mountedTasks: new Set(["a"]),
    });
    expect(awakeSessions()).toEqual([{ taskId: "a", tabId: "a1" }]);
  });
});

describe("membership (sidebar marks, the Add list)", () => {
  it("adds a whole task, waking it, and takes it off again", () => {
    useApp.setState({ tabs: { a: [term("a1", { is_default: true }), term("a2")] } });
    const id = useMatrix.getState().createBoard("M");
    addTaskToBoard(id, "a");
    expect(useMatrix.getState().boards[0].cells.map(c => c.tabId)).toEqual(["a1", "a2"]);
    expect(useApp.getState().mountedTasks.has("a")).toBe(true);
    removeTaskFromBoard(id, "a");
    expect(useMatrix.getState().boards[0].cells).toEqual([]);
  });

  it("toggles one session, and leaves the task's others alone", () => {
    useApp.setState({ tabs: { a: [term("a1"), term("a2")] } });
    const id = useMatrix.getState().createBoard("M", [{ taskId: "a", tabId: "a1" }]);
    toggleSession(id, { taskId: "a", tabId: "a2" });
    expect(useMatrix.getState().boards[0].cells.map(c => c.tabId)).toEqual(["a1", "a2"]);
    toggleSession(id, { taskId: "a", tabId: "a1" });
    expect(useMatrix.getState().boards[0].cells.map(c => c.tabId)).toEqual(["a2"]);
  });

  it("never adds an archived task", () => {
    const id = useMatrix.getState().createBoard("M");
    addTaskToBoard(id, "gone");
    toggleSession(id, { taskId: "gone", tabId: "x" });
    expect(useMatrix.getState().boards[0].cells).toEqual([]);
  });
});

describe("the live-tile cap (WebKit's 16 WebGL contexts)", () => {
  const cellsOf = (n: number, task = "a") => Array.from({ length: n }, (_, i) => ({ taskId: task, tabId: `${task}${i}` }));
  const terms = (n: number, task: string) => Array.from({ length: n }, (_, i) => term(`${task}${i}`));
  const toasts = () => useUI.getState().toasts;

  it("stays under WebKit's context cap with room for the panel's terminal", () => {
    expect(MAX_LIVE_TILES).toBeLessThanOrEqual(12);
  });

  it("fitCells keeps the first ones, counts the rest, and ignores repeats", () => {
    const have = cellsOf(MAX_LIVE_TILES - 1);
    const fit = fitCells(have, [have[0], ...cellsOf(3, "b")]);
    expect(fit.cells).toHaveLength(MAX_LIVE_TILES);
    expect(fit.cells.at(-1)).toEqual({ taskId: "b", tabId: "b0" });
    expect(fit.dropped).toBe(2);
    expect(fitCells([], cellsOf(2)).dropped).toBe(0);
  });

  it("Add all with more awake sessions than fit adds up to the cap and says so", () => {
    useApp.setState({ tabs: { a: terms(10, "a"), b: terms(10, "b") }, mountedTasks: new Set(["a", "b"]) });
    const id = useMatrix.getState().createBoard("M");
    addAllAwake(id);
    expect(useMatrix.getState().boards[0].cells).toHaveLength(MAX_LIVE_TILES);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ kind: "warning" });
    expect(toasts()[0].msg).toContain(String(MAX_LIVE_TILES));
  });

  it("Add all that fits says nothing", () => {
    useApp.setState({ tabs: { a: terms(3, "a") }, mountedTasks: new Set(["a"]) });
    const id = useMatrix.getState().createBoard("M");
    addAllAwake(id);
    expect(useMatrix.getState().boards[0].cells).toHaveLength(3);
    expect(toasts()).toHaveLength(0);
  });

  it("a full board neither adds nor wakes a task, from the Add list or a sidebar mark", () => {
    useApp.setState({ tabs: { b: terms(2, "b") } });
    const id = useMatrix.getState().createBoard("M", cellsOf(MAX_LIVE_TILES));
    addTaskToBoard(id, "b");
    toggleSession(id, { taskId: "b", tabId: "b0" });
    expect(useMatrix.getState().boards[0].cells).toHaveLength(MAX_LIVE_TILES);
    expect(useApp.getState().mountedTasks.has("b")).toBe(false);
    expect(toasts()).toHaveLength(2);
    // Taking a tile off still works on a full board.
    toggleSession(id, { taskId: "a", tabId: "a0" });
    expect(useMatrix.getState().boards[0].cells).toHaveLength(MAX_LIVE_TILES - 1);
  });

  it("Create matrix from a big group fills the board and leaves the rest asleep", () => {
    useApp.setState({
      tasks: [task("a"), task("b"), task("c")],
      tabs: { a: terms(8, "a"), b: terms(8, "b"), c: terms(1, "c") },
    });
    createMatrixFrom("Big", ["a", "b", "c"]);
    expect(useMatrix.getState().boards[0].cells).toHaveLength(MAX_LIVE_TILES);
    expect([...useApp.getState().mountedTasks].sort()).toEqual(["a", "b"]);
    expect(toasts()).toHaveLength(1);
  });

  it("a board saved over the cap loads with its first tiles", async () => {
    localStorage.setItem("matrix", JSON.stringify({
      boards: [{ id: "x", name: "Old", cells: cellsOf(MAX_LIVE_TILES + 5), grid: null }], activeBoardId: "x", dim: 0,
    }));
    vi.resetModules();
    const fresh = await import("@/store/matrix");
    const cells = fresh.useMatrix.getState().boards[0].cells;
    expect(cells).toHaveLength(MAX_LIVE_TILES);
    expect(cells[0]).toEqual({ taskId: "a", tabId: "a0" });
  });
});

describe("navigation", () => {
  it("toggle goes to the matrix and back to the task it came from", () => {
    useApp.setState({ tabs: { a: [term("a1", { is_default: true })] } });
    useApp.getState().setActiveTask("a");
    toggleMatrix();
    expect(isMatrixOpen()).toBe(true);
    expect(useMatrix.getState().returnTaskId).toBe("a");
    toggleMatrix();
    expect(useApp.getState().activeTaskId).toBe("a");
  });

  it("back with nothing to return to lands on the dashboard", () => {
    openMatrix();
    closeMatrix();
    expect(useApp.getState().view.page).toBe("dashboard");
    expect(useApp.getState().activeTaskId).toBeNull();
  });

  it("reopening while open keeps the original way back", () => {
    useApp.setState({ tabs: { a: [term("a1", { is_default: true })] } });
    useApp.getState().setActiveTask("a");
    openMatrix();
    openMatrix();
    expect(useMatrix.getState().returnTaskId).toBe("a");
  });

  it("a sidebar click goes to the tile of a session the board holds, and only while the matrix is up", () => {
    const id = useMatrix.getState().createBoard("M", [{ taskId: "a", tabId: "a1" }, { taskId: "a", tabId: "a2" }]);
    expect(focusMatrixTile("a")).toBe(false);
    openMatrix(id);
    expect(focusMatrixTile("b")).toBe(false);
    expect(focusMatrixTile("a", "a3")).toBe(false);
    expect(useMatrix.getState().focus).toBeNull();
    expect(focusMatrixTile("a", "a2")).toBe(true);
    expect(useMatrix.getState().focus).toEqual({ taskId: "a", tabId: "a2" });
    expect(matrixFocus()).toEqual({ taskId: "a", tabId: "a2" });
    // A task row keeps the task's tile already in front, else takes its first.
    expect(focusMatrixTile("a")).toBe(true);
    expect(useMatrix.getState().focus).toEqual({ taskId: "a", tabId: "a2" });
    useMatrix.setState({ focus: null });
    expect(focusMatrixTile("a")).toBe(true);
    expect(useMatrix.getState().focus).toEqual({ taskId: "a", tabId: "a1" });
  });

  it("only the focused tile counts as on screen", () => {
    openMatrix();
    const s = useApp.getState();
    expect(isTabOnScreenIn(s, "a", "a1")).toBe(false);
    setMatrixFocus({ taskId: "a", tabId: "a1" });
    expect(isTabOnScreenIn(s, "a", "a1")).toBe(true);
    expect(isTabOnScreenIn(s, "a")).toBe(true);
    expect(isTabOnScreenIn(s, "a", "a2")).toBe(false);
    expect(isTabOnScreenIn(s, "b", "a1")).toBe(false);
  });
});
