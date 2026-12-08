// The Matrix: sessions side by side as live terminal tiles, on named boards
// (tabs along the top), each one the user built: by hand (+, Add, the sidebar
// marks) or from a sidebar "Create matrix". There is no built-in "every
// session" board; that grid got unreadable fast.
//
// A tile does not render a terminal. It borrows the one the session's
// TerminalPane already owns (lib/matrixHosts.ts), so typing, paste, links and
// the PTY's size all behave exactly as in the task, with no second PTY. The
// task's own view sits display:none underneath while the matrix is up (it is
// the MainArea overlay, shown with no active task), and the host goes back
// into it when the tile unmounts.
//
// Board data (which sessions, grid, dim) lives in store/matrix.ts.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Check, CircleMinus, Eraser, Eye, Grid2x2, Maximize2, Moon, Plus, X } from "lucide-react";
import { useApp, type AppState } from "@/store/app";
import { usePrefs } from "@/store/prefs";
import {
  MAX_GRID, MAX_LIVE_TILES, addAllAwake, addTaskToBoard, autoGrid, cellKey, closeMatrix, isMatrixSession, moveKey,
  moveTrackLine, openSessionInTask, removeTaskFromBoard, sessionsOf, spanOf, toggleSession, trackWeights, useMatrix, useMatrixPanelTaskId, wakeTask,
  type MatrixBoard, type MatrixCell, type MatrixGrid, type MatrixSpan,
} from "@/store/matrix";
import { borrowHost, setMatrixFocus, subscribeTerminalHosts, terminalHost } from "@/lib/matrixHosts";
import { taskLabel } from "@/lib/taskLabel";
import { i18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Tip } from "@/components/ui/Tooltip";
import { PopoverRoot, PopoverTrigger, PopoverContent } from "@/components/ui/Popover";
import { ContextMenuRoot, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuLabel } from "@/components/ui/ContextMenu";
import { StateDot, type WorkDot } from "@/components/task/RaceBoard";
import type { TerminalTab } from "@/lib/types";
import { formatTerminalTitle } from "@/lib/terminalTitle";
import { resolveIconId } from "@/icons/cli";

/** A session's name as its sidebar row shows it: the title the agent set
 *  (what tells a dozen "claude" sessions apart), unless the user named it. */
function sessionTitle(s: AppState, tab: TerminalTab, workingIndicator: boolean): string {
  const raw = tab.customTitle ? tab.title : (tab.liveTitle || tab.title);
  return formatTerminalTitle(raw, resolveIconId(tab.cli, s.agents), workingIndicator);
}

/** Which of `cells` resolve to a live tab, as a string for the same reason. */
function liveKey(s: AppState, cells: readonly MatrixCell[]): string {
  let out = "";
  for (const c of cells) {
    const task = s.tasks.find(t => t.id === c.taskId);
    if (!task || task.archived) continue;
    if (!(s.tabs[c.taskId] ?? []).some(t => t.id === c.tabId)) continue;
    out += `${cellKey(c)},`;
  }
  return out;
}

const parseKey = (k: string): MatrixCell[] =>
  k.split(",").filter(Boolean).map(p => {
    const i = p.indexOf(":");
    return { taskId: p.slice(0, i), tabId: p.slice(i + 1) };
  });

