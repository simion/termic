// Files an agent shows the user (`termic show`, MCP `show_user`): the Shown
// tab, over the real CLI and control socket. The phone's half is tested in
// termic-mobile; the store's rules (ids only, limits, order) in shown.rs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { dataDir } from "../../wdio.conf.js";
import { archiveTask, cliRpc, openTask, requireTermicApi, rmTree, runCli, snap, waitForAppShell } from "../helpers.js";

/** A solid PNG, so the picture on screen is one this spec made. */
function png(w: number, h: number, rgb: [number, number, number]): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + body.length);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), 4 + body.length);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: w }, () => Buffer.from(rgb)))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

describe("files an agent shows", () => {
  let task = "";
  let tmp = "";
  const env = () => ({ TERMIC_DATA_DIR: dataDir });
  const show = (...args: string[]) => JSON.parse(runCli(["--json", "show", ...args, "--task", task], env()));
  const tab = () => browser.execute((t) => {
    const s = window.__termic!.useApp.getState();
    const x = (s.tabs[t] ?? []).find((y: any) => y.type === "shown") as any;
    return x ? { id: x.id, unseen: !!x.unseen, active: s.activeTab[t] === x.id } : null;
  }, task);
  const pictures = () => browser.execute(() =>
    [...document.querySelectorAll('[data-testid="shown-item"] img')].map(i => ({ alt: (i as HTMLImageElement).alt, w: (i as HTMLImageElement).naturalWidth })));
  const items = () => browser.execute(() => [...document.querySelectorAll('[data-testid="shown-item"]')].map(i => (i as HTMLElement).innerText));
  const focusShown = () => browser.execute((t) => {
    const s = window.__termic!.useApp.getState();
    s.setActiveTabId(t, (s.tabs[t] ?? []).find((y: any) => y.type === "shown")!.id);
  }, task);

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "termic-shown-"));
    task = await openTask("e2e-shown");
  });
  after(async () => { if (task) await archiveTask(task); rmTree(tmp); });

  it("opens a tab behind the agent, marked, and draws the picture when it is looked at", async () => {
    const shot = path.join(tmp, "login.png");
    fs.writeFileSync(shot, png(320, 200, [226, 133, 95]));
    const r = show(shot, "--caption", "The login page after the fix");
    expect(r.files[0].name).toBe("login.png");
    // A temporary file may go at once: it was copied.
    fs.rmSync(shot);
    await browser.waitUntil(async () => !!(await tab()), { timeout: 5_000, timeoutMsg: "no Shown tab" });
    const t = (await tab())!;
    expect(t.active).toBe(false);
    expect(t.unseen).toBe(true);
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="pad-unseen"]')),
      { timeout: 4_000, timeoutMsg: "nothing marks the tab as new" });
    await focusShown();
    await browser.waitUntil(async () => (await pictures()).some(p => p.w === 320), { timeout: 6_000, timeoutMsg: "the picture was never drawn" });
    expect((await pictures())[0].alt).toBe("The login page after the fix");
    expect((await tab())!.unseen).toBe(false);
    await snap("shown-tab.png");
  });

  it("adds to the same tab, newest first, and names a file it cannot draw", async () => {
    const a = path.join(tmp, "after.png");
    const b = path.join(tmp, "report.pdf");
    fs.writeFileSync(a, png(64, 64, [140, 196, 122]));
    fs.writeFileSync(b, "%PDF-1.4");
    show(a, b, "-c", "Before and after");
    await browser.waitUntil(async () => (await items()).length === 3, { timeout: 6_000, timeoutMsg: "the new files did not appear" });
    const list = await items();
    expect(list[0]).toContain("report.pdf");
    expect(list[2]).toContain("login.png");
    expect(await browser.execute((t) => (window.__termic!.useApp.getState().tabs[t] ?? []).filter((y: any) => y.type === "shown").length, task)).toBe(1);
    await snap("shown-list.png");
  });

  it("removes one, and only that one", async () => {
    await browser.execute(() => (document.querySelector('[data-testid="shown-remove"]') as HTMLElement).click());
    await browser.waitUntil(async () => (await items()).length === 2, { timeout: 4_000, timeoutMsg: "it was not removed" });
    expect((await items()).join()).not.toContain("report.pdf");
  });

  it("refuses a folder, a missing file and an empty one, and keeps nothing", async () => {
    const empty = path.join(tmp, "empty.png");
    fs.writeFileSync(empty, "");
    for (const f of [tmp, path.join(tmp, "none.png"), empty]) expect(() => show(f)).toThrow();
    // One bad path keeps the good one out too: the agent sends again.
    const ok = path.join(tmp, "after.png");
    expect(() => show(ok, path.join(tmp, "none.png"))).toThrow();
    expect((await items()).length).toBe(2);
  });

  it("stays closed once closed, until something new is shown", async () => {
    await browser.execute((t) => {
      const s = window.__termic!.useApp.getState();
      const id = (s.tabs[t] ?? []).find((y: any) => y.type === "shown")!.id;
      (document.querySelector(`[data-tab-id="${id}"] [data-testid="tab-close"]`) as HTMLElement | null)?.click();
      if ((window.__termic!.useApp.getState().tabs[t] ?? []).some((y: any) => y.id === id)) s.closeTab(t, id);
    }, task);
    expect(await tab()).toBeNull();
    show(path.join(tmp, "after.png"), "-c", "Again");
    await browser.waitUntil(async () => !!(await tab()), { timeout: 5_000, timeoutMsg: "a new file did not bring the tab back" });
  });

  it("keeps its files outside the worktree", async () => {
    const r = await cliRpc({ cmd: "diff", task }) as any;
    expect(JSON.stringify(r)).not.toContain("after.png");
    expect(fs.existsSync(path.join(dataDir, "shown", task, "index.json"))).toBe(true);
  });
});
