// The Matrix view's boards (src/components/views/MatrixView.tsx): named tabs,
// each a list of terminal sessions shown side by side as live tiles. A session
// is one terminal tab, addressed by task id + tab id; the tiles borrow the
// real terminal (src/lib/matrixHosts.ts), so a board only stores addresses.
//
// There is no built-in board: a grid of every session got unreadable fast,
// so every board is one the user made (+, Add, Create matrix).
//
// Boards are keyed by task and tab ids, which are per-profile data, so the
// localStorage key is profile-scoped (lib/profileScope.ts).

import { create } from "zustand";
import { scoped } from "@/lib/profileScope";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { i18n } from "@/lib/i18n";
import { setMatrixFocus, terminalHost } from "@/lib/matrixHosts";
import type { Tab, TerminalTab } from "@/lib/types";

const LS = scoped("matrix");

export interface MatrixCell {
  taskId: string;
  tabId: string;
}

/** A fixed grid the user picked, or null for automatic (as square as fits). */
export type MatrixGrid = { cols: number; rows: number } | null;

/** How many grid fields a tile covers, across and down. */
export interface MatrixSpan {
  w: number;
  h: number;
}

export interface MatrixBoard {
  id: string;
  name: string;
  cells: MatrixCell[];
  grid: MatrixGrid;
  /** Tiles bigger than one field, by cell key. A tile not named is 1×1. */
  spans?: Record<string, MatrixSpan>;
  /** Column widths and row heights as weights, after the user moved a line
   *  between them. Only used while their length matches the grid's (a grid
   *  of another size starts equal again); absent means equal. */
  tracks?: MatrixTracks;
}

export interface MatrixTracks {
  cols?: number[];
  rows?: number[];
}

interface Persisted {
  boards: MatrixBoard[];
  /** null only while there is no board at all. */
  activeBoardId: string | null;
  /** 0 = off. How far the tiles WITHOUT focus fade, 0..0.8. */
  dim: number;
}

const DEFAULTS: Persisted = { boards: [], activeBoardId: null, dim: 0 };

function load(): Persisted {
  try {
    const v = JSON.parse(localStorage.getItem(LS) || "null");
    if (!v || typeof v !== "object") return DEFAULTS;
    const boards = Array.isArray(v.boards)
      ? v.boards.filter((b: unknown): b is MatrixBoard =>
          !!b && typeof (b as MatrixBoard).id === "string" && Array.isArray((b as MatrixBoard).cells))
      : [];
    // A stale id (or the retired "all") lands on the first board.
    const activeBoardId = boards.some((b: MatrixBoard) => b.id === v.activeBoardId)
      ? v.activeBoardId as string : boards[0]?.id ?? null;
    return {
      boards: boards.map((b: MatrixBoard) => {
        // A board saved before the cap existed keeps its first tiles.
        const cells = dedupeCells(b.cells).slice(0, MAX_LIVE_TILES);
        return {
          ...b, cells, grid: validGrid(b.grid), spans: keepSpans(validSpans(b.spans), cells), tracks: validTracks(b.tracks),
        };
      }),
      activeBoardId,
      dim: typeof v.dim === "number" ? clampDim(v.dim) : 0,
    };
  } catch {
    return DEFAULTS;
  }
}

function save(s: Persisted) {
  try {
    localStorage.setItem(LS, JSON.stringify({
      boards: s.boards, activeBoardId: s.activeBoardId, dim: s.dim,
    }));
  } catch {}
}

function validGrid(g: unknown): MatrixGrid {
  if (!g || typeof g !== "object") return null;
  const { cols, rows } = g as { cols?: unknown; rows?: unknown };
  if (typeof cols !== "number" || typeof rows !== "number") return null;
  if (cols < 1 || rows < 1 || cols > MAX_GRID || rows > MAX_GRID) return null;
  return { cols: Math.floor(cols), rows: Math.floor(rows) };
}

