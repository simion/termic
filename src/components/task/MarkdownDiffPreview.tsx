// A changed markdown file, rendered: the old version on the left, the new one
// on the right, the blocks holding changed lines tinted (removed/changed red
// on the left, new/changed green on the right). Both sides are ordinary
// MarkdownPreviews; this component only adds the tint and keeps the two
// scrolled to the same section.
//
// The tint runs off the rendered DOM's source-line stamps, so it is applied
// again after every rebuild of either preview (a MutationObserver on the
// children, never on attributes, or the tint would observe itself).

import { useEffect, useMemo, useRef } from "react";
import { MarkdownPreview, type MarkdownCtx } from "./MarkdownPreview";
import type { ReaderSettings } from "@/lib/markdown/reader";
import { changedRanges, lineChunks, mapLine, tintBlocks, type LineChunk } from "@/lib/markdown/diffBlocks";
import { blockForLine, elRange, type LineRange } from "@/lib/markdown/lines";

type Side = "a" | "b";

/** The block at the top edge of `scroller`: the innermost stamped element
 *  that straddles it (descendants follow their ancestors in document order,
 *  so the last match is the innermost), and how far into it the edge is.
 *  With the edge in the margin BETWEEN two blocks nothing straddles it; the
 *  first block below the edge stands in, at its very top. Without that, a
 *  scroll that stops in a gap moved nothing on the other side. */
function topBlock(scroller: HTMLElement): { line: number; frac: number } | null {
  const top = scroller.getBoundingClientRect().top + 1;
  let best: { line: number; frac: number } | null = null;
  let below: { line: number; top: number } | null = null;
  for (const el of Array.from(scroller.querySelectorAll<HTMLElement>(".markdown-body [data-src-line]"))) {
    const r = el.getBoundingClientRect();
    if (!r.height) continue;
    const range = elRange(el);
    if (!range) continue;
    if (r.top > top) {
      // `<=`: on a tie the later, innermost element wins, as above.
      if (!below || r.top <= below.top) below = { line: range.startLine, top: r.top };
      continue;
    }
    if (r.bottom <= top) continue;
    best = { line: range.startLine, frac: (top - r.top) / r.height };
  }
  return best ?? (below && { line: below.line, frac: 0 });
}

/** The scrollTop that puts the block holding `line` at the top of
 *  `scroller`, `frac` of the way in: go to line's choice of block
 *  (`blockForLine`). Null with nothing to land on. */
function scrollTopFor(scroller: HTMLElement, line: number, frac: number): number | null {
  const els: HTMLElement[] = [], ranges: LineRange[] = [];
  for (const el of Array.from(scroller.querySelectorAll<HTMLElement>(".markdown-body [data-src-line]"))) {
    const r = elRange(el);
    if (r && el.getClientRects().length) { els.push(el); ranges.push(r); }
  }
  const i = blockForLine(ranges, line);
  const pick = els[i < 0 ? els.length - 1 : i];
  if (!pick) return null;
  const box = pick.getBoundingClientRect();
  const sTop = scroller.getBoundingClientRect().top;
  return scroller.scrollTop + (box.top - sTop) + frac * box.height;
}

