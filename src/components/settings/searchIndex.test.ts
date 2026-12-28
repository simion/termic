import { describe, expect, it, vi } from "vitest";
import en from "@/locales/en";

const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get IS_MAC() { return platform.mac; },
}));

const { buildIndex, plain, search, snippet } = await import("./searchIndex");

const bundle = (ns: string) => (en as unknown as Record<string, Record<string, unknown>>)[ns];
const index = buildIndex(bundle);

describe("settings search index", () => {
  it("strips placeholders and Trans tags", () => {
    expect(plain("Archives {{count}} <strong>task</strong>.")).toBe("Archives … task.");
  });

  it("routes each block to the page that renders it", () => {
    expect(index.find(e => e.text === "Language")?.tab).toBe("general");
    expect(index.find(e => e.key.startsWith("remote:addServer"))?.tab).toBe("servers");
    expect(index.find(e => e.key.startsWith("secrets:manage"))?.tab).toBe("secrets");
  });

  it("leaves out text no settings page shows", () => {
    expect(index.some(e => e.key.startsWith("settings:rail") || e.key.startsWith("remote:sidebar"))).toBe(false);
  });

  it("leaves out terminal copy/paste shortcuts on macOS, where that row doesn't render", () => {
    platform.mac = true;
    const macIndex = buildIndex(bundle);
    expect(macIndex.some(e => e.key.startsWith("settings:shortcuts.defs.terminalCopy"))).toBe(false);
    expect(macIndex.some(e => e.key.startsWith("settings:shortcuts.defs.terminalPaste"))).toBe(false);
    expect(macIndex.some(e => e.key.startsWith("settings:shortcuts.defs.toggleTerminal"))).toBe(true);
    platform.mac = false;
    const otherIndex = buildIndex(bundle);
    expect(otherIndex.some(e => e.key.startsWith("settings:shortcuts.defs.terminalCopy"))).toBe(true);
    expect(otherIndex.some(e => e.key.startsWith("settings:shortcuts.defs.terminalPaste"))).toBe(true);
  });

  it("folds plural pairs into one entry", () => {
    expect(index.filter(e => e.key.startsWith("settings:repo.removeArchives")).length).toBe(1);
  });

  it("matches case-insensitively, in rail order, and ignores one character", () => {
    const order = ["agents", "general"] as const;
    const hits = search(index, "LANGUAGE", [...order]);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every(h => h.text.toLowerCase().includes("language"))).toBe(true);
    // listed pages in order, unlisted ones after them
    const rank = hits.map(h => { const i = (order as readonly string[]).indexOf(h.tab); return i < 0 ? 9 : i; });
    expect(rank).toEqual([...rank].sort((a, b) => a - b));
    expect(search(index, "a", ["general"])).toEqual([]);
  });

  it("windows a long string around the hit", () => {
    const [a, m, b] = snippet("x".repeat(100) + "needle" + "y".repeat(100), "NEEDLE", 40);
    expect(m).toBe("needle");
    expect(a.startsWith("…")).toBe(true);
    expect(b.endsWith("…")).toBe(true);
  });
});
