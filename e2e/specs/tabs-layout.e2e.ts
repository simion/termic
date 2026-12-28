import { archiveTask, clickMenuItem, clickMenuItemUntilReady, clickWhenVisible, dismissOverlays, ensureActiveTask, mouseDrag, openTask, pointerDrag, pointerRelease, requireTermicApi, snap, waitForAppShell, waitGone, waitVisible } from "../helpers";

// Tabs are how a task holds multiple terminals/agents/editors. Guards adding a
// tab through the "+" menu and switching the active tab by clicking it.
describe("tab management", () => {
  let taskId!: string;
  after(async () => {
    if (taskId) await archiveTask(taskId);
  });

  const tabCount = () =>
    browser.execute(
      (id) => (window.__termic!.useApp.getState().tabs[id] ?? []).length,
      taskId,
    );
  const activeTab = () =>
    browser.execute(
      (id) => window.__termic!.useApp.getState().activeTab[id],
      taskId,
    );

  /** Open the tab strip's "+" menu. Radix opens on pointerdown, so a bare
   *  .click() is not enough.
   *
   *  Retried until the menu is THERE rather than dispatched once and waited
   *  on: a synthetic pointer sequence can land before Radix has bound its
   *  handler, and one that does is silently swallowed. That cost the Linux
   *  runner this whole file (the + menu case fails, and the eight cases that
   *  build on its tab cascade off it). The dispatch is skipped while a menu
   *  is already open, since a second pointerdown on the trigger closes it. */
  const openPlusMenu = async () => {
    await browser.waitUntil(
      () => browser.execute((id) => {
        if (document.querySelector("[data-testid='new-tab-palette']") || document.querySelector("[role='menu']")) return true;
        // this task's strip: every visited task stays mounted, hidden, and
        // an unscoped lookup finds the first one, which added the tab to a
        // leftover task whenever an earlier spec left one behind
        const strip = document.querySelector(`[data-task-id="${id}"] [data-main-strip]`);
        const plus = [...(strip?.querySelectorAll("button") ?? [])].find((b) =>
          b.querySelector("svg.lucide-plus") || b.getAttribute("data-testid") === "new-tab-button",
        );
        if (!plus) return false;
        const el = plus as HTMLElement;
        const opts = { bubbles: true, pointerType: "mouse", button: 0 } as any;
        el.dispatchEvent(new PointerEvent("pointerdown", opts));
        el.dispatchEvent(new PointerEvent("pointerup", opts));
        el.click();
        return !!(document.querySelector("[data-testid='new-tab-palette']") || document.querySelector("[role='menu']"));
      }, taskId),
      { timeout: 15_000, interval: 250, timeoutMsg: "the tab strip's + menu never opened" },
    );
    await waitVisible("[data-testid='new-tab-palette'], [role='menu']");
  };

  it("adds a terminal tab via the + menu and switches between tabs", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-tabs");
    await ensureActiveTask(taskId);

    // Starts with the single agent tab.
    await browser.waitUntil(async () => (await tabCount()) === 1, {
      timeout: 20_000,
      timeoutMsg: "initial agent tab never appeared",
    });
    const agentTabId = await activeTab();

    // Wait for the tab strip's "+" button to render (it mounts async after the
    // task activates, slower under full-suite load).
    await browser.waitUntil(
      () =>
        browser.execute((id) => {
          const strip = document.querySelector(`[data-task-id="${id}"] [data-main-strip]`);
          return [...(strip?.querySelectorAll("button") ?? [])].some((b) =>
            b.querySelector("svg.lucide-plus"),
          );
        }, taskId),
      { timeout: 10_000, timeoutMsg: "tab '+' button never appeared" },
    );

    // Open the tab bar's "+" menu through the retrying helper: dispatched
    // once, this is the click the Linux runner drops.
    await openPlusMenu();
    // Wait for the launcher palette or Radix menu to render, then add a Terminal.
    await browser.waitUntil(
      () =>
        browser.execute(() =>
          [...document.querySelectorAll("[data-testid='new-tab-palette'] [data-kind], [role='menuitem']")].some(
            (e) => (e.textContent?.trim() === "Terminal" || e.querySelector(".truncate")?.textContent?.trim() === "Terminal"),
          ),
        ),
      { timeout: 5_000, timeoutMsg: "the + menu (Terminal item) never opened" },
    );
    // Retried until the tab EXISTS: a click into Radix's remount does
    // nothing and leaves the menu open, which is how this case (and the eight
    // built on its tab) fails on the Linux runner.
    // `>=`, not `===`. A retrying click can only ever ADD tabs, so an exact
    // count turns one duplicated click into a condition that can never be
    // satisfied again. The helper now waits for the result before retrying,
    // and this is the second half of that: a monotonic condition.
    await clickMenuItemUntilReady("Terminal", async () => (await tabCount()) >= 2,
      { reopen: openPlusMenu });
    expect(await activeTab()).not.toBe(agentTabId);

    // Switch back to the agent tab with a real click.
    await browser.execute(
      (id) =>
        (document.querySelector(`[data-tab-id="${id}"]`) as HTMLElement).click(),
      agentTabId,
    );
    await browser.waitUntil(async () => (await activeTab()) === agentTabId, {
      timeout: 5_000,
      timeoutMsg: "clicking the agent tab did not re-activate it",
    });

    await snap("tabs.png");
  });

  // The "+" menu's Resume section is a SUBMENU, matching the project launcher
  // and the sidebar task row. Closed tabs accumulate, and a flat list of them
  // pushed Terminal / the agents / Scratchpad off the top of a menu that opens
  // under the "+".
  it("keeps closed tabs behind one Resume row", async () => {
    // Close the terminal added above, so there is something to resume. A
    // secondary agent-less shell is not resumable, so use a fakeagent tab.
    const spawned = await browser.execute((id) => {
      const tabId = crypto.randomUUID();
      window.__termic!.useApp.getState().addTab(id, {
        id: tabId, type: "terminal", title: "fakeagent", cli: "fakeagent",
      } as never);
      return tabId as string;
    }, taskId) as string;
    await browser.execute((id, tabId) => {
      window.__termic!.useApp.getState().closeTab(id, tabId);
    }, taskId, spawned);
    await browser.waitUntil(
      () => browser.execute(
        (id) => (window.__termic!.useApp.getState().closedTabs[id] ?? []).length > 0, taskId),
      { timeout: 10_000, timeoutMsg: "closing the agent tab left no Resume entry" },
    );

    await openPlusMenu();
    const text = await browser.execute(() =>
      (document.querySelector("[data-testid='new-tab-palette']") as HTMLElement | null)?.innerText ??
      (document.querySelector("[role='menu']") as HTMLElement | null)?.innerText ?? "");
    expect(text).toContain("Resume");

    // In the palette, closed tabs are listed with the Resume badge; in a dropdown, under a submenu.
    await browser.execute(() => {
      const t = [...document.querySelectorAll('[aria-haspopup="menu"]')]
        .find(e => e.textContent?.includes("Resume")) as HTMLElement | undefined;
      if (t) {
        const opts = { bubbles: true, pointerType: "mouse" } as any;
        t.dispatchEvent(new PointerEvent("pointerover", opts));
        t.dispatchEvent(new PointerEvent("pointermove", opts));
        t.click();
      }
    });
    await browser.waitUntil(
      () => browser.execute(() =>
        [...document.querySelectorAll("[data-testid='new-tab-palette'] [data-kind='resume'], [role='menuitem']")]
          .some(e => (e as HTMLElement).innerText.includes("fakeagent"))),
      { timeout: 8_000, timeoutMsg: "the Resume list never listed the closed tab" },
    );
    await dismissOverlays();
  });
});

