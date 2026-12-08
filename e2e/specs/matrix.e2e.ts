// Matrix view (src/components/views/MatrixView.tsx): sessions side by side as
// live tiles on named boards. What is covered:
//   - the shortcut opens it (no built-in board: an empty matrix offers to make
//     one) and the same shortcut goes back to the task;
//   - the sidebar marks say which tasks the board holds, and add / remove;
//   - the Add list ticks a task on and off, and shows what is on;
//   - a tile carries the session's REAL terminal (the pane's host element is
//     borrowed, not copied) and gives it back on the way out;
//   - typing in a tile reaches that session's PTY;
//   - an agent that exits while borrowed gets its exited banner, MainArea
//     stays up and the terminal stays in the tile; Restart works from there;
//   - a borrowed terminal another screen took shows its overlay under the
//     tile's header, over the terminal area only;
//   - Create matrix from a task's menu builds a board of its sessions;
//   - tiles reorder by drag, are removed, the board emptied and deleted;
//   - a tile's corner grips (all four) make it cover more fields (outline
//     while pulling, the span lands on release), clamp to a picked grid, and
//     a double-click puts it back to one field;
//   - the lines between columns and rows move (preview while dragging, the
//     sizes land on release), a double-click evens them out, and a line
//     stops where a tile spans across it;
//   - the right panel opens in the matrix for the focused tile's task, and a
//     file opened from it goes to that task;
//   - Add all stops at the live-tile cap with a notice, and every tile it
//     put up keeps a live WebGL context.
//
// Terminal content is a WebGL canvas, so "the terminal is in the tile" is
// asserted on the host element's position in the DOM, and "typing reached the
// PTY" on the tab's lastInputAt, the stamp TerminalPane writes from xterm's
// own onData (the same proof submitToAgent uses).

import {
  archiveTask,
  clickMenuItem,
  dismissOverlays,
  ensureActiveTask,
  openTask,
  pointerDrag,
  requireTermicApi,
  setInputValue,
  snap,
  waitForAgentReady,
  waitForAppShell,
  waitGone,
  waitVisible,
} from "../helpers.js";

const IS_MAC = process.platform === "darwin";

const TILE = (tabId: string) => `[data-testid="matrix-tile"][data-matrix-tab-id="${tabId}"]`;
const HOST = (tabId: string) => `[data-terminal-host="${tabId}"]`;
const HEADER = (tabId: string) => `${TILE(tabId)} [data-testid="matrix-tile-header"]`;

/** Tab ids of the tiles on screen, in grid order. */
const tileOrder = () =>
  browser.execute(() =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="matrix-tile"]')].map(el => el.dataset.matrixTabId));

/** Press the matrix chord the way a keyboard does: a keydown that bubbles to
 *  the window, where useShortcuts listens. */
async function pressMatrixChord(): Promise<void> {
  await browser.execute((mac) => {
    const target = (document.activeElement as HTMLElement | null) ?? document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", {
      key: "M", code: "KeyM", shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true,
    }));
  }, IS_MAC);
}

/** Pull a tile's corner grip by a share of the grid's width and height, the
 *  way a mouse does: down on the grip, moves on the window, up. `hold`
 *  leaves the pointer down so the outline can be checked mid-gesture;
 *  finish with `releaseGrip`. */
async function pullGrip(tabId: string, by: { x: number; y: number }, opts: { hold?: boolean; corner?: string } = {}) {
  await browser.execute((sel, f, hold, corner) => {
    const tile = document.querySelector(sel) as HTMLElement;
    const grip = tile.querySelector(`[data-testid="matrix-tile-resize"][data-corner="${corner}"]`) as HTMLElement;
    const grid = tile.closest('[data-testid="matrix-grid"]') as HTMLElement;
    const g = grip.getBoundingClientRect();
    const x0 = g.left + g.width / 2, y0 = g.top + g.height / 2;
    const fire = (type: string, x: number, y: number, node: EventTarget) => node.dispatchEvent(new PointerEvent(type, {
      clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerType: "mouse", bubbles: true, cancelable: true,
    }));
    fire("pointerdown", x0, y0, grip);
    const x1 = x0 + f.x * grid.clientWidth, y1 = y0 + f.y * grid.clientHeight;
    for (let i = 1; i <= 4; i++) fire("pointermove", x0 + (x1 - x0) * i / 4, y0 + (y1 - y0) * i / 4, window);
    (window as any).__gripEnd = { x: x1, y: y1 };
    if (!hold) fire("pointerup", x1, y1, window);
  }, TILE(tabId), by, !!opts.hold, opts.corner ?? "br");
}

const LINE = (axis: "cols" | "rows", i = 0) => `[data-testid="matrix-line"][data-axis="${axis}"][data-index="${i}"]`;

/** Drag the first segment of a line by a share of the grid's width (cols)
 *  or height (rows). Finish a `hold` with `releaseGrip`. */
async function pullLine(axis: "cols" | "rows", by: number, opts: { hold?: boolean } = {}) {
  await browser.execute((sel, ax, f, hold) => {
    const line = document.querySelector(sel) as HTMLElement;
    const grid = line.closest('[data-testid="matrix-grid"]') as HTMLElement;
    const r = line.getBoundingClientRect();
    const x0 = r.left + r.width / 2, y0 = r.top + Math.min(r.height / 2, 40);
    const fire = (type: string, x: number, y: number, node: EventTarget) => node.dispatchEvent(new PointerEvent(type, {
      clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerType: "mouse", bubbles: true, cancelable: true,
    }));
    fire("pointerdown", x0, y0, line);
    const x1 = ax === "cols" ? x0 + f * grid.clientWidth : x0;
    const y1 = ax === "rows" ? y0 + f * grid.clientHeight : y0;
    for (let i = 1; i <= 4; i++) fire("pointermove", x0 + (x1 - x0) * i / 4, y0 + (y1 - y0) * i / 4, window);
    (window as any).__gripEnd = { x: x1, y: y1 };
    if (!hold) fire("pointerup", x1, y1, window);
  }, LINE(axis), axis, by, !!opts.hold);
}

const tileWidth = (tabId: string) =>
  browser.execute((sel) => Math.round(document.querySelector(sel)!.getBoundingClientRect().width), TILE(tabId));

