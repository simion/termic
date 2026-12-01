// The Claude themes (#474): "Claude" (id claude-contrast) and "Claude Soft"
// (id claude). What they promise is a number, so the numbers are measured
// on the colours the running app resolves.
import { archiveTask, openTask, requireTermicApi, snap, waitForAppShell } from "../helpers.js";

/** WCAG contrast of each token against the sidebar's ground, resolved by the
 *  engine (color-mix and all) through a canvas. */
const ratios = (tokens: string[]) => browser.execute((names) => {
  const cv = document.createElement("canvas");
  cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true })!;
  const probe = document.createElement("span");
  document.body.append(probe);
  const rgb = (token: string) => {
    probe.style.color = `var(--color-${token})`;
    cx.clearRect(0, 0, 1, 1);
    cx.fillStyle = getComputedStyle(probe).color;
    cx.fillRect(0, 0, 1, 1);
    return [...cx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const lum = (c: number[]) => {
    const [r, g, b] = c.map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const bg = lum(rgb("bg-1"));
  const out: Record<string, number> = {};
  for (const n of names) { const l = lum(rgb(n)); out[n] = (Math.max(l, bg) + 0.05) / (Math.min(l, bg) + 0.05); }
  probe.remove();
  return out;
}, tokens);

const theme = (mode: string) => browser.execute((m) => { window.__termic!.usePrefs.getState().setThemeMode(m as never); }, mode);

describe("Claude themes", () => {
  let was = "claude";
  let task = "";
  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    was = await browser.execute(() => window.__termic!.usePrefs.getState().themeMode);
    task = await openTask("e2e-contrast");
  });
  after(async () => { await theme(was); if (task) await archiveTask(task); });

  it("keeps every text token readable on the sidebar", async () => {
    await theme("claude-contrast");
    expect(await browser.execute(() => document.documentElement.classList.contains("claude-contrast"))).toBe(true);
    const r = await ratios(["fg", "fg-dim", "fg-faint", "loc", "accent", "mark-working"]);
    for (const [k, v] of Object.entries(r)) if (v < 4.5) throw new Error(`${k} is ${v.toFixed(2)}:1, under 4.5`);
    // Idle rows are the exception: dimmed on purpose, but not past these.
    const idle = await ratios(["fg-idle", "mark-idle"]);
    if (idle["fg-idle"] < 3.1 || idle["fg-idle"] > 3.8) throw new Error(`fg-idle is ${idle["fg-idle"].toFixed(2)}:1`);
    if (idle["mark-idle"] < 1.8 || idle["mark-idle"] > 2.6) throw new Error(`mark-idle is ${idle["mark-idle"].toFixed(2)}:1`);
    // A knob in the page's own colour reads as a hole in the switch.
    const knob = await ratios(["accent-knob", "ok-knob"]);
    if (Math.min(...Object.values(knob)) < 10) throw new Error(`a switch knob is lost against the page: ${JSON.stringify(knob)}`);
    await snap("claude-contrast.png");
    // The switches, on and off, with the knob measured above.
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("notifications" as never));
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[role="switch"][aria-checked="true"]')),
      { timeout: 8_000, timeoutMsg: "no switch that is on in Settings" });
    await snap("claude-contrast-switches.png");
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("keeps Claude Soft calm, and its faint text readable", async () => {
    await theme("claude");
    expect(await browser.execute(() => document.documentElement.classList.contains("claude-contrast"))).toBe(false);
    const r = await ratios(["fg", "fg-dim", "fg-faint", "fg-idle", "mark-idle", "mark-working"]);
    for (const k of ["fg", "fg-dim", "fg-faint"]) if (r[k] < 4.5) throw new Error(`${k} is ${r[k].toFixed(2)}:1, under 4.5`);
    expect(r["fg"]).toBeLessThan(11.5);
    // What opacity-60 and opacity-40 gave: 3.3:1 and 1.5:1 (issue #474).
    expect(r["fg-idle"]).toBeGreaterThan(3.1);
    expect(r["fg-idle"]).toBeLessThan(3.5);
    expect(r["mark-idle"]).toBeGreaterThan(1.3);
    expect(r["mark-idle"]).toBeLessThan(1.7);
    expect(r["mark-working"]).toBeCloseTo(r["fg-faint"], 1);
    await snap("claude-soft.png");
  });

  it("names the default Claude and the calm one Claude Soft, under their old ids", async () => {
    await browser.execute(() => window.__termic!.useUI.getState().openCommandPalette("theme"));
    const names = () => browser.execute(() => document.querySelector('[role="dialog"]')?.textContent ?? "");
    await browser.waitUntil(async () => (await names()).includes("Claude Soft"),
      { timeout: 8_000, timeoutMsg: "no Claude Soft in the theme list" });
    expect(await names()).not.toContain("Claude Contrast");
    await snap("claude-names.png");
    await browser.execute(() => window.__termic!.useUI.getState().closeCommandPalette());
    expect(await browser.execute(() => window.__termic!.usePrefs.getState().themeMode)).toBe("claude");
  });
});
