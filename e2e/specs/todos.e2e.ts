import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { clickByText, clickWhenVisible, dismissOverlays, requireTermicApi, setInputValue, snap, waitForAppShell, waitGone, waitVisible } from "../helpers";

const rowTexts = async () =>
  (await browser.execute(() =>
    Array.from(document.querySelectorAll('[data-testid="todos-row"]'), (r) => (r as HTMLElement).innerText),
  )) as string[];

const waitFor = async (pred: () => Promise<boolean>, msg: string) =>
  browser.waitUntil(pred, { timeout: 8_000, timeoutMsg: msg });

const waitRows = (titles: string[]) =>
  waitFor(async () => {
    const rows = await rowTexts();
    return rows.length === titles.length && titles.every((t) => rows.some((r) => r.includes(t)));
  }, `rows never became [${titles.join(", ")}]`);

// The Todos view's project filter, a multi-select. Cases: it opens on All
// projects with every project's rows; ticking a project narrows to it and
// leaves the menu open; a second tick covers both and the trigger counts
// them; a click on the box lands on the row; the pick is saved and survives
// leaving the view; All clears it and closes the menu; a picked project that
// is removed falls back to every project without the saved pick being
// rewritten.
//
// Rows are SEEDED into the shared forge lists: the fixture's origin is a local
// path, which no forge CLI answers for, so a real fetch would never fill one.
describe("todos project filter", () => {
  let dir = "";
  let otherId = "";
  let otherName = "";
  let fixtureId = "";
  const OTHER_TITLE = "e2e-todos-other-issue";
  const FIXTURE_TITLE = "e2e-todos-fixture-issue";
  const TRIGGER = '[data-testid="todos-project-filter"]';
  const option = (id: string) => `[data-testid="todos-project-option"][data-project-id="${id}"]`;

  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "e2e-todos-"));
    execSync(
      `git -C "${dir}" init -q && git -C "${dir}" -c user.email=e2e@termic.dev -c user.name=e2e commit -q --allow-empty -m init`,
    );
  });
  after(async () => {
    await browser.execute(async (pid) => {
      const t = window.__termic!;
      t.useTodos.setState({ selectedProjectIds: [], kindFilter: "all" });
      localStorage.removeItem("todosProjects");
      // The snapshot too: seeded rows must not reappear on the next launch.
      t.clearForgeLists();
      if (pid) {
        try { await t.ipc.projectRemove(pid); } catch { /* already gone */ }
      }
      await t.useApp.getState().loadAll();
    }, otherId);
    await dismissOverlays();
    rmSync(dir, { recursive: true, force: true });
  });

  const triggerText = async () =>
    (await browser.execute((s) => (document.querySelector(s) as HTMLElement | null)?.innerText.trim() ?? "", TRIGGER)) as string;

  const waitTrigger = (label: string) =>
    waitFor(async () => (await triggerText()) === label, `trigger never read "${label}"`);

  // Radix opens on pointerdown, so a bare .click() isn't enough.
  const openPicker = async () => {
    await waitVisible(TRIGGER);
    await browser.execute((s) => {
      const el = document.querySelector(s) as HTMLElement;
      const opts = { bubbles: true, pointerType: "mouse", button: 0 } as any;
      el.dispatchEvent(new PointerEvent("pointerdown", opts));
      el.dispatchEvent(new PointerEvent("pointerup", opts));
    }, TRIGGER);
    await waitVisible('[data-testid="todos-project-all"]');
  };

  const tick = async (id: string) => {
    await waitVisible(option(id));
    await browser.execute((s) => (document.querySelector(s) as HTMLElement).click(), option(id));
  };

  const checked = async (id: string) =>
    (await browser.execute((s) => document.querySelector(s)?.getAttribute("aria-checked") ?? null, option(id))) as string | null;

  const saved = async () =>
    (await browser.execute(() => localStorage.getItem("todosProjects"))) as string | null;

  it("opens on All projects with every project's rows", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    const proj = (await browser.execute(async (d) => await window.__termic!.ipc.projectAdd(d), dir)) as any;
    otherId = proj.id;
    otherName = proj.name;
    fixtureId = (await browser.execute(
      () => window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo").id as string,
    )) as string;

    await browser.execute((rows) => {
      const t = window.__termic!;
      const entries: Record<string, unknown> = {};
      for (const [pid, title, n] of rows) {
        const query = { projectId: pid, kind: "issues", scope: "assigned" };
        // The key forgeListKey builds: a missing limit is the IPC's 50.
        entries[`${pid}:issues:assigned:50`] = {
          query,
          status: "ok",
          ok: {
            provider: "github", remote_url: "", status: "ok", message: "",
            issues: [{
              provider: "github", number: n, title, url: "", body: "", author: "alice",
              comments: 0, labels: [], updated_at: "2026-10-24T10:00:00Z",
            }],
          },
          okAt: Date.now(),
          // Ahead of now, so the TTL cannot lapse mid-spec and send a real
          // fetch over the seeded rows.
          fetchedAt: Date.now() + 60 * 60 * 1000,
        };
      }
      localStorage.removeItem("todosProjects");
      t.clearForgeLists();
      t.useForgeLists.setState({ entries });
      // Issues only, so the view asks for nothing the seed does not hold.
      t.useTodos.setState({ selectedProjectIds: [], kindFilter: "issues", scopeFilter: "for_me", searchQuery: "" });
    }, [
      [fixtureId, FIXTURE_TITLE, 1],
      [otherId, OTHER_TITLE, 2],
    ] as Array<[string, string, number]>);
    await browser.execute(() => window.__termic!.useApp.getState().loadAll());

    await clickWhenVisible('[data-testid="nav-todos"]');
    await waitVisible('[data-testid="todos-view"]');
    await waitRows([FIXTURE_TITLE, OTHER_TITLE]);
    expect(await triggerText()).toBe("All projects");
  });

  it("narrows to a ticked project and leaves the menu open", async () => {
    await openPicker();
    expect(await checked(otherId)).toBe("false");

    await tick(otherId);
    await waitTrigger(otherName);
    await waitRows([OTHER_TITLE]);
    // Still open, and the row reports the tick.
    expect(await checked(otherId)).toBe("true");
    expect(await checked(fixtureId)).toBe("false");
    await snap("todos-filter-one-project.png");
  });

  it("covers both projects after a second tick and counts them on the trigger", async () => {
    await tick(fixtureId);
    await waitTrigger("2 projects");
    await waitRows([FIXTURE_TITLE, OTHER_TITLE]);
    expect(await checked(fixtureId)).toBe("true");
    expect(await checked(otherId)).toBe("true");
    await snap("todos-filter-two-projects.png");
  });

  it("sends a click on the ticked box to the row", async () => {
    // Tick state is asserted through aria-checked above, not through the
    // box's painted colours: a computed colour sampled during a transition is
    // a timing measurement (docs/gotchas.md, "Assert STATE, not the paint of
    // state"), and it failed one full-suite run while passing alone.
    // The box is a picture, not a second control: a click on it must reach
    // the row, the one thing that toggles.
    const hitsRow = (await browser.execute((s) => {
      const row = document.querySelector(s) as HTMLElement;
      const r = (row.querySelector('[role="checkbox"]') as HTMLElement).getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!hit && hit.closest('[data-testid="todos-project-option"]') === row && !hit.closest('[role="checkbox"]');
    }, option(fixtureId))) as boolean;
    expect(hitsRow).toBe(true);
  });

  it("saves the pick and keeps it after leaving the view", async () => {
    expect(JSON.parse((await saved()) ?? "null")?.slice().sort()).toEqual([fixtureId, otherId].sort());

    await browser.keys(["Escape"]);
    await waitGone('[data-testid="todos-project-all"]');
    await clickByText("Dashboard");
    await waitGone('[data-testid="todos-view"]');
    await clickWhenVisible('[data-testid="nav-todos"]');
    await waitVisible('[data-testid="todos-view"]');
    await waitTrigger("2 projects");
  });

  it("clears the pick and closes the menu on All projects", async () => {
    await openPicker();
    await browser.execute(() => (document.querySelector('[data-testid="todos-project-all"]') as HTMLElement).click());
    await waitGone('[data-testid="todos-project-all"]');
    await waitTrigger("All projects");
    await waitRows([FIXTURE_TITLE, OTHER_TITLE]);
    expect(await saved()).toBeNull();
  });

  it("falls back to every project when the picked one is removed, keeping the saved pick", async () => {
    await openPicker();
    await tick(otherId);
    await waitTrigger(otherName);
    await browser.keys(["Escape"]);
    await waitGone('[data-testid="todos-project-all"]');

    await browser.execute(async (pid) => {
      const t = window.__termic!;
      await t.ipc.projectRemove(pid);
      await t.useApp.getState().loadAll();
    }, otherId);
    const removed = otherId;
    otherId = "";

    await waitTrigger("All projects");
    await waitRows([FIXTURE_TITLE]);
    // Derived on read, never written back.
    expect(JSON.parse((await saved()) ?? "null")).toEqual([removed]);
  });
});

