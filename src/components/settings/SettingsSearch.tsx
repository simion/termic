// The rail's search box, its result list, and the hook that marks the hits in
// the open page. Index and matching live in searchIndex.ts.

import { useEffect, useMemo, useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { buildIndex, clearHighlights, highlightIn, search, snippet, type SearchEntry, type SettingsTab } from "./searchIndex";

export type SearchTarget = { entry: SearchEntry; n: number };

export function SettingsSearchInput({ query, onQuery, onEnter }: {
  query: string; onQuery: (q: string) => void; onEnter: () => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <div className="relative mb-2">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-fg-faint)]" />
      <input
        data-testid="settings-search"
        value={query}
        onChange={e => onQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter") onEnter();
          // first Esc clears the box; Settings' own two-step Esc only sees
          // the ones after that (it skips a defaultPrevented key)
          else if (e.key === "Escape" && query) { e.preventDefault(); onQuery(""); }
        }}
        placeholder={t("rail.search")}
        aria-label={t("rail.search")}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        className="h-8 w-full rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] pl-8 pr-7 text-[13px] text-[var(--color-fg)] outline-none placeholder:text-[var(--color-fg-faint)] focus:border-[var(--color-accent)]"
      />
      {query && (
        <button type="button" onClick={() => onQuery("")} aria-label={t("rail.searchClear")} title={t("rail.searchClear")}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--color-fg-faint)] hover:text-[var(--color-fg)]">
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/** Index for the current language, with each page's rail label added so a
 *  page is findable by its own name. */
export function useSettingsIndex(labels: Partial<Record<SettingsTab, string>>): SearchEntry[] {
  const { i18n } = useTranslation();
  const lang = i18n.language;
  const key = JSON.stringify(labels);
  return useMemo(() => {
    const own = Object.entries(labels).map(([tab, text]) => ({ tab: tab as SettingsTab, text: text!, key: `rail:${tab}` }));
    return [...own, ...buildIndex(ns => i18n.getResourceBundle(lang, ns) as Record<string, unknown> | undefined)];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang, key]);
}

export function SettingsSearchResults({ index, query, order, labels, picked, onPick }: {
  index: SearchEntry[]; query: string; order: SettingsTab[];
  labels: Partial<Record<SettingsTab, string>>;
  picked: SearchEntry | null; onPick: (e: SearchEntry) => void;
}) {
  const { t } = useTranslation("settings");
  const hits = useMemo(() => search(index, query, order), [index, query, order]);
  if (query.trim().length < 2) return <div className="px-3 py-2 text-[12.5px] text-[var(--color-fg-faint)]">{t("rail.searchShort")}</div>;
  if (!hits.length) return <div data-testid="settings-search-empty" className="px-3 py-2 text-[12.5px] text-[var(--color-fg-faint)]">{t("rail.searchNone")}</div>;
  let lastTab: SettingsTab | null = null;
  return (
    <div data-testid="settings-search-results">
      {hits.map(e => {
        const head = e.tab !== lastTab ? labels[e.tab] : null;
        lastTab = e.tab;
        const [a, m, b] = snippet(e.text, query);
        return (
          <div key={e.key + e.text}>
            {head && <div className="mt-2 px-2.5 pb-0.5 text-[11px] uppercase tracking-wider text-[var(--color-fg-faint)] first:mt-0">{head}</div>}
            <button
              type="button"
              data-search-hit={e.tab}
              onClick={() => onPick(e)}
              className={cn(
                "block w-full rounded-md px-2.5 py-1.5 text-left text-[12.5px] leading-snug",
                picked === e ? "bg-[var(--color-sel)] text-[var(--color-fg)]" : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
              )}
            >
              {a}<mark className="rounded-sm bg-[var(--color-accent-soft)] px-px text-[var(--color-fg)]">{m}</mark>{b}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** Mark `query` in the open page while the box has one, and on a pick scroll
 *  to the picked string and flash its row. Pages mount lazily and load data
 *  after mount, so it re-marks on DOM changes and keeps trying to reach the
 *  pick for a moment before settling for the first hit. */
export function useSearchHighlight(pane: RefObject<HTMLElement | null>, query: string, target: SearchTarget | null, page: string) {
  const pendingRef = useRef<SearchTarget | null>(null);
  useEffect(() => { pendingRef.current = target; }, [target]);
  useEffect(() => {
    const root = pane.current;
    if (!root || query.trim().length < 2) { clearHighlights(); return; }
    const started = performance.now();
    let raf = 0;
    let tried = 0;
    const run = () => {
      raf = 0;
      const pending = pendingRef.current;
      const { el, exact } = highlightIn(root, query, pending?.entry.text);
      if (!pending) return;
      if (!exact) {
        const waited = performance.now() - started;
        // not on the open sub-tab: once the page has had a beat to load,
        // step through its sub-tabs (Appearance, Secrets, a project's
        // settings) until one shows the pick
        const tabs = root.querySelectorAll<HTMLElement>(SUBTABS);
        if (waited > 250 && tried < tabs.length) { tabs[tried++].click(); return; }
        if (waited < 1500) return;
      }
      pendingRef.current = null;
      if (!el) return;
      el.scrollIntoView({ block: "center" });
      flash(el);
    };
    run();
    const mo = new MutationObserver(() => { if (!raf) raf = requestAnimationFrame(run); });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    // a pick that never shows up exactly still lands on the first hit
    const late = window.setInterval(() => { if (!raf && pendingRef.current) raf = requestAnimationFrame(run); }, 300);
    return () => { mo.disconnect(); cancelAnimationFrame(raf); window.clearInterval(late); };
  }, [pane, query, target, page]);
  useEffect(() => clearHighlights, []);
}

const SUBTABS = "[data-appearance-tab],[data-secrets-tab],[data-repo-tab]";

function flash(el: HTMLElement) {
  const row = (el.closest("label,li,p,h2,h3,h4") as HTMLElement | null) ?? el;
  const c = getComputedStyle(document.documentElement).getPropertyValue("--color-accent-soft").trim();
  if (c) row.animate([{ backgroundColor: c }, { backgroundColor: "transparent" }], { duration: 1600, easing: "ease-out" });
}
