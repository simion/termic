import { execSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { archiveTask, clickWhenVisible, dismissOverlays, newTaskSection, openTask, requireTermicApi, rmTree, snap, textOf, waitForAppShell, waitForText, waitForTextGone, waitGone, waitVisible } from "../helpers";

// P1: per-task sandbox. Enable enforce mode then turn it off via taskSetSandbox
// (killLive=false so the running PTY isn't disrupted) and assert the task's
// sandbox mode follows.
describe("task sandbox", () => {
  let taskId!: string;
  after(async () => {
    if (taskId) {
      await browser.execute(async (id) => {
        await window.__termic!.ipc.taskSetSandbox(id, "off", [], [], false);
        await window.__termic!.useApp.getState().loadAll();
      }, taskId);
      await archiveTask(taskId);
    }
  });

  const mode = () =>
    browser.execute(
      (id) =>
        window.__termic!.useApp
          .getState()
          .tasks.find((t: any) => t.id === id)?.sandbox_mode,
      taskId,
    );

  it("enables enforce mode", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-sandbox");
    await browser.execute(async (id) => {
      await window.__termic!.ipc.taskSetSandbox(id, "enforce", [], [], false);
      await window.__termic!.useApp.getState().loadAll();
    }, taskId);
    await browser.waitUntil(async () => (await mode()) === "enforce", {
      timeout: 8_000,
      timeoutMsg: "sandbox never became enforce",
    });
  });

  it("turns the sandbox off", async () => {
    await browser.execute(async (id) => {
      await window.__termic!.ipc.taskSetSandbox(id, "off", [], [], false);
      await window.__termic!.useApp.getState().loadAll();
    }, taskId);
    await browser.waitUntil(async () => (await mode()) === "off", {
      timeout: 8_000,
      timeoutMsg: "sandbox never turned off",
    });
    await snap("sandbox.png");
  });
});

// Keychain block: a per-task opt-in shown by New Task, the task Sandbox
// dialog and Edit task. Drives the real dialogs and reads the result back
// off the reopened dialog and the task footer. What the profile renders is
// covered by the Rust tests in sandbox.rs; this covers that the choice is
// offered only in the enforcing modes, survives saves that do not carry it,
// and that the footer only calls it blocked once the live agent was spawned
// under it. macOS only: without Seatbelt every mode reads as off and the row
// never renders.
(process.platform !== "darwin" ? describe.skip : describe)("task sandbox keychain block", () => {
  let taskId!: string;
  const box = '[data-testid="sandbox-block-keychain"]';
  // fakeagent is a script in the repo's scripts/, outside every cage
  // allow-list, so a caged spawn dies on exec unless this task allows it.
  const rw = [path.resolve("scripts")];

  const setMode = (mode: string, blockKeychain?: boolean) =>
    browser.execute(async (id, m, rw, b) => {
      await window.__termic!.ipc.taskSetSandbox(id, m as any, rw, [], false, b ?? undefined);
      await window.__termic!.useApp.getState().loadAll();
    }, taskId, mode, rw, blockKeychain ?? null);
  const openDialog = () =>
    browser.execute((id) => window.__termic!.useUI.getState().openSandbox(id), taskId);
  const closeDialog = async () => {
    await browser.execute(() => window.__termic!.useUI.getState().closeSandbox());
    await waitGone(box);
  };
  const openEdit = () =>
    browser.execute((id) => window.__termic!.useUI.getState().openEditTask(id), taskId);
  const saveEdit = async () => {
    await clickWhenVisible('button[form="edit-task-form"]');
    await browser.waitUntil(
      async () => (await browser.execute(() => window.__termic!.useUI.getState().editTaskId)) === null,
      { timeout: 8_000, timeoutMsg: "edit dialog never closed after save" },
    );
  };
  const checked = () => browser.execute((sel) => document.querySelector(sel)?.getAttribute("aria-checked"), box);
  const present = () => browser.execute((sel) => !!document.querySelector(sel), box);
  const stored = () => browser.execute(
    (id) => window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id)?.sandbox_block_keychain,
    taskId,
  );
  // What the cage chip claims about the Keychain, or null when it claims
  // nothing. Read off the chip that paints, since every visited task keeps
  // its footer mounted. "blocked" is a claim, so before the first poll there
  // is none; a pending block must also read "restart to apply" on the chip.
  const footerKeychain = (want: "blocked" | "pending" | null) => browser.waitUntil(
    async () => (await browser.execute(() => {
      const el = [...document.querySelectorAll('[data-testid="task-footer"] [data-testid="cage-chip"]')]
        .find(e => e.getClientRects().length > 0) as HTMLElement | undefined;
      if (!el) return "no chip";
      const state = el.dataset.keychain ?? null;
      const pending = !!el.querySelector('[data-testid="cage-chip-pending"]');
      if ((state === "pending") !== pending) return "chip disagrees";
      return state;
    })) === want,
    { timeout: 10_000, timeoutMsg: `footer keychain state never became ${want}` },
  );
  // Live caged PTYs of this task spawned with the Keychain reachable.
  const keychainOpen = () => browser.execute(
    async (id) => (await window.__termic!.ipc.sandboxDenyCounts(id)).keychain_open,
    taskId,
  );
  // Save the mode and kill the live agent, which the pane respawns under
  // the new profile (the same pending-restart path "Save & restart" uses).
  const restartUnder = (mode: string) =>
    browser.execute(async (id, m, rw) => {
      window.__termic!.useUI.getState().markPendingPtyRestart(id);
      await window.__termic!.ipc.taskSetSandbox(id, m as any, rw, [], true);
      await window.__termic!.useApp.getState().loadAll();
    }, taskId, mode, rw);

  after(async () => {
    if (!taskId) return;
    await browser.execute(() => {
      window.__termic!.useUI.getState().closeSandbox();
      window.__termic!.useUI.getState().closeEditTask();
    });
    await setMode("off", false);
    await archiveTask(taskId);
  });

  it("is not offered in monitor mode", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-keychain");
    await setMode("monitor");
    await openDialog();
    // the dialog is up (its allowed-paths field renders in monitor) but the
    // keychain row is not.
    await waitForText("Allowed paths");
    expect(await present()).toBe(false);
    await closeDialog();
  });

  it("is not offered when the sandbox is off", async () => {
    await setMode("off");
    await openDialog();
    // the off picker is up, the keychain row is not.
    await waitVisible('[data-sandbox-option="off"]');
    expect(await present()).toBe(false);
    await closeDialog();
  });

  it("is offered unchecked in enforce mode", async () => {
    await setMode("enforce");
    await openDialog();
    await waitVisible(box);
    expect(await checked()).toBe("false");
    await footerKeychain(null);
    await closeDialog();
  });

  it("reads as pending while the live agent was spawned open, then blocked after a restart", async () => {
    await restartUnder("enforce");
    // positive control: a caged agent spawned with the Keychain reachable.
    await browser.waitUntil(async () => (await keychainOpen()) > 0,
      { timeout: 15_000, timeoutMsg: "no caged agent ever spawned open" });
    await openDialog();
    await clickWhenVisible(box);
    expect(await checked()).toBe("true");
    await clickWhenVisible('[data-testid="sandbox-save-no-restart"]');
    await clickWhenVisible('[data-testid="confirm-ok"]');
    await waitGone(box);
    expect(await stored()).toBe(true);
    // saved, but the running agent still holds the open profile.
    await footerKeychain("pending");
    // the settings popover says why, with the restart offered.
    await clickWhenVisible(`[data-task-id="${taskId}"] [data-testid="cage-chip"]`);
    await waitVisible('[data-testid="cage-settings"] [data-testid="secrets-pending-banner"]');
    await waitVisible('[data-testid="cage-settings"] [data-testid="cage-restart"]');
    await snap("cage-keychain-pending.png");
    await browser.keys("Escape");
    await waitGone('[data-testid="cage-settings"]');
    await restartUnder("enforce");
    await browser.waitUntil(async () => (await keychainOpen()) === 0,
      { timeout: 15_000, timeoutMsg: "the open agent never went away" });
    await footerKeychain("blocked");
    await openDialog();
    await waitVisible(box);
    expect(await checked()).toBe("true");
    await snap("sandbox-keychain-block.png");
    await closeDialog();
  });

  it("survives a taskSetSandbox call that omits the flag", async () => {
    // the IPC contract every caller without the row relies on: omitted
    // means keep, not clear.
    await setMode("enforce-fs");
    expect(await stored()).toBe(true);
    await footerKeychain("blocked");
  });

  it("Edit task hides it in monitor and keeps the stored flag", async () => {
    await openEdit();
    await waitVisible(box);
    expect(await checked()).toBe("true");
    await clickWhenVisible('[data-sandbox-option="monitor"]');
    await waitGone(box);
    await saveEdit();
    // stored but not in effect: monitor never blocks, and the footer
    // must not claim otherwise.
    expect(await stored()).toBe(true);
    await footerKeychain(null);
  });

  it("Edit task shows it again on the way back to enforce, and clears it", async () => {
    await openEdit();
    await clickWhenVisible('[data-sandbox-option="enforce"]');
    await waitVisible(box);
    // the hidden flag comes back on screen, never silently.
    expect(await checked()).toBe("true");
    await clickWhenVisible(box);
    await saveEdit();
    expect(await stored()).toBe(false);
    await footerKeychain(null);
    await openDialog();
    await waitVisible(box);
    expect(await checked()).toBe("false");
    await closeDialog();
  });

  it("New Task offers it in the enforcing modes and creates the task blocked", async () => {
    const dialog = '[role="dialog"]:has(input[placeholder="fix login bug"])';
    const clickButton = (text: string) => browser.waitUntil(
      () => browser.execute((sel, t) => {
        const b = [...(document.querySelector(sel)?.querySelectorAll("button") ?? [])]
          .find(x => x.textContent?.trim() === t) as HTMLButtonElement | undefined;
        b?.click();
        return !!b;
      }, dialog, text),
      { timeout: 8_000, timeoutMsg: `New Task button never appeared: ${text}` },
    );
    // the dialog remembers the last sandbox pick; put it back afterwards so
    // "enforce" does not leak into later specs' creates.
    const lastPick = await browser.execute(() => JSON.stringify(
      Object.entries(localStorage).filter(([k]) => k.endsWith("newTaskLastSandboxMode"))));
    await browser.execute(() => {
      const proj = window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo");
      window.__termic!.useUI.getState().openNewTask(proj.id);
    });
    await waitVisible(dialog);
    await clickButton("Main checkout");
    await browser.execute((sel) => {
      const input = document.querySelector(`${sel} input[placeholder="fix login bug"]`) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "e2e-keychain-new");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, dialog);
    await clickButton("Terminal");

    await newTaskSection("isolation");
    await clickWhenVisible(`${dialog} [data-sandbox-option="monitor"]`);
    await waitGone(box);
    await clickWhenVisible(`${dialog} [data-sandbox-option="enforce"]`);
    await waitVisible(box);
    expect(await checked()).toBe("false");
    await clickWhenVisible(box);
    expect(await checked()).toBe("true");
    await clickButton("Create");

    const created = await browser.waitUntil(
      () => browser.execute(() => window.__termic!.useApp.getState().tasks
        .find((t: any) => t.name === "e2e-keychain-new" && !t.archived) ?? false),
      { timeout: 15_000, timeoutMsg: "New Task never created e2e-keychain-new" },
    ) as { id: string; sandbox_mode?: string; sandbox_block_keychain?: boolean };
    try {
      expect(created.sandbox_mode).toBe("enforce");
      expect(created.sandbox_block_keychain).toBe(true);
    } finally {
      await browser.execute(async (id, prev) => {
        await window.__termic!.ipc.taskSetSandbox(id, "off", [], [], false, false);
        for (const k of Object.keys(localStorage)) {
          if (k.endsWith("newTaskLastSandboxMode")) localStorage.removeItem(k);
        }
        for (const [k, v] of JSON.parse(prev) as [string, string][]) localStorage.setItem(k, v);
      }, created.id, lastPick);
      await archiveTask(created.id);
    }
  });
});