// The Todos filter bar: the board's bar with a Todos grammar. Cases: the kind
// and scope toggles mark the selected option; typed text narrows the rows and
// the count reads shown of the rows listed with no query; the funnel menu's
// chips write a clause and Clear empties it; a row's label narrows to it; a
// row the forge search returned shows though its text does not match here; `/`
// focuses the bar.
//
// Seeded like the project filter above. The forge search itself cannot run
// (the fixture's origin is a local path, and only GitHub searches), so the
// searched list is seeded too, under the key the view asks for.
describe("todos filter bar", () => {
  let pid = "";
  const BUG = "e2e-todos-bug-issue";
  const DOCS = "e2e-todos-docs-issue";
  const REVIEW = "e2e-todos-review-pr";
  const OLD = "e2e-todos-old-pr";
  const INPUT = '[data-testid="todos-filter-input"]';
  const COUNT = '[data-testid="todos-filter-count"]';

  const query = async () =>
    (await browser.execute((sel) => (document.querySelector(sel) as HTMLInputElement).value, INPUT)) as string;
  const setQuery = (q: string) => browser.execute((v) => window.__termic!.useTodos.getState().setSearchQuery(v), q);
  const waitCount = (text: string) =>
    waitFor(async () => (await browser.execute((s) => document.querySelector(s)?.textContent ?? "", COUNT)) === text,
      `the count never read "${text}"`);
  const checked = (testid: string) =>
    browser.execute((t) => document.querySelector(`[data-testid="${t}"]`)?.getAttribute("aria-checked") ?? null, testid);

  /** An ok list entry, fresh for the hour so no real fetch lands on it. */
  const seed = (lists: Array<[string, object]>) =>
    browser.execute((rows) => {
      const t = window.__termic!;
      const entries: Record<string, unknown> = {};
      for (const [key, ok] of rows) {
        const [projectId, kind, scope, , s] = key.split(":");
        const query = { projectId, kind, scope, ...(s ? { search: s.slice(2) } : {}) };
        entries[key] = { query, status: "ok", ok, okAt: Date.now(), fetchedAt: Date.now() + 60 * 60 * 1000 };
      }
      t.useForgeLists.setState((st: any) => ({ entries: { ...st.entries, ...entries } }));
    }, lists);

  const head = { provider: "github", remote_url: "", status: "ok", message: "" };
  const issue = (number: number, title: string, author: string, labels: string[]) => ({
    provider: "github", number, title, url: "", body: "", author, comments: 0, labels, updated_at: "2026-10-24T10:00:00Z",
  });
  const pr = (number: number, title: string, author: string) => ({
    provider: "github", number, title, url: "", body: "", author, head_ref: "feat", cross_repository: false,
    draft: false, updated_at: "2026-10-24T11:00:00Z",
  });

  after(async () => {
    await browser.execute(() => {
      const t = window.__termic!;
      t.useTodos.setState({ selectedProjectIds: [], kindFilter: "all", scopeFilter: "for_me", searchQuery: "", serverSearch: "" });
      localStorage.removeItem("todosProjects");
      t.clearForgeLists();
    });
    await dismissOverlays();
  });

  it("marks the selected kind and scope, over the rows every list holds", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    pid = (await browser.execute(
      () => window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo").id as string,
    )) as string;
    await browser.execute((id) => {
      const t = window.__termic!;
      t.clearForgeLists();
      // The fixture only, so the view asks for nothing the seed does not hold.
      t.useTodos.setState({ selectedProjectIds: [id], kindFilter: "all", scopeFilter: "all", searchQuery: "", serverSearch: "" });
    }, pid);
    await seed([
      [`${pid}:issues:all:50`, { ...head, issues: [issue(12, DOCS, "bob", ["docs"])] }],
      [`${pid}:issues:assigned:50`, { ...head, issues: [issue(11, BUG, "alice", ["bug"])] }],
      [`${pid}:prs:open:30`, { ...head, prs: [] }],
      [`${pid}:prs:review:30`, { ...head, prs: [pr(21, REVIEW, "carol")] }],
      [`${pid}:prs:mine:30`, { ...head, prs: [] }],
    ]);

    await clickWhenVisible('[data-testid="nav-todos"]');
    await waitVisible('[data-testid="todos-view"]');
    await waitRows([BUG, DOCS, REVIEW]);
    expect(await checked("todos-kind-all")).toBe("true");
    expect(await checked("todos-kind-prs")).toBe("false");
    expect(await checked("todos-scope-all")).toBe("true");
    expect(await checked("todos-scope-for_me")).toBe("false");
    await snap("todos-filter-bar.png");
  });

  it("narrows to typed text and counts shown of the rows listed with no query", async () => {
    await setInputValue(INPUT, "docs");
    await waitRows([DOCS]);
    await waitCount("1 of 3");
    await setQuery("");
    await waitRows([BUG, DOCS, REVIEW]);
  });

  it("the funnel's chips write a clause, and Clear empties it", async () => {
    await clickWhenVisible('[data-testid="todos-filter-menu-trigger"]');
    await waitVisible('[data-testid="todos-filter-menu"]');
    const CHIP = '[data-board-filter-chip="role:review"]';
    await clickWhenVisible(CHIP);
    await waitFor(async () => (await query()) === "role:review", "the chip did not write role:review");
    expect(await browser.execute((s) => document.querySelector(s)?.getAttribute("data-state"), CHIP)).toBe("include");
    await waitRows([REVIEW]);
    await snap("todos-filter-menu.png");

    await clickWhenVisible('[data-testid="todos-filter-menu-clear"]');
    await waitFor(async () => (await query()) === "", "Clear all did not clear");
    await browser.keys(["Escape"]);
    await waitGone('[data-testid="todos-filter-menu"]');
    await waitRows([BUG, DOCS, REVIEW]);
  });

  it("narrows to a label clicked on a row", async () => {
    await browser.execute(() =>
      (document.querySelector('[data-testid="todos-row-label"][data-label="bug"]') as HTMLElement).click());
    await waitFor(async () => (await query()) === "label:bug", "the label click did not filter");
    await waitRows([BUG]);
    await setQuery("");
    await waitRows([BUG, DOCS, REVIEW]);
  });

  it("shows a row the forge search returned though its text does not match here", async () => {
    // Matched on GitHub's terms (a comment), so nothing on the row says "posix".
    await seed([
      [`${pid}:issues:all:50:s=posix`, { ...head, issues: [] }],
      [`${pid}:prs:open:30:s=posix`, { ...head, prs: [pr(5296, OLD, "dave")] }],
    ]);
    await setInputValue(INPUT, "posix");
    await waitRows([OLD]);
    // A row only the search returned is not one of the rows listed with no
    // query, so the count drops "of total" rather than reading past it.
    await waitCount("1");
    await snap("todos-filter-search.png");
    await setQuery("");
    await waitRows([BUG, DOCS, REVIEW]);
  });

  it("/ focuses the bar without typing into it", async () => {
    await browser.execute(() => (document.activeElement as HTMLElement | null)?.blur());
    await browser.keys(["/"]);
    await waitFor(
      () => browser.execute((sel) => document.activeElement === document.querySelector(sel), INPUT) as Promise<boolean>,
      "/ did not focus the filter bar",
    );
    expect(await query()).toBe("");
  });
});
