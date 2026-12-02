import { requireTermicApi, snap, waitForAppShell, waitForText } from "../helpers";

// Settings search (Settings.tsx rail, SettingsSearch.tsx): the box above
// General lists every settings string that matches, a pick opens its page,
// scrolls to it and marks the hits, and clearing the box brings the rail back.
describe("settings search", () => {
  const box = () => $('[data-testid="settings-search"]');
  const hits = () => browser.execute(() =>
    [...document.querySelectorAll<HTMLElement>("[data-search-hit]")].map(b => ({ tab: b.dataset.searchHit, text: b.textContent })),
  );
  // the marks live in CSS.highlights, not the DOM: read their text back
  const marked = () => browser.execute(() => {
    const read = (name: string) => {
      const h = (CSS as unknown as { highlights?: Map<string, Iterable<Range>> }).highlights?.get(name);
      return h ? [...h].map(r => r.toString()) : null;
    };
    return { all: read("settings-search"), current: read("settings-search-current") };
  });

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    await (await box()).waitForDisplayed();
  });

  after(async () => {
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("sits above General and leaves the rail alone until you type two characters", async () => {
    const order = await browser.execute(() => {
      const rail = document.querySelector('[data-testid="settings-rail"]')!;
      const input = rail.querySelector('[data-testid="settings-search"]')!;
      const general = rail.querySelector('[data-rail-item="general"]')!;
      return input.compareDocumentPosition(general) & Node.DOCUMENT_POSITION_FOLLOWING;
    });
    expect(order).toBeTruthy();
    await (await box()).setValue("f");
    await waitForText("Type at least two characters.");
    expect(await $('[data-rail-item="general"]').isExisting()).toBe(false);
  });

  it("finds text on a page that is not open, and a pick opens it with the hit marked", async () => {
    await (await box()).setValue("font size");
    await browser.waitUntil(async () => (await hits()).some(h => h.tab === "appearance"), { timeout: 5000 });
    const list = await hits();
    expect(list.every(h => h.text!.toLowerCase().includes("font size"))).toBe(true);
    await snap("settings-search-results.png");

    await browser.execute(() => {
      const b = [...document.querySelectorAll<HTMLElement>('[data-search-hit="appearance"]')]
        .find(x => x.textContent === "Terminal font size");
      if (!b) throw new Error("no 'Terminal font size' hit");
      b.click();
    });
    await browser.waitUntil(
      () => browser.execute(() => window.__termic!.useApp.getState().view.settingsTab === "appearance"),
      { timeout: 5000 },
    );
    await browser.waitUntil(async () => (await marked()).current?.length === 1, { timeout: 5000, timeoutMsg: "the pick was never marked" });
    const m = await marked();
    expect(m.current![0].toLowerCase()).toBe("font size");
    expect(m.all!.length).toBeGreaterThanOrEqual(1);
    // the picked row is the selected one in the results
    const sel = await browser.execute(() =>
      [...document.querySelectorAll<HTMLElement>("[data-search-hit]")].filter(b => b.className.includes("color-sel")).map(b => b.textContent));
    expect(sel).toEqual(["Terminal font size"]);
    // and it was scrolled into the pane's view
    const inView = await browser.execute(() => {
      const pane = document.querySelector('[data-testid="settings-pane"]')!.getBoundingClientRect();
      const h = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights.get("settings-search-current")!;
      const r = [...h][0].getBoundingClientRect();
      return r.top >= pane.top && r.bottom <= pane.bottom;
    });
    expect(inView).toBe(true);
    await snap("settings-search-picked.png");
  });

  it("opens the sub-tab a pick lives on", async () => {
    // Appearance opens on Terminal; editor settings live on the Editor tab
    await (await box()).setValue("Editor font size");
    await browser.waitUntil(async () => (await hits()).some(h => h.text === "Editor font size"), { timeout: 5000 });
    await browser.execute(() => {
      [...document.querySelectorAll<HTMLElement>('[data-search-hit="appearance"]')].find(x => x.textContent === "Editor font size")!.click();
    });
    await browser.waitUntil(async () => (await marked()).current?.[0] === "Editor font size", { timeout: 5000, timeoutMsg: "the Editor tab never opened on the pick" });
    const active = await browser.execute(() =>
      document.querySelector<HTMLElement>('[data-appearance-tab="editor"]')!.className.includes("text-[var(--color-fg)]"));
    expect(active).toBe(true);
  });

  it("finds a page by its own name and by text from another namespace", async () => {
    await (await box()).setValue("remote control");
    await browser.waitUntil(async () => (await hits()).some(h => h.tab === "remote"), { timeout: 5000 });
    await (await box()).setValue("zzqx no such setting");
    await (await $('[data-testid="settings-search-empty"]')).waitForDisplayed();
  });

  it("Enter opens the first hit; Esc clears the box first and leaves Settings open", async () => {
    await (await box()).setValue("Show tips");
    await browser.waitUntil(async () => (await hits()).length > 0, { timeout: 5000 });
    await browser.keys("Enter");
    await browser.waitUntil(
      () => browser.execute(() => window.__termic!.useApp.getState().view.settingsTab === "general"),
      { timeout: 5000 },
    );
    await browser.keys("Escape");
    await browser.waitUntil(async () => (await (await box()).getValue()) === "", { timeout: 3000 });
    expect(await browser.execute(() => !!window.__termic!.useApp.getState().view.settingsOpen)).toBe(true);
    await (await $('[data-rail-item="general"]')).waitForDisplayed();
    const m = await marked();
    expect(m.all).toBeNull();
  });
});