// GH #197: the "+" menu is ALSO the sidebar task row's "New" submenu, because
// that row (right-click or kebab) is where people look for "add another agent
// to this task" and the tab strip's "+" was undiscoverable. Both render from
// NewTabMenuItems, so these cases guard the wiring: the same entries, spawning
// into the row's task (not whichever task happens to be on screen), and
// waking that task rather than replacing its restore seed.
describe("sidebar task menu: New submenu", () => {
  let taskId!: string;
  let otherId: string | undefined;
  after(async () => {
    if (taskId) await archiveTask(taskId);
    if (otherId) await archiveTask(otherId);
  });

  const tabsOf = (id: string) =>
    browser.execute(
      (i) =>
        (window.__termic!.useApp.getState().tabs[i] ?? []).map((t: any) => t.cli),
      id,
    ) as Promise<string[]>;

  /** The entries of the open Radix menu that holds the "Terminal" row. Scoped
   *  to that one menu: the task menu stays open behind its submenu, so a bare
   *  `[role='menuitem']` sweep would mix "Rename" / "Archive task" in. */
  const entriesOfTerminalMenu = () =>
    browser.execute(() => {
      const pal = document.querySelector("[data-testid='new-tab-palette']");
      if (pal) {
        return [...pal.querySelectorAll<HTMLElement>("[data-kind]")].map(
          (e) => e.querySelector(".truncate")?.textContent?.trim() ?? e.textContent?.trim() ?? "",
        );
      }
      const menu = [...document.querySelectorAll("[role='menu']")].find((m) =>
        [...m.querySelectorAll("[role='menuitem']")].some(
          (i) => i.textContent?.trim() === "Terminal",
        ),
      );
      if (!menu) throw new Error("no open menu contains a Terminal entry");
      return [...menu.querySelectorAll("[role='menuitem']")].map(
        (e) => e.textContent?.trim() ?? "",
      );
    }) as Promise<string[]>;

  /** Right-click the row (the gesture from the issue) and wait for the menu. */
  async function openTaskRowMenu(id: string) {
    await browser.execute((i) => {
      const row = document.querySelector(`[data-sidebar-task-id="${i}"]`);
      if (!row) throw new Error(`no sidebar row for task ${i}`);
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, button: 2 }),
      );
    }, id);
    await browser.waitUntil(
      () =>
        browser.execute(() =>
          [...document.querySelectorAll("[role='menuitem']")].some(
            (e) => e.textContent?.trim() === "New",
          ),
        ),
      { timeout: 5_000, timeoutMsg: "the task row menu never opened" },
    );
  }

  /** Open the "New" submenu and return the entries it offers. */
  async function openNewSubmenu(rowId: string): Promise<string[]> {
    // Radix opens a SubTrigger on hover OR click; click is the deterministic
    // one under WebDriver (no pointer position involved).
    // Retried: the submenu's entries are the result, and a swallowed click
    // leaves the parent menu open with nothing new in it.
    await clickMenuItemUntilReady("New", () => browser.execute(() =>
      [...document.querySelectorAll("[role='menuitem']")].some(
        (e) => e.textContent?.trim() === "Terminal",
      )) as Promise<boolean>,
    // The parent menu is what closes under a swallowed click here, and the
    // submenu cannot be reopened without it.
    { reopen: () => openTaskRowMenu(rowId) });
    await browser.waitUntil(
      () =>
        browser.execute(() =>
          [...document.querySelectorAll("[role='menuitem']")].some(
            (e) => e.textContent?.trim() === "Terminal",
          ),
        ),
      { timeout: 5_000, timeoutMsg: "the New submenu never opened" },
    );
    return entriesOfTerminalMenu();
  }

  it("spawns a terminal into the row's task, waking it without dropping its agent", async () => {
    await waitForAppShell();
    await requireTermicApi();
    // Two tasks: one on screen, one never visited. The submenu must act on the
    // row it was opened from, not on the active task.
    otherId = await openTask("e2e-newmenu-other");
    taskId = await openTask("e2e-newmenu", false);
    await ensureActiveTask(otherId);
    // The row has to be on screen to be right-clicked: a project an earlier
    // spec collapsed renders no task rows at all.
    await browser.execute(() => {
      const app = window.__termic!.useApp.getState();
      const proj = app.projects.find((p: any) => p.name === "fixture-repo");
      app.setProjectCollapsed(proj.id, false);
    });
    await waitVisible(`[data-sidebar-task-id="${taskId}"]`);

    await openTaskRowMenu(taskId);
    await openNewSubmenu(taskId);
    await clickMenuItemUntilReady("Terminal", async () =>
      (await tabsOf(taskId!)).includes("shell"),
    { reopen: async () => { await openTaskRowMenu(taskId!); await openNewSubmenu(taskId!); } });

    // The row's task is now the active one and holds BOTH its seeded agent tab
    // and the new shell — picking "Terminal" on a cold task must not cost the
    // user the agent the task exists for.
    await browser.waitUntil(
      async () => (await tabsOf(taskId!)).includes("shell"),
      { timeout: 10_000, timeoutMsg: "the shell tab never landed in the task" },
    );
    const clis = await tabsOf(taskId);
    expect(clis).toEqual(["fakeagent", "shell"]);
    expect(await tabsOf(otherId!)).not.toContain("shell");
    expect(
      await browser.execute(
        () => window.__termic!.useApp.getState().activeTaskId,
      ),
    ).toBe(taskId);
    // The new tab is the focused one (addTab self-focuses).
    expect(
      await browser.execute(
        (id) => window.__termic!.useApp.getState().activeTab[id],
        taskId,
      ),
    ).toBe(
      await browser.execute(
        (id) =>
          (window.__termic!.useApp.getState().tabs[id] ?? []).find(
            (t: any) => t.cli === "shell",
          )?.id,
        taskId,
      ),
    );
    await snap("sidebar-new-submenu.png");
  });

  it("offers the same entries as the tab strip's + menu", async () => {
    await dismissOverlays();
    await ensureActiveTask(taskId!);

    await openTaskRowMenu(taskId!);
    const fromSidebar = await openNewSubmenu(taskId!);
    await dismissOverlays();

    // Same list from the "+" button on the active task's strip.
    await browser.execute((id) => {
      const strip = document.querySelector(`[data-task-id="${id}"] [data-main-strip]`);
      const plus = [...(strip?.querySelectorAll("button") ?? [])].find((b) =>
        b.querySelector("svg.lucide-plus") || b.getAttribute("data-testid") === "new-tab-button",
      );
      if (!plus) throw new Error("tab '+' button not found");
      const opts = { bubbles: true, pointerType: "mouse", button: 0 } as any;
      plus.dispatchEvent(new PointerEvent("pointerdown", opts));
      plus.dispatchEvent(new PointerEvent("pointerup", opts));
      (plus as HTMLElement).click();
    }, taskId!);
    await browser.waitUntil(
      () =>
        browser.execute(() =>
          !!document.querySelector("[data-testid='new-tab-palette']") ||
          [...document.querySelectorAll("[role='menuitem']")].some(
            (e) => (e.textContent?.trim() === "Terminal" || e.querySelector(".truncate")?.textContent?.trim() === "Terminal"),
          ),
        ),
      { timeout: 5_000, timeoutMsg: "the + launcher never opened" },
    );
    const fromTabStrip = await entriesOfTerminalMenu();
    await dismissOverlays();

    expect(fromSidebar.length).toBeGreaterThan(1);
    for (const item of fromSidebar) {
      expect(fromTabStrip).toContain(item);
    }
  });
});

