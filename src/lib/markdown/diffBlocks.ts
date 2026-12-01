// The rendered markdown diff (DiffPane, Preview on a changed .md file): which
// source lines changed on each side, which rendered blocks that tints, and
// where a line on one side sits on the other, for the block-wise scroll sync.
//
// The line diff is @codemirror/merge's, the one the source diff paints, so
// the rendered and the source view never disagree about what changed. Blocks
// are found through the data-src-line / data-src-end stamps the preview
// already sets for go to line and the line gutter (lib/markdown/lines.ts).

import { Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";
import { elRange, type LineRange } from "./lines";

/** One changed region, as 1-based HALF-OPEN line spans on each side
 *  (`from == to` is a side the region has no lines on: a pure insertion has
 *  an empty `a`, a pure deletion an empty `b`, sitting before line `from`). */
export interface LineChunk { aFrom: number; aTo: number; bFrom: number; bTo: number }

const toText = (s: string) => Text.of(s.split(/\r\n?|\n/));

/** The changed regions between two texts, line-based. */
export function lineChunks(before: string, after: string): LineChunk[] {
  const a = toText(before), b = toText(after);
  // Same depth as the source diff (GH #118), bounded by wall-clock.
  return Chunk.build(a, b, { scanLimit: 50_000, timeout: 1_500 }).map(c => {
    const span = (doc: Text, from: number, to: number) => {
      const start = doc.lineAt(Math.min(from, doc.length)).number;
      // `to` is the start of the line after the chunk (or one past the end):
      // the chunk's last line is the one holding `to - 1`.
      const end = to > from ? doc.lineAt(Math.min(to - 1, doc.length)).number + 1 : start;
      return [start, end] as const;
    };
    const [aFrom, aTo] = span(a, c.fromA, c.toA);
    const [bFrom, bTo] = span(b, c.fromB, c.toB);
    return { aFrom, aTo, bFrom, bTo };
  });
}

/** The changed lines of one side, as inclusive ranges (the stamps' shape). */
export function changedRanges(chunks: readonly LineChunk[], side: "a" | "b"): LineRange[] {
  const out: LineRange[] = [];
  for (const c of chunks) {
    const from = side === "a" ? c.aFrom : c.bFrom, to = side === "a" ? c.aTo : c.bTo;
    if (to > from) out.push({ startLine: from, endLine: to - 1 });
  }
  return out;
}

const overlaps = (r: LineRange, ranges: readonly LineRange[]) =>
  ranges.some(x => x.startLine <= r.endLine && r.startLine <= x.endLine);

/** Put `cls` on every rendered block that holds a changed line, and take it
 *  off every other. Only the INNERMOST such block: a changed list item tints
 *  the item, not the whole list around it. Idempotent, so it runs again after
 *  every rebuild of the preview's DOM. */
export function tintBlocks(host: ParentNode, ranges: readonly LineRange[], cls: string): void {
  const hit: Element[] = [];
  const all = Array.from(host.querySelectorAll("[data-src-line]"));
  for (const el of all) {
    const r = elRange(el);
    if (r && overlaps(r, ranges)) hit.push(el);
  }
  const inner = new Set(hit.filter(el => !hit.some(o => o !== el && el.contains(o))));
  for (const el of all) {
    const on = inner.has(el);
    if (el.classList.contains(cls) !== on) el.classList.toggle(cls, on);
  }
}

/** Where line `line` of one side lands on the other. Outside a chunk the
 *  offset of the regions before it carries it; inside one it lands on the
 *  matching line of the other side's region, or that region's start when it
 *  is shorter (or empty). */
export function mapLine(chunks: readonly LineChunk[], line: number, from: "a" | "b"): number {
  let delta = 0;
  for (const c of chunks) {
    const sFrom = from === "a" ? c.aFrom : c.bFrom, sTo = from === "a" ? c.aTo : c.bTo;
    const oFrom = from === "a" ? c.bFrom : c.aFrom, oTo = from === "a" ? c.bTo : c.aTo;
    if (line < sFrom) break;
    if (line < sTo) return oFrom + Math.min(line - sFrom, Math.max(0, oTo - oFrom - 1));
    delta = oTo - sTo;
  }
  return Math.max(1, line + delta);
}
