// Keep the old references for whatever a refetch did not change.
//
// loadAll runs on every window focus and replaces `tasks` and `projects` with
// freshly parsed arrays, so every subscriber to either (dozens: the sidebar,
// board, history, tab bars) re-rendered on each alt-tab even when nothing on
// disk had moved. Handing back the previous array when it is equal turns that
// into no render at all, and keeping unchanged items keeps row-level memo
// working when one task did change.
//
// Plain JSON data only (what an IPC call returns): no Maps, Dates or cycles.

export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

/** `next`, with each item replaced by its `prev` twin (same key, equal value),
 *  or `prev` itself when nothing at all changed, order included. */
export function shareArray<T>(prev: readonly T[], next: T[], key: (t: T) => string): T[] {
  const old = new Map(prev.map(t => [key(t), t]));
  let changed = prev.length !== next.length;
  const out = next.map((t, i) => {
    const o = old.get(key(t));
    if (o === undefined || !sameJson(o, t)) { changed = true; return t; }
    if (prev[i] !== o) changed = true;
    return o;
  });
  return changed ? out : (prev as T[]);
}