// P1: the signal inspector (Settings → Agents & Terminals). Editing an agent's
// work-done patterns used to be guesswork — the strings you must match are OSC
// titles, termic consumes them, and nothing ever showed them to you. These
// cases drive the real panel: observed titles show up, unmatched ones are
// visible (they're the ones worth patterning), clicking + writes an ESCAPED
// pattern into the agent, and a labelled capture proposes a generalized one.
describe("agent signal inspector", () => {
  const AGENT = "fakeagent";
  /** fakeagent ships with claude-shaped signals, and other specs depend on
   *  them. Snapshot and restore rather than clearing: an earlier version of
   *  this teardown wiped them, which silently rewrote the shared .e2e profile
   *  and made the "adds a pattern" case pass locally (empty list) while
   *  failing on CI's fresh seed. Never leave the fixture altered. */
  let originalSignals: unknown;

  const clickRail = (label: string) =>
    browser.execute((l) => {
      const el = [
        ...document.querySelectorAll('[data-testid="settings-rail"] button'),
      ].find((b) => b.querySelector("span")?.textContent?.trim() === l);
      if (!el) throw new Error(`no rail item: ${l}`);
      (el as HTMLElement).click();
    }, label);

  /** Feed the buffer directly. The module is the same one TerminalPane calls
   *  on every OSC title, so this exercises the real path without needing a
   *  live agent to cooperate on a timer. */
  const feed = (titles: string[]) =>
    browser.execute((a, ts) => {
      const m = window.__termic!.signalLog;
      m.resetSignalLog(a);
      for (const t of ts) m.recordTitle(a, t, null);
    }, AGENT, titles);

  /** Text of the fakeagent card ONLY. Every agent card renders the same
   *  labels, so an unscoped read would happily pass on claude's panel. */
  const cardText = () =>
    browser.execute(
      (a) =>
        (document.querySelector(`[data-agent-card="${a}"]`) as HTMLElement | null)
          ?.innerText ?? "",
      AGENT,
    );

  /** Click a button by exact label, scoped to the fakeagent card. */
  const clickInCard = (label: string) =>
    browser.execute(
      (a, l) => {
        const card = document.querySelector(`[data-agent-card="${a}"]`);
        if (!card) throw new Error(`no card for ${a}`);
        const el = [...card.querySelectorAll("button")].find(
          (b) => b.textContent?.trim() === l,
        );
        if (!el) throw new Error(`no "${l}" button in the ${a} card`);
        (el as HTMLElement).click();
      },
      AGENT,
      label,
    );

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings());
    originalSignals = await browser.execute(
      (a) =>
        window.__termic!.useApp
          .getState()
          .agents.find((ag: any) => ag.id === a)?.capabilities?.signals ?? null,
      AGENT,
    );
    await clickRail("Agents & Terminals");
    // The page is a pill strip plus the ACTIVE agent's card — only one card is
    // mounted at a time, so select fakeagent before touching anything.
    await browser.execute((a) => {
      const pill = document.querySelector(`[data-agent-id="${a}"]`) as HTMLElement | null;
      if (!pill) throw new Error(`no agent pill for ${a}`);
      pill.click();
    }, AGENT);
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          (a) => !!document.querySelector(`[data-agent-card="${a}"]`),
          AGENT,
        )) as boolean,
      { timeout: 8_000, timeoutMsg: "fakeagent card never mounted" },
    );
  });

  after(async () => {
    // The page debounces its write by 500ms and shows "Saved" once it lands.
    // Restoring before that fires gets undone by the pending save: the profile
    // then keeps the pattern these cases added, which is exactly the drift the
    // snapshot/restore above exists to prevent.
    await browser.waitUntil(
      () => browser.execute(() => document.body.innerText.includes("Saved")),
      { timeout: 8_000, timeoutMsg: "the agents page never confirmed its save" },
    );
    await browser.execute(async (a, orig) => {
      window.__termic!.signalLog.resetSignalLog(a);
      // Put the agent back EXACTLY as found (see originalSignals above).
      const app = window.__termic!.useApp.getState();
      const agents = app.agents.map((ag: any) =>
        ag.id === a ? { ...ag, capabilities: { ...ag.capabilities, signals: orig } } : ag);
      await window.__termic!.ipc.agentsSave(agents);
      await app.loadAll();
    }, AGENT, originalSignals);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  // The hook list answers "did the hook fire at all", which used to need the
  // work-state log file. Fed through the same module TerminalPane records to.
  it("lists recent hook reports per tab, newest first, with what each meant", async () => {
    await browser.execute((a) => window.__termic!.signalLog.resetSignalLog(a), AGENT);
    await clickInCard("Show recent hook reports…");
    await browser.waitUntil(async () => (await cardText()).includes("No hook has reported yet"), {
      timeout: 8_000,
      timeoutMsg: "the empty state never rendered",
    });
    await browser.execute((a) => {
      const m = window.__termic!.signalLog;
      m.recordHook(a, "agent working", "tab-a", "storage / claude", 1_000);
      m.recordHook(a, "usage 100 18 1792492200 1792782000 0", "tab-a", "storage / claude", 2_000);
      m.recordHook(a, "ctx 98334 1000000", "tab-b", "aria prop / claude", 3_000);
    }, AGENT);
    await browser.waitUntil(async () => (await cardText()).includes("usage 100 18"), {
      timeout: 8_000,
      timeoutMsg: "the hook rows never rendered",
    });
    // One group per tab, most recently active first; rows newest first, each
    // with the signal termic routed it to.
    const groups = (await browser.execute(
      (a) => [...document.querySelectorAll(`[data-agent-card="${a}"] [data-testid="agent-recent-hooks-tab"]`)]
        .map(g => ({
          label: (g.firstElementChild as HTMLElement).innerText,
          rows: [...g.querySelectorAll("tr")].map(tr => [
            (tr.querySelector("[data-signal]") as HTMLElement).dataset.signal,
            (tr.lastElementChild as HTMLElement).innerText,
          ]),
        })),
      AGENT,
    )) as { label: string; rows: [string, string][] }[];
    expect(groups).toEqual([
      { label: "aria prop / claude", rows: [["context", "ctx 98334 1000000"]] },
      { label: "storage / claude", rows: [["usage", "usage 100 18 1792492200 1792782000 0"], ["working", "agent working"]] },
    ]);
    // The settings content pane is its own scroll container; put the list in
    // the middle of it before the capture, or the image shows the card's top.
    await browser.execute((a) => {
      const el = document.querySelector(`[data-agent-card="${a}"] [data-testid="agent-recent-hooks"]`) as HTMLElement;
      let sc: HTMLElement | null = el.parentElement;
      while (sc && getComputedStyle(sc).overflowY !== "auto" && getComputedStyle(sc).overflowY !== "scroll") sc = sc.parentElement;
      if (sc) sc.scrollTop = el.offsetTop - sc.offsetTop - sc.clientHeight / 2 + el.clientHeight / 2;
    }, AGENT);
    await snap("settings-recent-hooks.png");
    // Copy all: the button is there once there is something to copy, and
    // says so after the click. The clipboard itself is not readable here.
    await clickInCard("Copy all");
    await browser.waitUntil(async () => (await cardText()).includes("Copied"), {
      timeout: 4_000, timeoutMsg: "Copy all never confirmed",
    });
    await clickInCard("Hide recent hook reports");
    await browser.execute((a) => window.__termic!.signalLog.resetSignalLog(a), AGENT);
  });

  it("shows observed titles with counts, marked unmatched", async () => {
    await feed(["⠋ demo", "⠋ demo", "⠙ demo", "✳ demo", "Compiling project"]);
    await clickInCard("Show what this agent is emitting…");
    await browser.waitUntil(async () => (await cardText()).includes("⠋ demo"), {
      timeout: 8_000,
      timeoutMsg: "observed titles never rendered",
    });
    const text = await cardText();
    // The count is what makes a spinner readable at all: one row, not 50.
    expect(text).toContain("⠙ demo");
    expect(text).toContain("✳ demo");

    // Live match preview, read off data-live-class rather than the card's
    // text. The "+ Busy" / "+ Done" buttons on every row carry those exact
    // words, so a text assertion passes even when nothing classifies — which
    // is precisely how the first version of this case passed against a
    // profile whose patterns had been wiped.
    const classes = (await browser.execute(
      (a) =>
        [...document.querySelectorAll(`[data-agent-card="${a}"] [data-live-class]`)].map(
          (td) => [
            (td.parentElement as HTMLElement).innerText.split("\n")[0],
            (td as HTMLElement).dataset.liveClass,
          ],
        ),
      AGENT,
    )) as [string, string][];
    const classOf = (t: string) => classes.find(([title]) => title === t)?.[1];

    // fakeagent mirrors claude: spinner glyph = busy, ✳ = idle.
    expect(classOf("⠋ demo")).toBe("busy");
    expect(classOf("⠙ demo")).toBe("busy");
    expect(classOf("✳ demo")).toBe("idle");
    // A title matching neither. These are the rows worth patterning.
    expect(classOf("Compiling project")).toBe("none");
    expect(text).toContain("unmatched");
  });

  // The inspector exists to show what the agent ACTUALLY emitted, so a title
  // the layout swallows is worse than useless. Text assertions can't see CSS
  // truncation (innerText still holds the full string), so this reads the
  // rendered geometry: the column had collapsed to an ellipsis under
  // `max-w-0`, and every text-based assertion above sailed through it.
  it("shows the whole title, never an ellipsis", async () => {
    const cells = (await browser.execute(
      (a) =>
        [...document.querySelectorAll(`[data-agent-card="${a}"] [data-live-class]`)].map(
          (td) => {
            const cell = (td.parentElement as HTMLElement).firstElementChild as HTMLElement;
            return {
              text: cell.innerText.trim(),
              width: Math.round(cell.getBoundingClientRect().width),
              // > clientWidth means content is being clipped out of view.
              overflow: cell.scrollWidth - cell.clientWidth,
            };
          },
        ),
      AGENT,
    )) as { text: string; width: number; overflow: number }[];

    expect(cells.length).toBeGreaterThan(0);
    for (const c of cells) {
      expect(c.overflow).toBeLessThanOrEqual(1); // sub-pixel rounding only
      expect(c.width).toBeGreaterThan(80);
    }
    // ...and the titles themselves are still there, whole.
    expect(cells.some((c) => c.text === "Compiling project")).toBe(true);
  });

  it("offers a copy button per observed title", async () => {
    const copyButtons = await browser.execute(
      (a) =>
        [...document.querySelectorAll(`[data-agent-card="${a}"] button`)].filter(
          (b) => b.getAttribute("title") === "Copy this title",
        ).length,
      AGENT,
    );
    const rows = await browser.execute(
      (a) =>
        document.querySelectorAll(`[data-agent-card="${a}"] [data-live-class]`).length,
      AGENT,
    );
    expect(copyButtons).toBe(rows);
  });

  it("writes an ESCAPED pattern into the agent when a row is added", async () => {
    // A title full of regex metacharacters: inserting it raw would either fail
    // to compile or match something else entirely.
    await feed(["Working (2/3)... [x]"]);
    await browser.waitUntil(async () => (await cardText()).includes("Working (2/3)"), {
      timeout: 8_000,
      timeoutMsg: "metachar title never rendered",
    });
    await clickInCard("Busy");

    const busy = await browser.waitUntil(
      async () =>
        (await browser.execute(
          (a) =>
            window.__termic!.useApp
              .getState()
              .agents.find((ag: any) => ag.id === a)?.capabilities?.signals?.busy,
          AGENT,
        )) as string[] | undefined,
      { timeout: 8_000, timeoutMsg: "pattern never reached the agent" },
    );
    const added = "Working \\(2/3\\)\\.\\.\\. \\[x\\]";
    // APPENDED, not replacing: fakeagent ships with a busy pattern, and
    // clobbering a user's existing rules would be a real bug. Asserting the
    // whole array equals just the new entry is what hid this — it only held
    // because a prior teardown had emptied the list.
    expect(busy).toContain(added);
    expect(busy!.length).toBeGreaterThan(1);
    expect(busy![busy!.length - 1]).toBe(added);
    // It compiles, and it matches the exact title it came from.
    expect(new RegExp(added).test("Working (2/3)... [x]")).toBe(true);
  });

  it("proposes a generalized pattern from a captured turn", async () => {
    // Drive a full labelled turn through the same entry points TerminalPane
    // uses: start → submit → spinner frames → done with a resting title.
    await browser.execute((a) => {
      const m = window.__termic!.signalLog;
      m.resetSignalLog(a);
      m.startCapture(a);
      m.recordTitle(a, "✳ demo", null); // at rest, BEFORE the prompt
      m.noteSubmit(a);
      for (const g of ["⠋", "⠙", "⠹", "⠸"]) m.recordTitle(a, `${g} demo`, null);
      m.recordTitle(a, "✳ demo", null);
      m.noteDone(a, "✳ demo");
    }, AGENT);

    await browser.waitUntil(
      async () => (await cardText()).includes("Suggested from that turn"),
      { timeout: 8_000, timeoutMsg: "proposals never rendered" },
    );
    const text = await cardText();
    // The spinner class, not four literals.
    expect(text).toContain("covers the spinner");
    // And it explains what it threw away: the busy titles share "demo" with the
    // idle title, and busy > idle means saving that would wedge the agent as
    // permanently working. A silently missing suggestion reads as a bug.
    expect(text).toContain("Skipped");
    await snap("signal-inspector.png");
  });
});