export function MatrixView() {
  const { t } = useTranslation("panels");
  const boards = useMatrix(s => s.boards);
  const activeBoardId = useMatrix(s => s.activeBoardId);
  const dim = useMatrix(s => s.dim);
  const board = boards.find(b => b.id === activeBoardId) ?? null;

  // Which cells resolve to a live tab, as a string so this re-renders when
  // that SET changes, not on every tab write (docs/performance.md, trap 8).
  const storedCells = board?.cells;
  const boardKey = useApp(s => (storedCells ? liveKey(s, storedCells) : ""));
  const cells = useMemo(() => parseKey(boardKey), [boardKey]);

  // A built board names sessions that may be asleep (a relaunch, a stopped
  // task): wake them, which is what showing them means. Then drop the cells
  // whose tab is gone for good (closed since), now that the tabs are known.
  useEffect(() => {
    if (!board) return;
    const ids = [...new Set(board.cells.map(c => c.taskId))];
    for (const id of ids) wakeTask(id);
    const st = useApp.getState();
    useMatrix.getState().pruneBoard(board.id, c => {
      const task = st.tasks.find(x => x.id === c.taskId);
      if (!task || task.archived) return false;
      return (st.tabs[c.taskId] ?? []).some(x => x.id === c.tabId);
    });
  }, [board]);

  const grid: MatrixGrid = board?.grid ?? null;
  const spans = board?.spans;
  const { cols, rows } = grid ?? autoGrid(cells.length, cells.map(c => spanOf({ spans }, c)));
  const colW = trackWeights(board, "cols", cols);
  const rowW = trackWeights(board, "rows", rows);
  const rowSum = rowW.reduce((a, b) => a + b, 0);

  const focused = useMatrix(s => s.focus);
  const setFocus = (c: MatrixCell | null) => {
    setMatrixFocus(c);
    useMatrix.setState({ focus: c });
  };
  useEffect(() => () => setFocus(null), []);
  // A tile that left the screen (another board, removed, closed) no longer
  // holds the keyboard, so it stops lighting up its sidebar row.
  const focusedKey = focused && `,${boardKey}`.includes(`,${cellKey(focused)},`) ? cellKey(focused) : null;
  useEffect(() => { if (focused && !focusedKey) setFocus(null); }, [focused, focusedKey]);
  const focusCell = (c: MatrixCell) => setFocus(c);

  // The right panel shows the focused tile's task here (App.tsx). A file or
  // diff opened from it becomes that task's active tab, which no tile can
  // show, so it goes to the task instead of opening somewhere unseen.
  // Terminal tabs are left alone: a tile already shows those.
  const panelTaskId = useMatrixPanelTaskId();
  useEffect(() => {
    if (!panelTaskId) return;
    let prev = useApp.getState().activeTab[panelTaskId];
    return useApp.subscribe(s => {
      const id = s.activeTab[panelTaskId];
      if (id === prev) return;
      prev = id;
      const tab = (s.tabs[panelTaskId] ?? []).find(x => x.id === id);
      if (tab && tab.type !== "terminal") s.setActiveTask(panelTaskId);
    });
  }, [panelTaskId]);

  // Drag a tile by its header onto another to take that slot. Pointer events,
  // not HTML5 drag: WKWebView's native drag is unreliable and Tauri takes it
  // for file drops (every drag in the app works this way). The window gets
  // the moves, so the gesture survives the pointer leaving the header.
  const [drag, setDrag] = useState<{ key: string; dx: number; dy: number; over: string | null } | null>(null);
  const cellsRef = useRef(cells);
  cellsRef.current = cells;
  const startDrag = (key: string, e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    const sx = e.clientX, sy = e.clientY;
    let active = false;
    let over: string | null = null;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!active && Math.hypot(dx, dy) < 5) return;
      if (!active) {
        active = true;
        document.body.style.userSelect = "none";
      }
      over = null;
      for (const el of document.elementsFromPoint(ev.clientX, ev.clientY)) {
        const k = (el as HTMLElement).closest?.("[data-matrix-key]")?.getAttribute("data-matrix-key");
        if (k && k !== key) { over = k; break; }
      }
      setDrag({ key, dx, dy, over });
    };
    const end = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      document.body.style.userSelect = "";
      setDrag(null);
      const boardId = useMatrix.getState().activeBoardId;
      if (!active || !over || !boardId || ev.type === "pointercancel") return;
      useMatrix.getState().setOrder(boardId, moveKey(cellsRef.current.map(cellKey), key, over));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  // Pull a tile's corner to make it cover more fields (or fewer). The tile
  // keeps its size while the pointer moves and an outline shows the fields
  // it will cover; the span lands on release, so the terminal refits (and
  // its PTY resizes) once, not at every field the pointer crosses.
  const gridRef = useRef<HTMLDivElement>(null);
  // The same element as state, for TrackLines: a child's layout effect runs
  // before its parent's ref is attached, so on a fresh mount it would read
  // null from the ref, bail, and (nothing else changing) never measure.
  const [gridEl, setGridEl] = useState<HTMLDivElement | null>(null);
  const attachGrid = useCallback((el: HTMLDivElement | null) => {
    gridRef.current = el;
    setGridEl(el);
  }, []);
  const [resize, setResize] = useState<{ key: string; span: MatrixSpan; left: number; top: number; width: number; height: number } | null>(null);
  const startResize = (cell: MatrixCell, corner: GripCorner, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const gridEl = gridRef.current;
    const tile = (e.currentTarget as HTMLElement).closest<HTMLElement>("[data-matrix-key]");
    const boardId = useMatrix.getState().activeBoardId;
    if (!gridEl || !tile || !boardId) return;
    const key = cellKey(cell);
    const g = gridEl.getBoundingClientRect();
    const r = tile.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(gridEl).columnGap) || 0;
    const from = spanOf(useMatrix.getState().boards.find(b => b.id === boardId), cell);
    // One field's size, from the tile itself: the rows of an automatic grid
    // are not a fixed fraction of anything the pointer could measure.
    const fw = (r.width - gap * (from.w - 1)) / from.w;
    const fh = (r.height - gap * (from.h - 1)) / from.h;
    // A picked grid is what the user asked to see, so a tile stays in it.
    // An automatic one grows to fit the tile.
    const maxW = grid ? grid.cols : MAX_GRID;
    const maxH = grid ? grid.rows : MAX_GRID;
    // How far the pointer moves per field. A picked grid's field. An
    // automatic grid's fields can be the whole screen (one row of two), and
    // the corner sits at its edge, so a step there is the field the grid
    // would have with one more row or column, never more.
    const stepW = grid ? fw : Math.min(fw, (g.width - gap * cols) / (cols + 1));
    const stepH = grid ? fh : Math.min(fh, (gridEl.clientHeight - gap * rows) / (rows + 1));
    // Every corner pulls outward: right and down grow from the right and
    // bottom corners, left and up from the left and top ones.
    const sxSign = corner[1] === "l" ? -1 : 1;
    const sySign = corner[0] === "t" ? -1 : 1;
    const sx = e.clientX, sy = e.clientY;
    const fit = (from: number, d: number, step: number, max: number) =>
      Math.max(1, Math.min(max, from + Math.round(d / (step + gap))));
    let span = from;
    // The outline shows the tile as it will be, in the grid it will be in:
    // an automatic grid re-flows around a bigger tile (one row of two
    // becomes two rows), so the fields measured above are not the ones it
    // lands in. Kept inside the grid's box, so its label stays in view.
    const spansNow = useMatrix.getState().boards.find(b => b.id === boardId)?.spans;
    const show = (sp: MatrixSpan) => {
      const res = grid ?? autoGrid(cellsRef.current.length,
        cellsRef.current.map(c => (cellKey(c) === key ? sp : spanOf({ spans: spansNow }, c))));
      const gw = gridEl.clientWidth, gh = gridEl.clientHeight;
      const w = Math.min(sp.w, res.cols), h = Math.min(sp.h, res.rows);
      const cw = (gw - gap * (res.cols - 1)) / res.cols;
      const ch = (gh - gap * (res.rows - 1)) / res.rows;
      const width = w * cw + (w - 1) * gap, height = h * ch + (h - 1) * gap;
      // Anchored at the corner opposite the grip, so it grows the way the
      // pointer pulls.
      const x0 = sxSign < 0 ? r.right - g.left - width : r.left - g.left;
      const y0 = sySign < 0 ? r.bottom - g.top - height : r.top - g.top;
      const left = Math.max(0, Math.min(x0, gw - width));
      // A picked grid scrolls past its rows, so only an automatic one (which
      // always fits) pins the outline to its bottom edge.
      const top = grid ? Math.max(0, y0) : Math.max(0, Math.min(y0, gh - height));
      setResize({ key, span: sp, left, top, width, height });
    };
    const move = (ev: PointerEvent) => {
      const next = {
        w: fit(from.w, (ev.clientX - sx) * sxSign, stepW, maxW),
        h: fit(from.h, (ev.clientY - sy) * sySign, stepH, maxH),
      };
      if (next.w === span.w && next.h === span.h) return;
      span = next;
      show(span);
    };
    const end = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      setResize(null);
      if (ev.type !== "pointercancel") useMatrix.getState().setSpan(boardId, cell, span);
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = GRIP_CURSOR[corner];
    show(span);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  return (
    <div data-testid="matrix-view" className="flex h-full min-h-0 flex-col bg-[var(--color-bg)]">
      <MatrixBar boards={boards} board={board} grid={grid} cellCount={cells.length} dim={dim} />
      {!board ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-[13px] text-[var(--color-fg-faint)]" data-testid="matrix-no-board">
          <span className="max-w-md">{t("matrix.noBoard")}</span>
          <button
            data-testid="matrix-first-board"
            onClick={() => useMatrix.getState().createBoard(t("matrix.newBoardName", { n: 1 }))}
            className="flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-3 py-1.5 text-[12.5px] text-[var(--color-fg)] hover:bg-[var(--color-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("matrix.newBoard")}
          </button>
        </div>
      ) : cells.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-8 text-center text-[13px] text-[var(--color-fg-faint)]" data-testid="matrix-empty">
          <span className="max-w-md">{t("matrix.emptyBoard")}</span>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          <div
            ref={attachGrid}
            data-testid="matrix-grid"
            className="relative grid h-full gap-2"
            style={{
              gridTemplateColumns: colW.map(w => `minmax(0, ${w}fr)`).join(" "),
              // The grid's rows share its height by weight; rows past them
              // (a picked grid with more tiles than fields) scroll, equal.
              gridTemplateRows: rowW.map(w => `calc((100% - ${(rows - 1) * 0.5}rem) * ${w / rowSum})`).join(" "),
              gridAutoRows: `calc((100% - ${(rows - 1) * 0.5}rem) / ${rows})`,
              // A big tile that does not fit the row it is next in leaves a
              // hole; dense lets the smaller tiles after it fill that.
              gridAutoFlow: "row dense",
            }}
          >
            {cells.map(c => (
              <MatrixTile
                key={cellKey(c)}
                cell={c}
                span={spanOf({ spans }, c)}
                cols={cols}
                onResizePointerDown={(corner, e) => startResize(c, corner, e)}
                onResetSpan={() => useMatrix.getState().setSpan(board.id, c, null)}
                focused={focusedKey === cellKey(c)}
                dim={focusedKey && focusedKey !== cellKey(c) ? dim : 0}
                dragOffset={drag?.key === cellKey(c) ? { x: drag.dx, y: drag.dy } : null}
                dropTarget={drag?.over === cellKey(c)}
                onHeaderPointerDown={e => startDrag(cellKey(c), e)}
                onFocus={() => focusCell(c)}
                onRemove={() => useMatrix.getState().removeCell(board.id, c)}
              />
            ))}
            <TrackLines
              grid={gridEl}
              boardId={board.id}
              cols={cols}
              rows={rows}
              layoutKey={`${boardKey}|${JSON.stringify(spans ?? null)}|${colW}|${rowW}`}
            />
            {resize && (
              <div
                data-testid="matrix-resize-outline"
                className="pointer-events-none absolute z-40 flex items-center justify-center rounded-md border-2 border-dashed border-[var(--color-accent)] bg-[var(--color-accent-soft)]"
                style={{ left: resize.left, top: resize.top, width: resize.width, height: resize.height }}
              >
                <span className="rounded bg-[var(--color-bg-1)] px-1.5 py-0.5 text-[12px] tabular-nums text-[var(--color-fg)]">
                  {resize.span.w}×{resize.span.h}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── The lines between tiles ────────────────────────────────────────────────

/** Narrowest a column, and lowest a row, a moved line leaves next to it. */
const MIN_TRACK = { cols: 160, rows: 100 } as const;

type Axis = "cols" | "rows";
interface Line { axis: Axis; i: number; at: number; segs: [number, number][] }

/** The lines between a grid's columns and between its rows, drawn in the
 *  gaps (so they never cover a terminal) and visible on hover. Dragging one
 *  moves that boundary for the whole column or row: the tracks on either
 *  side trade size, and the weights land on release, like a corner pull,
 *  so the terminals refit once. A double-click makes that axis equal again.
 *  Where a tile spans across a boundary, the line stops for it.
 *
 *  Positions are measured off the laid-out grid (its resolved track sizes
 *  and the tiles' rects), because dense packing decides where tiles land
 *  and only the layout knows. */
function TrackLines({ grid, boardId, cols, rows, layoutKey }: {
  grid: HTMLDivElement | null;
  boardId: string;
  cols: number;
  rows: number;
  /** Changes whenever the tiles, spans or weights do: remeasure then. */
  layoutKey: string;
}) {
  const { t } = useTranslation("panels");
  const [lines, setLines] = useState<Line[]>([]);
  const [preview, setPreview] = useState<{ axis: Axis; at: number } | null>(null);
  const geo = useRef<{ gap: number; px: Record<Axis, number[]> }>({ gap: 0, px: { cols: [], rows: [] } });

  useLayoutEffect(() => {
    if (!grid) return;
    const measure = () => {
      const cs = getComputedStyle(grid);
      const gap = parseFloat(cs.columnGap) || 0;
      const colPx = cs.gridTemplateColumns.split(" ").map(parseFloat).slice(0, cols);
      const rowPx = cs.gridTemplateRows.split(" ").map(parseFloat).slice(0, rows);
      geo.current = { gap, px: { cols: colPx, rows: rowPx } };
      const g = grid.getBoundingClientRect();
      const tiles = Array.from(grid.querySelectorAll<HTMLElement>("[data-matrix-key]"), el => {
        const r = el.getBoundingClientRect();
        return { l: r.left - g.left, r: r.right - g.left, t: r.top - g.top, b: r.bottom - g.top };
      });
      // [from, to] along `len`, minus what `blocked` covers.
      const open = (len: number, blocked: [number, number][]): [number, number][] => {
        const out: [number, number][] = [];
        let from = 0;
        for (const [a, b] of blocked.sort((x, y) => x[0] - y[0])) {
          if (a > from) out.push([from, a]);
          from = Math.max(from, b);
        }
        if (from < len) out.push([from, len]);
        return out.filter(([a, b]) => b - a > 4);
      };
      const next: Line[] = [];
      let x = 0;
      for (let i = 0; i < colPx.length - 1; i++) {
        x += colPx[i] + (i ? gap : 0);
        const across = tiles.filter(tl => tl.l < x - 1 && tl.r > x + gap + 1).map(tl => [tl.t, tl.b] as [number, number]);
        next.push({ axis: "cols", i, at: x, segs: open(grid.scrollHeight, across) });
      }
      let y = 0;
      for (let i = 0; i < rowPx.length - 1; i++) {
        y += rowPx[i] + (i ? gap : 0);
        const across = tiles.filter(tl => tl.t < y - 1 && tl.b > y + gap + 1).map(tl => [tl.l, tl.r] as [number, number]);
        next.push({ axis: "rows", i, at: y, segs: open(grid.clientWidth, across) });
      }
      setLines(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(grid);
    return () => ro.disconnect();
  }, [grid, cols, rows, layoutKey]);

  const start = (line: Line, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const { gap, px } = geo.current;
    const tracks = px[line.axis];
    const size = tracks.reduce((a, b) => a + b, 0);
    const from = line.axis === "cols" ? e.clientX : e.clientY;
    let weights: number[] | null = null;
    const move = (ev: PointerEvent) => {
      const d = (line.axis === "cols" ? ev.clientX : ev.clientY) - from;
      weights = moveTrackLine(tracks, line.i, d, size, MIN_TRACK[line.axis]);
      const sum = weights.reduce((a, b) => a + b, 0);
      let at = 0;
      for (let k = 0; k <= line.i; k++) at += (weights[k] / sum) * size + (k ? gap : 0);
      setPreview({ axis: line.axis, at });
    };
    const end = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      setPreview(null);
      if (weights && ev.type !== "pointercancel") useMatrix.getState().setTracks(boardId, line.axis, weights);
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = line.axis === "cols" ? "col-resize" : "row-resize";
    setPreview({ axis: line.axis, at: line.at });
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  const gap = geo.current.gap;
  return (
    <>
      {lines.flatMap(line => line.segs.map(([a, b], k) => (
        <Tip key={`${line.axis}-${line.i}-${k}`} content={t("matrix.lineTip")} side={line.axis === "cols" ? "right" : "bottom"} delay={600}>
          <div
            data-testid="matrix-line"
            data-axis={line.axis}
            data-index={line.i}
            onPointerDown={e => start(line, e)}
            onDoubleClick={() => useMatrix.getState().setTracks(boardId, line.axis, null)}
            className={cn("group/line absolute z-20", line.axis === "cols" ? "cursor-col-resize" : "cursor-row-resize")}
            style={line.axis === "cols"
              ? { left: line.at, top: a, width: gap, height: b - a }
              : { top: line.at, left: a, height: gap, width: b - a }}
          >
            <div className={cn(
              "absolute rounded-full bg-[var(--color-accent)] opacity-0 transition-opacity group-hover/line:opacity-100",
              line.axis === "cols" ? "inset-y-1 left-1/2 w-0.5 -translate-x-1/2" : "inset-x-1 top-1/2 h-0.5 -translate-y-1/2",
            )} />
          </div>
        </Tip>
      )))}
      {preview && (
        <div
          data-testid="matrix-line-preview"
          className="pointer-events-none absolute z-40 bg-[var(--color-accent)]"
          style={preview.axis === "cols"
            ? { left: preview.at + gap / 2 - 1, top: 0, width: 2, height: "100%" }
            : { top: preview.at + gap / 2 - 1, left: 0, height: 2, width: "100%" }}
        />
      )}
    </>
  );
}

// ── The bar ────────────────────────────────────────────────────────────────

function MatrixBar({ boards, board, grid, cellCount, dim }: {
  boards: MatrixBoard[];
  /** The board on screen, null while there is none. */
  board: MatrixBoard | null;
  grid: MatrixGrid;
  cellCount: number;
  dim: number;
}) {
  const { t } = useTranslation("panels");
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const activeBoardId = board?.id ?? null;

  const commitRename = () => {
    if (!renaming) return;
    useMatrix.getState().renameBoard(renaming.id, renaming.value);
    setRenaming(null);
  };
  const newBoard = () => {
    const name = t("matrix.newBoardName", { n: boards.length + 1 });
    const id = useMatrix.getState().createBoard(name);
    setRenaming({ id, value: name });
  };

  // Drag a tab along the bar to reorder, like a task's tabs. Pointer events
  // for the same reason as the tiles (see MatrixView). The click that ends a
  // drag is swallowed so dropping a tab does not also select it.
  const [drag, setDrag] = useState<{ id: string; dx: number; over: string | null } | null>(null);
  const dragged = useRef(false);
  const startDrag = (id: string, e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-board-close]")) return;
    const sx = e.clientX;
    let active = false;
    let over: string | null = null;
    dragged.current = false;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - sx;
      if (!active && Math.abs(dx) < 5) return;
      if (!active) {
        active = true;
        dragged.current = true;
        document.body.style.userSelect = "none";
      }
      over = null;
      for (const el of document.elementsFromPoint(ev.clientX, ev.clientY)) {
        const k = (el as HTMLElement).closest?.("[data-matrix-board]")?.getAttribute("data-matrix-board");
        if (k && k !== id) { over = k; break; }
      }
      setDrag({ id, dx, over });
    };
    const end = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      document.body.style.userSelect = "";
      setDrag(null);
      if (active && over && ev.type !== "pointercancel") useMatrix.getState().moveBoard(id, over);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  return (
    <div className="flex h-9 shrink-0 items-stretch gap-1 border-b border-[var(--color-border-soft)] bg-[var(--color-bg-1)] pl-2 pr-2">
      <Tip content={t("matrix.back")}>
        <button
          data-testid="matrix-back"
          onClick={closeMatrix}
          className="flex h-6 w-6 shrink-0 items-center justify-center self-center rounded text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
      </Tip>
      <div className={cn(
        "termic-tabstrip no-scrollbar flex min-w-0 flex-1 items-stretch",
        drag ? "relative z-30 overflow-visible" : "overflow-x-auto overflow-y-hidden",
      )}>
        {boards.map(b => (
          renaming?.id === b.id ? (
            <input
              key={b.id}
              autoFocus
              data-testid="matrix-board-rename"
              value={renaming.value}
              onChange={e => setRenaming({ id: b.id, value: e.target.value })}
              onBlur={commitRename}
              onKeyDown={e => {
                if (e.key === "Enter") commitRename();
                if (e.key === "Escape") setRenaming(null);
                e.stopPropagation();
              }}
              onFocus={e => e.currentTarget.select()}
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
              className="w-36 shrink-0 self-center rounded border border-[var(--color-accent)] bg-[var(--color-bg)] px-1.5 py-0.5 text-[12.5px] outline-none"
            />
          ) : (
            <ContextMenuRoot key={b.id}>
              <ContextMenuTrigger asChild>
                <span className="flex shrink-0 items-stretch">
                  <BoardTab
                    id={b.id}
                    label={b.name}
                    count={b.cells.length}
                    active={activeBoardId === b.id}
                    dragX={drag?.id === b.id ? drag.dx : null}
                    dropTarget={drag?.over === b.id}
                    onPointerDown={e => startDrag(b.id, e)}
                    onSelect={() => {
                      if (dragged.current) { dragged.current = false; return; }
                      useMatrix.getState().setActiveBoard(b.id);
                    }}
                    onRename={() => setRenaming({ id: b.id, value: b.name })}
                    onClose={() => useMatrix.getState().deleteBoard(b.id)}
                  />
                </span>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuLabel>{b.name}</ContextMenuLabel>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => setRenaming({ id: b.id, value: b.name })}>
                  {t("matrix.renameBoard")}
                </ContextMenuItem>
                <ContextMenuItem destructive onSelect={() => useMatrix.getState().deleteBoard(b.id)}>
                  {t("matrix.deleteBoard")}
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenuRoot>
          )
        ))}
        <Tip content={t("matrix.newBoard")}>
          <button
            data-testid="matrix-new-board"
            onClick={newBoard}
            className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center self-center rounded text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </Tip>
      </div>

      {board && (
        <div className="flex shrink-0 items-center gap-1">
          <GridPicker grid={grid} cellCount={cellCount} onPick={g => useMatrix.getState().setGrid(board.id, g)} />
          <DimControl dim={dim} />
          <span className="mx-1 h-4 w-px shrink-0 bg-[var(--color-border-soft)]" />
          <AddSession board={board} />
          <Tip content={t("matrix.addAllTip", { max: MAX_LIVE_TILES })}>
            <button
              data-testid="matrix-add-all"
              onClick={() => addAllAwake(board.id)}
              className={BAR_BUTTON}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("matrix.addAll")}</span>
            </button>
          </Tip>
          <button
            data-testid="matrix-clear"
            disabled={board.cells.length === 0}
            onClick={() => useMatrix.getState().clearBoard(board.id)}
            className={cn(BAR_BUTTON, "disabled:cursor-not-allowed disabled:opacity-40")}
          >
            <Eraser className="h-3.5 w-3.5" />
            <span>{t("matrix.clear")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

const BAR_BUTTON = "flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-[12px] text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]";

/** A board in the bar, drawn like a task's tab: bottom accent when active,
 *  × to close (on hover, always on the active one), drag to reorder,
 *  double-click to rename, middle-click to close. */
function BoardTab({ id, label, count, active, dragX, dropTarget, onPointerDown, onSelect, onRename, onClose }: {
  id: string;
  label: string;
  count: number;
  active: boolean;
  /** Pixels the tab is dragged by, null when it is not the dragged one. */
  dragX: number | null;
  dropTarget: boolean;
  onPointerDown: (e: React.PointerEvent) => void;
  onSelect: () => void;
  onRename: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("panels");
  const dragging = dragX !== null;
  return (
    <div
      role="tab"
      aria-selected={active}
      data-testid={`matrix-board-${id}`}
      data-matrix-board={id}
      data-active={active ? "" : undefined}
      data-drop-target={dropTarget ? "" : undefined}
      onPointerDown={onPointerDown}
      onClick={onSelect}
      onDoubleClick={onRename}
      onAuxClick={e => { if (e.button === 1) { e.preventDefault(); onClose(); } }}
      style={dragging ? { transform: `translateX(${dragX}px)`, zIndex: 30, pointerEvents: "none" } : undefined}
      className={cn(
        "group relative flex h-full max-w-[240px] cursor-pointer select-none items-center gap-1.5 border-b-2 pl-3 pr-1.5 text-[12.5px]",
        dragging
          ? "cursor-grabbing border-transparent bg-[var(--color-bg)] text-[var(--color-fg)] shadow-lg"
          : active
            ? "border-[var(--color-accent)] font-medium text-[var(--color-fg)]"
            : "border-transparent text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
        dropTarget && "bg-[var(--color-hover)] shadow-[inset_2px_0_0_var(--color-accent)]",
      )}
    >
      <span className="min-w-0 truncate">{label}</span>
      <span className="shrink-0 tabular-nums text-[11px] text-[var(--color-fg-faint)]">{count}</span>
      <button
        data-board-close
        data-testid="matrix-board-close"
        title={t("matrix.deleteBoard")}
        aria-label={t("matrix.deleteBoard")}
        onClick={e => { e.stopPropagation(); onClose(); }}
        className={cn(
          "flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--color-fg-faint)] hover:bg-[var(--color-bg-3)] hover:text-[var(--color-fg)]",
          !active && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
        )}
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

function GridPicker({ grid, cellCount, onPick }: { grid: MatrixGrid; cellCount: number; onPick: (g: MatrixGrid) => void }) {
  const { t } = useTranslation("panels");
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<{ cols: number; rows: number } | null>(null);
  const shown = grid ?? autoGrid(cellCount);
  return (
    <PopoverRoot open={open} onOpenChange={o => { setOpen(o); if (!o) setHover(null); }}>
      <Tip content={t("matrix.gridTip")}>
        <PopoverTrigger asChild>
          <button data-testid="matrix-grid-picker" className={cn(BAR_BUTTON, open && "bg-[var(--color-bg-3)]")}>
            <Grid2x2 className="h-3.5 w-3.5" />
            <span className="tabular-nums">{grid ? `${grid.cols}×${grid.rows}` : t("matrix.gridAuto")}</span>
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent side="bottom" align="end" className="p-2">
        <div
          className="grid gap-1"
          style={{ gridTemplateColumns: `repeat(${MAX_GRID}, 1rem)` }}
          onMouseLeave={() => setHover(null)}
        >
          {Array.from({ length: MAX_GRID * MAX_GRID }, (_, i) => {
            const c = (i % MAX_GRID) + 1;
            const r = Math.floor(i / MAX_GRID) + 1;
            const ref = hover ?? shown;
            const lit = c <= ref.cols && r <= ref.rows;
            return (
              <button
                key={i}
                data-testid={`matrix-grid-${c}x${r}`}
                aria-label={`${c}×${r}`}
                onMouseEnter={() => setHover({ cols: c, rows: r })}
                onClick={() => { onPick({ cols: c, rows: r }); setOpen(false); }}
                className={cn(
                  "h-4 w-4 rounded-[3px] border",
                  lit
                    ? "border-[var(--color-accent)] bg-[var(--color-accent-soft)]"
                    : "border-[var(--color-border)] bg-[var(--color-bg)]",
                )}
              />
            );
          })}
        </div>
        <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-[var(--color-fg-faint)]">
          <span className="tabular-nums">{hover ? `${hover.cols}×${hover.rows}` : grid ? `${grid.cols}×${grid.rows}` : t("matrix.gridAuto")}</span>
          <button
            data-testid="matrix-grid-auto"
            onClick={() => { onPick(null); setOpen(false); }}
            className={cn("rounded px-1.5 py-0.5 hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]", !grid && "text-[var(--color-fg)]")}
          >
            {t("matrix.gridAuto")}
          </button>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

function DimControl({ dim }: { dim: number }) {
  const { t } = useTranslation("panels");
  const on = dim > 0;
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Tip content={t("matrix.dimTip")}>
        <button
          data-testid="matrix-dim-toggle"
          onClick={() => useMatrix.getState().setDim(on ? 0 : 0.5)}
          className={cn(
            "flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--color-hover)]",
            on ? "text-[var(--color-accent)]" : "text-[var(--color-fg-faint)] hover:text-[var(--color-fg)]",
          )}
        >
          <Eye className="h-3.5 w-3.5" />
        </button>
      </Tip>
      {on && (
        <input
          type="range"
          data-testid="matrix-dim"
          aria-label={t("matrix.dimTip")}
          min={10} max={80} step={5}
          value={Math.round(dim * 100)}
          onChange={e => useMatrix.getState().setDim(Number(e.target.value) / 100)}
          className="w-20 accent-[var(--color-accent)]"
        />
      )}
    </div>
  );
}

/** "+ Add": every task, by project, each with a checkbox for "on this
 *  board". A task with several sessions lists them under it, each with its
 *  own. Same-named tasks are told apart by branch and age. Picking keeps the
 *  list open, so several go in one visit; a sleeping task is woken by it. */
function AddSession({ board }: { board: MatrixBoard }) {
  const { t } = useTranslation("panels");
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  return (
    <PopoverRoot open={open} onOpenChange={o => { setOpen(o); if (!o) setQ(""); }}>
      <PopoverTrigger asChild>
        <button data-testid="matrix-add" className={cn(BAR_BUTTON, open && "bg-[var(--color-bg-3)]")}>
          <Plus className="h-3.5 w-3.5" />
          <span>{t("matrix.add")}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" className="w-[440px] p-1">
        {open && <AddSessionList q={q} setQ={setQ} board={board} />}
      </PopoverContent>
    </PopoverRoot>
  );
}

type AddRowTask = {
  id: string;
  label: string;
  branch: string;
  awake: boolean;
  created: number;
  sessions: { id: string; title: string }[];
};

/** "3d", "5h" ago, in the UI language. */
function ageLabel(created: number, now: number): string {
  if (!created) return "";
  const s = Math.max(0, (now - created) / 1000);
  const rtf = new Intl.RelativeTimeFormat(i18n.language, { style: "narrow", numeric: "always" });
  if (s < 3600) return rtf.format(-Math.max(1, Math.round(s / 60)), "minute");
  if (s < 86400) return rtf.format(-Math.round(s / 3600), "hour");
  if (s < 86400 * 60) return rtf.format(-Math.round(s / 86400), "day");
  return rtf.format(-Math.round(s / (86400 * 30)), "month");
}

function AddSessionList({ q, setQ, board }: { q: string; setQ: (q: string) => void; board: MatrixBoard }) {
  const { t } = useTranslation("panels");
  // Tasks are read once per open, not subscribed: a list that reshuffles
  // under the pointer because an agent wrote its title is worse than one a
  // beat stale. The board IS live (the prop), so the boxes follow each pick.
  const groups = useMemo(() => {
    const st = useApp.getState();
    const useBranch = usePrefs.getState().useBranchAsTaskName;
    const working = usePrefs.getState().workingIndicator;
    const out: { project: string; tasks: AddRowTask[] }[] = [];
    for (const p of st.projects) {
      const tasks: AddRowTask[] = [];
      for (const task of st.tasks) {
        if (task.archived || task.project_id !== p.id) continue;
        const live = st.tabs[task.id];
        const awake = st.mountedTasks.has(task.id);
        const sessions = live?.length
          ? live.filter(isMatrixSession).map(x => ({ id: x.id, title: sessionTitle(st, x as TerminalTab, working) }))
          : (task.persisted_tabs ?? []).map(x => ({ id: x.id, title: x.title ?? x.cli }));
        tasks.push({
          id: task.id,
          label: taskLabel(task, useBranch),
          branch: task.branch,
          awake,
          created: Date.parse(task.created) || 0,
          sessions,
        });
      }
      // Running first (the ones you most likely want), then newest.
      tasks.sort((a, b) => Number(b.awake) - Number(a.awake) || b.created - a.created);
      if (tasks.length) out.push({ project: p.name, tasks });
    }
    return out;
  }, []);

  const needle = q.trim().toLowerCase();
  const shown = needle
    ? groups
        .map(g => ({
          project: g.project,
          tasks: g.tasks.filter(x =>
            `${g.project} ${x.label} ${x.branch} ${x.sessions.map(z => z.title).join(" ")}`.toLowerCase().includes(needle)),
        }))
        .filter(g => g.tasks.length)
    : groups;

  const inBoard = new Set(board.cells.map(cellKey));
  const onBoard = (taskId: string) => board.cells.filter(c => c.taskId === taskId).length;
  const now = Date.now();

  return (
    <div className="flex flex-col">
      <input
        autoFocus
        data-testid="matrix-add-search"
        value={q}
        onChange={e => setQ(e.target.value)}
        placeholder={t("matrix.addSearch")}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        className="mb-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[12px] outline-none focus:border-[var(--color-accent)]"
      />
      <div className="max-h-[60vh] overflow-y-auto">
        {shown.length === 0 && (
          <div className="px-2 py-3 text-center text-[12px] text-[var(--color-fg-faint)]">{t("matrix.addNone")}</div>
        )}
        {shown.map(g => (
          <div key={g.project} className="mb-1">
            <div className="sticky top-0 z-10 bg-[var(--color-bg-1)] px-2 pb-0.5 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--color-fg-faint)]">
              {g.project}
            </div>
            {g.tasks.map(task => {
              const n = onBoard(task.id);
              const total = Math.max(1, task.sessions.length);
              const state: CheckState = n === 0 ? "none" : n >= total ? "all" : "some";
              return (
                <div key={task.id} data-testid="matrix-add-task" data-task={task.id} data-state={state}>
                  <button
                    onClick={() => (state === "all" ? removeTaskFromBoard(board.id, task.id) : addTaskToBoard(board.id, task.id))}
                    className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left hover:bg-[var(--color-hover)]"
                  >
                    <CheckBox state={state} />
                    {task.awake
                      ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-ok)]" title={t("matrix.running")} />
                      : <Moon className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" aria-label={t("matrix.sleeping")} />}
                    <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--color-fg)]">{task.label}</span>
                    {task.branch && task.branch !== task.label && (
                      <span className="min-w-0 shrink truncate font-mono text-[11px] text-[var(--color-fg-faint)]">{task.branch}</span>
                    )}
                    <span className="ml-auto flex shrink-0 items-center gap-2 pl-2 text-[11px] tabular-nums text-[var(--color-fg-faint)]">
                      {task.sessions.length > 1 && <span>{task.sessions.length === 1 ? t("matrix.sessions_one", { count: 1 }) : t("matrix.sessions_other", { count: task.sessions.length })}</span>}
                      <span>{ageLabel(task.created, now)}</span>
                    </span>
                  </button>
                  {task.sessions.length > 1 && task.sessions.map(sess => {
                    const on = inBoard.has(`${task.id}:${sess.id}`);
                    return (
                      <button
                        key={sess.id}
                        data-testid="matrix-add-session"
                        onClick={() => toggleSession(board.id, { taskId: task.id, tabId: sess.id })}
                        className="flex w-full min-w-0 items-center gap-2 rounded py-0.5 pl-8 pr-2 text-left text-[12px] text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
                      >
                        <CheckBox state={on ? "all" : "none"} small />
                        <span className="min-w-0 truncate">{sess.title}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

type CheckState = "none" | "some" | "all";

function CheckBox({ state, small = false }: { state: CheckState; small?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-[3px] border",
        small ? "h-3 w-3" : "h-3.5 w-3.5",
        state === "none"
          ? "border-[var(--color-border)]"
          : "border-[var(--color-accent)] bg-[var(--color-accent)] text-[var(--color-bg)]",
      )}
    >
      {state === "all" && <Check className={small ? "h-2.5 w-2.5" : "h-3 w-3"} strokeWidth={3} />}
      {state === "some" && <span className="h-0.5 w-2 rounded bg-[var(--color-bg)]" />}
    </span>
  );
}

// ── A tile ─────────────────────────────────────────────────────────────────

/** A tile's corner grips: top/bottom, then left/right. */
type GripCorner = "tl" | "tr" | "bl" | "br";
const GRIP_CORNERS: readonly GripCorner[] = ["tl", "tr", "bl", "br"];
const GRIP_CURSOR: Record<GripCorner, string> = {
  tl: "nwse-resize", br: "nwse-resize", tr: "nesw-resize", bl: "nesw-resize",
};

const MatrixTile = memo(function MatrixTile({ cell, span, cols, focused, dim, dragOffset, dropTarget, onHeaderPointerDown, onResizePointerDown, onResetSpan, onFocus, onRemove }: {
  cell: MatrixCell;
  /** Fields the tile covers. Drawn no wider than the grid. */
  span: MatrixSpan;
  cols: number;
  focused: boolean;
  /** Opacity taken off this tile (0 = none). */
  dim: number;
  /** Where this tile is being dragged to, relative to its slot. */
  dragOffset: { x: number; y: number } | null;
  /** A dragged tile is over this one and would take its slot. */
  dropTarget: boolean;
  onHeaderPointerDown: (e: React.PointerEvent) => void;
  /** The corner grip: pull to cover more fields. */
  onResizePointerDown: (corner: GripCorner, e: React.PointerEvent) => void;
  /** Double-click on the grip: back to one field. */
  onResetSpan: () => void;
  onFocus: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation("panels");
  const task = useApp(s => s.tasks.find(x => x.id === cell.taskId));
  const project = useApp(s => (task ? s.projects.find(p => p.id === task.project_id)?.name ?? "" : ""));
  const working = usePrefs(s => s.workingIndicator);
  const tabTitle = useApp(s => {
    const tab = (s.tabs[cell.taskId] ?? []).find(x => x.id === cell.tabId);
    return tab?.type === "terminal" ? sessionTitle(s, tab, working) : "";
  });
  const state = useApp(s => {
    const tab = (s.tabs[cell.taskId] ?? []).find(x => x.id === cell.tabId) as TerminalTab | undefined;
    return (tab?.workState ?? "idle") as WorkDot;
  });
  const useBranch = usePrefs(s => s.useBranchAsTaskName);
  const mounted = useApp(s => s.mountedTasks.has(cell.taskId));

  const host = useSyncExternalStore(subscribeTerminalHosts, () => terminalHost(cell.tabId));
  const slotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!host || !slot) return;
    return borrowHost(host, slot);
  }, [host]);

  const focusTerminal = () => {
    host?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.focus();
  };

  // A NATIVE focusin, not React's onFocus: React routes an event through
  // the fiber tree, and the borrowed terminal's fiber lives under its
  // TaskView, not under this tile, so a React handler here never hears the
  // terminal's textarea take focus.
  const tileRef = useRef<HTMLDivElement>(null);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  useEffect(() => {
    const el = tileRef.current;
    if (!el) return;
    const focusin = () => onFocusRef.current();
    el.addEventListener("focusin", focusin);
    return () => el.removeEventListener("focusin", focusin);
  }, []);

  return (
    <div
      ref={tileRef}
      data-testid="matrix-tile"
      data-matrix-task-id={cell.taskId}
      data-matrix-tab-id={cell.tabId}
      data-matrix-key={cellKey(cell)}
      data-focused={focused ? "" : undefined}
      data-dragging={dragOffset ? "" : undefined}
      data-drop-target={dropTarget ? "" : undefined}
      data-span={`${span.w}x${span.h}`}
      style={{
        gridColumn: span.w > 1 ? `span ${Math.min(span.w, cols)}` : undefined,
        gridRow: span.h > 1 ? `span ${span.h}` : undefined,
        opacity: dragOffset ? 0.85 : dim ? 1 - dim : undefined,
        // Follows the pointer, and lets hit tests see what is under it.
        transform: dragOffset ? `translate(${dragOffset.x}px, ${dragOffset.y}px)` : undefined,
        zIndex: dragOffset ? 30 : undefined,
        pointerEvents: dragOffset ? "none" : undefined,
      }}
      className={cn(
        "group/matrix-tile relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border bg-[var(--color-bg)]",
        !dragOffset && "transition-opacity",
        dragOffset && "shadow-2xl",
        dropTarget ? "border-[var(--color-accent)] ring-2 ring-[var(--color-accent-soft)]"
          : focused ? "border-[var(--color-accent)]" : "border-[var(--color-border-soft)]",
      )}
    >
      <div
        data-testid="matrix-tile-header"
        onPointerDown={onHeaderPointerDown}
        onMouseDown={e => { if (e.button === 0) { onFocus(); requestAnimationFrame(focusTerminal); } }}
        className="group/tile flex h-7 shrink-0 cursor-grab active:cursor-grabbing items-center gap-1.5 border-b border-[var(--color-border-soft)] bg-[var(--color-bg-1)] px-2 text-[11.5px]"
      >
        <span className="max-w-[35%] shrink-0 truncate text-[var(--color-fg-faint)]">{project}</span>
        <span className="text-[var(--color-fg-faint)]">/</span>
        <span className="min-w-0 truncate text-[var(--color-fg)]">{task ? taskLabel(task, useBranch) : ""}</span>
        {tabTitle && <span className="min-w-0 shrink truncate text-[var(--color-fg-faint)]">· {tabTitle}</span>}
        <StateDot state={state} />
        {/* mr-5 keeps the buttons clear of the top-right grip, so a pull
            on the corner never lands on remove. */}
        <span className="ml-auto mr-5 flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/tile:opacity-100">
          <Tip content={t("matrix.openInTask")}>
            <button
              data-testid="matrix-tile-open"
              onMouseDown={e => e.stopPropagation()}
              onClick={() => openSessionInTask(cell)}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
          </Tip>
          <Tip content={t("matrix.remove")}>
            <button
              data-testid="matrix-tile-remove"
              onMouseDown={e => e.stopPropagation()}
              onClick={onRemove}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-err)]"
            >
              <CircleMinus className="h-3.5 w-3.5" />
            </button>
          </Tip>
        </span>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {!host && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[12px] text-[var(--color-fg-faint)]">
            {mounted ? t("matrix.starting") : (
              // Stopped while on this board. Not woken by itself: the user
              // stopped it, and a board quietly restarting agents would undo that.
              <>
                <span>{t("matrix.stopped")}</span>
                <button
                  data-testid="matrix-tile-start"
                  onClick={() => wakeTask(cell.taskId)}
                  className="rounded border border-[var(--color-border)] px-2 py-0.5 text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
                >
                  {t("matrix.start")}
                </button>
              </>
            )}
          </div>
        )}
        {/* Childless on purpose: the borrowed host is appended here by hand,
            and React must have nothing of its own in this node to reorder. */}
        <div ref={slotRef} className="flex min-h-0 flex-1 flex-col" />
      </div>
      {GRIP_CORNERS.map(corner => (
        <Tip key={corner} content={t("matrix.resize")}>
          <div
            data-testid="matrix-tile-resize"
            data-corner={corner}
            onPointerDown={e => onResizePointerDown(corner, e)}
            onDoubleClick={onResetSpan}
            className={cn(
              "absolute z-10 h-3.5 w-3.5 opacity-0 transition-opacity hover:opacity-100 group-hover/matrix-tile:opacity-60",
              corner[0] === "t" ? "top-0" : "bottom-0",
              corner[1] === "l" ? "left-0" : "right-0",
            )}
            style={{ cursor: GRIP_CURSOR[corner] }}
          >
            {/* The bottom-right mark, mirrored into each corner. */}
            <svg
              viewBox="0 0 10 10"
              className="h-full w-full text-[var(--color-fg-dim)]"
              style={{ transform: `scale(${corner[1] === "l" ? -1 : 1}, ${corner[0] === "t" ? -1 : 1})` }}
              aria-hidden
            >
              <path d="M9 3 L3 9 M9 6 L6 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </div>
        </Tip>
      ))}
    </div>
  );
});