export function MarkdownDiffPreview({
  before, after, themeDark, ctx, refPath, reader, ownsFind, remoteImagesAllowed, onAlwaysLoadRemoteImages,
}: {
  before: string;
  after: string;
  themeDark: boolean;
  ctx: MarkdownCtx;
  refPath: string;
  reader: ReaderSettings;
  /** Whether ⌘F may belong to one of these previews at all (TaskView's
   *  `ownsFind`). Each side then takes it only while the focus is inside it
   *  (`editorVisible`), so the side you clicked into is the one searched,
   *  and with the focus elsewhere neither claims the key. */
  ownsFind: boolean;
  remoteImagesAllowed: boolean;
  onAlwaysLoadRemoteImages?: () => void;
}) {
  const sideRef = { a: useRef<HTMLDivElement>(null), b: useRef<HTMLDivElement>(null) };
  const chunks = useMemo<LineChunk[]>(() => lineChunks(before, after), [before, after]);

  // Tint, and again whenever either preview rebuilds its document.
  useEffect(() => {
    const a = sideRef.a.current, b = sideRef.b.current;
    if (!a || !b) return;
    const delRanges = changedRanges(chunks, "a"), insRanges = changedRanges(chunks, "b");
    let timer: number | null = null;
    const apply = () => {
      timer = null;
      tintBlocks(a, delRanges, "md-diff-del");
      tintBlocks(b, insRanges, "md-diff-ins");
    };
    apply();
    // A timer, not rAF: rAF is frozen while the window is occluded, and a
    // preview rendered there must still come out tinted (docs/gotchas.md).
    const mo = new MutationObserver(() => {
      if (timer === null) timer = window.setTimeout(apply, 0);
    });
    mo.observe(a, { childList: true, subtree: true });
    mo.observe(b, { childList: true, subtree: true });
    return () => { mo.disconnect(); if (timer !== null) window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chunks]);

  // Block-wise scroll sync: the block at one side's top edge, mapped through
  // the line diff, goes to the other side's top edge at the same depth. A
  // scroll WE set is not echoed back: its event is expected and swallowed.
  useEffect(() => {
    const scrollerOf = (s: Side) =>
      sideRef[s].current?.querySelector<HTMLElement>(".markdown-body")?.parentElement ?? null;
    const expect: Record<Side, number | null> = { a: null, b: null };
    const onScroll = (from: Side) => () => {
      const src = scrollerOf(from), other: Side = from === "a" ? "b" : "a", dst = scrollerOf(other);
      if (!src || !dst) return;
      const want = expect[from];
      if (want !== null) {
        expect[from] = null;
        if (Math.abs(src.scrollTop - want) < 2) return;
      }
      const at = topBlock(src);
      const target = at
        ? scrollTopFor(dst, mapLine(chunks, at.line, from), at.frac)
        : src.scrollTop <= 0 ? 0 : null;
      if (target === null) return;
      const next = Math.max(0, Math.min(target, dst.scrollHeight - dst.clientHeight));
      if (Math.abs(dst.scrollTop - next) < 1) return;
      expect[other] = next;
      dst.scrollTop = next;
    };
    const subs: Array<() => void> = [];
    // The scrollers mount with the lazily loaded previews: attach on capture
    // at the side's own wrapper, which exists from the first render.
    for (const s of ["a", "b"] as const) {
      const wrap = sideRef[s].current;
      if (!wrap) continue;
      const fn = onScroll(s);
      const h = (e: Event) => { if (e.target === scrollerOf(s)) fn(); };
      wrap.addEventListener("scroll", h, true);
      subs.push(() => wrap.removeEventListener("scroll", h, true));
    }
    return () => subs.forEach(f => f());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chunks]);

  const side = (s: Side) => (
    <div
      ref={sideRef[s]}
      data-testid={`diff-md-side-${s === "a" ? "before" : "after"}`}
      className={s === "a"
        ? "min-h-0 min-w-0 flex-1 overflow-hidden border-r border-[var(--color-border-soft)]"
        : "min-h-0 min-w-0 flex-1 overflow-hidden"}
    >
      <MarkdownPreview
        text={s === "a" ? before : after}
        themeDark={themeDark}
        ctx={ctx}
        refPath={refPath}
        reader={reader}
        ownsFind={ownsFind}
        editorVisible
        remoteImagesAllowed={remoteImagesAllowed}
        onAlwaysLoadRemoteImages={onAlwaysLoadRemoteImages}
      />
    </div>
  );

  return (
    <div data-testid="diff-md-preview" className="flex h-full min-h-0">
      {side("a")}
      {side("b")}
    </div>
  );
}