// P1: default tasks path — Settings → Tasks decides where every project's task
// worktrees are created, and a project's own "Tasks path" overrides it. One
// rule at both levels: a FULL path (`/…`, `~/…`) is a fixed root that holds a
// folder per project, a RELATIVE path resolves inside each project's own
// directory. Cases assert where a created worktree actually LANDS on disk,
// plus the placeholder that tells the user before they create anything.
//
// Everything runs against a throwaway repo + throwaway roots under $TMPDIR, so
// the shared fixture-repo and the profile's real tasks tree are never touched.
describe("default tasks path", () => {
  let repoDir = "";        // throwaway git repo, added as a project
  let absRoot = "";        // throwaway absolute tasks root
  let projectId = "";
  let projectRoot = "";    // canonical: projectAdd resolves symlinks
  let projectDirName = "";
  let seededPath = "";     // whatever the profile carried in, restored in after()
  const createdTasks: string[] = [];

  /** Write the global default tasks path, preserving the rest of Settings
   *  (settings_save round-trips the whole object). */
  const setDefaultPath = (p: string) =>
    browser.execute(async (v) => {
      const t = window.__termic!;
      const s = await t.ipc.settingsLoad();
      await t.ipc.settingsSave({ ...s, default_tasks_path: v });
    }, p);

  /** Write the project's own override through the same command the Repository
   *  page debounces into. */
  const setProjectTasksPath = (value: string) =>
    browser.execute(async (id, v) => {
      const t = window.__termic!;
      const p = t.useApp.getState().projects.find((x: any) => x.id === id);
      await t.ipc.projectUpdate({ ...p, tasks_path: v });
      await t.useApp.getState().loadAll();
    }, projectId, value);

  /** Create a shell (token-free) worktree task and remember it for teardown. */
  const createTask = async (name: string) => {
    const task = await browser.execute(async (pid, n) => {
      const t = await window.__termic!.ipc.taskCreate({
        project_id: pid, name: n, cli: "shell", base_branch: "main",
      });
      await window.__termic!.useApp.getState().loadAll();
      return t;
    }, projectId, name);
    createdTasks.push((task as any).id);
    return task as any;
  };

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    repoDir = mkdtempSync(path.join(os.tmpdir(), "e2e-wtloc-"));
    absRoot = mkdtempSync(path.join(os.tmpdir(), "e2e-wtroot-"));
    // `-b main` explicitly: the create calls below branch from "main", and a
    // host whose git defaults to `master` would otherwise fail the base ref.
    execSync(
      `git -C "${repoDir}" init -q -b main && git -C "${repoDir}" ` +
      `-c user.email=e2e@termic.dev -c user.name=e2e commit -q --allow-empty -m init`,
    );
    const snapshot = await browser.execute(async (d) => {
      const t = window.__termic!;
      const s = await t.ipc.settingsLoad();
      const project = await t.ipc.projectAdd(d);
      await t.useApp.getState().loadAll();
      return { project, defaultPath: s.default_tasks_path ?? "" };
    }, repoDir);
    projectId = (snapshot as any).project.id;
    projectRoot = (snapshot as any).project.root_path;
    projectDirName = path.basename(projectRoot);
    seededPath = (snapshot as any).defaultPath;
  });

  after(async () => {
    for (const id of createdTasks) {
      await browser.execute(async (i) => {
        await window.__termic!.ipc.taskArchive(i, true); // deleteBranch
        await window.__termic!.useApp.getState().loadAll();
      }, id);
    }
    await setDefaultPath(seededPath);
    if (projectId) {
      await browser.execute(async (id) => {
        await window.__termic!.ipc.projectRemove(id);
        await window.__termic!.useApp.getState().loadAll();
      }, projectId);
    }
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    rmTree(repoDir, { bestEffort: true });
    rmTree(absRoot, { bestEffort: true });
  });

  // The setting is REQUIRED, so a loaded profile always carries a real value
  // rather than an empty "unset" the UI would have to paper over. Shape, not
  // an exact string: the app dir differs between the dev and release builds.
  it("ships a real default tasks path rather than an empty setting", () => {
    expect(seededPath).toMatch(/^~\/[^/]+\/tasks$/);
  });

  // Adding a project used to bake the resolved default into `tasks_path`,
  // which would pin every new project and make the global setting a no-op for
  // it. The field is an override now, so it starts empty and the project's
  // effective root is composed from the global value at read time.
  it("leaves a new project's tasks path empty so the global setting applies", async () => {
    const stored = await browser.execute(
      (id) => window.__termic!.useApp.getState().projects.find((p: any) => p.id === id)?.tasks_path,
      projectId,
    );
    expect(stored).toBe("");
    await setDefaultPath(absRoot);
    const derived = await browser.execute(
      (id) => window.__termic!.ipc.projectTasksPathDefault(id), projectId,
    );
    expect(derived).toBe(path.join(absRoot, projectDirName));
  });

  it("puts tasks under a full path, one folder per project", async () => {
    await setDefaultPath(absRoot);
    const task = await createTask("wtloc-abs");
    expect(task.path).toBe(path.join(absRoot, projectDirName, "wtloc-abs"));
    expect(existsSync(task.path)).toBe(true);
  });

  // The relative half of the rule: the path hangs off the repo itself and does
  // NOT get the project name appended (that would nest it twice).
  it("puts tasks inside the project directory for a relative path", async () => {
    await setDefaultPath("worktrees");
    const task = await createTask("wtloc-rel");
    expect(task.path).toBe(path.join(projectRoot, "worktrees", "wtloc-rel"));
    expect(existsSync(task.path)).toBe(true);
  });

  it("lets a project's own tasks path override the default", async () => {
    await setDefaultPath(absRoot);
    await setProjectTasksPath("mywt");
    const task = await createTask("wtloc-override");
    expect(task.path).toBe(path.join(projectRoot, "mywt", "wtloc-override"));
    expect(existsSync(task.path)).toBe(true);
    await setProjectTasksPath("");
  });

  // The per-project half: the field is EMPTY and shows the global-derived path
  // greyed out, so "no value here" still tells the user where tasks go.
  it("shows the default tasks path as the project field's placeholder", async () => {
    await setDefaultPath(absRoot);
    await setProjectTasksPath("");
    await browser.execute(
      (id) => window.__termic!.useApp.getState().openSettings("repositories", id), projectId,
    );
    await waitVisible('[data-repo-tab="advanced"]');
    await browser.execute(() =>
      (document.querySelector('[data-repo-tab="advanced"]') as HTMLElement).click(),
    );
    await waitVisible('[data-testid="project-tasks-path-input"]');
    // Poll: the placeholder arrives from an async IPC after the field mounts.
    await browser.waitUntil(
      () =>
        browser.execute(
          (want) =>
            (document.querySelector(
              '[data-testid="project-tasks-path-input"]',
            ) as HTMLInputElement).placeholder === want,
          path.join(absRoot, projectDirName),
        ),
      { timeout: 8_000, timeoutMsg: "tasks path placeholder never showed the default" },
    );
    const value = await browser.execute(
      () => (document.querySelector(
        '[data-testid="project-tasks-path-input"]',
      ) as HTMLInputElement).value,
    );
    expect(value).toBe("");
    await snap("default-tasks-path-placeholder.png");
  });

  // The per-project field autosaves (no Save button), so the guard has to be
  // in the debounced write, not a disabled control: typing a repo-swallowing
  // override must leave projects.json untouched, and recovering must resume
  // saving. Drives the real input, since the whole point is the save path.
  it("does not persist a repo-swallowing project override", async () => {
    await setProjectTasksPath("");
    await browser.execute(
      (id) => window.__termic!.useApp.getState().openSettings("repositories", id), projectId,
    );
    await waitVisible('[data-repo-tab="advanced"]');
    await browser.execute(() =>
      (document.querySelector('[data-repo-tab="advanced"]') as HTMLElement).click(),
    );
    await waitVisible('[data-testid="project-tasks-path-input"]');

    const typeOverride = (value: string) =>
      browser.execute((v) => {
        const input = document.querySelector(
          '[data-testid="project-tasks-path-input"]',
        ) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, "value",
        )!.set!;
        setter.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, value);
    const stored = () =>
      browser.execute(
        (id) => window.__termic!.useApp.getState()
          .projects.find((p: any) => p.id === id)?.tasks_path ?? null,
        projectId,
      );

    await typeOverride(".");
    await waitVisible('[data-testid="project-tasks-path-conflict"]');
    // Inverted wait, not a sleep: the save debounce is 500ms, so if the guard
    // were absent this would resolve well inside the window. Timing out IS the
    // pass, and it stays bounded.
    await expect(
      browser.waitUntil(async () => (await stored()) === ".", { timeout: 2_500 }),
    ).rejects.toThrow();
    expect(await stored()).toBe("");

    // Recovering resumes the autosave, so the guard skips writes, not the form.
    await typeOverride("recovered-wt");
    await browser.waitUntil(async () => (await stored()) === "recovered-wt", {
      timeout: 8_000, timeoutMsg: "a valid override never resumed autosaving",
    });
    await setProjectTasksPath("");
  });

  // The same guard when the check is SLOW. The save fires 500ms after the
  // last keystroke and the conflict check answers after its own 300ms debounce
  // plus an IPC round trip; on a loaded machine that answer came after the
  // save, which read "no conflicts" from a check still running and wrote `.`.
  // Delaying the command at `fetch` (where a Tauri command leaves the page;
  // `__TAURI_INTERNALS__.invoke` cannot be replaced) makes that order certain.
  it("does not persist a repo-swallowing override while its check is still running", async () => {
    await setProjectTasksPath("");
    await browser.execute(() => {
      const w = window as unknown as { __slowConflicts?: boolean; __slowConflictsRig?: boolean };
      w.__slowConflicts = true;
      if (w.__slowConflictsRig) return;
      w.__slowConflictsRig = true;
      const real = window.fetch;
      window.fetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
        const url = String((input as Request).url ?? input);
        if (w.__slowConflicts && url.endsWith("/tasks_path_conflicts")) {
          await new Promise(r => setTimeout(r, 1_500));
        }
        return real.call(this, input, init);
      } as typeof window.fetch;
    });
    try {
      await browser.execute(
        (id) => window.__termic!.useApp.getState().openSettings("repositories", id), projectId,
      );
      await waitVisible('[data-repo-tab="advanced"]');
      await browser.execute(() =>
        (document.querySelector('[data-repo-tab="advanced"]') as HTMLElement).click(),
      );
      await waitVisible('[data-testid="project-tasks-path-input"]');
      await browser.execute(() => {
        const input = document.querySelector('[data-testid="project-tasks-path-input"]') as HTMLInputElement;
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, ".");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const stored = () => browser.execute(
        (id) => window.__termic!.useApp.getState().projects.find((p: any) => p.id === id)?.tasks_path ?? null,
        projectId,
      );
      // The verdict arrives at ~1.8s; the unguarded save fired at 500ms.
      await waitVisible('[data-testid="project-tasks-path-conflict"]', 8_000);
      // Inverted wait, as above: timing out IS the pass.
      await expect(
        browser.waitUntil(async () => (await stored()) === ".", { timeout: 2_500 }),
      ).rejects.toThrow();
      expect(await stored()).toBe("");
    } finally {
      await browser.execute(() => { (window as unknown as { __slowConflicts?: boolean }).__slowConflicts = false; });
      await setProjectTasksPath("");
    }
  });

  // The global field itself: it carries a REAL value (not a placeholder), and
  // the preview under it flips between the two halves of the rule as you type.
  // Emptying it is a validation error, since the setting is required.
  it("previews where tasks go as the default tasks path is typed", async () => {
    await setDefaultPath(absRoot);
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("tasks"));
    await waitVisible('[data-testid="default-tasks-path-input"]');

    const field = () =>
      browser.execute(() => {
        const el = document.querySelector(
          '[data-testid="default-tasks-path-input"]',
        ) as HTMLInputElement;
        return { value: el.value, placeholder: el.placeholder };
      });
    const type = (value: string) =>
      browser.execute((v) => {
        const input = document.querySelector(
          '[data-testid="default-tasks-path-input"]',
        ) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, "value",
        )!.set!;
        setter.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, value);
    const preview = () =>
      browser.execute(
        () => (document.querySelector(
          '[data-testid="default-tasks-path-preview"]',
        ) as HTMLElement | null)?.textContent ?? "",
      );
    const conflict = () =>
      browser.execute(
        () => (document.querySelector(
          '[data-testid="default-tasks-path-conflict"]',
        ) as HTMLElement | null)?.textContent ?? "",
      );
    /** The section's own save button, found by text so it can't collide with
     *  the other Save buttons on this page (symlink paths). */
    const saveDisabled = () =>
      browser.execute(() => {
        const btn = [...document.querySelectorAll("button")].find(
          (b) => b.textContent?.trim() === "Save tasks path",
        ) as HTMLButtonElement | undefined;
        if (!btn) throw new Error("no 'Save tasks path' button");
        return btn.disabled;
      });

    // The saved path is the field's VALUE. Nothing is hidden in a placeholder.
    //
    // Waited for, not read once: `setDefaultPath` writes through the settings
    // IPC and the page renders from the store's copy, so the first paint after
    // `openSettings` can still hold the previous value. Alone that gap closes
    // before the read; in a full sweep this case failed on it, comparing
    // against whatever an earlier describe had saved.
    await browser.waitUntil(
      async () => ((await field()) as { value: string }).value === absRoot,
      { timeout: 8_000, timeoutMsg: "the tasks path field never showed the saved value" },
    );
    const initial = (await field()) as { value: string; placeholder: string };
    expect(initial.value).toBe(absRoot);
    expect(initial.placeholder).toBe("");

    await type("/vol/work");
    await browser.waitUntil(async () => (await preview()) === "/vol/work/<project>/<task>", {
      timeout: 5_000, timeoutMsg: "absolute path preview never updated",
    });

    await type("worktrees");
    await browser.waitUntil(async () => (await preview()) === "<project>/worktrees/<task>", {
      timeout: 5_000, timeoutMsg: "relative path preview never updated",
    });

    // A path that would land on the repo itself is refused HERE, not deferred
    // to the next task create: the error names the projects and the save is
    // blocked. `.` resolves to every project's own root.
    await type(".");
    await browser.waitUntil(
      async () =>
        (await conflict()).includes("inside the repo itself") && (await saveDisabled()),
      { timeout: 8_000, timeoutMsg: "a repo-swallowing tasks path was not rejected on save" },
    );
    // ...and a good value clears it again. Deliberately NOT `absRoot`: that is
    // already the saved value, so the button would stay disabled for "nothing
    // to save" and the assertion could not tell that apart from "still blocked".
    await type(`${absRoot}/nested`);
    await browser.waitUntil(async () => (await conflict()) === "" && !(await saveDisabled()), {
      timeout: 8_000, timeoutMsg: "a valid tasks path stayed blocked",
    });

    // Required: emptying it drops the preview and blocks the save.
    await type("");
    await browser.waitUntil(
      async () => (await preview()) === "" && (await saveDisabled()),
      { timeout: 5_000, timeoutMsg: "an empty required path was still saveable" },
    );
    await snap("default-tasks-path-settings.png");
  });

  // GH #271: the task port range. The field is validated BEFORE it is saved,
  // because a bad range is silently ignored by the allocator (Rust falls back
  // to the default rather than leave the app unable to create a task), so a UI
  // that accepted one would have the user believe a range that is not in use.
  it("validates the task port range and persists a saved one", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("tasks"));
    await waitVisible('[data-testid="task-port-min-input"]');

    const type = (testid: string, value: string) =>
      browser.execute((id, v) => {
        const input = document.querySelector(`[data-testid="${id}"]`) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, "value",
        )!.set!;
        setter.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, testid, value);
    const setRange = async (min: string, max: string) => {
      await type("task-port-min-input", min);
      await type("task-port-max-input", max);
    };
    const err = () =>
      browser.execute(
        () => (document.querySelector(
          '[data-testid="task-port-range-error"]',
        ) as HTMLElement | null)?.textContent ?? "",
      );
    const hint = () =>
      browser.execute(
        () => (document.querySelector(
          '[data-testid="task-port-range-hint"]',
        ) as HTMLElement | null)?.textContent ?? "",
      );
    const saveDisabled = () =>
      browser.execute(() => {
        const btn = [...document.querySelectorAll("button")].find(
          (b) => b.textContent?.trim() === "Save port range",
        ) as HTMLButtonElement | undefined;
        if (!btn) throw new Error("no 'Save port range' button");
        return btn.disabled;
      });
    const save = () =>
      browser.execute(() => {
        const btn = [...document.querySelectorAll("button")].find(
          (b) => b.textContent?.trim() === "Save port range",
        ) as HTMLButtonElement;
        btn.click();
      });
    const stored = () =>
      browser.execute(async () => {
        const s = await window.__termic!.invoke("settings_load") as
          { task_port_min?: number; task_port_max?: number };
        return [s.task_port_min ?? 0, s.task_port_max ?? 0];
      });

    // The field shows the range in force, not an empty box over a hidden
    // default: an unset pair reads as the 18100-65535 the allocator uses.
    const shown = await browser.execute(() => [
      (document.querySelector('[data-testid="task-port-min-input"]') as HTMLInputElement).value,
      (document.querySelector('[data-testid="task-port-max-input"]') as HTMLInputElement).value,
    ]);
    expect(shown).toEqual(["18100", "65535"]);

    // Each distinct mistake names itself, and each blocks the save.
    for (const [min, max, needle] of [
      ["80", "4000", "1024"],
      ["4000", "3000", "above the lowest"],
      ["3000", "3003", "at least 6 ports"],
    ] as const) {
      await setRange(min, max);
      await browser.waitUntil(
        async () => (await err()).includes(needle) && (await saveDisabled()),
        { timeout: 5_000, timeoutMsg: `port range ${min}-${max} was not rejected as "${needle}"` },
      );
    }

    // A valid range clears the error, and the hint says how many tasks fit.
    await setRange("3000", "4000");
    await browser.waitUntil(
      async () => (await err()) === "" && (await hint()).includes("166 tasks"),
      { timeout: 5_000, timeoutMsg: "a valid port range stayed rejected" },
    );
    await save();
    await browser.waitUntil(
      async () => {
        const [lo, hi] = await stored() as number[];
        return lo === 3000 && hi === 4000;
      },
      { timeout: 8_000, timeoutMsg: "the saved port range never reached settings.json" },
    );
    await snap("task-port-range-settings.png");

    // Put the default back: this profile is shared with every later spec, and
    // a 3000-4000 range would follow them into every task they create.
    await setRange("18100", "65535");
    await browser.waitUntil(async () => !(await saveDisabled()), {
      timeout: 5_000, timeoutMsg: "restoring the default range stayed blocked",
    });
    await save();
    await browser.waitUntil(
      async () => {
        const [lo, hi] = await stored() as number[];
        return lo === 18100 && hi === 65535;
      },
      { timeout: 8_000, timeoutMsg: "the default port range never went back" },
    );
  });
});