// Right-clicking a tab's row in the sidebar: "New below" puts the new tab
// directly under the clicked one (not at the end of the list), and "Close"
// closes it. The order has to agree in the sidebar, the tab strip and on disk,
// because all three read the one tab list.
describe("sidebar tab row menu", () => {
  let taskId!: string;
  after(async () => {
    await dismissOverlays();
    if (taskId) await archiveTask(taskId);
  });

  const tabIds = (id: string) =>
    browser.execute(
      (i) => (window.__termic!.useApp.getState().tabs[i] ?? []).map((t: any) => t.id),
      id,
    ) as Promise<string[]>;

  const sidebarRowIds = (id: string) =>
    browser.execute(
      (i) =>
        [...document.querySelectorAll(`[data-sidebar-task-row="${i}"] [data-testid="sidebar-tab-row"]`)]
          .map((r) => (r as HTMLElement).dataset.sidebarTabId ?? ""),
      id,
    ) as Promise<string[]>;

  const stripPillIds = (id: string) =>
    browser.execute(
      (i) =>
        [...document.querySelectorAll(`[data-task-id="${i}"] [data-main-strip] [data-tab-id]`)]
          .map((p) => (p as HTMLElement).dataset.tabId ?? ""),
      id,
    ) as Promise<string[]>;

  /** Add a tab through the store, at the end, without focusing it. Setup only:
   *  the feature under test is the menu, not how these got there. */
  const seedTerminal = (id: string, cli: string) =>
    browser.execute(
      (i, c) => {
        const tabId = crypto.randomUUID();
        window.__termic!.useApp.getState().addTab(
          i, { id: tabId, type: "terminal", title: c, cli: c } as any, { focus: false },
        );
        return tabId;
      },
      id, cli,
    ) as Promise<string>;

  async function openTabRowMenu(tabId: string) {
    await dismissOverlays();
    await browser.execute((t) => {
      const row = document.querySelector(`[data-sidebar-tab-id="${t}"]`);
      if (!row) throw new Error(`no sidebar row for tab ${t}`);
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
    }, tabId);
    await waitVisible('[data-testid="sidebar-tab-menu"]', 5_000);
  }

  /** The labels of the open "New below" submenu (the menu holding "Terminal"). */
  const submenuEntries = () =>
    browser.execute(() => {
      const menu = [...document.querySelectorAll("[role='menu']")].find((m) =>
        [...m.querySelectorAll("[role='menuitem']")].some((i) => i.textContent?.trim() === "Terminal"),
      );
      if (!menu) throw new Error("no open menu contains a Terminal entry");
      return [...menu.querySelectorAll("[role='menuitem']")].map((e) => e.textContent?.trim() ?? "");
    }) as Promise<string[]>;

  async function openNewSub(label: "New above" | "New below", tabId: string) {
    await clickMenuItemUntilReady(label, () => browser.execute(() =>
      [...document.querySelectorAll("[role='menuitem']")].some((e) => e.textContent?.trim() === "Terminal"),
    ) as Promise<boolean>, { reopen: () => openTabRowMenu(tabId) });
  }
  const openNewBelow = (tabId: string) => openNewSub("New below", tabId);
  const openNewAbove = (tabId: string) => openNewSub("New above", tabId);

  /** The mark a tab row (or, folded, the task row) draws, or null. */
  const rowMark = (sel: string) =>
    browser.execute((q) => {
      const b = document.querySelector(`${q} [data-testid="work-badge"]`) as HTMLElement | null;
      return b?.dataset.workState ?? null;
    }, sel) as Promise<string | null>;

  it("opens on right-click with its entries, and Escape changes nothing", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-tabrow-menu");
    await ensureActiveTask(taskId);
    await browser.execute((id) => {
      const app = window.__termic!.useApp.getState();
      const proj = app.projects.find((p: any) => p.name === "fixture-repo");
      app.setProjectCollapsed(proj.id, false);
      app.setTaskCollapsed(id, false);
    }, taskId);
    await browser.waitUntil(async () => (await tabIds(taskId)).length === 1,
      { timeout: 10_000, timeoutMsg: "the task's agent tab never seeded" });
    await seedTerminal(taskId, "shell");
    await seedTerminal(taskId, "shell");
    await browser.waitUntil(async () => (await sidebarRowIds(taskId)).length === 3,
      { timeout: 5_000, timeoutMsg: "the three tab rows never rendered" });

    const [agent] = await tabIds(taskId);
    const before = await tabIds(taskId);
    await openTabRowMenu(agent);
    const items = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="sidebar-tab-menu"] [role="menuitem"]')]
        .map((e) => e.textContent?.trim() ?? ""),
    );
    expect(items).toEqual(["New above", "New below", "Mark as unread", "Rename", "Lock title", "Close"]);
    await snap("sidebar-tab-row-menu.png");

    await browser.execute(() => {
      document.querySelector('[data-testid="sidebar-tab-menu"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await waitGone('[data-testid="sidebar-tab-menu"]', 5_000);
    expect(await tabIds(taskId)).toEqual(before);
  });

  it("offers the + menu's entries without the scratchpads", async () => {
    const [agent] = await tabIds(taskId);
    await openTabRowMenu(agent);
    await openNewBelow(agent);
    const entries = await submenuEntries();
    expect(entries).toContain("Terminal");
    expect(entries).toContain("FakeAgent");
    expect(entries.some((e) => e.includes("Scratchpad"))).toBe(false);
    await dismissOverlays();
  });

  it("New below > Terminal lands right under the clicked row, in the sidebar and the strip", async () => {
    const before = await tabIds(taskId); // agent, shell, shell
    await openTabRowMenu(before[0]);
    await openNewBelow(before[0]);
    await clickMenuItemUntilReady("Terminal", async () => (await tabIds(taskId)).length === 4,
      { reopen: async () => { await openTabRowMenu(before[0]); await openNewBelow(before[0]); } });

    const after = await tabIds(taskId);
    const added = after.find((id) => !before.includes(id))!;
    expect(after).toEqual([before[0], added, before[1], before[2]]);
    await browser.waitUntil(async () => JSON.stringify(await sidebarRowIds(taskId)) === JSON.stringify(after),
      { timeout: 5_000, timeoutMsg: `sidebar rows never matched ${after.join(",")}` });
    await browser.waitUntil(async () => JSON.stringify(await stripPillIds(taskId)) === JSON.stringify(after),
      { timeout: 5_000, timeoutMsg: `tab strip never matched ${after.join(",")}` });
    // The picked tab is the one you are now looking at, not the anchor.
    expect(await browser.execute((id) => window.__termic!.useApp.getState().activeTab[id], taskId)).toBe(added);
    // ...and the anchor is no longer marked selected: one active pill and one
    // active row, both the new tab. Read as state (`data-active`), not as the
    // row's computed background: the rows fade with `transition-colors`, and a
    // computed colour read here came back mid-fade or still at the old value
    // across runs while the class list was already right (docs/gotchas.md,
    // "getComputedStyle during a transition returns the value mid-flight").
    const marked = await browser.execute((i) => ({
      pills: [...document.querySelectorAll(`[data-task-id="${i}"] [data-main-strip] [data-tab-id][data-active]`)]
        .map((p) => (p as HTMLElement).dataset.tabId),
      rows: [...document.querySelectorAll(`[data-sidebar-task-row="${i}"] [data-testid="sidebar-tab-row"][data-active]`)]
        .map((r) => (r as HTMLElement).dataset.sidebarTabId),
    }), taskId);
    expect(marked).toEqual({ pills: [added], rows: [added] });
    await snap("sidebar-tab-row-new-below.png");
  });

  it("New below > an agent keeps its slot on disk", async () => {
    // Shells are not durable, so the agents carry the persisted order.
    const second = await seedTerminal(taskId, "fakeagent");
    const [first] = await tabIds(taskId);
    const before = await tabIds(taskId);
    await openTabRowMenu(first);
    await openNewBelow(first);
    await clickMenuItemUntilReady("FakeAgent", async () => (await tabIds(taskId)).length === before.length + 1,
      { reopen: async () => { await openTabRowMenu(first); await openNewBelow(first); } });
    const added = (await tabIds(taskId)).find((id) => !before.includes(id))!;

    await browser.waitUntil(async () => {
      const persisted = await browser.execute(async (id) => {
        const tasks = await window.__termic!.ipc.tasksList();
        return (tasks.find((t: any) => t.id === id)?.persisted_tabs ?? []).map((p: any) => p.id);
      }, taskId) as string[];
      return JSON.stringify(persisted) === JSON.stringify([first, added, second]);
    }, { timeout: 10_000, timeoutMsg: "persisted_tabs never took the inserted order" });
  });

  it("New above > Terminal lands right above the clicked row, in the sidebar and the strip", async () => {
    const before = await tabIds(taskId);
    const anchor = before[1];
    await openTabRowMenu(anchor);
    await openNewAbove(anchor);
    await clickMenuItemUntilReady("Terminal", async () => (await tabIds(taskId)).length === before.length + 1,
      { reopen: async () => { await openTabRowMenu(anchor); await openNewAbove(anchor); } });

    const after = await tabIds(taskId);
    const added = after.find((id) => !before.includes(id))!;
    expect(after).toEqual([before[0], added, ...before.slice(1)]);
    await browser.waitUntil(async () => JSON.stringify(await sidebarRowIds(taskId)) === JSON.stringify(after),
      { timeout: 5_000, timeoutMsg: `sidebar rows never matched ${after.join(",")}` });
    await browser.waitUntil(async () => JSON.stringify(await stripPillIds(taskId)) === JSON.stringify(after),
      { timeout: 5_000, timeoutMsg: `tab strip never matched ${after.join(",")}` });
    expect(await browser.execute((id) => window.__termic!.useApp.getState().activeTab[id], taskId)).toBe(added);
  });

  it("New above the first tab puts the new one first", async () => {
    const before = await tabIds(taskId);
    await openTabRowMenu(before[0]);
    await openNewAbove(before[0]);
    await clickMenuItemUntilReady("Terminal", async () => (await tabIds(taskId)).length === before.length + 1,
      { reopen: async () => { await openTabRowMenu(before[0]); await openNewAbove(before[0]); } });
    const after = await tabIds(taskId);
    const added = after.find((id) => !before.includes(id))!;
    expect(after).toEqual([added, ...before]);
  });

  it("Mark as unread draws an orange dot on the row and the folded task until the tab is shown", async () => {
    const agent = await browser.execute((id) =>
      (window.__termic!.useApp.getState().tabs[id] ?? []).find((t: any) => t.cli === "fakeagent")!.id, taskId) as string;
    // Not the tab on screen: marking it must not need a visit to stick.
    expect(await browser.execute((id) => window.__termic!.useApp.getState().activeTab[id], taskId)).not.toBe(agent);
    await openTabRowMenu(agent);
    await clickMenuItem("Mark as unread");
    await waitGone('[data-testid="sidebar-tab-menu"]', 5_000);

    const rowSel = `[data-sidebar-tab-id="${agent}"]`;
    await browser.waitUntil(async () => (await rowMark(rowSel)) === "marked",
      { timeout: 5_000, timeoutMsg: "the marked row never drew its dot" });
    // Measured, not eyeballed: the dot is the --color-marked token.
    const colors = await browser.execute((q) => {
      const dot = document.querySelector(`${q} [data-work-state="marked"] span`) as HTMLElement;
      const probe = document.createElement("span");
      probe.style.color = "var(--color-marked)";
      document.body.appendChild(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      return { dot: getComputedStyle(dot).backgroundColor, want };
    }, rowSel);
    expect(colors.dot).toBe(colors.want);
    await snap("sidebar-tab-row-marked-unread.png");

    // It is on disk, so a relaunch keeps it.
    await browser.waitUntil(async () => {
      const p = await browser.execute(async (id, t) => {
        const tasks = await window.__termic!.ipc.tasksList();
        return (tasks.find((x: any) => x.id === id)?.persisted_tabs ?? []).find((x: any) => x.id === t)?.marked_unread ?? false;
      }, taskId, agent);
      return p === true;
    }, { timeout: 10_000, timeoutMsg: "marked_unread never reached the task file" });

    // Folded, the task row carries it.
    await browser.execute((id) => window.__termic!.useApp.getState().setTaskCollapsed(id, true), taskId);
    await browser.waitUntil(async () => (await rowMark(`[data-sidebar-task-row="${taskId}"]`)) === "marked",
      { timeout: 5_000, timeoutMsg: "the folded task row never showed the marked dot" });
    await snap("sidebar-task-row-marked-unread.png");
    await browser.execute((id) => window.__termic!.useApp.getState().setTaskCollapsed(id, false), taskId);
    await waitVisible(rowSel, 5_000);

    // Showing the tab is reading it.
    await clickWhenVisible(rowSel);
    await browser.waitUntil(async () => (await rowMark(rowSel)) === null,
      { timeout: 5_000, timeoutMsg: "the dot stayed after the tab was shown" });
    await browser.waitUntil(async () => {
      const p = await browser.execute(async (id, t) => {
        const tasks = await window.__termic!.ipc.tasksList();
        return (tasks.find((x: any) => x.id === id)?.persisted_tabs ?? []).find((x: any) => x.id === t)?.marked_unread ?? false;
      }, taskId, agent);
      return p === false;
    }, { timeout: 10_000, timeoutMsg: "the cleared mark never left the task file" });
  });

  it("Mark as unread on the open tab lasts until it is left and shown again", async () => {
    const open = await browser.execute((id) => window.__termic!.useApp.getState().activeTab[id], taskId) as string;
    const other = (await tabIds(taskId)).find((id) => id !== open)!;
    const openSel = `[data-sidebar-tab-id="${open}"]`;
    await openTabRowMenu(open);
    await clickMenuItem("Mark as unread");
    await waitGone('[data-testid="sidebar-tab-menu"]', 5_000);
    await browser.waitUntil(async () => (await rowMark(openSel)) === "marked",
      { timeout: 5_000, timeoutMsg: "the open tab never drew its marked dot" });

    // Leaving through another row: that click re-activates the task first,
    // which must not read the marked tab as seen on the way out.
    await clickWhenVisible(`[data-sidebar-tab-id="${other}"]`);
    await browser.waitUntil(async () =>
      (await browser.execute((id) => window.__termic!.useApp.getState().activeTab[id], taskId)) === other,
      { timeout: 5_000, timeoutMsg: "the other tab never became active" });
    expect(await rowMark(openSel)).toBe("marked");

    // Coming back is the visit that reads it.
    await clickWhenVisible(openSel);
    await browser.waitUntil(async () => (await rowMark(openSel)) === null,
      { timeout: 5_000, timeoutMsg: "the dot stayed after the tab was shown again" });
  });

  it("opening the task through another tab row leaves the mark on the tab it last showed", async () => {
    const last = await browser.execute((id) => window.__termic!.useApp.getState().activeTab[id], taskId) as string;
    const other = (await tabIds(taskId)).find((id) => id !== last)!;
    const lastSel = `[data-sidebar-tab-id="${last}"]`;
    await openTabRowMenu(last);
    await clickMenuItem("Mark as unread");
    await waitGone('[data-testid="sidebar-tab-menu"]', 5_000);
    await browser.waitUntil(async () => (await rowMark(lastSel)) === "marked",
      { timeout: 5_000, timeoutMsg: "the tab never drew its marked dot" });
    // Setup: the task is no longer the one on screen.
    await browser.execute(() => window.__termic!.useApp.getState().setActiveTask(null));

    await clickWhenVisible(`[data-sidebar-tab-id="${other}"]`);
    await browser.waitUntil(async () => (await browser.execute(
      (id) => { const s = window.__termic!.useApp.getState(); return s.activeTaskId === id ? s.activeTab[id] : null; },
      taskId)) === other, { timeout: 5_000, timeoutMsg: "the clicked tab never came up" });
    // The tab the task last showed never came on screen, so it is unread still.
    expect(await rowMark(lastSel)).toBe("marked");

    await clickWhenVisible(lastSel);
    await browser.waitUntil(async () => (await rowMark(lastSel)) === null,
      { timeout: 5_000, timeoutMsg: "the dot stayed after the tab was shown" });
  });

  it("Close removes the clicked tab and only that one", async () => {
    const before = await tabIds(taskId);
    const shell = await browser.execute((id) =>
      (window.__termic!.useApp.getState().tabs[id] ?? []).find((t: any) => t.cli === "shell")!.id, taskId);
    await openTabRowMenu(shell);
    await clickMenuItem("Close");
    await waitGone(`[data-sidebar-tab-id="${shell}"]`, 5_000);
    expect(await tabIds(taskId)).toEqual(before.filter((id) => id !== shell));
  });

  const rowTitle = (tabId: string) =>
    browser.execute((t) =>
      document.querySelector(`[data-sidebar-tab-id="${t}"] [data-testid="sidebar-tab-title"]`)?.textContent ?? null,
    tabId) as Promise<string | null>;

  const lockState = (tabId: string) =>
    browser.execute((i, t) => {
      const tab = (window.__termic!.useApp.getState().tabs[i] ?? []).find((x: any) => x.id === t) as any;
      return { title: tab?.title as string, customTitle: !!tab?.customTitle, liveTitle: tab?.liveTitle as string | undefined };
    }, taskId, tabId) as Promise<{ title: string; customTitle: boolean; liveTitle?: string }>;

  const persistedCustomTitle = (tabId: string) =>
    browser.execute(async (i, t) => {
      const tasks = await window.__termic!.ipc.tasksList();
      const p = (tasks.find((x: any) => x.id === i)?.persisted_tabs ?? []).find((x: any) => x.id === t);
      return p ? { title: p.title as string, custom: !!p.custom_title } : null;
    }, taskId, tabId) as unknown as Promise<{ title: string; custom: boolean } | null>;

  /** The store's mirror of what it last sent to disk for this tab. */
  const mirroredCustomTitle = (tabId: string) =>
    browser.execute((i, t) => {
      const task = window.__termic!.useApp.getState().tasks.find((x: any) => x.id === i);
      const p = (task?.persisted_tabs ?? []).find((x: any) => x.id === t);
      return p ? { title: p.title as string, custom: !!p.custom_title } : null;
    }, taskId, tabId) as unknown as Promise<{ title: string; custom: boolean } | null>;

  /** Wait until the disk record matches `ok`. On a timeout the message names
   *  what disk held last and what the store's mirror says, which tells a
   *  write that never landed from one overwritten after it did (a Windows
   *  CI run failed the Lock title case with no way to see either). */
  async function waitForDiskTitle(
    tabId: string,
    ok: (v: { title: string; custom: boolean } | null) => boolean,
    msg: string,
  ) {
    let last: { title: string; custom: boolean } | null = null;
    try {
      await browser.waitUntil(async () => ok(last = await persistedCustomTitle(tabId)), { timeout: 10_000 });
    } catch {
      const mirror = await mirroredCustomTitle(tabId);
      throw new Error(`${msg}: disk held ${JSON.stringify(last)}, the store's mirror ${JSON.stringify(mirror)}`);
    }
  }

  /** The agent tab, once the fake agent has painted its OSC title. */
  async function agentWithLiveTitle() {
    const agent = await browser.execute((i) =>
      (window.__termic!.useApp.getState().tabs[i] ?? []).find((t: any) => t.cli === "fakeagent")!.id, taskId) as string;
    await browser.waitUntil(async () => !!(await lockState(agent)).liveTitle,
      { timeout: 20_000, timeoutMsg: "the fake agent never set an OSC title" });
    return agent;
  }

  it("Rename opens the inline edit on the row, focused, and Enter locks the new name", async () => {
    const agent = await agentWithLiveTitle();
    await openTabRowMenu(agent);
    await clickMenuItem("Rename");
    await waitGone('[data-testid="sidebar-tab-menu"]', 5_000);
    const input = `[data-sidebar-tab-id="${agent}"] input`;
    await browser.waitUntil(() => browser.execute((sel) => document.activeElement === document.querySelector(sel), input),
      { timeout: 5_000, timeoutMsg: "the rename input never took focus" });
    // Starts from the name the row showed, not the stored fallback.
    const shown = await browser.execute((sel) => (document.querySelector(sel) as HTMLInputElement).value, input);
    expect(shown).not.toBe("");

    await browser.execute((sel) => {
      const el = document.querySelector(sel) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, "e2e-menu-renamed");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, input);
    await browser.execute((sel) => {
      document.querySelector(sel)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }, input);

    await browser.waitUntil(async () => (await rowTitle(agent)) === "e2e-menu-renamed",
      { timeout: 5_000, timeoutMsg: "the row never showed the new name" });
    expect(await lockState(agent)).toMatchObject({ title: "e2e-menu-renamed", customTitle: true });
    await openTabRowMenu(agent);
    const items = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="sidebar-tab-menu"] [role="menuitem"]')]
        .map((e) => e.textContent?.trim() ?? ""),
    );
    expect(items).toContain("Unlock title");
    expect(items).not.toContain("Lock title");
    await snap("sidebar-tab-row-unlock-title.png");
    await dismissOverlays();
  });

  it("a locked title ignores the agent's title, and Unlock title follows it again, on disk too", async () => {
    const agent = await agentWithLiveTitle();
    // Setup: what the OSC handler does when the agent repaints its title.
    await browser.execute((i, t) =>
      window.__termic!.useApp.getState().setTabLiveTitle(i, t, "e2e-agent-session-a"), taskId, agent);
    expect(await rowTitle(agent)).toBe("e2e-menu-renamed");

    await openTabRowMenu(agent);
    await clickMenuItem("Unlock title");
    await waitGone('[data-testid="sidebar-tab-menu"]', 5_000);
    expect((await lockState(agent)).customTitle).toBe(false);
    await browser.waitUntil(async () => (await rowTitle(agent)) !== "e2e-menu-renamed",
      { timeout: 5_000, timeoutMsg: "the row kept the locked name after Unlock title" });

    await browser.execute((i, t) =>
      window.__termic!.useApp.getState().setTabLiveTitle(i, t, "e2e-agent-session-b"), taskId, agent);
    await browser.waitUntil(async () => (await rowTitle(agent)) === "e2e-agent-session-b",
      { timeout: 5_000, timeoutMsg: "the unlocked row never followed the agent's title" });
    await waitForDiskTitle(agent, v => v?.custom === false, "custom_title stayed set on disk");
  });

  it("Lock title freezes the name shown right now", async () => {
    const agent = await agentWithLiveTitle();
    const shown = await rowTitle(agent);
    expect(shown).toBe("e2e-agent-session-b");
    await openTabRowMenu(agent);
    await clickMenuItem("Lock title");
    await waitGone('[data-testid="sidebar-tab-menu"]', 5_000);
    expect(await lockState(agent)).toMatchObject({ title: shown, customTitle: true });

    await browser.execute((i, t) =>
      window.__termic!.useApp.getState().setTabLiveTitle(i, t, "e2e-agent-session-c"), taskId, agent);
    expect(await rowTitle(agent)).toBe(shown);
    // Field by field, never JSON.stringify: WebView2's driver hands the
    // object back with its keys sorted ({custom, title}), so a string
    // compare failed on Windows with the right record on disk.
    await waitForDiskTitle(agent, v => v?.title === shown && v.custom === true,
      `the locked name never reached disk (wanted ${JSON.stringify({ title: shown, custom: true })})`);
  });

  it("Escape out of a menu Rename keeps the name and the lock as they were", async () => {
    const agent = await agentWithLiveTitle();
    const before = await lockState(agent);
    await openTabRowMenu(agent);
    await clickMenuItem("Rename");
    const input = `[data-sidebar-tab-id="${agent}"] input`;
    await waitVisible(input, 5_000);
    await browser.execute((sel) => {
      const el = document.querySelector(sel) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, "e2e-discarded");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, input);
    await browser.execute((sel) => {
      document.querySelector(sel)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }, input);
    await waitGone(input, 5_000);
    expect(await lockState(agent)).toMatchObject({ title: before.title, customTitle: before.customTitle });
  });
});

