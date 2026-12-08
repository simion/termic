// Search field for the "All files" panel. While it holds a query the
// tree stays on screen: on every level the entries with hits move up, folders
// holding hits are marked faintly (their open/closed state untouched) and
// direct hits strongly. Clearing it brings the tree back exactly as it was.
// Decisions and their reasons: docs/ui.md "File search in All files".

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Search, X } from "lucide-react";
import { useApp } from "@/store/app";
import { taskListFilesForFinder } from "@/lib/ipc";
import { FileSearchContext, SEARCH_SETTLE_MS, folderPaths, searchMarks } from "@/lib/fileSearch";
import { cn } from "@/lib/utils";

export function FileSearch({ taskId, reloadToken, children }: {
  taskId: string;
  /** The tree's reload counter: a bump while searching re-reads the list,
   *  so files an agent just wrote show up without retyping. */
  reloadToken: number;
  /** The tree, which reads the marks from FileSearchContext. */
  children: ReactNode;
}) {
  const { t } = useTranslation("task");
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // The query the marks are computed for: `query` once typing has paused
  // for SEARCH_SETTLE_MS. Clearing does not wait (see `matched` below).
  const [settled, setSettled] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const searching = query.trim() !== "";

  // A query belongs to the task it was typed in: switching tasks clears it.
  useEffect(() => { setQuery(""); setSettled(""); setFiles(null); setErr(null); }, [taskId]);

  useEffect(() => {
    // Emptied: forget the old query, or the next first letter would briefly
    // show its marks again.
    if (!searching) { setSettled(""); return; }
    const id = setTimeout(() => setSettled(query), SEARCH_SETTLE_MS);
    return () => clearTimeout(id);
  }, [query, searching]);

  // Read the list when a search starts, and again on every tree reload
  // while one is open. Never while idle: the panel is open all day and the
  // list is a `git ls-files` per repo.
  useEffect(() => {
    if (!searching) return;
    let alive = true;
    taskListFilesForFinder(taskId)
      .then(list => { if (alive) { setFiles(list); setErr(null); } })
      .catch(e => { if (alive) setErr(String(e)); });
    return () => { alive = false; };
  }, [taskId, reloadToken, searching]);

  // An empty field clears the marks at once: Esc puts the tree back without
  // waiting out the pause.
  const matched = searching ? settled : "";
  const dirs = useMemo(() => (files ? folderPaths(files) : null), [files]);
  // Once per settled query (and per list read), never per row or keystroke:
  // the tree reads the result through context, and an unchanged value
  // re-renders nothing.
  const marks = useMemo(() => (files && dirs && matched.trim() ? searchMarks(files, matched, dirs) : null), [files, dirs, matched]);

  /** Enter keeps the best hit, like ⌘P. Pressed before the pause is over,
   *  it matches what is in the field now, not the last settled query. */
  const openBest = () => {
    const path = matched === query ? marks?.best : files && dirs ? searchMarks(files, query, dirs)?.best : null;
    if (!path) return;
    const st = useApp.getState();
    const existing = (st.tabs[taskId] || []).find(x => x.type === "edit" && x.path === path);
    if (existing) {
      st.setActiveTabId(taskId, existing.id);
      st.persistTab(taskId, existing.id);
      return;
    }
    st.openPreviewTab(taskId, { type: "edit", path, title: path.split("/").pop() || path });
    const tab = (useApp.getState().tabs[taskId] || []).find(x => x.type === "edit" && x.path === path);
    if (tab) st.persistTab(taskId, tab.id);
  };

  const clear = () => { setQuery(""); inputRef.current?.focus(); };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative mx-2 mb-1 mt-1.5 flex shrink-0 items-center">
        <Search className={cn("pointer-events-none absolute left-2 h-3.5 w-3.5", searching ? "text-[var(--color-accent)]" : "text-[var(--color-fg-faint)]")} />
        <input
          ref={inputRef}
          value={query}
          placeholder={t("fileSearch.placeholder")}
          data-testid="file-search-input"
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter") { e.preventDefault(); openBest(); }
            else if (e.key === "Escape") {
              // First Esc clears, the second leaves the field.
              e.preventDefault(); e.stopPropagation();
              if (query) setQuery(""); else inputRef.current?.blur();
            }
          }}
          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          className={cn(
            "h-7 w-full rounded-md border bg-transparent pl-8 pr-6 text-[12.5px] text-[var(--color-fg)] outline-none placeholder:text-[var(--color-fg-faint)]",
            searching ? "border-[var(--color-accent)]/50" : "border-[var(--color-border-soft)] focus:border-[var(--color-accent)]/50",
          )}
        />
        {query !== "" && (
          <button
            aria-label={t("fileSearch.clear")}
            data-testid="file-search-clear"
            onMouseDown={e => e.preventDefault()}
            onClick={clear}
            className="absolute right-1 rounded p-0.5 text-[var(--color-fg-faint)] hover:text-[var(--color-fg)]"
          ><X className="h-3.5 w-3.5" /></button>
        )}
      </div>
      {searching && (err || (marks && matched === query && marks.hits.size === 0)) && (
        <div
          data-testid={err ? "file-search-error" : "file-search-empty"}
          className={cn("shrink-0 px-3 pb-1 text-[12px]", err ? "text-[var(--color-err)]" : "text-[var(--color-fg-faint)]")}
        >{err ?? t("fileSearch.noMatches")}</div>
      )}
      <div className="min-h-0 flex-1 overflow-auto py-1">
        <FileSearchContext.Provider value={marks}>{children}</FileSearchContext.Provider>
      </div>
    </div>
  );
}