// P2: the two reorder drags inside Settings (pointer-based, see
// helpers.pointerDrag). Prompts reorder by their grip handle and persist to
// localStorage; agent pills reorder within their kind and persist through
// agentsSave. Both snapshot their order up front and put it back in teardown:
// this profile is shared with every other spec, and a drifted order outlives
// the run (see the signal-inspector note above).
// P2: how double-Shift is chosen. A double tap has no key to record, so what
// the Shortcuts page offers for it is when the gesture applies, from off to
// either Shift anywhere. It sits on the Search everywhere row, beside that
// command's own (optional) chord recorder.
describe("double-Shift mode", () => {
  const SELECT = '[data-testid="double-shift-mode"]';
  const ROW = '[data-row-id="search-everywhere"]';
  let original = "left";

  const pref = () =>
    browser.execute(() => window.__termic!.usePrefs.getState().doubleShiftMode);

  const choose = (mode: string) =>
    browser.execute((sel, m) => {
      const el = document.querySelector(sel) as HTMLSelectElement;
      const set = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype, "value")!.set!;
      set.call(el, m);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, SELECT, mode);

  after(async () => {
    await browser.execute((v) => {
      window.__termic!.usePrefs.getState().setDoubleShiftMode(v as any);
    }, original);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("sits on the Search everywhere row, defaulting to the left Shift", async () => {
    await waitForAppShell();
    await requireTermicApi();
    original = await pref() as string;
    await browser.execute(() => {
      window.__termic!.usePrefs.getState().setDoubleShiftMode("left");
      window.__termic!.useApp.getState().openSettings("shortcuts");
    });
    await waitVisible(SELECT);
    // On the row itself, beside its chord recorder, not a block of its own
    // somewhere else on the page: that row is where a reader goes to ask
    // about this command.
    expect(await browser.execute((sel, row) => {
      const el = document.querySelector(sel);
      return !!el?.closest(row);
    }, SELECT, ROW)).toBe(true);
    expect(await browser.execute((sel) =>
      (document.querySelector(sel) as HTMLSelectElement).value, SELECT)).toBe("left");
  });

  it("offers exactly the four modes, each naming the whole gesture", async () => {
    const opts = await browser.execute((sel) =>
      [...(document.querySelector(sel) as HTMLSelectElement).options]
        .map(o => ({ value: o.value, label: o.textContent ?? "" })), SELECT);
    expect(opts.map(o => o.value)).toEqual(["off", "left", "outside-terminal", "any"]);
    // Every label except Off says which keys: the row prints no gesture of its
    // own beside the select, so an option reading "Left Shift only" would
    // leave "only what?" unanswered.
    expect(opts.map(o => o.label)).toEqual([
      "Off", "Double left Shift", "Double Shift, not in a terminal", "Double Shift",
    ]);
  });

  it("prints no second name for the gesture beside the select", async () => {
    // It used to read "Double tap, left" next to a select saying "Left Shift
    // only": the same gesture, named twice, in two vocabularies.
    const row = await browser.execute((row) =>
      (document.querySelector(row) as HTMLElement)?.innerText ?? "", ROW);
    expect(row).not.toContain("Double tap");
  });

  it("writes each choice to the pref", async () => {
    for (const mode of ["off", "any", "outside-terminal", "left"]) {
      await choose(mode);
      await browser.waitUntil(async () => (await pref()) === mode, {
        timeout: 5_000,
        timeoutMsg: `double-Shift mode never became ${mode}`,
      });
    }
  });
});

// The chord half of Search everywhere: optional, unbound by default, and
// recorded like any other row. Double-Shift stays beside it (above).
// The command palette can stay drawn over these rows: a case near the top
// of this file opens and closes it, yet in some runs its input is still in
// the DOM here and does not leave within 15s of closeCommandPalette. That
// matches the frozen-rAF exit described at dismissOverlays in helpers.ts,
// but it is not proven. Waiting for the nodes to go fails those runs, so
// close it in the store and hide whatever is left, so the recorder and the
// snaps get the rows. Hide, never remove: the nodes are React's.
async function closePalette(): Promise<void> {
  await dismissOverlays();
  await browser.execute(() => {
    const input = document.querySelector('input[placeholder*="Type a command"]');
    const content = input?.closest<HTMLElement>('[role="dialog"]');
    if (!content) return;
    content.style.display = "none";
    const prev = content.previousElementSibling as HTMLElement | null;
    if (prev?.classList.contains("termic-backdrop")) prev.style.display = "none";
  });
}

describe("search everywhere chord", () => {
  const ROW = '[data-row-id="search-everywhere"]';
  const RECORDER = `${ROW} [data-testid="shortcut-recorder"]`;
  const RESET = `${ROW} [data-testid="shortcut-reset"]`;
  let original: unknown = null;

  const binding = () => browser.execute(() =>
    window.__termic!.usePrefs.getState().shortcuts["search-everywhere"]);

  after(async () => {
    await browser.execute((b) => {
      const p = window.__termic!.usePrefs.getState();
      if (b) p.setShortcut("search-everywhere", b as any);
      else p.resetShortcut("search-everywhere");
    }, original);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("reads Not set by default", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await closePalette();
    original = await binding();
    await browser.execute(() => {
      window.__termic!.usePrefs.getState().resetShortcut("search-everywhere");
      window.__termic!.useApp.getState().openSettings("shortcuts");
    });
    await waitVisible(RECORDER);
    expect(await binding()).toBeNull();
    // innerText ends in a newline in some CI windows, not locally.
    expect((await textOf(RECORDER)).trim()).toBe("Not set");
    // Nothing to reset while it is at its default.
    expect(await browser.execute((sel) => !!document.querySelector(sel), RESET)).toBe(false);
  });

  it("records ⇧⌘O", async () => {
    await clickWhenVisible(RECORDER);
    await browser.waitUntil(async () => (await textOf(RECORDER)).includes("Press keys"),
      { timeout: 5_000, timeoutMsg: "the recorder never started recording" });
    const mac = process.platform === "darwin";
    await browser.execute((isMac) => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, cancelable: true, key: "O", code: "KeyO",
        metaKey: isMac, ctrlKey: !isMac, shiftKey: true,
      }));
    }, mac);
    await browser.waitUntil(async () => !!(await binding()),
      { timeout: 5_000, timeoutMsg: "the chord was never stored" });
    expect(await binding()).toEqual({ cmd: true, shift: true, alt: false, key: "o" });
    const text = await textOf(RECORDER);
    expect(text).toContain("Shift");
    expect(text).toContain("O");
    await browser.execute((sel) => document.querySelector(sel)?.scrollIntoView({ block: "center" }), ROW);
    await snap("search-everywhere-recorded.png");
  });

  // GH #442: a mouse side button records like a key and then fires the
  // command. The press is a mousedown with DOM button 4 (forward), which the
  // shortcut layer re-dispatches as a "Mouse5" keydown. A left click while
  // recording stays a click: only side buttons are bindable.
  it("records the forward mouse button, and pressing it runs the command", async () => {
    const side = (button: number) => browser.execute((b) => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: b }));
    }, button);
    await clickWhenVisible(RECORDER);
    await browser.waitUntil(async () => (await textOf(RECORDER)).includes("Press keys"),
      { timeout: 5_000, timeoutMsg: "the recorder never started recording" });
    await side(0);
    expect(await binding()).toEqual({ cmd: true, shift: true, alt: false, key: "o" });
    await side(4);
    await browser.waitUntil(async () => (await binding() as any)?.key === "Mouse5",
      { timeout: 5_000, timeoutMsg: "the side button was never stored" });
    expect(await binding()).toEqual({ cmd: false, shift: false, alt: false, key: "Mouse5" });
    expect(await textOf(RECORDER)).toContain("Mouse 5");
    await browser.execute((sel) => document.querySelector(sel)?.scrollIntoView({ block: "center" }), ROW);
    await snap("shortcut-mouse-recorded.png");

    // The command needs an active task, and this spec has none of its own.
    const tid = await openTask("e2e-mouse-shortcut");
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await side(3);
    // Back is not bound: nothing opens. The handler runs inside the dispatch,
    // so the store already says so by the time it returns.
    expect(await browser.execute(() => window.__termic!.useUI.getState().searchEverywhereTaskId)).toBeNull();
    await side(4);
    await waitVisible('[data-testid="search-everywhere"]');
    await browser.execute(() => window.__termic!.useUI.getState().closeSearchEverywhere());
    await archiveTask(tid);
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("shortcuts"));
    await waitVisible(RECORDER);
  });

  it("resets to Not set", async () => {
    await clickWhenVisible(RESET);
    await browser.waitUntil(async () => (await binding()) === null,
      { timeout: 5_000, timeoutMsg: "reset did not unbind the chord" });
    // innerText ends in a newline in some CI windows, not locally.
    expect((await textOf(RECORDER)).trim()).toBe("Not set");
  });
});