// Dragging a tab's child row in the sidebar reorders the task's tabs: the
// rows, the tab strip (same `tabs[taskId]`) and the durable agent order on
// disk all move together. Guards the clamps (own task only, pinned rows stay
// a block), that hidden edit tabs keep their strip slot, and that neither the
// drop nor a short press goes wrong on activation.
describe("sidebar tab drag", () => {
  let taskId!: string;
  let otherId!: string;
  after(async () => {
    await dismissOverlays();
    if (taskId) await archiveTask(taskId);
    if (otherId) await archiveTask(otherId);
  });

  const tabIds = (id: string) =>
    browser.execute(
      (i) => (window.__termic!.useApp.getState().tabs[i] ?? []).map((t: any) => t.id),
      id,
    ) as Promise<string[]>;

  const rowIds = (id: string) =>
    browser.execute(
      (i) => (window.__termic!.useApp.getState().tabs[i] ?? [])
        .filter((t: any) => t.type === "terminal" && !t.paneId).map((t: any) => t.id),
      id,
    ) as Promise<string[]>;

  const sidebarRowIds = (id: string) =>
    browser.execute(
      (i) =>
        [...document.querySelectorAll(`[data-sidebar-task-row="${i}"] [data-testid="sidebar-tab-row"]`)]
          .map((r) => (r as HTMLElement).dataset.sidebarTabId ?? ""),
      id,
    ) as Promise<string[]>;

  const stripPillIds = (id: string) =>
    browser.execute(
      (i) =>
        [...document.querySelectorAll(`[data-task-id="${i}"] [data-main-strip] [data-tab-id]`)]
          .map((p) => (p as HTMLElement).dataset.tabId ?? ""),
      id,
    ) as Promise<string[]>;

  const persistedIds = async (id: string) =>
    (await browser.execute(async (i) => {
      const tasks = await window.__termic!.ipc.tasksList();
      return (tasks.find((t: any) => t.id === i)?.persisted_tabs ?? []).map((p: any) => p.id);
    }, id)) as string[];

  const activeTab = (id: string) =>
    browser.execute((i) => window.__termic!.useApp.getState().activeTab[i], id) as Promise<string | undefined>;

  const row = (tabId: string) => `[data-sidebar-tab-id="${tabId}"]`;

  const seedTerminal = (id: string, cli: string) =>
    browser.execute(
      (i, c) => {
        const tabId = crypto.randomUUID();
        window.__termic!.useApp.getState().addTab(
          i, { id: tabId, type: "terminal", title: c, cli: c } as any, { focus: false },
        );
        return tabId;
      },
      id, cli,
    ) as Promise<string>;

  const expand = (id: string) =>
    browser.execute((i) => {
      const app = window.__termic!.useApp.getState();
      const proj = app.projects.find((p: any) => p.name === "fixture-repo");
      app.setProjectCollapsed(proj.id, false);
      app.setTaskCollapsed(i, false);
    }, id);

  /** The full gesture in ONE synchronous turn, including the `click` a real
   *  release produces (pointerDrag fires none). The click has to land before
   *  the drop's 0ms timer clears the suppression flag, which is the timing a
   *  real mouse gives it, and only a single execute reproduces that. `dy` is
   *  the travel in px from the source row's centre. */
  const pressMoveRelease = (fromSel: string, dy: number) =>
    browser.execute((sel, d) => {
      const src = document.querySelector(sel) as HTMLElement | null;
      if (!src) throw new Error(`no row: ${sel}`);
      src.scrollIntoView({ block: "nearest" });
      const r = src.getBoundingClientRect();
      const x = r.left + r.width / 2, y0 = r.top + r.height / 2;
      const under = (yy: number) => (document.elementFromPoint(x, yy) as HTMLElement | null) ?? document.body;
      const fire = (type: string, yy: number, node: EventTarget) => node.dispatchEvent(new PointerEvent(type, {
        clientX: x, clientY: yy, button: 0, buttons: type === "pointerup" ? 0 : 1,
        pointerType: "mouse", bubbles: true, cancelable: true,
      }));
      fire("pointerdown", y0, src);
      const steps = Math.max(1, Math.ceil(Math.abs(d) / 6));
      for (let i = 1; i <= steps; i++) fire("pointermove", y0 + (d * i) / steps, under(y0 + (d * i) / steps));
      const end = y0 + d;
      const target = under(end);
      fire("pointerup", end, target);
      target.dispatchEvent(new MouseEvent("click", { clientX: x, clientY: end, button: 0, bubbles: true, cancelable: true }));
    }, fromSel, dy);

  it("dragging the third row above the first reorders the sidebar, the strip and the disk", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-tabrow-drag");
    await ensureActiveTask(taskId);
    await expand(taskId);
    await browser.waitUntil(async () => (await tabIds(taskId)).length === 1,
      { timeout: 10_000, timeoutMsg: "the task's agent tab never seeded" });
    await seedTerminal(taskId, "shell");
    await seedTerminal(taskId, "fakeagent");
    await browser.waitUntil(async () => (await sidebarRowIds(taskId)).length === 3,
      { timeout: 5_000, timeoutMsg: "the three tab rows never rendered" });

    const [a0, sh, a1] = await tabIds(taskId);
    const active = await activeTab(taskId);
    await browser.waitUntil(async () => JSON.stringify(await persistedIds(taskId)) === JSON.stringify([a0, a1]),
      { timeout: 10_000, timeoutMsg: "the seeded agents never reached persisted_tabs" });

    // Held mid-gesture: the row is lifted and the order is already live.
    await pointerDrag(row(a1), row(a0), { land: "top", hold: true });
    expect(await browser.execute((s) => document.querySelector(s)!.hasAttribute("data-dragging"), row(a1))).toBe(true);
    await snap("sidebar-tab-drag-mid.png");
    await pointerRelease(row(a0), "top");
    await waitGone(`${row(a1)}[data-dragging]`, 5_000);

    const want = [a1, a0, sh];
    expect(await tabIds(taskId)).toEqual(want);
    await browser.waitUntil(async () => JSON.stringify(await sidebarRowIds(taskId)) === JSON.stringify(want),
      { timeout: 5_000, timeoutMsg: `sidebar rows never matched ${want.join(",")}` });
    await browser.waitUntil(async () => JSON.stringify(await stripPillIds(taskId)) === JSON.stringify(want),
      { timeout: 5_000, timeoutMsg: `tab strip never matched ${want.join(",")}` });
    // Only agents are durable, and they persist in the new order.
    await browser.waitUntil(async () => JSON.stringify(await persistedIds(taskId)) === JSON.stringify([a1, a0]),
      { timeout: 10_000, timeoutMsg: "persisted_tabs never took the dragged order" });
    // The lifted transform is gone with the drag.
    expect(await browser.execute((s) => (document.querySelector(s) as HTMLElement).style.transform, row(a1))).toBe("");
    // The drop moved a tab, it did not select one.
    expect(await activeTab(taskId)).toBe(active);
  });

  it("the click that trails a drop selects nothing, and an inactive task stays inactive", async () => {
    otherId = await openTask("e2e-tabrow-drag-other");
    await ensureActiveTask(otherId);
    await expand(taskId);
    await waitVisible(`[data-sidebar-task-row="${taskId}"] [data-testid="sidebar-tab-row"]`);
    const before = await rowIds(taskId); // [a1, a0, sh]
    const active = await activeTab(taskId);
    const rowH = await browser.execute((s) => document.querySelector(s)!.getBoundingClientRect().height, row(before[2]));

    // Bottom row to just above the middle row's midpoint: one slot up.
    await pressMoveRelease(row(before[2]), -(rowH + 4));
    const want = [before[0], before[2], before[1]];
    await browser.waitUntil(async () => JSON.stringify(await rowIds(taskId)) === JSON.stringify(want),
      { timeout: 5_000, timeoutMsg: `rows never took ${want.join(",")}` });
    // The trailing click landed on the dropped row; it must not have
    // activated the task or the tab.
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(otherId);
    expect(await activeTab(taskId)).toBe(active);
    // ...and the suppression flag was cleared, so the NEXT click works.
    await browser.execute((s) => (document.querySelector(s) as HTMLElement).click(), row(before[1]));
    await browser.waitUntil(async () =>
      (await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)) === taskId,
      { timeout: 5_000, timeoutMsg: "a plain click after the drop did not activate the task" });
    expect(await activeTab(taskId)).toBe(before[1]);
  });

  it("a press under the threshold is a click: it activates and moves nothing", async () => {
    const before = await rowIds(taskId);
    const current = await activeTab(taskId);
    const target = before.find((id) => id !== current)!;
    await pressMoveRelease(row(target), 2);
    await browser.waitUntil(async () => (await activeTab(taskId)) === target,
      { timeout: 5_000, timeoutMsg: "a short press did not activate its tab" });
    expect(await rowIds(taskId)).toEqual(before);
    expect(await browser.execute((s) => document.querySelector(s)!.hasAttribute("data-dragging"), row(target))).toBe(false);
  });

  it("dropping onto another task's row is refused: the row clamps to its own list", async () => {
    await ensureActiveTask(taskId);
    await expand(taskId);
    await expand(otherId);
    await waitVisible(`[data-sidebar-task-id="${otherId}"]`);
    const mine = await tabIds(taskId);
    const theirs = await tabIds(otherId);
    const rows = await rowIds(taskId);
    const otherBelow = await browser.execute((a, b) =>
      document.querySelector(`[data-sidebar-task-id="${b}"]`)!.getBoundingClientRect().top >
      document.querySelector(`[data-sidebar-task-row="${a}"]`)!.getBoundingClientRect().top, taskId, otherId);
    // Drag the row farthest from the other task toward it.
    const dragged = otherBelow ? rows[0] : rows[rows.length - 1];
    await pointerDrag(row(dragged), `[data-sidebar-task-id="${otherId}"]`);

    expect(await tabIds(otherId)).toEqual(theirs);
    expect([...(await tabIds(taskId))].sort()).toEqual([...mine].sort());
    const after = await rowIds(taskId);
    expect(otherBelow ? after[after.length - 1] : after[0]).toBe(dragged);
  });

  it("pinned rows stay a block: an unpinned row stops below them, a pinned one above the rest", async () => {
    const rows = await rowIds(taskId);
    const pinned = rows[1];
    await browser.execute((i, t) => window.__termic!.useApp.getState().pinTab(i, t), taskId, pinned);
    await browser.waitUntil(async () => (await rowIds(taskId))[0] === pinned,
      { timeout: 5_000, timeoutMsg: "pinning did not move the tab to the head" });
    const [p, u1, u2] = await rowIds(taskId);

    // The last unpinned row aimed at the very top lands right after the pin.
    await pointerDrag(row(u2), row(p), { land: "top" });
    expect(await rowIds(taskId)).toEqual([p, u2, u1]);

    // The pinned row aimed at the bottom does not leave the pinned block.
    await pointerDrag(row(p), row(u1), { land: "bottom" });
    expect(await rowIds(taskId)).toEqual([p, u2, u1]);

    await browser.execute((i, t) => window.__termic!.useApp.getState().unpinTab(i, t), taskId, pinned);
  });

  it("an edit tab between rows keeps its place in the strip", async () => {
    await ensureActiveTask(taskId);
    const rows = await rowIds(taskId);
    // Park an edit tab right after the first row.
    await browser.execute((i) => window.__termic!.useApp.getState().openPreviewTab(i,
      { type: "edit", path: "README.md", title: "README.md", permanent: true }), taskId);
    const edit = await browser.waitUntil(async () =>
      (await browser.execute((i) => (window.__termic!.useApp.getState().tabs[i] ?? [])
        .find((t: any) => t.type === "edit")?.id, taskId)) as string | undefined,
      { timeout: 5_000, timeoutMsg: "the edit tab never opened" }) as string;
    const firstIdx = (await tabIds(taskId)).indexOf(rows[0]);
    await browser.execute((i, e, at) => window.__termic!.useApp.getState().reorderTab(i, e, at),
      taskId, edit, firstIdx + 1);
    const before = await tabIds(taskId);
    expect(before.indexOf(edit)).toBe(before.indexOf(rows[0]) + 1);

    // Last row to the top: the edit tab still follows the row it followed.
    const last = rows[rows.length - 1];
    await pointerDrag(row(last), row(rows[0]), { land: "top" });
    const after = await tabIds(taskId);
    expect(after.filter((id) => id !== edit)).toEqual([last, ...before.filter((id) => id !== edit && id !== last)]);
    expect(after.indexOf(edit)).toBe(after.indexOf(rows[0]) + 1);
    await browser.waitUntil(async () => JSON.stringify(await stripPillIds(taskId)) === JSON.stringify(after),
      { timeout: 5_000, timeoutMsg: `tab strip never matched ${after.join(",")}` });

    await browser.execute((i, e) => window.__termic!.useApp.getState().closeTab(i, e), taskId, edit);
  });
});

