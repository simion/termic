// @vitest-environment happy-dom
// Who sizes a paired computer's terminal, and when it is hidden behind
// "in use on another screen". The other computer answers a claim a moment
// later; until then the pane must stay on screen, because hiding it
// (display:none) drops the keyboard focus it was just given.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TermEvent } from "@/lib/remote";

const h = vi.hoisted(() => ({
  emit: null as null | ((e: unknown) => void),
  asked: [] as string[],
  focused: 0,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80; rows = 24; element?: HTMLElement;
    open(box: HTMLElement) { this.element = document.createElement("div"); this.element.className = "xterm"; box.append(this.element); }
    resize(cols: number, rows: number) { this.cols = cols; this.rows = rows; }
    focus() { h.focused++; }
    loadAddon() {} reset() {} write() {} dispose() {} attachCustomKeyEventHandler() {}
    onData() { return { dispose() {} }; }
  },
}));
// What this pane fits: 100x30, always.
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { proposeDimensions() { return { cols: 100, rows: 30 }; } } }));
vi.mock("@/lib/terminalRenderer", () => ({ loadTerminalRenderer: () => ({ dispose() {} }) }));
vi.mock("@/lib/terminalSelection", () => ({ attachCopyOnSelect: () => () => {} }));
vi.mock("@/lib/ime", () => ({ setupImeReplacementBridge: () => () => {} }));
vi.mock("@/lib/terminalLook", () => ({
  loadTerminalAddons() {}, openTerminalLink() {}, terminalLinkHandler: () => ({}), terminalLook: () => ({}), wireTerminalLinks: () => () => {},
}));
vi.mock("@/lib/remote", async orig => ({
  ...(await orig<typeof import("@/lib/remote")>()),
  remoteTermOpen: async (_m: string, _t: string, _tab: string | null, on: (e: unknown) => void) => { h.emit = on; },
  remoteTermSize: async (_m: string, cols: number, rows: number) => { h.asked.push(`${cols}x${rows}`); },
  remoteTermClose: async () => {},
  remoteTermInput: async () => {},
}));

import { claimTerminal } from "@/lib/claimTerminal";
import { RemoteTerminal } from "./RemoteTaskView";

let root: Root;
let box: HTMLElement;
const emit = (e: TermEvent) => act(async () => { h.emit!(e); await vi.advanceTimersByTimeAsync(20); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const hidden = () => (box.querySelector(".xterm") as HTMLElement).style.display === "none";
const overlay = () => !!box.querySelector('[data-testid="terminal-elsewhere"]');

beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 16));
  h.asked = []; h.focused = 0;
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
  await act(async () => {
    root.render(createElement(RemoteTerminal, { machineId: "m", taskId: "t", tabId: null, agent: "claude" }));
    await vi.advanceTimersByTimeAsync(0);
  });
  await emit({ t: "term_reset", cols: 80, rows: 10, data: "" } as TermEvent);
  await emit({ t: "term_resize", cols: 100, rows: 30 } as TermEvent);
});

afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a paired computer's terminal", () => {
  it("is this window's once its size comes back, and the other screen's when that takes it", async () => {
    expect([hidden(), overlay()]).toEqual([false, false]);
    await emit({ t: "term_resize", cols: 200, rows: 60 } as TermEvent);
    expect([hidden(), overlay()]).toEqual([true, true]);
  });

  it("stays shown and focused while the other computer has yet to answer a claim", async () => {
    await emit({ t: "term_resize", cols: 200, rows: 60 } as TermEvent);
    // About a second after opening, so the timer that ends opening goes off
    // while the answer is on its way.
    await wait(1000);
    const before = { asked: h.asked.length, focused: h.focused };
    claimTerminal("t");
    for (let i = 0; i < 14; i++) {
      await wait(50);
      expect([i, hidden(), overlay()]).toEqual([i, false, false]);
    }
    expect(h.asked.length).toBe(before.asked + 1);
    expect(h.focused).toBe(before.focused + 1);
    await emit({ t: "term_resize", cols: 100, rows: 30 } as TermEvent);
    await wait(5000);
    expect([hidden(), overlay()]).toEqual([false, false]);
  });

  it("offers Continue here again when a claim is never answered", async () => {
    await emit({ t: "term_resize", cols: 200, rows: 60 } as TermEvent);
    await wait(5000);
    claimTerminal("t");
    await wait(100);
    expect(overlay()).toBe(false);
    await wait(2000);
    expect([hidden(), overlay()]).toEqual([true, true]);
  });
});