function validSpans(v: unknown): Record<string, MatrixSpan> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const out: Record<string, MatrixSpan> = {};
  for (const [k, sp] of Object.entries(v as Record<string, unknown>)) {
    const { w, h } = (sp ?? {}) as { w?: unknown; h?: unknown };
    if (typeof w !== "number" || typeof h !== "number") continue;
    const n = clampSpan({ w, h });
    if (n.w > 1 || n.h > 1) out[k] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

function validWeights(v: unknown): number[] | undefined {
  if (!Array.isArray(v) || v.length < 2 || v.length > MAX_GRID) return undefined;
  return v.every(x => typeof x === "number" && Number.isFinite(x) && x > 0) ? v as number[] : undefined;
}

function validTracks(v: unknown): MatrixTracks | undefined {
  if (!v || typeof v !== "object") return undefined;
  const cols = validWeights((v as MatrixTracks).cols);
  const rows = validWeights((v as MatrixTracks).rows);
  return cols || rows ? { ...(cols && { cols }), ...(rows && { rows }) } : undefined;
}

/** A board's weights for one axis of an `n`-track grid: the stored ones when
 *  they are for that many tracks, else all equal. */
export function trackWeights(board: Pick<MatrixBoard, "tracks"> | null | undefined, axis: "cols" | "rows", n: number): number[] {
  const w = board?.tracks?.[axis];
  return w && w.length === n ? w : Array(n).fill(1);
}

/** `weights` with the line after track `i` moved by `delta`, in the same
 *  unit as `size` (the tracks' total, gaps excluded), keeping both tracks
 *  next to it at least `min`. Normalized so they average 1. */
export function moveTrackLine(weights: readonly number[], i: number, delta: number, size: number, min: number): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const px = weights.map(w => (w / sum) * size);
  const lo = min - px[i], hi = px[i + 1] - min;
  const d = Math.max(Math.min(lo, 0), Math.min(Math.max(hi, 0), delta));
  px[i] += d;
  px[i + 1] -= d;
  const total = px.reduce((a, b) => a + b, 0);
  return px.map(p => Math.round((p / total) * px.length * 1000) / 1000);
}

export const MAX_GRID = 6;

/** The most tiles one matrix holds. Every tile is a live xterm with its own
 *  WebGL context, and WebKit allows 16 per process (`maxActiveContexts` in
 *  WebGLRenderingContextBase.cpp): the 17th force-loses the context drawn
 *  least recently. On a board that is another tile, which recovers by
 *  re-attaching and so loses the next one, and the grid never settles
 *  (24 sessions left 9 of 26 tiles blank). 12 leaves 4 for the contexts that
 *  are on screen beside the board: the right panel's terminal and a
 *  renderer rebuilding after a loss. Hidden panes hold contexts too, but
 *  they draw nothing, so WebKit takes theirs first and they rebuild on
 *  their reveal. Past the cap a session is NOT added and the user is told
 *  (sayBoardFull): a still snapshot would look live while it is not, and a
 *  DOM-renderer tile would cost the CPU the cap is there to spare. */
export const MAX_LIVE_TILES = 12;

/** `incoming` appended to `cells` without repeats, cut at MAX_LIVE_TILES.
 *  `dropped` counts the new ones that did not fit. */
export function fitCells(cells: readonly MatrixCell[], incoming: readonly MatrixCell[]): { cells: MatrixCell[]; dropped: number } {
  const all = dedupeCells([...cells, ...incoming]);
  const kept = all.slice(0, MAX_LIVE_TILES);
  return { cells: kept, dropped: all.length - kept.length };
}

const clampSpan = (sp: MatrixSpan): MatrixSpan => ({
  w: Math.max(1, Math.min(MAX_GRID, Math.round(sp.w))),
  h: Math.max(1, Math.min(MAX_GRID, Math.round(sp.h))),
});

/** A tile's span on a board, 1×1 when it has none. */
export function spanOf(board: Pick<MatrixBoard, "spans"> | null | undefined, c: MatrixCell): MatrixSpan {
  return board?.spans?.[cellKey(c)] ?? ONE;
}
const ONE: MatrixSpan = { w: 1, h: 1 };

/** `spans` keeping only the keys of `cells`: what is left once tiles go. */
function keepSpans(spans: MatrixBoard["spans"], cells: readonly MatrixCell[]): MatrixBoard["spans"] {
  if (!spans) return spans;
  const keys = new Set(cells.map(cellKey));
  const kept = Object.entries(spans).filter(([k]) => keys.has(k));
  if (kept.length === Object.keys(spans).length) return spans;
  return kept.length ? Object.fromEntries(kept) : undefined;
}