// Renaming a tab (double-click -> inline edit -> Enter) is a common action and
// exercises the controlled-input + persist path. Guards that the committed
// name lands in the store.
describe("tab rename", () => {
  let taskId!: string;
  after(async () => {
    if (taskId) await archiveTask(taskId);
  });

  it("renames a tab via double-click inline edit", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-rename");

    await browser.waitUntil(
      async () =>
        (await browser.execute(
          (id) => (window.__termic!.useApp.getState().tabs[id] ?? []).length,
          taskId,
        )) === 1,
      { timeout: 20_000, timeoutMsg: "agent tab never appeared" },
    );
    const tabId = await browser.execute(
      (id) => window.__termic!.useApp.getState().tabs[id][0].id as string,
      taskId,
    );

    // Double-click the tab to enter rename mode.
    await browser.execute((id) => {
      document
        .querySelector(`[data-tab-id="${id}"]`)!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    }, tabId);
    await browser.waitUntil(
      () =>
        browser.execute(
          (id) => !!document.querySelector(`[data-tab-id="${id}"] input`),
          tabId,
        ),
      { timeout: 5_000, timeoutMsg: "rename input never appeared" },
    );

    // Type into the controlled input (native setter + input event so React's
    // onChange fires).
    await browser.execute((id) => {
      const input = document.querySelector(
        `[data-tab-id="${id}"] input`,
      ) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, "e2e-renamed");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, tabId);

    // Commit with Enter in a separate round-trip, so React has flushed the
    // new value into state before the keydown handler reads it.
    await browser.execute((id) => {
      document
        .querySelector(`[data-tab-id="${id}"] input`)!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
    }, tabId);

    await browser.waitUntil(
      () =>
        browser.execute(
          (tid, aid) => {
            const tab = (window.__termic!.useApp.getState().tabs[tid] ?? []).find(
              (t: any) => t.id === aid,
            );
            return tab?.title === "e2e-renamed";
          },
          taskId,
          tabId,
        ),
      { timeout: 5_000, timeoutMsg: "tab title never became the new name" },
    );

    await snap("rename.png");
  });
});

