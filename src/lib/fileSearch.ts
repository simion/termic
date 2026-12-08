// Marks for the "All files" panel's search field. The same file list
// as the ⌘P finder, but the strict matcher of nameMatch.ts: the tree weighs
// every hit equally, so ⌘P's scattered-letter fallback would mark files that
// only look matched. Decisions and their reasons: docs/ui.md "File search in
// All files".

import { createContext } from "react";
import { matchPath } from "@/lib/nameMatch";
import type { FileEntry } from "@/lib/types";

/** How long typing has to pause before the tree is matched. One pass over a
 *  60k-file repo took 100 to 130 ms (spikes past a second), so matching on
 *  every keystroke made the field itself lag. The field stays instant; only
 *  the marks wait for the pause. */
export const SEARCH_SETTLE_MS = 120;

export interface SearchMarks {
  /** Direct hits, file or folder, by task-relative path: a term matches the
   *  entry's own name. The value indexes into the NAME, for highlighting. */
  hits: ReadonlyMap<string, number[]>;
  /** Folders with a direct hit somewhere below them. */
  within: ReadonlySet<string>;
  /** The best-scoring file hit, what Enter in the field opens. */
  best: string | null;
}

/** Read by every tree row; null while the field is empty. The value only
 *  changes when the query or the file list does, so an idle tree never
 *  re-renders because of it. */
export const FileSearchContext = createContext<SearchMarks | null>(null);

/** A path matches DIRECTLY when a term matches the entry's own name (see
 *  matchPath). A term that only matches a folder name belongs to that
 *  folder: "issues" marks the `issues` folder, not every file under it. */
function directMatch(path: string, query: string): { score: number; name: number[] } | null {
  const m = matchPath(path, query);
  return m && { score: m.score, name: m.matches };
}

/** Folders are not in the list (it is `git ls-files`), so they are derived
 *  from the file paths: every ancestor of a listed file. Depends on the list
 *  only, so the field computes it once per list read, not per query. */
export function folderPaths(files: readonly string[]): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const f of files) {
    for (let i = f.indexOf("/"); i !== -1; i = f.indexOf("/", i + 1)) dirs.add(f.slice(0, i));
  }
  return dirs;
}

export function searchMarks(
  files: readonly string[],
  query: string,
  dirs: ReadonlySet<string> = folderPaths(files),
): SearchMarks | null {
  const q = query.trim();
  if (!q) return null;
  const hits = new Map<string, number[]>();
  let best: string | null = null;
  let bestScore = -Infinity;
  for (const f of files) {
    const m = directMatch(f, q);
    if (!m) continue;
    hits.set(f, m.name);
    if (m.score > bestScore) { bestScore = m.score; best = f; }
  }
  for (const d of dirs) {
    const m = directMatch(d, q);
    if (m) hits.set(d, m.name);
  }
  const within = new Set<string>();
  for (const p of hits.keys()) {
    for (let i = p.lastIndexOf("/"); i > 0; i = p.lastIndexOf("/", i - 1)) {
      const parent = p.slice(0, i);
      if (within.has(parent)) break; // its ancestors are in already
      within.add(parent);
    }
  }
  return { hits, within, best };
}

/** One level of the tree, hits and folders holding hits first, the rest after;
 *  each group keeps the listing's own order. Without marks the same array
 *  comes back, so an idle tree allocates nothing. */
export function orderForSearch(entries: FileEntry[], parentRel: string, marks: SearchMarks | null): FileEntry[] {
  if (!marks) return entries;
  const up: FileEntry[] = [];
  const rest: FileEntry[] = [];
  for (const e of entries) {
    const rel = parentRel ? `${parentRel}/${e.name}` : e.name;
    (marks.hits.has(rel) || marks.within.has(rel) ? up : rest).push(e);
  }
  return up.length ? [...up, ...rest] : entries;
}