// The recently-used-tabs gesture: a modifier to hold and a key to tap, both
// recordable, with refusals of its own. The recorder takes keys from a
// capture listener on window, so the events are dispatched at the page.
describe("recently used tabs gesture", () => {
  const RECORDER = '[data-testid="recent-tabs-recorder"]';
  const RESET = '[data-testid="recent-tabs-reset"]';
  const ERROR = '[data-testid="recent-tabs-error"]';
  const MODE = '[data-testid="ctrl-tab-mode"]';
  const mac = process.platform === "darwin";
  let originalGesture: unknown = null;
  let originalMode = "on";
  let originalSearch: unknown = null;

  const gesture = () => browser.execute(() =>
    window.__termic!.usePrefs.getState().recentTabsGesture);

  /** A keydown as the recorder sees it. `code` is the physical key. */
  const press = (o: { key: string; code: string; ctrl?: boolean; alt?: boolean; meta?: boolean; shift?: boolean }) =>
    browser.execute((e) => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, cancelable: true, key: e.key, code: e.code,
        ctrlKey: !!e.ctrl, altKey: !!e.alt, metaKey: !!e.meta, shiftKey: !!e.shift,
      }));
    }, o);

  const startRecording = async () => {
    await clickWhenVisible(RECORDER);
    await browser.waitUntil(async () => (await textOf(RECORDER)).includes("Press keys"),
      { timeout: 5_000, timeoutMsg: "the gesture recorder never started recording" });
  };

  after(async () => {
    await browser.execute((g, m, s) => {
      const p = window.__termic!.usePrefs.getState();
      if (g) p.setRecentTabsGesture(g as any);
      p.setCtrlTabMode(m as any);
      if (s) p.setShortcut("search-everywhere", s as any);
      else p.resetShortcut("search-everywhere");
    }, originalGesture, originalMode, originalSearch);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("shows ⌃⇥ with an Off / On select, and no reset at the default", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await closePalette();
    [originalGesture, originalMode, originalSearch] = await browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      return [p.recentTabsGesture, p.ctrlTabMode, p.shortcuts["search-everywhere"]] as [unknown, string, unknown];
    });
    await browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      p.setRecentTabsGesture({ hold: "ctrl", code: "Tab" });
      p.setCtrlTabMode("on");
      p.resetShortcut("search-everywhere");
      window.__termic!.useApp.getState().openSettings("shortcuts");
    });
    await waitVisible(RECORDER);
    const text = await textOf(RECORDER);
    expect(text).toContain("Ctrl");
    expect(text).toContain("Tab");
    expect(await browser.execute((sel) => !!document.querySelector(sel), RESET)).toBe(false);
    expect(await browser.execute((sel) =>
      [...(document.querySelector(sel) as HTMLSelectElement).options].map(o => o.textContent), MODE))
      .toEqual(["Off", "On"]);
    await snap("recent-tabs-default.png");
  });

  it("is greyed and cannot record while Off", async () => {
    await browser.execute(() => window.__termic!.usePrefs.getState().setCtrlTabMode("off"));
    await browser.waitUntil(() => browser.execute((sel) =>
      (document.querySelector(sel) as HTMLButtonElement).disabled, RECORDER),
    { timeout: 5_000, timeoutMsg: "the recorder stayed enabled with the gesture off" });
    await browser.execute(() => window.__termic!.usePrefs.getState().setCtrlTabMode("on"));
    await browser.waitUntil(() => browser.execute((sel) =>
      !(document.querySelector(sel) as HTMLButtonElement).disabled, RECORDER),
    { timeout: 5_000, timeoutMsg: "the recorder stayed disabled with the gesture on" });
  });

  // The logo key's name off macOS: Super on the Linux desktops, Win on Windows.
  const logo = process.platform === "linux" ? "Super" : "Win";
  /** Wait for the refusal to read `text`: each one replaces the last. */
  const refusedWith = (text: string, what: string) =>
    browser.waitUntil(async () => (await textOf(ERROR)) === text,
      { timeout: 5_000, timeoutMsg: `${what} was not refused with: ${text}` });

  it("refuses the system's own gesture, by name", async () => {
    await startRecording();
    await press({ key: "Tab", code: "Tab", meta: true });
    await waitVisible(ERROR);
    expect(await textOf(ERROR)).toBe(mac
      ? "⌘⇥ belongs to the system, Termic never sees it."
      : `${logo}+Tab belongs to the system, Termic never sees it.`);
    expect(await gesture()).toEqual({ hold: "ctrl", code: "Tab" });
  });

  it("refuses Ctrl with a letter, which is readline's, and says what does work", async () => {
    await press({ key: "r", code: "KeyR", ctrl: true });
    await refusedWith("Ctrl with that key sends the terminal a control character (^R, ^W). "
      + "Keys that work with Ctrl: Tab ; ' , . =", "⌃R");
    // Enter drives the recorder: a message of its own, not "hold exactly one".
    await press({ key: "Enter", code: "Enter", ctrl: true });
    await refusedWith("Enter, Space and Backspace cannot be the key you tap. "
      + "Keys that work with Ctrl: Tab ; ' , . =", "⌃Enter");
    // And the punctuation that makes a control character: ^[ is ESC.
    await press({ key: "[", code: "BracketLeft", ctrl: true });
    await refusedWith("Ctrl with that key sends the terminal a control character (^R, ^W). "
      + "Keys that work with Ctrl: Tab ; ' , . =", "⌃[");
    expect(await gesture()).toEqual({ hold: "ctrl", code: "Tab" });
  });

  it("refuses Cmd with a letter, which would kill copy app-wide", async () => {
    await press({ key: "c", code: "KeyC", meta: true });
    await refusedWith(mac
      ? "Cmd with a letter or digit is an app or system shortcut (copy, paste, quit). Keys that work with Cmd: ; ' , ."
      : `${logo}+C belongs to the system, Termic never sees it.`, "⌘C");
    expect(await gesture()).toEqual({ hold: "ctrl", code: "Tab" });
  });

  it("records Option + ` on macOS by its key, not the dead key; refuses Alt + ` elsewhere", async () => {
    // What macOS sends for Option + `: the start of a dead-key composition.
    // Option + punctuation records, as the chord recorder takes Option with
    // any key; off macOS Alt + ` is the desktop's (GNOME's window switch).
    await press({ key: "Dead", code: "Backquote", alt: true });
    if (!mac) {
      await refusedWith("Alt+` belongs to the system, Termic never sees it.", "Alt + `");
      expect(await gesture()).toEqual({ hold: "ctrl", code: "Tab" });
      return;
    }
    await browser.waitUntil(async () => (await gesture() as { code: string }).code === "Backquote",
      { timeout: 5_000, timeoutMsg: "Option + ` was never stored" });
    expect(await gesture()).toEqual({ hold: "alt", code: "Backquote" });
    const text = await textOf(RECORDER);
    expect(text).toContain("Option");
    expect(text).toContain("`");
    // The hint names the recorded keys, not the factory ones.
    expect(await textOf('[data-testid="gesture-shortcut-row"]')).toContain("Hold Option and tap `");
    await snap("recent-tabs-option-backquote.png");
    // Recording again for the case below, which presses without starting it.
    await startRecording();
  });

  it("records a symbol key by its code, and prints the character it typed", async () => {
    // A German layout: the key US calls ; is ö there. Stored by code, shown
    // by what it typed. Cmd on macOS, Ctrl elsewhere.
    await press({ key: "ö", code: "Semicolon", meta: mac, ctrl: !mac });
    await browser.waitUntil(async () => (await gesture() as { code: string }).code === "Semicolon",
      { timeout: 5_000, timeoutMsg: "the ö key was never stored" });
    const hold = mac ? "Cmd" : "Ctrl";
    expect(await gesture()).toEqual({ hold: mac ? "cmd" : "ctrl", code: "Semicolon", key: "ö" });
    const text = await textOf(RECORDER);
    expect(text).toContain(hold);
    expect(text).toContain("Ö");
    expect(text).not.toContain(";");
    // The hint names the recorded keys, not the factory ones.
    expect(await textOf('[data-testid="gesture-shortcut-row"]')).toContain(`Hold ${hold} and tap Ö`);
    await snap("recent-tabs-rebound.png");
  });

  it("flags a chord on the same keys, on both rows, and not one on the US label", async () => {
    // The chord is pressed with Cmd on macOS and Ctrl elsewhere, the same
    // hold the gesture just recorded, and recorded by character: ö.
    await browser.execute(() => window.__termic!.usePrefs.getState()
      .setShortcut("search-everywhere", { cmd: true, shift: false, alt: false, key: "ö" }));
    await waitVisible('[data-row-id="search-everywhere"] [data-testid="shortcut-gesture-conflict"]');
    expect(await textOf('[data-row-id="search-everywhere"] [data-testid="shortcut-gesture-conflict"]'))
      .toBe("Conflicts with Recently used tabs (the gesture wins)");
    expect(await textOf('[data-testid="gesture-conflict"]'))
      .toBe("Conflicts with Search everywhere (the gesture wins)");
    await snap("recent-tabs-conflict.png");
    // ; is the same physical key's US name, and on this layout a different
    // key (Shift+comma): no conflict.
    await browser.execute(() => window.__termic!.usePrefs.getState()
      .setShortcut("search-everywhere", { cmd: true, shift: false, alt: false, key: ";" }));
    await waitGone('[data-testid="gesture-conflict"]');
    await browser.execute(() => window.__termic!.usePrefs.getState()
      .setShortcut("search-everywhere", { cmd: true, shift: false, alt: false, key: "ö" }));
    await waitVisible('[data-testid="gesture-conflict"]');
    // Off: the gesture fires nothing, so it conflicts with nothing.
    await browser.execute(() => window.__termic!.usePrefs.getState().setCtrlTabMode("off"));
    await waitGone('[data-testid="gesture-conflict"]');
    await browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      p.setCtrlTabMode("on");
      p.resetShortcut("search-everywhere");
    });
  });

  it("resets to ⌃⇥", async () => {
    await clickWhenVisible(RESET);
    await browser.waitUntil(async () => (await gesture() as { code: string }).code === "Tab",
      { timeout: 5_000, timeoutMsg: "reset did not restore ⌃⇥" });
    expect(await gesture()).toEqual({ hold: "ctrl", code: "Tab" });
    await waitGone(RESET);
  });

  it("says so when the saved gesture cannot be used here, and resets over it", async () => {
    // What loading a saved Option / Alt + E produces on every platform (it
    // types é's dead key on macOS, it is Meta-E to the terminal elsewhere):
    // the default runs, the saved value is kept, and the row says why.
    await browser.execute(() => window.__termic!.usePrefs.setState({
      recentTabsGesture: { hold: "ctrl", code: "Tab" },
      recentTabsGestureRefused: { hold: "alt", code: "KeyE" },
    } as any));
    const NOTE = '[data-testid="recent-tabs-refused"]';
    await waitVisible(NOTE);
    expect(await textOf(NOTE)).toBe(mac
      ? "⌥E is saved but cannot be used here, so ⌃⇥ is in use. Record another, or reset to keep ⌃⇥."
      : "Alt+E is saved but cannot be used here, so Ctrl+Tab is in use. Record another, or reset to keep Ctrl+Tab.");
    // The gesture in use IS the default, and the reset is offered anyway.
    await waitVisible(RESET);
    await snap("recent-tabs-refused.png");
    await clickWhenVisible(RESET);
    await waitGone(NOTE);
    await waitGone(RESET);
    expect(await browser.execute(() => JSON.parse(localStorage.getItem("recentTabsGesture") ?? "null")))
      .toEqual({ hold: "ctrl", code: "Tab" });
  });
});