// P1: splitting a task into multiple panes (Sublime-style). Cases: no split to
// start, split right builds a 2-leaf tree, split below grows it to 3 leaves.
describe("split pane", () => {
  let taskId!: string;
  after(async () => {
    if (taskId) await archiveTask(taskId);
  });

  // Count pane leaves in the task's split tree (leaves are type:"pane").
  const leafCount = () =>
    browser.execute((id) => {
      const tree = window.__termic!.useApp.getState().splitTree[id];
      if (!tree) return 0;
      // SplitNode = { type:"split", a, b }; PaneLeaf = { type:"pane" }.
      const walk = (node: any): number =>
        !node ? 0 : node.type === "pane" ? 1 : walk(node.a) + walk(node.b);
      return walk(tree);
    }, taskId);

  // Scoped to this task: every visited task stays mounted, and each strip's
  // toggle splits ITS task, so the first match in the document can split a
  // task left over from an earlier spec file and leave this one unsplit.
  const clickSplit = async (lucideClass: string, label: string) => {
    await ensureActiveTask(taskId);
    // Wait for the toggle to render (the tab strip mounts async after the task
    // becomes active, and is slower under full-suite load).
    await browser.waitUntil(
      () =>
        browser.execute(
          (cls, id) =>
            [...document.querySelectorAll(`[data-task-id="${id}"] button`)].some((b) =>
              b.querySelector(`svg.${cls}`),
            ),
          lucideClass, taskId,
        ),
      { timeout: 10_000, timeoutMsg: `${label} toggle never appeared` },
    );
    await browser.execute((cls, id) => {
      const btn = [...document.querySelectorAll(`[data-task-id="${id}"] button`)].find((b) =>
        b.querySelector(`svg.${cls}`),
      );
      (btn as HTMLElement).click();
    }, lucideClass, taskId);
  };

  it("starts unsplit", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-split");
    await browser.waitUntil(
      () =>
        browser.execute(
          (id) => (window.__termic!.useApp.getState().tabs[id] ?? []).length >= 1,
          taskId,
        ),
      { timeout: 20_000, timeoutMsg: "task never opened" },
    );
    expect(await leafCount()).toBe(0); // no split tree yet
  });

  it("split right builds a two-leaf tree", async () => {
    await clickSplit("lucide-square-split-horizontal", "Split right");
    await browser.waitUntil(async () => (await leafCount()) === 2, {
      timeout: 8_000,
      timeoutMsg: "split right did not produce 2 panes",
    });
  });

  it("split below grows the tree to three leaves", async () => {
    await clickSplit("lucide-square-split-vertical", "Split below");
    await browser.waitUntil(async () => (await leafCount()) === 3, {
      timeout: 8_000,
      timeoutMsg: "split below did not produce 3 panes",
    });
    await snap("split-pane.png");
  });

  // The divider between two panes is a ResizeHandle (mouse drag, not pointer).
  // Dragging it moves the split ratio and persists the layout.
  it("dragging the divider changes the split ratio", async () => {
    const ratios = () =>
      browser.execute((id) => {
        const walk = (n: any): number[] =>
          !n || n.type === "pane" ? [] : [n.ratio, ...walk(n.a), ...walk(n.b)];
        return walk(window.__termic!.useApp.getState().splitTree[id]);
      }, taskId);

    const before = (await ratios()) as number[];
    expect(before.length).toBeGreaterThan(0);
    await mouseDrag(`[data-task-id="${taskId}"] [data-resize-handle='split-divider']`, -80);
    await browser.waitUntil(
      async () => {
        const after = (await ratios()) as number[];
        return after.some((r, i) => Math.abs(r - before[i]) > 0.01);
      },
      { timeout: 8_000, timeoutMsg: "dragging the divider did not move the split ratio" },
    );
    // Ratios stay inside the clamp, so a pane can never be dragged to nothing.
    for (const r of (await ratios()) as number[]) {
      expect(r).toBeGreaterThanOrEqual(0.05);
      expect(r).toBeLessThanOrEqual(0.95);
    }
  });
});

