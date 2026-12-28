// Settings search: an index of every string the settings pages render, built
// from the i18n catalog (so it follows the UI language), and the pane
// highlighter that marks the hits once a result is opened.
//
// The catalog, not the DOM: most pages are not mounted until you open them,
// and mounting all of them to read their text would fire every page's IPC.
// Each catalog block belongs to one page, which is what a hit routes to.

import { IS_MAC } from "@/lib/platform";
import type { View } from "@/store/app";

export type SettingsTab = NonNullable<View["settingsTab"]>;

export type SearchEntry = { tab: SettingsTab; text: string; key: string };

/** Catalog block -> the page that renders it. Blocks not listed here are not
 *  settings-page text (toasts, sidebar, dialogs) and stay out of the index. */
const BLOCKS: Record<string, Record<string, SettingsTab>> = {
  settings: {
    general: "general", updates: "updates", codeIntel: "general", browserCommand: "general", exclude: "general",
    tasks: "tasks", notifications: "notifications", sandbox: "sandbox",
    access: "mcp", cli: "cli", mcp: "mcp", peers: "remote",
    appearance: "appearance", shortcuts: "shortcuts", profiles: "profiles",
    sync: "sync", prompts: "prompts", agents: "agents", docker: "docker",
    repo: "repositories", runCommands: "repositories",
  },
  remote: { section: "remote", mobile: "mobile", phones: "mobile", qr: "mobile", display: "remote", servers: "servers", addServer: "servers" },
  secrets: { manage: "secrets" },
};

/** Mirrors ShortcutsSection's HIDDEN_ON_MAC: these rows don't render on
 *  macOS, so a search hit for them would route to nothing. */
const HIDDEN_ON_MAC = new Set(["terminalCopy", "terminalPaste"]);

/** Catalog markup -> what the reader sees: `{{x}}` placeholders become an
 *  ellipsis, `<0>`/`<strong>` Trans tags drop. */
export function plain(s: string): string {
  return s.replace(/\{\{[^}]*\}\}/g, "…").replace(/<\/?[a-zA-Z0-9]+>/g, "").replace(/\s+/g, " ").trim();
}

type Bundle = (ns: string) => Record<string, unknown> | undefined;

export function buildIndex(bundle: Bundle): SearchEntry[] {
  const out: SearchEntry[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, key: string, tab: SettingsTab) => {
    if (typeof node === "string") {
      const text = plain(node);
      const id = `${tab}\0${text.toLowerCase()}`;
      if (text.length < 2 || seen.has(id)) return;
      seen.add(id);
      out.push({ tab, text, key });
    } else if (node && typeof node === "object") {
      // a plural set reads as one setting: keep its _other form
      for (const [k, v] of Object.entries(node)) {
        if (/_(zero|one|two|few|many)$/.test(k)) continue;
        if (IS_MAC && key === "settings:shortcuts.defs" && HIDDEN_ON_MAC.has(k)) continue;
        walk(v, `${key}.${k}`, tab);
      }
    }
  };
  for (const [ns, blocks] of Object.entries(BLOCKS)) {
    const b = bundle(ns);
    if (!b) continue;
    for (const [block, tab] of Object.entries(blocks)) walk(b[block], `${ns}:${block}`, tab);
  }
  return out;
}

/** Hits for `query`, page by page in `order`, at most `limit`. Under two
 *  characters there is nothing worth listing. */
export function search(index: SearchEntry[], query: string, order: SettingsTab[], limit = 80): SearchEntry[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const hits = index.filter(e => e.text.toLowerCase().includes(q));
  const rank = (t: SettingsTab) => { const i = order.indexOf(t); return i < 0 ? order.length : i; };
  // stable sort keeps catalog order (top of page first) inside a page
  return hits.sort((a, b) => rank(a.tab) - rank(b.tab)).slice(0, limit);
}

/** A window of `text` around the first hit, so a long hint shows the part
 *  that matched: [before, match, after]. */
export function snippet(text: string, query: string, width = 64): [string, string, string] {
  const i = text.toLowerCase().indexOf(query.trim().toLowerCase());
  if (i < 0) return [text, "", ""];
  const n = query.trim().length;
  const start = Math.max(0, i - Math.floor((width - n) / 3));
  const end = Math.min(text.length, start + width);
  return [(start > 0 ? "…" : "") + text.slice(start, i), text.slice(i, i + n), text.slice(i + n, end) + (end < text.length ? "…" : "")];
}

// ---- pane highlighting ------------------------------------------------------

const ALL = "settings-search";
const CURRENT = "settings-search-current";

type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void };
const registry = (): HighlightRegistry | undefined => (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
const HighlightCtor = (): (new (...r: Range[]) => unknown) | undefined => (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;

export function clearHighlights() {
  registry()?.delete(ALL);
  registry()?.delete(CURRENT);
}

/** Mark every visible occurrence of `query` under `root` (CSS Custom
 *  Highlight API: no DOM writes, so React's tree is untouched), and return
 *  the element to scroll to: the first hit inside the string the user
 *  picked (`exact`), else the first hit at all. The picked string is matched on its
 *  longest literal run, since a placeholder rendered as a value there. */
export function highlightIn(root: HTMLElement, query: string, target?: string): { el: HTMLElement | null; exact: boolean } {
  const q = query.trim().toLowerCase();
  if (q.length < 2) { clearHighlights(); return { el: null, exact: false }; }
  const piece = target ? target.split("…").reduce((a, b) => (b.trim().length > a.length ? b.trim() : a), "").toLowerCase() : "";
  const ranges: Range[] = [];
  let first: Range | null = null;
  let best: Range | null = null;
  let bestEl: HTMLElement | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const el = n.parentElement;
    if (!el || el.closest("script,style") || !el.getClientRects().length) continue;
    const lower = n.data.toLowerCase();
    for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) {
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + q.length);
      ranges.push(r);
      first ??= r;
      if (!best && piece && blockText(el).includes(piece)) best = r;
    }
    // the query can straddle markup (a <strong> inside a hint): still find
    // the picked string's element to scroll to
    if (!best && !bestEl && piece && lower.length && blockText(el).includes(piece)) bestEl = el;
  }
  const reg = registry();
  const H = HighlightCtor();
  // TS loses the loop's assignments to these and narrows them to null
  const hit = best as Range | null, top = first as Range | null;
  if (reg && H) {
    reg.set(ALL, new H(...ranges));
    const cur = hit ?? (piece ? null : top);
    if (cur) reg.set(CURRENT, new H(cur)); else reg.delete(CURRENT);
  }
  if (hit) return { el: hit.startContainer.parentElement, exact: true };
  if (bestEl) return { el: bestEl, exact: true };
  return { el: top?.startContainer.parentElement ?? null, exact: false };
}

function blockText(el: HTMLElement): string {
  const block = el.closest("p,li,label,h1,h2,h3,h4,button,td,div") as HTMLElement | null;
  return (block ?? el).textContent?.replace(/\s+/g, " ").toLowerCase() ?? "";
}