const clampDim = (d: number) => Math.max(0, Math.min(0.8, d));

/** A cell as one string: what a board's order is written in. */
export const cellKey = (c: MatrixCell) => `${c.taskId}:${c.tabId}`;

/** `cells` sorted by `order` (cell keys); cells it does not name keep their
 *  relative order and go after the ones it does. */
export function applyOrder(cells: readonly MatrixCell[], order: readonly string[]): MatrixCell[] {
  if (!order.length) return [...cells];
  const rank = new Map(order.map((k, i) => [k, i]));
  return cells
    .map((c, i) => ({ c, i, r: rank.get(cellKey(c)) }))
    .sort((a, b) => (a.r ?? Infinity) - (b.r ?? Infinity) || a.i - b.i)
    .map(x => x.c);
}

/** `keys` with `from` moved into the slot `to` holds now (drag and drop). */
export function moveKey(keys: readonly string[], from: string, to: string): string[] {
  const i = keys.indexOf(from);
  const j = keys.indexOf(to);
  if (i < 0 || j < 0 || i === j) return [...keys];
  const next = [...keys];
  next.splice(i, 1);
  next.splice(j, 0, from);
  return next;
}

const sameCell = (a: MatrixCell, b: MatrixCell) => a.taskId === b.taskId && a.tabId === b.tabId;

