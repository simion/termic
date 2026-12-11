import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataDir } from "../../wdio.conf.js";
import { archiveTask, createWorktreeTask, dismissOverlays, requireTermicApi, snap, waitForAppShell, waitVisible } from "../helpers";

// Token usage by task (src-tauri/src/token_usage.rs). Cases: an empty window
// says so; a task's claude spend is attributed to it by folder, ranked above a
// session no task owns, with its account and model; a message counted once
// however many content-block lines carry it; a longer window takes in an older
// message; clicking the task opens it. The e2e build reads only the logins
// under its own data dir, so the fixtures are the whole world it sees.
describe("token usage by task", () => {
  const store = path.join(dataDir, "logins", "claude", "e2e-usage");
  let taskId = "";
  let taskPath = "";

  const line = (sid: string, msg: string, cwd: string, minutesAgo: number, out: number) =>
    JSON.stringify({
      type: "assistant", sessionId: sid, cwd,
      timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      message: { id: msg, model: "claude-opus-5-5", usage: {
        input_tokens: 1000, output_tokens: out, cache_creation_input_tokens: 0, cache_read_input_tokens: 50_000 } },
    });

  const open = async (hours: number) => {
    // Through the sidebar footer button, so the button itself is covered.
    await waitVisible('[data-testid="open-token-usage"]');
    await browser.execute(() => (document.querySelector('[data-testid="open-token-usage"]') as HTMLElement).click());
    await waitVisible(`[data-testid="token-usage-window-${hours}"]`);
    await browser.execute((h) => (document.querySelector(`[data-testid="token-usage-window-${h}"]`) as HTMLElement).click(), hours);
  };
  const groups = async () =>
    (await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="token-usage-group"]')].map(g => (g as HTMLElement).innerText),
    )) as string[];
  const close = async () => {
    await browser.execute(() => window.__termic!.useUI.getState().closeTokenUsage());
    await dismissOverlays();
  };

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    rmSync(store, { recursive: true, force: true });
    taskId = await createWorktreeTask("e2e-usage-task", "e2e-usage-task", false);
    taskPath = (await browser.execute(
      (id) => window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id)?.path ?? "", taskId,
    )) as string;
  });
  after(async () => {
    await close();
    rmSync(store, { recursive: true, force: true });
    if (taskId) await archiveTask(taskId);
  });

  it("says so when nothing was spent in the window", async () => {
    await open(5);
    await waitVisible('[data-testid="token-usage-empty"]');
    await close();
  });

  it("ranks a task's spend above a session no task owns, once per message", async () => {
    const proj = path.join(store, "projects", "e2e");
    mkdirSync(proj, { recursive: true });
    writeFileSync(path.join(proj, "s-task.jsonl"), [
      // One message written as two content-block lines: counted once.
      line("s-task", "m1", taskPath, 10, 100),
      line("s-task", "m1", taskPath, 10, 9_000),
      // Eight days old: only the 30-day window sees it.
      line("s-task", "m-old", taskPath, 8 * 24 * 60, 40_000),
    ].join("\n"));
    writeFileSync(path.join(proj, "s-other.jsonl"), line("s-other", "m2", "/tmp/e2e-usage-elsewhere", 20, 500));

    await open(5);
    await browser.waitUntil(async () => (await groups()).length === 2, { timeout: 10_000, timeoutMsg: "two usage groups never showed" });
    const [first, second] = await groups();
    expect(first).toContain("e2e-usage-task");
    expect(first).toContain("e2e-usage");
    expect(first).toContain("claude-opus-5-5");
    // 1,000 input + 9,000 output, cache reads apart.
    expect(first).toContain("10k");
    expect(first).toContain("+50k cache reads");
    expect(second).toContain("/tmp/e2e-usage-elsewhere");
    await snap("token-usage-5h.png");
  });

  it("takes in older spend on a longer window", async () => {
    await browser.execute(() => (document.querySelector('[data-testid="token-usage-window-720"]') as HTMLElement).click());
    await browser.waitUntil(async () => ((await groups())[0] ?? "").includes("51k"), {
      timeout: 10_000, timeoutMsg: "the 30-day window never counted the older message",
    });
  });

  it("opens the task when its name is clicked", async () => {
    await browser.execute(() => {
      const g = document.querySelector('[data-testid="token-usage-group"] button') as HTMLElement;
      g.click();
    });
    await browser.waitUntil(async () => !(await browser.execute(() => window.__termic!.useUI.getState().tokenUsageOpen)), {
      timeout: 5_000, timeoutMsg: "the dialog stayed open",
    });
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(taskId);
  });
});
