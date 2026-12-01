// Strict name matcher for lists that show EVERY hit with equal weight, such
// as a marked tree or a filtered menu. The ⌘P finder's fuzzyMatch falls back
// to scattering a term's letters over the whole path, which is harmless in a
// list ranked by score (the scatter lands at the bottom) and wrong where
// every hit looks the same, since it is indistinguishable from a real one: "readme" marked usageUnknownDismissed.ts
// for its r-e-a-D-m-e. Here a term matches a name in exactly two ways:
//
//   1. as a substring, case-insensitive ("readme" → README.md);
//   2. as an abbreviation over word starts, camelCase / PascalCase humps and
//      anything after `-` `_` `.` `/` or a letter/digit change: each piece of
//      the term is a prefix of a word, pieces in order, words may be skipped
//      ("uud", "usUnDis", "uDis" → usageUnknownDismissed).
//
// Nothing else, so a typo finds nothing.

export interface NameMatch {
  /** Higher is better: a substring beats an abbreviation, an earlier and
   *  word-aligned substring beats a later one. */
  score: number;
  /** Indexes into the name, for highlighting. */
  matches: number[];
}

const isAlnum = (c: string) => /[\p{L}\p{N}]/u.test(c);
const isUpper = (c: string) => c !== c.toLowerCase() && c === c.toUpperCase();
const isDigit = (c: string) => c >= "0" && c <= "9";

/** Where each word of `name` starts. */
export function wordStarts(name: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    if (!isAlnum(c)) continue;
    if (i === 0) { out.push(i); continue; }
    const p = name[i - 1];
    if (!isAlnum(p)) out.push(i);
    else if (isUpper(c) && !isUpper(p)) out.push(i); // fooBar
    else if (isUpper(c) && isUpper(p) && i + 1 < name.length && !isUpper(name[i + 1]) && isAlnum(name[i + 1]) && !isDigit(name[i + 1])) out.push(i); // HTMLParser → Parser
    else if (isDigit(c) !== isDigit(p)) out.push(i); // v2, 2026_11
  }
  return out;
}

/** One term against one name, or null. */
export function matchName(name: string, term: string): NameMatch | null {
  const t = term.toLowerCase();
  if (!t) return null;
  const lower = name.toLowerCase();
  const starts = wordStarts(name);
  const startSet = new Set(starts);

  let best: { idx: number; score: number } | null = null;
  for (let i = lower.indexOf(t); i !== -1; i = lower.indexOf(t, i + 1)) {
    const sc = 1000 + (i === 0 ? 50 : 0) + (startSet.has(i) ? 25 : 0) - i;
    if (!best || sc > best.score) best = { idx: i, score: sc };
  }
  if (best) return { score: best.score, matches: Array.from({ length: t.length }, (_, k) => best!.idx + k) };

  // Abbreviation: split the term into word prefixes, longest piece first so
  // "usUnDis" takes "us" from usage rather than "u" and failing on "s".
  const go = (qi: number, wi: number): number[] | null => {
    if (qi === t.length) return [];
    for (let w = wi; w < starts.length; w++) {
      const s = starts[w];
      let k = 0;
      while (qi + k < t.length && s + k < lower.length && lower[s + k] === t[qi + k] && (k === 0 || !startSet.has(s + k))) k++;
      for (; k > 0; k--) {
        const rest = go(qi + k, w + 1);
        if (rest) return [...Array.from({ length: k }, (_, j) => s + j), ...rest];
      }
    }
    return null;
  };
  const m = go(0, 0);
  if (!m) return null;
  return { score: 500 - (m[0] ?? 0) - name.length * 0.1, matches: m };
}

/** Every whitespace-separated term must match `name`. Used by the branch
 *  menus, where the name is the whole ref ("backup/alice_fix_login_…"). */
export function matchAllTerms(name: string, query: string): NameMatch | null {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  const all = new Set<number>();
  let score = 0;
  for (const term of terms) {
    const m = matchName(name, term);
    if (!m) return null;
    score += m.score;
    for (const i of m.matches) all.add(i);
  }
  return { score, matches: [...all].sort((a, b) => a - b) };
}

/** A task-relative path matches when every term matches one of its segments
 *  and at least one matches the entry's own name, which is what makes the
 *  entry the hit rather than a folder above it ("task right" → the
 *  RightPanel.tsx under task/). The indexes are into the NAME. */
export function matchPath(path: string, query: string): NameMatch | null {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  const segs = path.split("/");
  const name = segs[segs.length - 1];
  const above = segs.slice(0, -1);
  const own = new Set<number>();
  let score = 0;
  let inName = false;
  for (const term of terms) {
    const m = matchName(name, term);
    if (m) {
      inName = true;
      score += m.score;
      for (const i of m.matches) own.add(i);
      continue;
    }
    if (!above.some(s => matchName(s, term))) return null;
  }
  if (!inName) return null;
  return { score: score - name.length * 0.1, matches: [...own].sort((a, b) => a - b) };
}

/** A menu's names filtered by `query`, in their own order (the list's order
 *  means something, e.g. most recent first), each with its highlight. A
 *  blank query keeps every name. */
export function filterNames(names: readonly string[], query: string): { name: string; matches: number[] }[] {
  if (!query.trim()) return names.map(name => ({ name, matches: [] }));
  const out: { name: string; matches: number[] }[] = [];
  for (const name of names) {
    const m = matchAllTerms(name, query);
    if (m) out.push({ name, matches: m.matches });
  }
  return out;
}