/** `cells` without repeats, first occurrence kept. */
export function dedupeCells(cells: readonly MatrixCell[]): MatrixCell[] {
  const seen = new Set<string>();
  const out: MatrixCell[] = [];
  for (const c of cells) {
    const k = `${c.taskId}\u0000${c.tabId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

/** The grid an automatic board draws `n` tiles in: as square as it gets,
 *  wider than tall when it cannot be square (screens are landscape). With
 *  `spans`, every field a big tile covers counts, and the grid is at least
 *  as wide and tall as the biggest tile, so a 2×2 tile alone gets 2×2. */
export function autoGrid(n: number, spans: readonly MatrixSpan[] = []): { cols: number; rows: number } {
  const fields = n + spans.reduce((a, sp) => a + sp.w * sp.h - 1, 0);
  const minCols = Math.max(1, ...spans.map(sp => sp.w));
  const minRows = Math.max(1, ...spans.map(sp => sp.h));
  if (fields <= 1) return { cols: 1, rows: 1 };
  const cols = Math.max(minCols, Math.ceil(Math.sqrt(fields)));
  return { cols, rows: Math.max(minRows, Math.ceil(fields / cols)) };
}

/** A tab is a matrix session when it is a terminal, other than the setup
 *  script's run (it closes itself once the task is ready). */
export function isMatrixSession(t: Tab): t is TerminalTab {
  return t.type === "terminal" && (t as TerminalTab).runTab?.kind !== "setup";
}

/** The sessions of one task's tab list, in the order the task shows them:
 *  the main strip first, then the split panes'. */
export function sessionsOf(taskId: string, tabs: readonly Tab[] | undefined): MatrixCell[] {
  const terms = (tabs ?? []).filter(isMatrixSession);
  const main = terms.filter(t => !t.paneId);
  const pane = terms.filter(t => !!t.paneId);
  return [...main, ...pane].map(t => ({ taskId, tabId: t.id }));
}

/** Wake a task the way opening it would, without opening it: seed (or
 *  restore) its tabs so their ids exist now, and mount its TaskView so the
 *  terminals spawn. No-op for an archived or unknown task. */
export function wakeTask(taskId: string): boolean {
  const st = useApp.getState();
  const task = st.tasks.find(t => t.id === taskId);
  if (!task || task.archived) return false;
  st.ensureDefaultTab(task.id, task.cli || "claude");
  if (!st.mountedTasks.has(task.id)) st.mountTasks([task.id]);
  return true;
}

/** Every session of every awake task: what "Add all" adds. */
export function awakeSessions(): MatrixCell[] {
  const st = useApp.getState();
  const out: MatrixCell[] = [];
  for (const t of st.tasks) {
    if (t.archived || !st.mountedTasks.has(t.id)) continue;
    out.push(...sessionsOf(t.id, st.tabs[t.id]));
  }
  return out;
}

interface MatrixState extends Persisted {
  /** The task the user was in when they opened the matrix, so the back arrow
   *  and the toggle shortcut return there. Session-only. */
  returnTaskId: string | null;
  /** The tile holding the keyboard, so the sidebar can highlight its task
   *  and session the way it does the active ones. Session-only; the
   *  non-reactive copy isTabOnScreenIn reads lives in lib/matrixHosts.ts. */
  focus: MatrixCell | null;

  createBoard: (name: string, cells?: MatrixCell[]) => string;
  renameBoard: (id: string, name: string) => void;
  deleteBoard: (id: string) => void;
  /** Move a board to where `overId` sits, after a drag in the bar. */
  moveBoard: (id: string, overId: string) => void;
  setActiveBoard: (id: string) => void;
  /** Up to MAX_LIVE_TILES; returns how many of `cells` did not fit. */
  addCells: (id: string, cells: MatrixCell[]) => number;
  removeCell: (id: string, cell: MatrixCell) => void;
  clearBoard: (id: string) => void;
  /** Put a board's tiles in this order (cell keys), after a drag. */
  setOrder: (id: string, keys: string[]) => void;
  /** Drop cells whose task or tab no longer exists. */
  pruneBoard: (id: string, keep: (c: MatrixCell) => boolean) => void;
  setGrid: (id: string, grid: MatrixGrid) => void;
  /** One axis's weights; null (or all equal) makes that axis equal again. */
  setTracks: (id: string, axis: "cols" | "rows", weights: number[] | null) => void;
  /** How many fields a tile covers; 1×1 (or null) takes its span off. */
  setSpan: (id: string, cell: MatrixCell, span: MatrixSpan | null) => void;
  setDim: (dim: number) => void;
}

export const useMatrix = create<MatrixState>((set, get) => {
  const commit = (patch: Partial<Persisted>) => {
    set(patch);
    save(get());
  };
  const mapBoard = (id: string, f: (b: MatrixBoard) => MatrixBoard | null) => {
    let changed = false;
    const boards = get().boards.map(b => {
      if (b.id !== id) return b;
      const next = f(b);
      if (next && next !== b) changed = true;
      return next ?? b;
    });
    if (changed) commit({ boards });
  };

  return {
    ...load(),
    returnTaskId: null,
    focus: null,

    createBoard: (name, cells = []) => {
      const id = crypto.randomUUID();
      commit({
        boards: [...get().boards, { id, name: name.trim() || "Matrix", cells: fitCells([], cells).cells, grid: null }],
        activeBoardId: id,
      });
      return id;
    },
    renameBoard: (id, name) => {
      const n = name.trim();
      if (!n) return;
      mapBoard(id, b => (b.name === n ? b : { ...b, name: n }));
    },
    deleteBoard: (id) => {
      const s = get();
      const idx = s.boards.findIndex(b => b.id === id);
      if (idx < 0) return;
      const boards = s.boards.filter(b => b.id !== id);
      // Land on the neighbour the user was looking at, the way closing a tab does.
      const activeBoardId = s.activeBoardId !== id ? s.activeBoardId
        : (boards[idx] ?? boards[idx - 1])?.id ?? null;
      commit({ boards, activeBoardId });
    },
    moveBoard: (id, overId) => {
      const cur = get().boards;
      const ids = moveKey(cur.map(b => b.id), id, overId);
      if (ids.every((x, i) => x === cur[i].id)) return;
      commit({ boards: ids.map(x => cur.find(b => b.id === x)!) });
    },
    setActiveBoard: (id) => {
      if (get().activeBoardId === id) return;
      if (!get().boards.some(b => b.id === id)) return;
      commit({ activeBoardId: id });
    },
    addCells: (id, cells) => {
      let dropped = 0;
      mapBoard(id, b => {
        const fit = fitCells(b.cells, cells);
        dropped = fit.dropped;
        return fit.cells.length === b.cells.length ? b : { ...b, cells: fit.cells };
      });
      return dropped;
    },
    removeCell: (id, cell) => mapBoard(id, b => {
      const next = b.cells.filter(c => !sameCell(c, cell));
      return next.length === b.cells.length ? b : { ...b, cells: next, spans: keepSpans(b.spans, next) };
    }),
    setOrder: (id, keys) => {
      mapBoard(id, b => {
        const cells = applyOrder(b.cells, keys);
        return cells.every((c, i) => c === b.cells[i]) ? b : { ...b, cells };
      });
    },
    clearBoard: (id) => mapBoard(id, b => (b.cells.length ? { ...b, cells: [], spans: undefined } : b)),
    pruneBoard: (id, keep) => mapBoard(id, b => {
      const next = b.cells.filter(keep);
      return next.length === b.cells.length ? b : { ...b, cells: next, spans: keepSpans(b.spans, next) };
    }),
    setGrid: (id, grid) => {
      mapBoard(id, b => ({ ...b, grid }));
    },
    setTracks: (id, axis, weights) => mapBoard(id, b => {
      const w = weights && validWeights(weights) && !weights.every(x => x === weights[0]) ? weights : undefined;
      const cur = b.tracks?.[axis];
      if (!w && !cur) return b;
      if (w && cur && w.length === cur.length && w.every((x, i) => x === cur[i])) return b;
      const { [axis]: _, ...rest } = b.tracks ?? {};
      const tracks: MatrixTracks = w ? { ...rest, [axis]: w } : rest;
      return { ...b, tracks: tracks.cols || tracks.rows ? tracks : undefined };
    }),
    setSpan: (id, cell, span) => mapBoard(id, b => {
      const key = cellKey(cell);
      if (!b.cells.some(c => sameCell(c, cell))) return b;
      const next = span ? clampSpan(span) : ONE;
      const cur = b.spans?.[key] ?? ONE;
      if (cur.w === next.w && cur.h === next.h) return b;
      const { [key]: _, ...rest } = b.spans ?? {};
      const spans = next.w > 1 || next.h > 1 ? { ...rest, [key]: next } : rest;
      return { ...b, spans: Object.keys(spans).length ? spans : undefined };
    }),
    setDim: (dim) => {
      const d = clampDim(dim);
      if (d !== get().dim) commit({ dim: d });
    },
  };
});

// ── Navigation ─────────────────────────────────────────────────────────────

export function isMatrixOpen(): boolean {
  const st = useApp.getState();
  return st.view.page === "matrix" && !st.activeTaskId;
}

/** Show the matrix, remembering the task to come back to. */
export function openMatrix(boardId?: string) {
  const st = useApp.getState();
  if (!isMatrixOpen()) useMatrix.setState({ returnTaskId: st.activeTaskId });
  if (boardId) useMatrix.getState().setActiveBoard(boardId);
  st.setView("matrix");
}

/** Leave the matrix for the task it was opened from, or the dashboard. */
export function closeMatrix() {
  const back = useMatrix.getState().returnTaskId;
  const st = useApp.getState();
  if (back && st.tasks.some(t => t.id === back && !t.archived)) st.setActiveTask(back);
  else st.setView("dashboard");
}

export function toggleMatrix() {
  if (isMatrixOpen()) closeMatrix();
  else openMatrix();
}

/** A sidebar click while the matrix is up: a session the board in front
 *  holds goes to its tile (focused, keyboard in its terminal) instead of
 *  leaving the matrix. A task row picks the task's tile already focused,
 *  else its first. False when the board does not hold it, so the caller
 *  goes on to open the task as usual. */
export function focusMatrixTile(taskId: string, tabId?: string): boolean {
  if (!isMatrixOpen()) return false;
  const m = useMatrix.getState();
  const board = m.boards.find(b => b.id === m.activeBoardId);
  const cells = board?.cells.filter(c => c.taskId === taskId && (!tabId || c.tabId === tabId)) ?? [];
  if (cells.length === 0) return false;
  const cell = cells.find(c => c.tabId === m.focus?.tabId) ?? cells[0];
  setMatrixFocus(cell);
  useMatrix.setState({ focus: cell });
  const host = terminalHost(cell.tabId);
  // Only while the host sits in its tile: a stopped session's tile has none,
  // and focusing the host back in its hidden task would steal nothing useful.
  const tile = host?.closest('[data-testid="matrix-tile"]');
  if (host && tile) {
    tile.scrollIntoView({ block: "nearest" });
    host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.focus();
  }
  return true;
}

/** Open one session from a tile in its own task (the tile's ↗). */
export function openSessionInTask(cell: MatrixCell) {
  const st = useApp.getState();
  st.setActiveTask(cell.taskId);
  st.setActiveTabId(cell.taskId, cell.tabId);
}

/** "Create matrix" from the sidebar: wake every task, collect its sessions,
 *  make a board of them and show it. */
export function createMatrixFrom(name: string, taskIds: string[]) {
  const cells: MatrixCell[] = [];
  let full = false;
  for (const id of taskIds) {
    // A task that would not fit is not woken: starting its agents for a
    // tile it will not get is work for nothing.
    if (cells.length >= MAX_LIVE_TILES) {
      const task = useApp.getState().tasks.find(t => t.id === id);
      if (task && !task.archived) full = true;
      continue;
    }
    if (!wakeTask(id)) continue;
    cells.push(...sessionsOf(id, useApp.getState().tabs[id]));
  }
  if (cells.length > MAX_LIVE_TILES) full = true;
  const boardId = useMatrix.getState().createBoard(name, cells);
  openMatrix(boardId);
  if (full) sayBoardFull();
}

/** The notice for a session that did not go on a board because it is full
 *  (MAX_LIVE_TILES). A toast, not a disabled control: the sidebar marks,
 *  the Add list and Add all all add, and each must say why nothing came. */
export function sayBoardFull() {
  useUI.getState().pushToast(
    i18n.t("panels:matrix.fullMessage", { max: MAX_LIVE_TILES }),
    "warning",
    // Two sentences while the tiles are still coming up: the default 3.2s
    // is gone before they have settled.
    { title: i18n.t("panels:matrix.fullTitle"), ttlMs: 8_000 },
  );
}

/** Free places on a board before it is full. */
function roomOn(boardId: string): number {
  const board = useMatrix.getState().boards.find(b => b.id === boardId);
  return board ? MAX_LIVE_TILES - board.cells.length : 0;
}

/** "Add all": every session of every awake task, as many as fit. */
export function addAllAwake(boardId: string) {
  if (useMatrix.getState().addCells(boardId, awakeSessions()) > 0) sayBoardFull();
}

// ── Membership (sidebar marks, the Add list) ───────────────────────────────

/** Put every session of a task on a board, waking the task if it sleeps. */
export function addTaskToBoard(boardId: string, taskId: string) {
  if (roomOn(boardId) <= 0) { sayBoardFull(); return; }
  if (!wakeTask(taskId)) return;
  if (useMatrix.getState().addCells(boardId, sessionsOf(taskId, useApp.getState().tabs[taskId])) > 0) sayBoardFull();
}

/** Take every session of a task off a board. */
export function removeTaskFromBoard(boardId: string, taskId: string) {
  useMatrix.getState().pruneBoard(boardId, c => c.taskId !== taskId);
}

/** One session on or off a board. Adding wakes its task. */
export function toggleSession(boardId: string, cell: MatrixCell) {
  const board = useMatrix.getState().boards.find(b => b.id === boardId);
  if (!board) return;
  if (board.cells.some(c => sameCell(c, cell))) {
    useMatrix.getState().removeCell(boardId, cell);
  } else if (board.cells.length >= MAX_LIVE_TILES) {
    sayBoardFull();
  } else if (wakeTask(cell.taskId)) {
    useMatrix.getState().addCells(boardId, [cell]);
  }
}

/** The task the right panel shows while the matrix is up: the focused
 *  tile's, else the first tile's on the board in front. Null outside the
 *  matrix, or on an empty board (there is no task to show then). */
export function useMatrixPanelTaskId(): string | null {
  const open = useApp(s => s.view.page === "matrix" && !s.activeTaskId);
  const id = useMatrix(s =>
    s.focus?.taskId ?? s.boards.find(b => b.id === s.activeBoardId)?.cells[0]?.taskId ?? null);
  return open ? id : null;
}

/** The focused tile's session when it belongs to `taskId` and the matrix is
 *  on screen, else null. A string out of each selector, so moving the focus
 *  re-renders the two sidebar rows involved and nothing else. */
export function useMatrixFocusTab(taskId: string): string | null {
  const open = useApp(s => s.view.page === "matrix" && !s.activeTaskId);
  const tabId = useMatrix(s => (s.focus?.taskId === taskId ? s.focus.tabId : null));
  return open ? tabId : null;
}
