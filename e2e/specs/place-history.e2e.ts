// Back and Forward through the tabs and agents that were in front, across
// tasks: the two arrows in the top bar and ⇧⌘[ / ⇧⌘]. The trail's rules
// (closed tabs, stopped tasks, a new way from the middle) are unit-tested in
// src/store/placeHistory.test.ts.
import { archiveTask, clickWhenVisible, openTask, requireTermicApi, snap, waitForAppShell, waitForAttr, waitVisible } from "../helpers.js";

const BACK = '[data-testid="place-back"]';
const FORWARD = '[data-testid="place-forward"]';
const front = () => browser.execute(() => {
  const s = window.__termic!.useApp.getState();
  return s.activeTaskId ? `${s.activeTaskId}/${s.activeTab[s.activeTaskId]}` : "";
});
const comes = (want: string, why: string) => browser.waitUntil(async () => (await front()) === want, { timeout: 5_000, timeoutMsg: why });
/** The chord as the app sees it. Dispatched where the focus is, as WebDriver
 *  drops modifiers on an embedded WebKit. */
const press = (key: string, code: string, o: Record<string, boolean>) => browser.execute((k, c, opts, mac) => {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: c, bubbles: true, cancelable: true, [mac ? "metaKey" : "ctrlKey"]: true, ...opts }));
}, key, code, o, process.platform === "darwin");

describe("back and forward through tabs and agents", () => {
  let a = "", b = "";
  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    a = await openTask("place-a");
    b = await openTask("place-b");
  });
  after(async () => { for (const id of [a, b].filter(Boolean)) await archiveTask(id); });

  it("walks back over tasks and tabs, and forward again, from the bar and from the keys", async () => {
    const tab = (id: string) => browser.execute((i) => window.__termic!.useApp.getState().tabs[i][0].id, id);
    const [ta, tb] = [`${a}/${await tab(a)}`, `${b}/${await tab(b)}`];
    // A clean trail: agent A, agent B, then a file in B.
    await browser.execute((i) => window.__termic!.useApp.getState().setActiveTask(i), a);
    await comes(ta, "task A did not open");
    await browser.execute((i) => window.__termic!.useApp.getState().setActiveTask(i), b);
    await comes(tb, "task B did not open");
    await browser.execute((i) => window.__termic!.useApp.getState().openPreviewTab(i, { type: "edit", path: "README.md", title: "README.md", permanent: true }), b);
    await browser.waitUntil(async () => (await front()) !== tb, { timeout: 5_000, timeoutMsg: "README did not open" });
    const readme = await front();

    await waitForAttr(BACK, "aria-disabled", "false");
    await waitForAttr(FORWARD, "aria-disabled", "true");
    await snap("place-history-1.png");
    await clickWhenVisible(BACK);
    await comes(tb, "Back did not return to B's agent");
    await waitForAttr(FORWARD, "aria-disabled", "false");
    await press("[", "BracketLeft", { shiftKey: true });
    await comes(ta, "Shift+Cmd+[ did not return to A's agent");
    await press("]", "BracketRight", { shiftKey: true });
    await comes(tb, "Shift+Cmd+] did not go forward to B's agent");
    await clickWhenVisible(FORWARD);
    await comes(readme, "Forward did not return to README");
    await waitForAttr(FORWARD, "aria-disabled", "true");
  });

  it("sits right after the profile button", async () => {
    await waitVisible(BACK);
    const order = await browser.execute(() => {
      const x = (sel: string) => document.querySelector(sel)?.getBoundingClientRect().left ?? NaN;
      return [x('[data-testid="profile-chip"], [data-testid="footer-profiles"]'), x('[data-testid="place-back"]'), x('[data-testid="place-forward"]')];
    });
    expect(order.every(Number.isFinite)).toBe(true);
    expect([...order].sort((p, q) => p - q)).toEqual(order);
  });

  it("steps through the tabs with the arrow pair when nothing is split", async () => {
    await browser.execute((i) => window.__termic!.useApp.getState().setActiveTask(i), b);
    const before = await front();
    await press("ArrowRight", "ArrowRight", { altKey: true });
    await browser.waitUntil(async () => (await front()) !== before, { timeout: 5_000, timeoutMsg: "the arrow did not switch tabs" });
    expect((await front()).startsWith(b)).toBe(true);
    await press("ArrowLeft", "ArrowLeft", { altKey: true });
    await comes(before, "the other arrow did not switch back");
  });
});