const releaseGrip = (type: "pointerup" | "pointercancel" = "pointerup") => browser.execute((t) => {
  const { x, y } = (window as any).__gripEnd;
  window.dispatchEvent(new PointerEvent(t, { clientX: x, clientY: y, button: 0, pointerType: "mouse", bubbles: true }));
}, type);

const tileSpan = (tabId: string) =>
  browser.execute((sel) => document.querySelector<HTMLElement>(sel)?.dataset.span ?? null, TILE(tabId));

/** A tile's size in fields of the grid, read off the layout, not the store. */
const tileFields = (tabId: string) => browser.execute((sel) => {
  const tile = document.querySelector(sel) as HTMLElement;
  const grid = tile.closest('[data-testid="matrix-grid"]') as HTMLElement;
  const cs = getComputedStyle(grid);
  const cols = cs.gridTemplateColumns.split(" ").length;
  const gap = parseFloat(cs.columnGap) || 0;
  const field = (grid.clientWidth - gap * (cols - 1)) / cols;
  const r = tile.getBoundingClientRect();
  return { w: Math.round((r.width + gap) / (field + gap)), cols };
}, TILE(tabId));

const mainTabId = (taskId: string) =>
  browser.execute(
    (id) => ((window.__termic!.useApp.getState().tabs[id] ?? []).find((t: any) => t.is_default) ?? {}).id as string,
    taskId,
  );

/** Is this terminal's host inside a matrix tile right now (or its task)? */
const hostIsIn = (tabId: string) =>
  browser.execute((id) => {
    const host = document.querySelector(`[data-terminal-host="${id}"]`);
    if (!host) return "missing";
    if (host.closest('[data-testid="matrix-tile"]')) return "tile";
    if (host.closest("[data-task-id]")) return "task";
    return "elsewhere";
  }, tabId);