// P2: the per-project code navigation tab. It used to sit at the tail of
// Scripts & run, a tab about setup/run/archive scripts that also carries a
// personal/.termic.yaml storage strip the code-nav settings deliberately do
// not use. Its own tab is where it belongs, and the tab has to actually carry
// the controls rather than just exist.
describe("per-project code navigation tab", () => {
  let projectId!: string;

  const clickRepoTab = (id: string) =>
    browser.execute((t) => {
      const btn = document.querySelector(`[data-repo-tab="${t}"]`) as HTMLElement | null;
      if (!btn) throw new Error("no repo sub-tab: " + t);
      btn.click();
    }, id);

  const tabText = () =>
    browser.execute(() =>
      [...document.querySelectorAll("[data-repo-tab]")].map(b => b.textContent?.trim() ?? ""));

  /** Put the project's code-nav fields back to shipped defaults. The .e2e
   *  profile outlives the run, so a case that arms auto start leaves it armed
   *  for the NEXT run of this file (and for any later spec reading the same
   *  project), which is how this spec first failed on its own second run. */
  const resetCodeNav = () =>
    browser.execute(async (id) => {
      const app = window.__termic!.useApp.getState();
      const p = { ...app.projects.find((x: any) => x.id === id) } as any;
      p.code_intel_auto = "off";
      delete p.code_intel_languages;
      await window.__termic!.ipc.projectUpdate(p);
      await app.loadAll();
    }, projectId);

  after(async () => {
    if (projectId) await resetCodeNav();
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("offers the tab, named after the feature", async () => {
    await waitForAppShell();
    await requireTermicApi();
    projectId = await browser.execute(() =>
      window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo").id,
    ) as string;
    await resetCodeNav();
    await browser.execute(
      (id) => window.__termic!.useApp.getState().openSettings("repositories", id), projectId,
    );
    await waitVisible('[data-repo-tab="codenav"]');
    // The label follows lib/lsp/featureName.ts, which renames the whole
    // feature once diagnostics are on, so assert it is one of the two rather
    // than pinning whichever the profile happens to have set.
    const labels = await tabText();
    expect(labels.some(l => l === "Code navigation" || l === "Code intelligence")).toBe(true);
  });

  it("carries the arming modes under a heading of their own", async () => {
    await clickRepoTab("codenav");
    // The radios used to follow the language checkboxes with no heading at
    // all, leaving three hints to explain what was being chosen between.
    await waitForText("Auto start");
    const body = await browser.execute(() =>
      document.querySelector('[data-repo-tab="codenav"]')?.closest("div")?.parentElement?.textContent ?? "");
    for (const mode of ["Off", "Main checkout only", "Main checkout and worktrees"]) {
      expect(body).toContain(mode);
    }
  });

  // The languages belong to auto start: they say what runs WITHOUT being
  // asked, so with nothing running by itself there is nothing to narrow.
  it("shows the language list only once something starts automatically", async () => {
    await waitForTextGone("start on their own");
    await clickWhenVisible('[data-testid="code-nav-auto-main"]');
    await waitForText("start on their own");
  });

  // Going back to Off must not leave a stored list behind: it is off screen
  // from here on, and a list that outlives its own UI is state nothing on the
  // page can explain.
  it("drops a narrowed list when auto start goes back off", async () => {
    // Seed BOTH halves through the store rather than leaning on the previous
    // case's debounced save, which had not necessarily landed yet: a
    // projectUpdate built from a stale copy would have written its own value
    // straight back over it.
    await browser.execute(async (id) => {
      const app = window.__termic!.useApp.getState();
      const p = app.projects.find((x: any) => x.id === id);
      await window.__termic!.ipc.projectUpdate({
        ...p, code_intel_auto: "main", code_intel_languages: ["python"],
      });
      await app.loadAll();
    }, projectId);
    // Re-enter the tab so the form re-seeds from the store.
    await clickRepoTab("scripts");
    await clickRepoTab("codenav");
    await waitForText("start on their own");

    await clickWhenVisible('[data-testid="code-nav-auto-off"]');
    await browser.waitUntil(async () => !(await browser.execute(
      (id) => window.__termic!.useApp.getState().projects
        .find((x: any) => x.id === id)?.code_intel_languages?.length,
      projectId,
    )), { timeout: 8_000, timeoutMsg: "the narrowed list survived turning auto start off" });
    await waitForTextGone("start on their own");
  });

  it("no longer leaves any of it on the scripts tab", async () => {
    await clickRepoTab("scripts");
    await waitForTextGone("Auto start");
  });

  it("no longer leaves Spotlight on the scripts tab", async () => {
    await clickRepoTab("scripts");
    await waitForTextGone("Enable spotlight for this project");
  });
});

// Spotlight mirrors a task's git changes onto the main checkout, so it moved
// off Scripts & run (where the code-nav split had originally left it, per the
// regression this test used to guard) onto the Git tab, alongside the other
// git-workflow settings (branch/remote, PR merge behavior, comment watching).
describe("per-project Git tab", () => {
  let projectId!: string;

  const clickRepoTab = (id: string) =>
    browser.execute((t) => {
      const btn = document.querySelector(`[data-repo-tab="${t}"]`) as HTMLElement | null;
      if (!btn) throw new Error("no repo sub-tab: " + t);
      btn.click();
    }, id);

  after(async () => {
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("carries the git workflow settings and Spotlight, not the scripts tab", async () => {
    await waitForAppShell();
    await requireTermicApi();
    projectId = await browser.execute(() =>
      window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo").id,
    ) as string;
    await browser.execute(
      (id) => window.__termic!.useApp.getState().openSettings("repositories", id), projectId,
    );
    await waitVisible('[data-repo-tab="git"]');
    await clickRepoTab("git");
    for (const text of [
      "Branch new tasks from", "Remote", "When a pull request merges",
      "Watch PR comments", "Act on comments from", "Enable spotlight for this project",
    ]) {
      await waitForText(text);
    }
  });
});

