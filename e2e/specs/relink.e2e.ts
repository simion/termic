import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  archiveTask, cliRpc, dismissOverlays, ensureActiveTask, openTask, requireTermicApi, rmTree, snap,
  waitForAgentReady, waitForAppShell, waitGone, waitVisible,
} from "../helpers";

// Relinking a task to the worktree its agent works in (docs/data-model.md
// "Relinking a task"). claude reports its cwd on every done as a trusted OSC
// 777 body (`cwd <path>`); here the fixture agent prints that same sequence
// (its `#sh` directive), which is everything the offer path reads: no claude,
// no tokens. Only the task's default tab, or its only agent tab, may ask
// (`tabMayOfferRelink`), so a second agent tab is there to stay quiet. A
// second main-checkout task of the same repo is open throughout, because
// several may share it and the way back must still be offered (earlier spec
// files leave one open, which is how CI found it). The worktree
// is a real one, made where claude's `EnterWorktree` puts them
// (`<repo>/.claude/worktrees/<name>`), so Rust's validation runs for real.
describe("relink a task to its agent's worktree", () => {
  // The hook reports a cwd only when it is a plain POSIX path (agent_hooks.rs
  // `CLAUDE_CWD`, `hookOscPath`): claude's `C:\x` on Windows has a backslash
  // and is dropped, so there the offer never comes. The menu and `termic link`
  // cases below run everywhere.
  const reportIt = process.platform === "win32" ? it.skip : it;
  const BRANCH = "e2e-relink";
  // Unique per run: the trace file outlives a run, and a line from the last
  // one must not pass this one.
  const SECOND = `e2e-relink-second-${Date.now()}`;
  let agentTab = "";
  let taskId = "";
  let siblingId = "";
  let root = "";
  let wt = "";
  let hadClaudeDir = true;

  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" }).toString();
  const gitQuiet = (...args: string[]) => { try { git(...args); } catch { /* absent is fine */ } };

  const tab = (tabId: string) =>
    browser.execute(
      (id, t) => (window.__termic!.useApp.getState().tabs[id] ?? []).find((x: any) => x.id === t) as any,
      taskId, tabId,
    );
  const task = () =>
    browser.execute((id) => window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id) as any, taskId);

  /** What claude's done hook writes, printed by the fixture agent into its
   *  own pty. The default agent tab unless another is named. */
  const reportCwd = async (dir: string, tabId = agentTab) => {
    const { ptyId } = await tab(tabId);
    const line = `#sh printf '\\033]777;notify;termic;cwd %s\\007' '${dir}'\r`;
    await browser.execute(
      (p: string, s: string) => window.__termic!.ipc.ptyWrite(p, Array.from(new TextEncoder().encode(s))),
      ptyId as string, line,
    );
  };

  const banner = (kind?: string, tabId = agentTab) =>
    `[data-tab-id="${tabId}"] [data-testid="worktree-link-banner"]${kind ? `[data-offer="${kind}"]` : ""}`;
  /** The work-state trace, where a report that may not ask leaves its line.
   *  A debug build writes it to the temp dir (lib.rs `diag_log_dir`). */
  const traceHas = (needle: string) => {
    try { return fs.readFileSync(path.join(os.tmpdir(), "termic-workstate-e2e.log"), "utf8").includes(needle); }
    catch { return false; }
  };
  const click = (sel: string) =>
    browser.execute((s) => {
      const el = document.querySelector(s) as HTMLElement | null;
      if (!el) throw new Error(`nothing at ${s}`);
      el.click();
    }, sel);
  const textOf = (sel: string) =>
    browser.execute((s) => document.querySelector(s)?.textContent ?? "", sel);

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    root = await browser.execute(() =>
      window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo").root_path as string);
    hadClaudeDir = fs.existsSync(path.join(root, ".claude"));
    wt = path.join(root, ".claude", "worktrees", BRANCH);
    // A run that died half way leaves both behind.
    gitQuiet("worktree", "remove", "--force", wt);
    gitQuiet("branch", "-D", BRANCH);
    git("worktree", "add", "-q", "-b", BRANCH, wt, "main");
    wt = fs.realpathSync(wt);

    siblingId = await openTask("e2e-relink-sibling", false);
    taskId = await openTask("e2e-relink");
    await ensureActiveTask(taskId);
    await waitForAgentReady(taskId);
    agentTab = await browser.execute((id) =>
      (window.__termic!.useApp.getState().tabs[id] ?? []).find((x: any) => x.is_default)!.id as string, taskId);
    // A second agent of the same task, the way a user runs several on purpose.
    await browser.execute((id, t) => {
      window.__termic!.useApp.getState().addTab(id, { id: t, type: "terminal", cli: "fakeagent", title: t } as any);
    }, taskId, SECOND);
    await browser.waitUntil(async () => { const t = await tab(SECOND); return !!t?.ptyId && !!t?.lastOutputAt; },
      { timeout: 20_000, timeoutMsg: "the second agent never drew anything" });
  });

  after(async () => {
    await dismissOverlays();
    if (taskId) {
      // Back on the main checkout first, so archiving cannot remove anything.
      await browser.execute(async (id, r) => {
        const t = window.__termic!;
        const cur = t.useApp.getState().tasks.find((x: any) => x.id === id);
        if (cur && !cur.is_main_checkout) await t.ipc.taskRelinkWorktree(id, r).catch(() => {});
      }, taskId, root);
      await archiveTask(taskId);
    }
    if (siblingId) await archiveTask(siblingId);
    gitQuiet("worktree", "remove", "--force", wt);
    gitQuiet("branch", "-D", BRANCH);
    gitQuiet("worktree", "prune");
    if (!hadClaudeDir) rmTree(path.join(root, ".claude"), { bestEffort: true });
  });

  reportIt("does not ask when a second agent tab of the task moves into a worktree", async () => {
    await browser.execute((id, t) => window.__termic!.useApp.getState().setActiveTabId(id, t), taskId, SECOND);
    await reportCwd(path.join(wt, "src"), SECOND);
    await browser.waitUntil(() => traceHas(`tab=${SECOND} cwd=`),
      { timeout: 8_000, timeoutMsg: "the second tab's report never reached the offer gate" });
    expect(await browser.execute((s) => !!document.querySelector(s), banner(undefined, SECOND))).toBe(false);
    expect((await task()).path).toBe(root);
    await browser.execute((id, t) => window.__termic!.useApp.getState().setActiveTabId(id, t), taskId, agentTab);
  });

  reportIt("offers the worktree the agent moved into, and links without restarting it", async () => {
    await reportCwd(path.join(wt, "src"));
    await waitVisible(banner("free"));
    const text = await textOf(`${banner()} [data-testid="worktree-link-text"]`);
    expect(text).toContain(BRANCH);
    await snap("relink-offer.png");

    const ptyBefore = (await tab(agentTab)).ptyId;
    await click(`${banner()} [data-testid="worktree-link-accept"]`);
    await waitGone(banner());

    // What the user sees: the breadcrumb names the worktree's branch.
    await browser.waitUntil(
      () => browser.execute((b) => (document.querySelector("header[data-active-task]")?.textContent ?? "").includes(b), BRANCH),
      { timeout: 8_000, timeoutMsg: "the breadcrumb never showed the worktree's branch" },
    );
    const t = await task();
    expect(t.path).toBe(wt);
    expect(t.is_main_checkout).toBe(false);
    expect(t.branch).toBe(BRANCH);
    // The tab already worked in the worktree, so it kept running.
    expect((await tab(agentTab)).ptyId).toBe(ptyBefore);
    await snap("relink-linked.png");
  });

  reportIt("offers the way back, and remembers Not now for that checkout", async () => {
    await reportCwd(root);
    await waitVisible(banner("free"));
    expect(await textOf(`${banner()} [data-testid="worktree-link-text"]`)).toContain("main checkout");
    await click(`${banner()} [data-testid="worktree-link-not-now"]`);
    await waitGone(banner());
    await browser.waitUntil(async () => ((await task()).dismissed_worktree_offers ?? []).includes(root),
      { timeout: 8_000, timeoutMsg: "Not now was never stored" });
    // Still pointing at the worktree: Not now changes nothing else.
    expect((await task()).path).toBe(wt);
  });

  it("links back to the main checkout from the task menu", async () => {
    // On the worktree already after the offer cases; where those are skipped,
    // put it there through the same RPC the CLI uses.
    if ((await task()).is_main_checkout) {
      expect((await cliRpc({ cmd: "link", task: taskId, path: wt })).ok).toBe(true);
    }
    // The menu is offered on claude tasks only; this one runs the fixture
    // agent, so it is marked as claude in the store (no respawn follows).
    await browser.execute((id) => {
      const s = window.__termic!.useApp;
      s.setState({ tasks: s.getState().tasks.map((t: any) => t.id === id ? { ...t, cli: "claude" } : t) });
    }, taskId);
    await browser.execute((i) => {
      document.querySelector(`[data-sidebar-task-id="${i}"]`)!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    }, taskId);
    const trigger = `[data-testid="task-link-worktree-${taskId}"]`;
    await waitVisible(trigger);
    try {
      // Radix opens a submenu on a pointer sequence; re-sent while it is
      // closed (see the import-worktree case in projects.e2e.ts for why).
      await browser.waitUntil(
        () => browser.execute((sel) => {
          if (document.querySelector('[data-testid="link-worktree-main"]')) return true;
          const el = document.querySelector(sel) as HTMLElement | null;
          if (el?.getAttribute("data-state") !== "open") {
            const opts = { bubbles: true, cancelable: true, pointerType: "mouse", button: 0, isPrimary: true, pointerId: 1 } as any;
            el?.dispatchEvent(new PointerEvent("pointerdown", opts));
            el?.dispatchEvent(new PointerEvent("pointerup", opts));
            el?.click();
          }
          return false;
        }, trigger),
        { timeout: 15_000, timeoutMsg: "the Link to worktree submenu never opened" },
      );
      await snap("relink-menu.png");
      await click('[data-testid="link-worktree-main"]');
    } finally {
      await dismissOverlays();
    }
    await browser.waitUntil(async () => (await task()).is_main_checkout === true,
      { timeout: 8_000, timeoutMsg: "the task never moved back to the main checkout" });
    const t = await task();
    expect(t.path).toBe(root);
    expect(t.branch).toBe("main");
  });

  it("links over the CLI, says when nothing changed, and refuses a plain directory", async () => {
    const r = await cliRpc({ cmd: "link", task: taskId, path: wt });
    expect(r.ok).toBe(true);
    expect(r.data.kind).toBe("link");
    expect(r.data.changed).toBe(true);
    expect(r.data.old_path).toBe(root);
    expect(r.data.task.branch).toBe(BRANCH);
    await browser.waitUntil(
      () => browser.execute((b) => (document.querySelector("header[data-active-task]")?.textContent ?? "").includes(b), BRANCH),
      { timeout: 8_000, timeoutMsg: "the breadcrumb never followed the CLI link" },
    );

    const again = await cliRpc({ cmd: "link", task: taskId, path: wt });
    expect(again.ok).toBe(true);
    expect(again.data.changed).toBe(false);

    const refused = await cliRpc({ cmd: "link", task: taskId, path: path.join(root, ".claude") });
    expect(refused.ok).toBe(false);
    expect(refused.error.message).toContain("not a worktree");
    expect((await task()).path).toBe(wt);

    const back = await cliRpc({ cmd: "link", task: taskId, path: root });
    expect(back.ok).toBe(true);
    expect((await task()).is_main_checkout).toBe(true);
  });
});