describe("matrix view", () => {
  let a = "";
  let b = "";
  let aTab = "";
  let bTab = "";

  const MARK = (taskId: string) => `[data-sidebar-task-id="${taskId}"] [data-testid="matrix-mark"]`;
  const markState = (taskId: string) =>
    browser.execute((sel) => document.querySelector(sel)?.getAttribute("data-state") ?? null, MARK(taskId));
  const activeBoard = () => browser.execute(() => {
    const m = window.__termic!.useMatrix.getState();
    return m.boards.find((x: any) => x.id === m.activeBoardId) ?? null;
  });
  /** What the sidebar shows as selected: task rows and tab rows. */
  const litRows = () => browser.execute(() => [
    ...[...document.querySelectorAll("[data-sidebar-task-id][data-selected]")].map(e => `task:${e.getAttribute("data-sidebar-task-id")}`),
    ...[...document.querySelectorAll('[data-testid="sidebar-tab-row"][data-active]')].map(e => `tab:${e.getAttribute("data-sidebar-tab-id")}`),
  ]);
  const click = (sel: string) => browser.execute((q) => (document.querySelector(q) as HTMLElement).click(), sel);

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    // Start from no boards: an earlier run that died half way may have left some.
    await browser.execute(() => {
      const m = window.__termic!.useMatrix.getState();
      for (const board of [...m.boards]) m.deleteBoard(board.id);
    });
    a = await openTask("matrix-a", true);
    await waitForAgentReady(a);
    b = await openTask("matrix-b", true);
    await waitForAgentReady(b);
    aTab = await mainTabId(a);
    bTab = await mainTabId(b);
    await browser.execute(() => {
      const app = window.__termic!.useApp.getState();
      const proj = app.projects.find((p: any) => p.name === "fixture-repo");
      app.setProjectCollapsed(proj.id, false);
    });
  });

  after(async () => {
    await dismissOverlays();
    // Boards are localStorage state on the shared e2e profile: leave none.
    await browser.execute(() => {
      const m = window.__termic!.useMatrix.getState();
      for (const board of [...m.boards]) m.deleteBoard(board.id);
    });
    for (const id of [a, b]) if (id) await archiveTask(id);
  });

  it("the shortcut opens the matrix with no built-in board, and goes back to the task", async () => {
    await ensureActiveTask(a);
    await pressMatrixChord();
    await waitVisible('[data-testid="matrix-view"]');
    await waitVisible('[data-testid="matrix-no-board"]');
    expect(await browser.execute(() => document.querySelectorAll('[data-testid="matrix-tile"]').length)).toBe(0);
    // Nothing to mark against yet, so the sidebar draws no marks.
    expect(await browser.execute(() => document.querySelectorAll('[data-testid="matrix-mark"]').length)).toBe(0);
    await snap("matrix-no-board.png");

    await pressMatrixChord();
    await waitGone('[data-testid="matrix-view"]');
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(a);
    expect(await hostIsIn(aTab)).toBe("task");
  });

  it("the sidebar marks show what the board holds, and add and remove", async () => {
    await pressMatrixChord();
    await click('[data-testid="matrix-first-board"]');
    await waitVisible('[data-testid="matrix-empty"]');
    // Present but transparent: an unticked mark only shows on row hover,
    // which WebDriver cannot produce, so wait on presence, not visibility.
    await browser.waitUntil(async () => (await markState(a)) === "none",
      { timeout: 5_000, timeoutMsg: "the sidebar drew no mark for a task while a board was open" });
    expect(await browser.execute((sel) => getComputedStyle(document.querySelector(sel)!).opacity, MARK(a))).toBe("0");

    await click(MARK(a));
    await waitVisible(TILE(aTab));
    expect(await markState(a)).toBe("all");
    // And it SHOWS: a ticked mark is opaque without any hover.
    expect(await browser.execute((sel) => getComputedStyle(document.querySelector(sel)!).opacity, MARK(a))).toBe("1");
    expect(await markState(b)).toBe("none");
    // The real terminal moved into the tile, with geometry.
    await browser.waitUntil(async () => (await hostIsIn(aTab)) === "tile",
      { timeout: 5_000, timeoutMsg: "the task's terminal never moved into its tile" });
    const size = await browser.execute((sel) => {
      const r = document.querySelector(sel)!.getBoundingClientRect();
      return { w: r.width, h: r.height };
    }, `${TILE(aTab)} ${HOST(aTab)}`);
    expect(size.w).toBeGreaterThan(50);
    expect(size.h).toBeGreaterThan(50);

    // Ticked off again: the tile goes and the terminal goes home, alive.
    await click(MARK(a));
    await waitGone(TILE(aTab));
    expect(await markState(a)).toBe("none");
    expect(await hostIsIn(aTab)).toBe("task");
    await click(MARK(a));
    await waitVisible(TILE(aTab));
  });

  it("the Add list ticks a task on and off, grouped under its project", async () => {
    await click('[data-testid="matrix-add"]');
    const ROW = (id: string) => `[data-testid="matrix-add-task"][data-task="${id}"]`;
    await waitVisible(ROW(b));
    // a is on the board already and says so; b is not.
    expect(await browser.execute((sel) => document.querySelector(sel)?.getAttribute("data-state"), ROW(a))).toBe("all");
    expect(await browser.execute((sel) => document.querySelector(sel)?.getAttribute("data-state"), ROW(b))).toBe("none");
    await snap("matrix-add-list.png");
    // Sessions go by the title the agent set, as in the sidebar, not the
    // bare "claude" every one of them starts as: the search finds b by it.
    await browser.execute((id, tab) => window.__termic!.useApp.getState().setTabLiveTitle(id, tab, "Kiwi Sorbet (SU-1)"), b, bTab);
    await dismissOverlays();
    await click('[data-testid="matrix-add"]');
    await waitVisible('[data-testid="matrix-add-search"]');
    await setInputValue('[data-testid="matrix-add-search"]', "kiwi sorbet");
    await waitGone(ROW(a));
    await waitVisible(ROW(b));
    await setInputValue('[data-testid="matrix-add-search"]', "");
    await waitVisible(ROW(a));
    await click(`${ROW(b)} button`);
    await browser.waitUntil(() => browser.execute((sel) => document.querySelector(sel)?.getAttribute("data-state") === "all", ROW(b)),
      { timeout: 5_000, timeoutMsg: "picking b in the Add list did not tick it" });
    await waitVisible(TILE(bTab));
    expect(await markState(b)).toBe("all");
    await dismissOverlays();
    // The tile's header names the session the same way.
    expect(await browser.execute((sel) => document.querySelector(sel)?.textContent ?? "", HEADER(bTab))).toContain("Kiwi Sorbet (SU-1)");
    await snap("matrix-board-marks.png");
  });

  it("typing in a tile reaches that session, and focuses the tile", async () => {
    const before = await browser.execute(
      (id, tab) => ((window.__termic!.useApp.getState().tabs[id] ?? []).find((t: any) => t.id === tab)?.lastInputAt ?? 0),
      b, bTab,
    );
    const r = await browser.execute((sel) => {
      const ta = document.querySelector<HTMLTextAreaElement>(`${sel} .xterm-helper-textarea`);
      if (!ta) return "no terminal textarea in the tile";
      ta.focus();
      ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "hello matrix", bubbles: true }));
      for (const type of ["keydown", "keyup"]) {
        ta.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true } as KeyboardEventInit));
      }
      return "ok";
    }, TILE(bTab));
    expect(r).toBe("ok");
    await browser.waitUntil(async () => (await browser.execute(
      (id, tab) => ((window.__termic!.useApp.getState().tabs[id] ?? []).find((t: any) => t.id === tab)?.lastInputAt ?? 0),
      b, bTab,
    )) > before, { timeout: 10_000, timeoutMsg: "the keystrokes typed in the tile never reached the session" });
    await browser.waitUntil(() => browser.execute((sel) =>
      document.querySelector(sel)?.hasAttribute("data-focused") ?? false, TILE(bTab)),
    { timeout: 5_000, timeoutMsg: "the tile typed into never showed as focused" });
    expect(await browser.execute((sel) => document.querySelector(sel)?.hasAttribute("data-focused"), TILE(aTab))).toBe(false);
    // The sidebar lights the focused tile's task the way it lights the active
    // one outside the matrix, and only that one. These tasks hold one session
    // each, so the task row carries it (a tab row would with several).
    await browser.waitUntil(() => litRows().then(r => JSON.stringify(r) === JSON.stringify([`task:${b}`])),
      { timeout: 5_000, timeoutMsg: "the focused tile's task never lit up, alone, in the sidebar" });
  });

  it("in the matrix, clicking a task the board holds goes to its tile instead of leaving", async () => {
    await click(`[data-sidebar-task-id="${a}"]`);
    await browser.waitUntil(() => browser.execute((sel) => document.querySelector(sel)?.hasAttribute("data-focused") ?? false, TILE(aTab)),
      { timeout: 5_000, timeoutMsg: "clicking a's sidebar row did not focus its tile" });
    expect(await browser.execute(() => !!document.querySelector('[data-testid="matrix-view"]'))).toBe(true);
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBeNull();
    // The keyboard is in that tile's terminal, and the sidebar lights a alone.
    expect(await browser.execute((sel) => !!document.activeElement?.closest(sel), TILE(aTab))).toBe(true);
    expect(await browser.execute((sel) => document.querySelector(sel)?.hasAttribute("data-focused"), TILE(bTab))).toBe(false);
    expect(await litRows()).toEqual([`task:${a}`]);
  });

  it("dragging a tile onto another swaps their slots, and the board keeps it", async () => {
    const boardId = (await activeBoard())!.id;
    expect(await tileOrder()).toEqual([aTab, bTab]);
    await pointerDrag(HEADER(aTab), TILE(bTab));
    await browser.waitUntil(async () => JSON.stringify(await tileOrder()) === JSON.stringify([bTab, aTab]),
      { timeout: 5_000, timeoutMsg: "dropping a tile on another did not swap their slots" });
    expect(await browser.execute((id) =>
      window.__termic!.useMatrix.getState().boards.find((x: any) => x.id === id).cells.map((c: any) => c.tabId), boardId))
      .toEqual([bTab, aTab]);
    expect(await hostIsIn(aTab)).toBe("tile");
    expect(await hostIsIn(bTab)).toBe("tile");
    expect(await browser.execute(() => !!document.querySelector("[data-dragging], [data-drop-target]"))).toBe(false);
  });

  it("pulling a tile's corner makes it cover more fields: an outline while pulling, the span on release", async () => {
    const boardId = (await activeBoard())!.id;
    const height = (sel: string) => browser.execute((q) =>
      Math.round(document.querySelector(q)!.getBoundingClientRect().height), sel);
    await pullGrip(aTab, { x: 0, y: 0.5 }, { hold: true });
    await waitVisible('[data-testid="matrix-resize-outline"]');
    expect(await browser.execute(() =>
      document.querySelector('[data-testid="matrix-resize-outline"]')!.textContent)).toBe("1×2");
    // The outline is the tile as it will be (two rows, the grid's full
    // height) and stays inside the grid, so nothing scrolls sideways.
    expect(await browser.execute(() => {
      const o = document.querySelector('[data-testid="matrix-resize-outline"]')!.getBoundingClientRect();
      const grid = document.querySelector('[data-testid="matrix-grid"]') as HTMLElement;
      const g = grid.getBoundingClientRect();
      return o.right <= g.right + 1 && o.bottom <= g.bottom + 1 && grid.parentElement!.scrollWidth <= grid.parentElement!.clientWidth;
    })).toBe(true);
    // Nothing is committed mid-gesture: the tile (and its PTY) keep their size.
    expect(await tileSpan(aTab)).toBe("1x1");
    await snap("matrix-span-pulling.png");
    await releaseGrip();
    await waitGone('[data-testid="matrix-resize-outline"]');
    await browser.waitUntil(async () => (await tileSpan(aTab)) === "1x2",
      { timeout: 5_000, timeoutMsg: "the span did not land on release" });
    expect(await browser.execute((id) =>
      window.__termic!.useMatrix.getState().boards.find((x: any) => x.id === id).spans, boardId))
      .toEqual({ [`${a}:${aTab}`]: { w: 1, h: 2 } });
    // Two rows now: the tall tile covers both, its neighbour one. The
    // terminal lives on in the tall tile and fills it.
    expect(await hostIsIn(aTab)).toBe("tile");
    await browser.waitUntil(async () => (await height(TILE(aTab))) > (await height(TILE(bTab))) * 1.8,
      { timeout: 5_000, timeoutMsg: "the tile does not cover two rows" });
    expect(await height(HOST(aTab))).toBeGreaterThan((await height(TILE(aTab))) * 0.8);
    await snap("matrix-span.png");
  });

  it("every corner has a grip, and the header's buttons keep clear of the top-right one", async () => {
    const corners = await browser.execute((sel) =>
      [...document.querySelectorAll<HTMLElement>(`${sel} [data-testid="matrix-tile-resize"]`)].map(g => g.dataset.corner).sort(), TILE(aTab));
    expect(corners).toEqual(["bl", "br", "tl", "tr"]);
    const gapPx = await browser.execute((sel) => {
      const grip = document.querySelector(`${sel} [data-testid="matrix-tile-resize"][data-corner="tr"]`)!.getBoundingClientRect();
      const remove = document.querySelector(`${sel} [data-testid="matrix-tile-remove"]`)!.getBoundingClientRect();
      return grip.left - remove.right;
    }, TILE(aTab));
    expect(gapPx).toBeGreaterThanOrEqual(10);
    // Hover is not something a synthetic event can hold, so show the grips
    // and buttons for the picture the way hovering does. Inline styles: a
    // <style> element added at runtime never applied here.
    const shown = (sel: string, on: boolean) => browser.execute((q, v) => {
      const els = [...document.querySelectorAll<HTMLElement>(`${q} [data-testid="matrix-tile-resize"]`),
        document.querySelector<HTMLElement>(`${q} [data-testid="matrix-tile-remove"]`)!.closest<HTMLElement>("span")!];
      for (const el of els) {
        if (v) { el.style.setProperty("opacity", "1", "important"); el.style.setProperty("transition", "none", "important"); }
        else { el.style.removeProperty("opacity"); el.style.removeProperty("transition"); }
      }
    }, sel, on);
    await shown(TILE(aTab), true);
    await shown(TILE(bTab), true);
    await browser.waitUntil(() => browser.execute((sel) =>
      [...document.querySelectorAll<HTMLElement>(`${sel} [data-testid="matrix-tile-resize"]`)]
        .every(g => getComputedStyle(g).opacity === "1"), TILE(aTab)),
    { timeout: 3_000, timeoutMsg: "the grips never showed" });
    await snap("matrix-grips.png");
    await shown(TILE(aTab), false);
    await shown(TILE(bTab), false);
  });

  it("a cancelled pull changes nothing, and a double-click on the grip goes back to one field", async () => {
    await pullGrip(aTab, { x: 0.34, y: 0 }, { hold: true });
    await waitVisible('[data-testid="matrix-resize-outline"]');
    await releaseGrip("pointercancel");
    await waitGone('[data-testid="matrix-resize-outline"]');
    expect(await tileSpan(aTab)).toBe("1x2");
    await browser.execute((sel) => document.querySelector(`${sel} [data-testid="matrix-tile-resize"][data-corner="br"]`)!
      .dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), TILE(aTab));
    await browser.waitUntil(async () => (await tileSpan(aTab)) === "1x1",
      { timeout: 5_000, timeoutMsg: "double-click did not reset the span" });
    // (No spans left; WebDriver hands an absent key back as null.)
    expect((await activeBoard())!.spans ?? null).toBeNull();
  });

  it("in a picked grid a tile stops at its edge; the span follows the tile when it moves", async () => {
    const boardId = (await activeBoard())!.id;
    await browser.execute((id) => window.__termic!.useMatrix.getState().setGrid(id, { cols: 2, rows: 2 }), boardId);
    // Pulled two grid widths right: a 2-column grid holds two.
    await pullGrip(aTab, { x: 2, y: 0 });
    await browser.waitUntil(async () => (await tileSpan(aTab)) === "2x1",
      { timeout: 5_000, timeoutMsg: "the span was not clamped to the picked grid" });
    expect(await tileFields(aTab)).toEqual({ w: 2, cols: 2 });
    // Swap the two tiles: the wide one is still wide, in its new slot.
    await pointerDrag(HEADER(bTab), TILE(aTab));
    await browser.waitUntil(async () => JSON.stringify(await tileOrder()) === JSON.stringify([aTab, bTab]),
      { timeout: 5_000, timeoutMsg: "the swap did not happen" });
    expect(await tileSpan(aTab)).toBe("2x1");
    expect(await tileFields(aTab)).toEqual({ w: 2, cols: 2 });
    // The left and top grips pull the other way: b, one field in the second
    // row, grows up and left into two by two.
    await browser.execute((id, cell) => window.__termic!.useMatrix.getState().setSpan(id, cell, null), boardId, { taskId: a, tabId: aTab });
    await browser.waitUntil(async () => (await tileSpan(aTab)) === "1x1", { timeout: 5_000 });
    await pullGrip(bTab, { x: -0.5, y: -0.5 }, { corner: "tl", hold: true });
    await waitVisible('[data-testid="matrix-resize-outline"]');
    expect(await browser.execute(() =>
      document.querySelector('[data-testid="matrix-resize-outline"]')!.textContent)).toBe("2×2");
    await releaseGrip();
    await browser.waitUntil(async () => (await tileSpan(bTab)) === "2x2",
      { timeout: 5_000, timeoutMsg: "the top-left grip did not grow the tile up and left" });
    await browser.execute((id, cell) => window.__termic!.useMatrix.getState().setSpan(id, cell, null), boardId, { taskId: b, tabId: bTab });
    // Leave the board as the next cases expect it.
    await browser.execute((id, cell) => {
      const m = window.__termic!.useMatrix.getState();
      m.setSpan(id, cell, null);
      m.setGrid(id, null);
    }, boardId, { taskId: a, tabId: aTab });
  });

  it("the line between two columns moves on release, sits in the gap, and a double-click evens them out", async () => {
    const boardId = (await activeBoard())!.id;
    await waitVisible(LINE("cols"));
    // In the gap: clear of both tiles, so it never covers a terminal.
    expect(await browser.execute((l, ta, tb) => {
      const r = document.querySelector(l)!.getBoundingClientRect();
      const left = document.querySelector(ta)!.getBoundingClientRect();
      const right = document.querySelector(tb)!.getBoundingClientRect();
      const [first, second] = left.left < right.left ? [left, right] : [right, left];
      return r.left >= first.right - 0.5 && r.right <= second.left + 0.5;
    }, LINE("cols"), TILE(aTab), TILE(bTab))).toBe(true);
    const before = [await tileWidth(aTab), await tileWidth(bTab)];
    await pullLine("cols", 0.2, { hold: true });
    await waitVisible('[data-testid="matrix-line-preview"]');
    // Nothing lands mid-drag.
    expect([await tileWidth(aTab), await tileWidth(bTab)]).toEqual(before);
    await releaseGrip();
    await waitGone('[data-testid="matrix-line-preview"]');
    // By how much depends on the window: on CI's 1024x768 screen with the
    // right panel open the grid is about 400 px, and the right column stops
    // at its 160 px minimum (MIN_TRACK in MatrixView.tsx) well before the
    // pull's 20 %. So: the left grew, the right shrank, and not below that.
    await browser.waitUntil(async () => {
      const [wa, wb] = [await tileWidth(aTab), await tileWidth(bTab)];
      return wa > before[0] + 10 && wb < before[1] - 10;
    }, { timeout: 5_000, timeoutMsg: "the left column did not grow" });
    expect(await tileWidth(bTab)).toBeGreaterThanOrEqual(159);
    const cols = await browser.execute((id) =>
      window.__termic!.useMatrix.getState().boards.find((x: any) => x.id === id).tracks?.cols ?? null, boardId);
    expect(cols).toHaveLength(2);
    expect(cols![0]).toBeGreaterThan(cols![1]);
    // The line is visible on hover only; show it for the picture.
    await browser.execute((sel) => {
      const inner = document.querySelector(sel)!.firstElementChild as HTMLElement;
      inner.style.setProperty("opacity", "1", "important");
      inner.style.setProperty("transition", "none", "important");
    }, LINE("cols"));
    await snap("matrix-lines.png");
    await browser.execute((sel) => document.querySelector(sel)!
      .dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), LINE("cols"));
    await browser.waitUntil(async () => Math.abs((await tileWidth(aTab)) - (await tileWidth(bTab))) <= 1,
      { timeout: 5_000, timeoutMsg: "double-click did not even the columns out" });
    expect((await activeBoard())!.tracks ?? null).toBeNull();
  });

  it("rows move too, and a line stops where a tile spans across it", async () => {
    const boardId = (await activeBoard())!.id;
    await browser.execute((id) => window.__termic!.useMatrix.getState().setGrid(id, { cols: 2, rows: 2 }), boardId);
    await waitVisible(LINE("rows"));
    const height = () => browser.execute((sel) => Math.round(document.querySelector(sel)!.getBoundingClientRect().height), TILE(aTab));
    const before = await height();
    await pullLine("rows", -0.2);
    await browser.waitUntil(async () => (await height()) < before * 0.8,
      { timeout: 5_000, timeoutMsg: "the top row did not shrink" });
    // a spans both columns: the line between them stops in its row.
    await browser.execute((id, cell) => window.__termic!.useMatrix.getState().setSpan(id, cell, { w: 2, h: 1 }), boardId, { taskId: a, tabId: aTab });
    await browser.waitUntil(async () => (await tileSpan(aTab)) === "2x1", { timeout: 5_000 });
    await browser.waitUntil(() => browser.execute((ta) => {
      const t = document.querySelector(ta)!.getBoundingClientRect();
      const segs = [...document.querySelectorAll('[data-testid="matrix-line"][data-axis="cols"]')].map(e => e.getBoundingClientRect());
      return segs.length > 0 && segs.every(r => r.bottom <= t.top + 0.5 || r.top >= t.bottom - 0.5);
    }, TILE(aTab)), { timeout: 5_000, timeoutMsg: "the column line runs through the wide tile" });
    await browser.execute((id, cell) => {
      const m = window.__termic!.useMatrix.getState();
      m.setSpan(id, cell, null);
      m.setTracks(id, "rows", null);
      m.setGrid(id, null);
    }, boardId, { taskId: a, tabId: aTab });
  });

  it("the right panel opens in the matrix for the focused tile's task, and a file from it goes to the task", async () => {
    const PANEL = '[data-testid="right-panel"]';
    const panelTask = () => browser.execute((q) => document.querySelector(q)?.getAttribute("data-panel-task-id") ?? null, PANEL);
    const focusTile = (tabId: string) => browser.execute((sel) =>
      document.querySelector(sel)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })), HEADER(tabId));
    await browser.execute(() => {
      const s = window.__termic!.useApp.getState();
      if (s.rightPanelHidden) s.toggleRightPanel();
    });
    await focusTile(aTab);
    await browser.waitUntil(async () => (await panelTask()) === a,
      { timeout: 5_000, timeoutMsg: "the panel did not show the focused tile's task" });
    await snap("matrix-right-panel.png");
    await focusTile(bTab);
    await browser.waitUntil(async () => (await panelTask()) === b,
      { timeout: 5_000, timeoutMsg: "the panel did not follow the focus to the other tile" });
    // The bar's toggle is there in the matrix and hides and shows it.
    await click('[data-testid="toggle-right-panel"]');
    await waitGone(PANEL);
    await click('[data-testid="toggle-right-panel"]');
    await waitVisible(PANEL);
    // A file opened from the panel has no tile to show it, so it goes to the task.
    const ROW = `${PANEL} [data-path="README.md"]`;
    await waitVisible(ROW);
    await click(ROW);
    await browser.waitUntil(async () => browser.execute((id) => {
      const s = window.__termic!.useApp.getState();
      const tab = (s.tabs[id] ?? []).find((x: any) => x.id === s.activeTab[id]);
      return s.activeTaskId === id && tab?.type === "edit";
    }, b), { timeout: 5_000, timeoutMsg: "opening a file from the panel did not go to its task" });
    // Back to the matrix, leaving b's tabs as the next cases expect them.
    await browser.execute((id) => {
      const s = window.__termic!.useApp.getState();
      for (const x of (s.tabs[id] ?? []).filter((t: any) => t.type === "edit")) s.closeTab(id, x.id);
    }, b);
    await pressMatrixChord();
    await waitVisible(TILE(aTab));
  });

  it("a tile's remove takes it off and hands the terminal back alive", async () => {
    await browser.execute((sel) =>
      (document.querySelector(`${sel} [data-testid="matrix-tile-remove"]`) as HTMLElement).click(), TILE(bTab));
    await waitGone(TILE(bTab));
    expect(await hostIsIn(bTab)).toBe("task");
    expect(await markState(b)).toBe("none");
  });

  it("a session stopped while on a board says so, and Start brings its terminal back", async () => {
    await click(MARK(b));
    await waitVisible(TILE(bTab));
    await browser.waitUntil(async () => (await hostIsIn(bTab)) === "tile",
      { timeout: 5_000, timeoutMsg: "b's terminal never moved into its tile" });

    await browser.execute((id) => window.__termic!.useApp.getState().stopTask(id), b);
    // Not restarted behind the user's back: the tile waits for Start.
    await waitVisible(`${TILE(bTab)} [data-testid="matrix-tile-start"]`);
    expect(await browser.execute((id) => window.__termic!.useApp.getState().mountedTasks.has(id), b)).toBe(false);

    await browser.execute((sel) =>
      (document.querySelector(`${sel} [data-testid="matrix-tile-start"]`) as HTMLElement).click(), TILE(bTab));
    await browser.waitUntil(async () => (await hostIsIn(bTab)) === "tile",
      { timeout: 20_000, timeoutMsg: "Start never put a live terminal back in the tile" });
    await waitForAgentReady(b);
  });

  // TerminalPane renders the exited banner (and the sudo and shell rc ones)
  // as a sibling BEFORE the terminal, so React inserts it with
  // insertBefore(banner, <the terminal's slot>). When that slot was the very
  // node a tile borrows, the insert threw NotFoundError and took MainArea
  // down with it. The tile now borrows an inner node.
  it("an agent that exits while its terminal sits in a tile shows the exited banner, and MainArea stays up", async () => {
    expect(await hostIsIn(bTab)).toBe("tile");
    // Out of the resume window first. Start just respawned this session, and
    // an agent that dies within RESUME_FAILURE_MS (2 s) of a resume spawn
    // with a non-zero code is taken for a failed resume: TerminalPane starts
    // a fresh session silently and shows no banner. Here the fake agent's
    // trap ends it with 0 on SIGTERM, so that never fired; on Windows the
    // kill ends it with a non-zero code, and the banner never came. A
    // `kill -9` straight after Start reproduces that on macOS; 2.5 s after
    // the first paint, the same kill shows the banner.
    await browser.waitUntil(() => browser.execute((id, tab) => {
      const live = window.__termic!.useApp.getState().tabs[id].find((x: any) => x.id === tab);
      return !!live?.firstOutputAt && Date.now() - live.firstOutputAt > 2_500;
    }, b, bTab), { timeout: 15_000, timeoutMsg: "the restarted session never painted" });
    // SETUP: the app's own kill IPC, the one closing a tab uses.
    await browser.execute(async (id, tab) => {
      const t = window.__termic!;
      const live = t.useApp.getState().tabs[id].find((x: any) => x.id === tab);
      await t.invoke("pty_kill", { ptyId: live.ptyId });
    }, b, bTab);
    const banner = (id: string) => browser.execute((tab) =>
      [...document.querySelectorAll(`[data-tab-id="${tab}"] span`)].some(s => /exited\.$/.test(s.textContent ?? "")), id);
    await browser.waitUntil(() => banner(bTab),
      { timeout: 10_000, timeoutMsg: "the exited banner never appeared on the borrowed session's pane" });
    // MainArea is still there (its error boundary would have replaced the
    // whole view, grid included) and the terminal is still in its tile.
    expect(await browser.execute(() => !!document.querySelector('[data-testid="matrix-grid"]'))).toBe(true);
    expect(await browser.execute((id) => !!document.querySelector(`[data-task-id="${id}"]`), b)).toBe(true);
    expect(await hostIsIn(bTab)).toBe("tile");
    await snap("matrix-exited-borrowed.png");

    // The banner's Restart brings the agent back in the tile.
    await browser.execute((tab) => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>(`[data-tab-id="${tab}"] button`)]
        .find(x => /^Restart /.test((x.textContent ?? "").trim()));
      btn!.click();
    }, bTab);
    await browser.waitUntil(async () => !(await banner(bTab)),
      { timeout: 10_000, timeoutMsg: "Restart never cleared the exited banner" });
    await waitForAgentReady(b);
    expect(await hostIsIn(bTab)).toBe("tile");
  });

  // The "terminal elsewhere" overlay is `absolute inset-0` inside the host.
  // In the task the pane is its containing block; in a tile it has to be the
  // slot the host sits in, or the overlay covers the tile's header too.
  it("a borrowed terminal another screen took shows its overlay over the terminal, not the tile's header", async () => {
    expect(await hostIsIn(bTab)).toBe("tile");
    // SETUP: the event Rust sends when another viewer sizes the PTY.
    await browser.execute(async (id, tab) => {
      const t = window.__termic!;
      const live = t.useApp.getState().tabs[id].find((x: any) => x.id === tab);
      await t.invoke("plugin:event|emit_to", {
        target: { kind: "Webview", label: "main" },
        event: "termic://pty-resized",
        payload: { ptyId: live.ptyId, cols: 40, rows: 12, by: "My iPhone", byKind: "phone" },
      });
    }, b, bTab);
    const OVERLAY = `${TILE(bTab)} [data-testid="terminal-elsewhere"]`;
    await waitVisible(OVERLAY);
    const geo = await browser.execute((tile, overlay) => {
      const r = (el: Element) => { const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right) }; };
      const o = document.querySelector(overlay)!;
      return {
        overlay: r(o),
        header: r(document.querySelector(`${tile} [data-testid="matrix-tile-header"]`)!),
        slot: r(o.closest("[data-terminal-host]")!.parentElement!),
      };
    }, TILE(bTab), OVERLAY);
    expect(geo.overlay.top).toBeGreaterThanOrEqual(geo.header.bottom);
    expect(geo.overlay).toEqual(geo.slot);
    await snap("matrix-elsewhere-borrowed.png");

    // Continue here takes the size back and lifts it.
    await click(`${OVERLAY} [data-testid="terminal-continue-here"]`);
    await waitGone(OVERLAY, 15_000);
  });

  it("Create matrix on a task builds a board of its sessions", async () => {
    const before = await browser.execute(() => window.__termic!.useMatrix.getState().boards.length);
    await browser.execute(() => window.__termic!.useApp.getState().setView("dashboard"));
    await ensureActiveTask(a);
    await browser.execute((id) => {
      const el = document.querySelector(`[data-sidebar-task-row="${id}"] [data-testid="task-menu-trigger"]`) as HTMLElement;
      const opts = { bubbles: true, pointerType: "mouse", button: 0 } as any;
      el.dispatchEvent(new PointerEvent("pointerdown", opts));
      el.dispatchEvent(new PointerEvent("pointerup", opts));
      el.click();
    }, a);
    await waitVisible('[role="menu"] [data-testid="task-create-matrix"]');
    await click('[role="menu"] [data-testid="task-create-matrix"]');
    await waitVisible('[data-testid="matrix-view"]');
    await waitVisible(TILE(aTab));
    const board = await activeBoard();
    expect(board?.cells).toEqual([{ taskId: a, tabId: aTab }]);
    expect(await browser.execute(() => window.__termic!.useMatrix.getState().boards.length)).toBe(before + 1);
    expect(await browser.execute((sel) => !!document.querySelector(sel), TILE(bTab))).toBe(false);
    expect(await markState(a)).toBe("all");
    expect(await markState(b)).toBe("none");
  });

  it("Add all, Empty grid, and deleting lands on the neighbouring board", async () => {
    const created = (await activeBoard())!.id;
    await click('[data-testid="matrix-add-all"]');
    await waitVisible(TILE(bTab));
    await click('[data-testid="matrix-clear"]');
    await waitVisible('[data-testid="matrix-empty"]');
    expect(await hostIsIn(aTab)).toBe("task");

    // The active tab's × is always on show, like a task's.
    await click(`[data-testid="matrix-board-${created}"] [data-testid="matrix-board-close"]`);
    await waitGone(`[data-testid="matrix-board-${created}"]`);
    // The first board is still there and comes to the front.
    await waitVisible(TILE(aTab));
    expect((await activeBoard())?.id).not.toBe(created);
  });

  it("board tabs reorder by drag and close by their ×, the sidebar light following the board", async () => {
    const home = (await activeBoard())!.id;
    const ids = () => browser.execute(() => window.__termic!.useMatrix.getState().boards.map((x: any) => x.id as string));
    const [x, y]: string[] = await browser.execute(() => {
      const m = window.__termic!.useMatrix.getState();
      return [m.createBoard("Drag X") as string, m.createBoard("Drag Y") as string];
    });
    await waitVisible(`[data-testid="matrix-board-${y}"]`);
    const start = await ids();
    // Dropped on a tab, the dragged one takes that tab's place.
    const want = start.filter((i: string) => i !== y);
    want.splice(start.indexOf(home), 0, y);
    await pointerDrag(`[data-testid="matrix-board-${y}"]`, `[data-testid="matrix-board-${home}"]`);
    await browser.waitUntil(async () => JSON.stringify(await ids()) === JSON.stringify(want),
      { timeout: 5_000, timeoutMsg: "dropping a board tab on another did not move it there" });
    expect(await browser.execute(() => !!document.querySelector("[data-matrix-board][data-drop-target]"))).toBe(false);
    // The drop is not also a click: the board in front stays the dragged one.
    expect((await activeBoard())?.id).toBe(y);

    // An empty board has no tile, so nothing in the sidebar is lit.
    expect(await litRows()).toEqual([]);

    // A tab that is not in front hides its × until hovered; it still closes.
    await browser.execute((id) => (document.querySelector(`[data-testid="matrix-board-${id}"] [data-testid="matrix-board-close"]`) as HTMLElement).click(), x);
    await waitGone(`[data-testid="matrix-board-${x}"]`);
    expect((await activeBoard())?.id).toBe(y);
    await click(`[data-testid="matrix-board-${y}"] [data-testid="matrix-board-close"]`);
    await waitGone(`[data-testid="matrix-board-${y}"]`);
    expect(await ids()).toEqual(start.filter((i: string) => i !== x && i !== y));
    await click(`[data-testid="matrix-board-${home}"]`);
    await waitVisible(TILE(aTab));
  });

  it("a task the board does not hold leaves the matrix; the nav button toggles back, its icon following", async () => {
    const navIcon = () => browser.execute(() => {
      const svg = document.querySelector('[data-testid="nav-matrix"] svg');
      return svg?.classList.contains("lucide-square") ? "square" : svg?.classList.contains("lucide-grid2x2") || svg?.classList.contains("lucide-grid-2x2") ? "grid" : svg?.getAttribute("class");
    });
    const home = (await activeBoard())!.id;
    const empty = await browser.execute(() => window.__termic!.useMatrix.getState().createBoard("Nothing on it") as string);
    await waitVisible('[data-testid="matrix-empty"]');
    expect(await navIcon()).toBe("square");

    await click(`[data-sidebar-task-id="${a}"]`);
    await waitGone('[data-testid="matrix-view"]');
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(a);
    expect(await navIcon()).toBe("grid");

    await click('[data-testid="nav-matrix"]');
    await waitVisible('[data-testid="matrix-view"]');
    expect(await navIcon()).toBe("square");
    await click('[data-testid="nav-matrix"]');
    await waitGone('[data-testid="matrix-view"]');
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(a);
    expect(await navIcon()).toBe("grid");

    // The chord and the button are one toggle: the icon follows either.
    await pressMatrixChord();
    await waitVisible('[data-testid="matrix-view"]');
    expect(await navIcon()).toBe("square");

    await browser.execute((id, back) => {
      const m = window.__termic!.useMatrix.getState();
      m.deleteBoard(id);
      m.setActiveBoard(back);
    }, empty, home);
    await waitVisible(TILE(aTab));
  });

  it("the back arrow leaves for the task the matrix was opened from", async () => {
    await click('[data-testid="matrix-back"]');
    await waitGone('[data-testid="matrix-view"]');
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(a);
    expect(await hostIsIn(aTab)).toBe("task");
  });

  it("the lines are there right after the chord opens the matrix from a task", async () => {
    // A fresh mount once measured before the grid's ref was set, and with
    // nothing changing afterwards, never measured again: no lines at all.
    await browser.execute((cells) => {
      const m = window.__termic!.useMatrix.getState();
      for (const bd of [...m.boards]) m.deleteBoard(bd.id);
      m.createBoard("Lines", cells);
    }, [{ taskId: a, tabId: aTab }, { taskId: b, tabId: bTab }]);
    for (let round = 0; round < 2; round++) {
      await browser.execute((id) => window.__termic!.useApp.getState().setActiveTask(id), a);
      await waitGone('[data-testid="matrix-view"]');
      await pressMatrixChord();
      await waitVisible(TILE(bTab));
      await browser.waitUntil(() => browser.execute((sel) => {
        const line = document.querySelector(sel);
        if (!line) return false;
        const r = line.getBoundingClientRect();
        return document.elementFromPoint(r.left + r.width / 2, r.top + 40)?.closest('[data-testid="matrix-line"]') === line;
      }, LINE("cols")), { timeout: 3_000, timeoutMsg: `round ${round}: no line to grab after the chord` });
    }
  });

  // Last: it leaves task b with a dozen more sessions.
  it("Add all stops at the live-tile cap and says so, and every tile it put up draws", async () => {
    // MAX_LIVE_TILES in src/store/matrix.ts: WebKit keeps 16 WebGL contexts
    // per process, and every tile is a live terminal with its own.
    const CAP = 12;
    const extra = await browser.execute((t, n) => {
      const app = window.__termic!.useApp.getState();
      return Array.from({ length: n }, (_, i) => {
        const tab = { id: crypto.randomUUID(), type: "terminal", cli: "fakeagent", title: `Extra ${i + 1}` };
        app.addTab(t, tab as never, { focus: false });
        return tab.id;
      });
    }, b, CAP);
    await browser.waitUntil(() => browser.execute((t, ids) => {
      const tabs = window.__termic!.useApp.getState().tabs[t] ?? [];
      return ids.every((x: string) => !!tabs.find((y: any) => y.id === x)?.ptyId);
    }, b, extra), { timeout: 60_000, timeoutMsg: "the extra sessions never spawned" });

    await browser.execute(() => {
      window.__termic!.useUI.setState({ toasts: [] });
      window.__termic!.useMatrix.getState().createBoard("Cap");
    });
    await waitVisible('[data-testid="matrix-empty"]');
    await click('[data-testid="matrix-add-all"]');
    // The card's text, not its visibility: the toast's entry animation can
    // sit on its first frame in the occluded e2e window (see waitVisible).
    await browser.waitUntil(() => browser.execute(() =>
      [...document.querySelectorAll('[data-testid="toast"]')].some(e => (e.textContent ?? "").includes("This matrix is full"))),
    { timeout: 5_000, timeoutMsg: "no full-board notice" });
    expect(await browser.execute(() =>
      window.__termic!.useUI.getState().toasts.filter((t: any) => t.kind === "warning").length)).toBe(1);

    await browser.waitUntil(async () =>
      (await browser.execute(() => document.querySelectorAll('[data-testid="matrix-tile"]').length)) === CAP,
    { timeout: 10_000, timeoutMsg: "the board did not fill to the cap" });
    expect((await activeBoard())!.cells).toHaveLength(CAP);

    // The reviewer's 24 sessions left 9 tiles blank after 8 s: contexts lost
    // to the cap. Under it, every tile keeps a live one.
    await browser.pause(8_000);
    const blank = await browser.execute(() =>
      [...document.querySelectorAll<HTMLElement>('[data-testid="matrix-tile"]')].filter(tile => {
        const gls = [...tile.querySelectorAll("canvas")]
          .map(c => c.getContext("webgl2") as WebGL2RenderingContext | null)
          .filter((g): g is WebGL2RenderingContext => !!g);
        return gls.length === 0 || gls.some(g => g.isContextLost());
      }).map(tile => tile.dataset.matrixTabId));
    expect(blank).toEqual([]);
    await snap("matrix-full.png");
  });
});