// P1: dragging tabs (pointer-based, see helpers.pointerDrag). Cases: reorder
// within the main strip; drag onto a pane EDGE to split there; drag a tab out
// of a split pane header back into the main strip. All three go through
// useTabStripDrag / PaneHeader and land in different store actions
// (reorderTab / moveTabToSplit / moveTabToMain), so each is asserted on the
// store, not on pixels.
describe("tab drag", () => {
  let taskId!: string;
  after(async () => {
    if (taskId) await archiveTask(taskId);
  });

  // Annotated, like the other list helpers in the suite: the store behind
  // `window.__termic` is loosely typed, so without this the result lands as an
  // `any`-derived union and every `.find((t) => ...)` below it is an implicit
  // any that only a typecheck of this project would ever flag.
  const tabs = () =>
    browser.execute(
      (id) =>
        (window.__termic!.useApp.getState().tabs[id] ?? []).map((t: any) => ({
          id: t.id as string,
          title: t.title as string,
          paneId: (t.paneId ?? null) as string | null,
        })),
      taskId,
    ) as Promise<Array<{ id: string; title: string; paneId: string | null }>>;
  const leafCount = () =>
    browser.execute((id) => {
      const tree = window.__termic!.useApp.getState().splitTree[id];
      const walk = (n: any): number =>
        !n ? 0 : n.type === "pane" ? 1 : walk(n.a) + walk(n.b);
      return walk(tree);
    }, taskId);

  // Every visited task stays mounted (MainArea keeps PTYs alive), so the tab
  // strip and pane chrome exist once PER TASK. Scope every selector to this
  // task or a hidden task's copy — rect 0x0, unreachable — wins the query.
  const scope = () => `[data-task-id="${taskId}"]`;

  it("reorders tabs within the main strip", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-tabdrag");

    // Second tab: an editor tab is enough to drag (and costs no PTY).
    await browser.waitUntil(
      async () => (await tabs()).length === 1,
      { timeout: 20_000, timeoutMsg: "agent tab never appeared" },
    );
    await browser.execute((id) => {
      const app = window.__termic!.useApp.getState();
      app.openPreviewTab(id, { type: "edit", path: "README.md", title: "README.md" });
      const opened = app.tabs[id] ?? [];
      app.persistTab(id, opened[opened.length - 1].id);
    }, taskId);
    await browser.waitUntil(async () => (await tabs()).length === 2, {
      timeout: 8_000,
      timeoutMsg: "second tab never appeared",
    });

    // An earlier spec file may have left a dialog backdrop over the strip.
    await dismissOverlays();
    await ensureActiveTask(taskId);
    const [first, second] = await tabs();
    // Grab the left tab and carry it past the right one's far edge.
    await pointerDrag(`${scope()} [data-main-strip] [data-tab-id="${first.id}"]`,
                      `${scope()} [data-main-strip] [data-tab-id="${second.id}"]`,
                      { grab: "left", land: "right" });
    await browser.waitUntil(
      async () => (await tabs())[0].id === second.id,
      { timeout: 8_000, timeoutMsg: "dragging a tab did not reorder the strip" },
    );
    expect((await tabs())[1].id).toBe(first.id);
  });

  it("dropping a tab on a pane edge splits there", async () => {
    await ensureActiveTask(taskId!);
    expect(await leafCount()).toBe(0); // unsplit until the drag says otherwise
    const dragged = (await tabs())[0];
    // The outer 20% of the main pane is the split zone; "right" lands at 8%.
    // landOn: the pane chrome sets the rect, but what's actually UNDER the
    // cursor is the flat content layer's own [data-main-content] sibling —
    // which is exactly what the app's hit test resolves, so accept it.
    await pointerDrag(`${scope()} [data-main-strip] [data-tab-id="${dragged.id}"]`,
                      `${scope()} [data-main-content][data-split-leaf]`,
                      { land: "right", landOn: "[data-main-content]" });
    await browser.waitUntil(async () => (await leafCount()) === 2, {
      timeout: 8_000,
      timeoutMsg: "dropping a tab on the pane edge did not split",
    });
    // The dragged tab is the one that moved into the new pane.
    const moved = (await tabs()).find((t) => t.id === dragged.id)!;
    expect(moved.paneId).toBeTruthy();
    await snap("tab-drag-split.png");
  });

  it("dragging a tab out of a pane returns it to the main strip", async () => {
    await ensureActiveTask(taskId!);
    const inPane = (await tabs()).find((t) => t.paneId)!;
    await pointerDrag(`${scope()} [data-pane-header] [data-tab-id="${inPane.id}"]`,
                      `${scope()} [data-main-strip]`);
    await browser.waitUntil(
      async () => !(await tabs()).find((t) => t.id === inPane.id)!.paneId,
      { timeout: 8_000, timeoutMsg: "the tab never returned to the main strip" },
    );
    // Emptying the pane collapses the split back to a single surface.
    expect(await leafCount()).toBeLessThan(2);
  });
});
