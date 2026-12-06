// Agents creating tasks from inside a sandbox (spec/caged-task-spawn): the
// Settings > Sandbox block that grants it (tiers, groups, approval, budget,
// the Isolated explainer), and how a task a caged agent created shows up
// (the sidebar's "started by" mark with its depth, and the created toast).
//
// The CLI path itself (a caged `termic new`) is not driven here: it needs a
// real Seatbelt cage around the agent, which the policy tests and the T15
// spec cover. A task's `created_by` is seeded into the store, the event the
// backend emits is emitted through Tauri's own event plugin.
import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  archiveTask, clickPresent, dismissOverlays, openTask, requireTermicApi, rmTree, setInputValue,
  snap, textOf, waitForAppShell, waitGone, waitVisible,
} from "../helpers.js";

type Caged = {
  boundary: string; groups: Record<string, string>; approval: string;
  max_children: number; max_depth: number; per_minute: number;
};

const stored = () =>
  browser.execute(async () => (await window.__termic!.ipc.settingsLoad()).caged_spawn ?? null) as unknown as Promise<Caged | null>;

/** Poll the backend until `pred` holds for what is on disk. */
const waitStored = (pred: (c: Caged | null) => boolean, msg: string) =>
  browser.waitUntil(async () => pred(await stored()), { timeout: 5_000, timeoutMsg: msg });

const tier = (id: string) => `[data-testid="caged-spawn-tier-${id}"]`;
const pressed = (sel: string) =>
  browser.execute((s) => document.querySelector(s)?.getAttribute("aria-pressed"), sel);

/** Radix opens a menu on pointerdown, which a bare click() never sends. */
const pointerOpen = (sel: string) => browser.execute((s) => {
  const el = document.querySelector(s) as HTMLElement;
  const opts = { bubbles: true, cancelable: true, pointerType: "mouse", button: 0, isPrimary: true, pointerId: 1 } as PointerEventInit;
  el.dispatchEvent(new PointerEvent("pointerdown", opts));
  el.dispatchEvent(new PointerEvent("pointerup", opts));
}, sel);

/** The row of the group called `name`. */
const groupRow = (name: string) => `[data-testid="caged-group-row"][data-group-name="${name}"]`;

/** Open `group`'s add menu and pick `projectId` from it. */
async function addToGroup(group: string, projectId: string) {
  await pointerOpen(`${groupRow(group)} [data-testid="caged-group-add"]`);
  const item = `[role="menu"][data-state="open"] [data-testid="caged-group-add-item"][data-project-id="${projectId}"]`;
  await clickPresent(item);
  await waitGone('[role="menu"][data-state="open"]');
}

const chips = (group: string) =>
  browser.execute((s) =>
    [...document.querySelectorAll(`${s} [data-testid="caged-group-chip"]`)].map((c) => c.getAttribute("data-project-id")),
  groupRow(group)) as Promise<string[]>;

// The block renders only where Seatbelt exists: Docker cages get no CLI in v1.
(process.platform !== "darwin" ? describe.skip : describe)("agents creating tasks: Settings > Sandbox", () => {
  let original: Caged | null = null;
  let fixtureId: string;
  const dirs: string[] = [];
  const extra: string[] = [];

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    original = await stored();
    // a clean start, whatever an earlier run left
    await browser.execute(async () => {
      const s = await window.__termic!.ipc.settingsLoad();
      delete (s as any).caged_spawn;
      await window.__termic!.ipc.settingsSave(s);
    });
    // two more projects, so a group has something to partition
    for (const n of ["a", "b"]) {
      const dir = mkdtempSync(path.join(os.tmpdir(), `e2e-caged-${n}-`));
      dirs.push(dir);
      execSync(`git -C "${dir}" init -q && git -C "${dir}" -c user.email=e2e@termic.dev -c user.name=e2e commit -q --allow-empty -m init`);
      extra.push(await browser.execute(async (d) => {
        const p: any = await window.__termic!.ipc.projectAdd(d);
        await window.__termic!.useApp.getState().loadAll();
        return p.id as string;
      }, dir));
    }
    fixtureId = await browser.execute(() =>
      window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo")!.id as string);
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("sandbox"));
    await waitVisible('[data-testid="caged-spawn"]');
  });

  after(async () => {
    await browser.execute(async (o) => {
      const s = await window.__termic!.ipc.settingsLoad();
      if (o) (s as any).caged_spawn = o; else delete (s as any).caged_spawn;
      await window.__termic!.ipc.settingsSave(s);
      window.__termic!.useApp.getState().closeSettings();
    }, original).catch(() => {});
    for (const id of extra) {
      await browser.execute(async (i) => {
        await window.__termic!.ipc.projectRemove(i);
        await window.__termic!.useApp.getState().loadAll();
      }, id).catch(() => {});
    }
    for (const d of dirs) rmTree(d, { bestEffort: true });
  });

  it("opens on Isolated: the cards and one explainer, nothing else", async () => {
    expect(await pressed(tier("isolated"))).toBe("true");
    for (const id of ["own_project", "groups", "whole_profile"]) expect(await pressed(tier(id))).toBe("false");
    await waitVisible('[data-testid="caged-spawn-explainer"]');
    const text = await textOf('[data-testid="caged-spawn-explainer"]');
    // the explainer names the defaults it will open with
    expect(text).toContain("Up to 5 live tasks per task you started, 2 levels deep, 5 a minute");
    expect(text).toContain("termic new");
    for (const gone of ["caged-spawn-groups", "caged-spawn-reach", "caged-spawn-approval-ask", "caged-spawn-budget-depth"]) {
      expect(await browser.execute((s) => !!document.querySelector(`[data-testid="${s}"]`), gone)).toBe(false);
    }
    // the profile wall is stated, and where it is stored
    const wall = await textOf('[data-testid="caged-spawn-profile"]');
    expect(wall).toContain("Only for");
    expect(wall).toContain(".termic.yaml");
    await snap("caged-spawn-01-isolated.png");
  });

  it("Own project opens approval and budget, on Ask, with each project reaching itself", async () => {
    await clickPresent(tier("own_project"));
    await waitStored((c) => c?.boundary === "own_project", "own_project was never saved");
    await waitGone('[data-testid="caged-spawn-explainer"]');
    expect(await browser.execute(() =>
      document.querySelector('[data-testid="caged-spawn-approval-ask"]')?.getAttribute("aria-checked"))).toBe("true");
    // Allow is offered, never the focused default
    expect(await browser.execute(() =>
      document.activeElement === document.querySelector('[data-testid="caged-spawn-approval-allow"]'))).toBe(false);
    const budget = await browser.execute(() =>
      ["children", "depth", "rate"].map((k) =>
        (document.querySelector(`[data-testid="caged-spawn-budget-${k}"]`) as HTMLInputElement).value));
    expect(budget).toEqual(["5", "2", "5"]);
    // the readout belongs to Groups with a group in it: here it would only
    // restate the card
    expect(await browser.execute(() => !!document.querySelector('[data-testid="caged-spawn-reach"]'))).toBe(false);
    // the groups editor belongs to the Groups tier only
    expect(await browser.execute(() => !!document.querySelector('[data-testid="caged-spawn-groups"]'))).toBe(false);
    await snap("caged-spawn-02-own-project.png");
  });

  it("Groups: a new group takes projects, and a project moves rather than joining two", async () => {
    await clickPresent(tier("groups"));
    await waitStored((c) => c?.boundary === "groups", "groups was never saved");
    await waitVisible('[data-testid="caged-spawn-groups"]');
    // every project starts ungrouped
    const ungrouped = await browser.execute(() =>
      document.querySelectorAll('[data-testid="caged-group-ungrouped"] [data-project-id]').length);
    expect(ungrouped).toBeGreaterThanOrEqual(3);

    await clickPresent('[data-testid="caged-group-new"]');
    await waitVisible(groupRow("Group 1"));
    await addToGroup("Group 1", fixtureId);
    await addToGroup("Group 1", extra[0]);
    await waitStored((c) => c?.groups[fixtureId] === "Group 1" && c?.groups[extra[0]] === "Group 1", "Group 1 never saved");
    expect(await chips("Group 1")).toEqual(expect.arrayContaining([fixtureId, extra[0]]));

    await clickPresent('[data-testid="caged-group-new"]');
    await waitVisible(groupRow("Group 2"));
    await addToGroup("Group 2", extra[1]);
    // the add menu says a project in another group moves
    await pointerOpen(`${groupRow("Group 2")} [data-testid="caged-group-add"]`);
    const moving = `[role="menu"][data-state="open"] [data-testid="caged-group-add-item"][data-project-id="${extra[0]}"]`;
    await waitVisible(moving);
    expect(await textOf(moving)).toContain("moves from Group 1");
    await snap("caged-spawn-03-add-menu.png");
    await clickPresent(moving);
    await waitGone('[role="menu"][data-state="open"]');

    await waitStored((c) => c?.groups[extra[0]] === "Group 2", "the move never saved");
    expect(await chips("Group 1")).toEqual([fixtureId]);
    expect((await chips("Group 2")).sort()).toEqual([extra[0], extra[1]].sort());
    // the readout follows: each group is one row
    const reach = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="caged-spawn-reach-row"]')].map((r) => r.textContent ?? ""));
    expect(reach.some((r) => r.includes("fixture-repo"))).toBe(true);
    await snap("caged-spawn-04-groups.png");
  });

  it("renames a group (refusing a taken name) and deletes one", async () => {
    const name = `${groupRow("Group 1")} [data-testid="caged-group-name"]`;
    await setInputValue(name, "Group 2");
    await browser.execute((s) => (document.querySelector(s) as HTMLInputElement).blur(), name);
    // a taken name reverts rather than merging the two groups
    await browser.waitUntil(async () =>
      (await browser.execute((s) => (document.querySelector(s) as HTMLInputElement | null)?.value, name)) === "Group 1",
    { timeout: 5_000, timeoutMsg: "a taken name was not reverted" });
    expect((await stored())?.groups[fixtureId]).toBe("Group 1");

    await setInputValue(name, "Product");
    await browser.execute((s) => (document.querySelector(s) as HTMLInputElement).blur(), name);
    await waitStored((c) => c?.groups[fixtureId] === "Product", "the rename never saved");
    await waitVisible(groupRow("Product"));

    await clickPresent(`${groupRow("Product")} [data-testid="caged-group-delete"]`);
    await waitStored((c) => !!c && !(fixtureId in c.groups), "the delete never saved");
    await waitGone(groupRow("Product"));
    expect((await stored())?.groups[extra[1]]).toBe("Group 2"); // the other group is untouched
  });

  it("budget takes whole numbers of at least 1 and reverts anything else", async () => {
    const depth = '[data-testid="caged-spawn-budget-depth"]';
    await setInputValue(depth, "0");
    await browser.execute((s) => (document.querySelector(s) as HTMLInputElement).blur(), depth);
    await browser.waitUntil(async () =>
      (await browser.execute((s) => (document.querySelector(s) as HTMLInputElement).value, depth)) === "2",
    { timeout: 5_000, timeoutMsg: "0 was not reverted" });
    expect((await stored())?.max_depth).toBe(2);

    await setInputValue(depth, "3");
    await browser.execute((s) => (document.querySelector(s) as HTMLInputElement).blur(), depth);
    await waitStored((c) => c?.max_depth === 3, "depth 3 never saved");
    expect(await textOf('[data-testid="caged-spawn"]')).toContain("past depth 3");

    await clickPresent('[data-testid="caged-spawn-approval-allow"]');
    await waitStored((c) => c?.approval === "allow", "allow never saved");
  });

  it("back to Isolated folds it all into the explainer, keeping what was set", async () => {
    await clickPresent(tier("isolated"));
    await waitStored((c) => c?.boundary === "isolated", "isolated never saved");
    await waitVisible('[data-testid="caged-spawn-explainer"]');
    expect(await browser.execute(() => !!document.querySelector('[data-testid="caged-spawn-groups"]'))).toBe(false);
    // the explainer reads the stored budget
    expect(await textOf('[data-testid="caged-spawn-explainer"]')).toContain("3 levels deep");
    const c = await stored();
    expect([c?.approval, c?.groups[extra[1]]]).toEqual(["allow", "Group 2"]);
  });
});

describe("agents creating tasks: sidebar mark and toast", () => {
  let parent: string;
  let child: string;
  let grand: string;
  const mark = (id: string) => `[data-testid="task-spawned-from-${id}"]`;

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    parent = await openTask("caged-parent", true);
    child = await openTask("caged-child", false);
    grand = await openTask("caged-grandchild", false);
    // no IPC writes `created_by` (only a caged `termic new` does), so seed it
    await browser.execute((p, c, g) => {
      const app = window.__termic!.useApp;
      app.setState((s: any) => ({
        tasks: s.tasks.map((t: any) =>
          t.id === c ? { ...t, created_by: { task_id: p, floor: "enforce" } }
          : t.id === g ? { ...t, created_by: { task_id: c } }
          : t),
      }));
      app.getState().setProjectCollapsed(app.getState().tasks.find((t: any) => t.id === p)!.project_id, false);
    }, parent, child, grand);
    await dismissOverlays();
  });

  after(async () => {
    await browser.execute(() => window.__termic!.useUI.setState({ toasts: [] })).catch(() => {});
    for (const id of [grand, child, parent]) if (id) await archiveTask(id).catch(() => {});
  });

  it("marks a task a caged agent created, naming its parent, even in one project", async () => {
    await waitVisible(mark(child));
    const m = await browser.execute((s) => {
      const el = document.querySelector(s)!;
      return { caged: el.getAttribute("data-caged"), parent: el.getAttribute("data-parent-id"), title: el.getAttribute("title") };
    }, mark(child));
    expect(m.caged).toBe("true");
    expect(m.parent).toBe(parent);
    expect(m.title).toContain("Started by caged-parent, an agent in a sandbox");
    expect(m.title).toContain("Enforcing or tighter");
    // a child at depth 1 says nothing about depth
    expect(await browser.execute((id) => !!document.querySelector(`[data-testid="task-caged-depth-${id}"]`), child)).toBe(false);
    // the parent was not created by anyone
    expect(await browser.execute((s) => !!document.querySelector(s), mark(parent))).toBe(false);
  });

  it("a grandchild says its depth", async () => {
    await waitVisible(`[data-testid="task-caged-depth-${grand}"]`);
    expect(await textOf(`[data-testid="task-caged-depth-${grand}"]`)).toBe("depth 2");
    const title = await browser.execute((s) => document.querySelector(s)!.getAttribute("title"), mark(grand));
    expect(title).toContain("Started by caged-child");
    await snap("caged-spawn-05-sidebar.png");
  });

  it("the mark goes to the parent on click", async () => {
    await browser.execute((c) => window.__termic!.useApp.getState().setActiveTask(c), child);
    await clickPresent(mark(child));
    await browser.waitUntil(
      async () => (await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)) === parent,
      { timeout: 5_000, timeoutMsg: "the mark did not go to the parent" },
    );
  });

  it("the created event raises a toast and moves nothing", async () => {
    const before = await browser.execute(() => window.__termic!.useApp.getState().activeTaskId);
    await browser.execute(async (p, c) => {
      await window.__termic!.invoke("plugin:event|emit", {
        event: "caged-spawn://created",
        payload: { parentTaskId: p, childTaskId: c, childName: "caged-child", projectName: "fixture-repo" },
      });
    }, parent, child);
    await browser.waitUntil(async () =>
      (await browser.execute(() =>
        [...document.querySelectorAll('[data-testid="toast"]')].map((t) => (t as HTMLElement).innerText).join("\n")))
        .includes("An agent in caged-parent created caged-child in fixture-repo."),
    { timeout: 5_000, timeoutMsg: "no created toast" });
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(before);
    await snap("caged-spawn-06-toast.png");
  });
});

// The Ask prompt (T8). Rust raises it on a caged `termic new` and blocks the
// agent until it is answered; here the `caged-spawn://ask` event is emitted
// straight through Tauri's event plugin, so no Rust ask is pending and an
// answer comes back as "already ended". What is checked is the prompt itself.
describe("agents creating tasks: the Ask prompt", () => {
  let caller: string;
  const emit = (event: string, payload: unknown) => browser.execute(async (e, p) => {
    await window.__termic!.invoke("plugin:event|emit", { event: e, payload: p });
  }, event, payload);
  const ask = (requestId: string, extra: Record<string, unknown> = {}) => ({
    requestId, timeoutMs: 120_000, approval: "ask",
    caller: { taskId: caller, name: "caged-asker", project: "fixture-repo" },
    child: { name: "api-session-ttl", project: "fixture-repo", projectId: "p", group: "Product", agent: "fakeagent", base: "main", checkout: null, pr: null, members: [], resume: "sess-1234", wait: true, waitTimeoutMs: 60_000 },
    cage: { mode: "enforce", callerMode: "enforce", targetDefault: "enforce-fs", keychainBlocked: true },
    role: { id: "r1", name: "ghe push", colour: "purple" },
    setup: { scripts: [{ label: "fixture-repo", script: "npm ci\nnpm run db:migrate" }], caged: false, choose: false },
    budget: { live: 2, maxChildren: 5, depth: 1, maxDepth: 2 },
    prompt: "Make the TTL configurable.\n\n<b>not bold</b> **not bold either**",
    tripwire: [],
    ...extra,
  });
  const bell = () => `[data-sidebar-task-id="${caller}"] [data-testid="caged-ask-bell"]`;
  const shownId = () => browser.execute(() => document.querySelector('[data-testid="caged-ask"]')?.getAttribute("data-request-id") ?? null);
  /** Allow is disabled for 700ms after a prompt mounts (ASK_ARM_MS). */
  const clickArmed = async (sel: string) => {
    await browser.waitUntil(() => browser.execute((s) => {
      const b = document.querySelector(s) as HTMLButtonElement | null;
      return !!b && !b.disabled;
    }, sel), { timeout: 5_000, timeoutMsg: `${sel} never armed` });
    await clickPresent(sel);
  };
  const toasts = () => browser.execute(() =>
    [...document.querySelectorAll('[data-testid="toast"]')].map((t) => (t as HTMLElement).innerText).join("\n"));

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    caller = await openTask("caged-asker", true);
    await dismissOverlays();
  });

  afterEach(async () => {
    // whatever a case left queued, and the "already ended" toasts it raised
    await browser.execute(() => window.__termic!.useUI.setState({ toasts: [] })).catch(() => {});
  });

  after(async () => {
    if (caller) await archiveTask(caller).catch(() => {});
  });

  it("shows the request as plain text, focuses no button, and rings the caller", async () => {
    await emit("caged-spawn://ask", ask("e2e-a1"));
    await waitVisible('[data-testid="caged-ask"]');
    expect(await textOf('[data-testid="caged-ask-name"]')).toBe("api-session-ttl");
    expect(await textOf('[data-testid="caged-ask-cage"]')).toContain("Enforcing");
    expect(await textOf('[data-testid="caged-ask-role"]')).toContain("ghe push");
    expect(await textOf('[data-testid="caged-ask-setup"]')).toContain("fixture-repo: runs outside the sandbox");
    expect(await textOf('[data-testid="caged-ask-resume"]')).toBe("Resumes session sess-1234");
    expect(await textOf('[data-testid="caged-ask-wait"]')).toContain("up to 60 s");
    expect(await textOf('[data-testid="caged-ask-budget"]')).toBe("3 of 5 live tasks under caged-asker · depth 1 of 2");
    // the agent's markup is text, not elements
    const prompt = await browser.execute(() => {
      const el = document.querySelector('[data-testid="caged-ask-prompt"]')!;
      return { text: el.textContent, children: el.children.length };
    });
    expect(prompt.text).toContain("<b>not bold</b> **not bold either**");
    expect(prompt.children).toBe(0);
    // a stray Enter from a terminal lands on the dialog, never on Allow
    expect(await browser.execute(() => document.activeElement?.getAttribute("data-testid"))).toBe("caged-ask");
    await browser.keys("Enter");
    expect(await shownId()).toBe("e2e-a1");
    await waitVisible(bell());
    await snap("caged-spawn-07-ask.png");
  });

  it("Escape denies, and the bell goes with it", async () => {
    await browser.keys("Escape");
    await waitGone('[data-testid="caged-ask"]');
    await waitGone(bell());
  });

  it("asks queue one at a time: Allow moves to the next, Deny closes the last", async () => {
    await emit("caged-spawn://ask", ask("e2e-a2"));
    await emit("caged-spawn://ask", ask("e2e-a3", { child: { ...ask("x").child, name: "second-one" } }));
    await waitVisible('[data-testid="caged-ask-more"]');
    expect(await textOf('[data-testid="caged-ask-more"]')).toContain("1 more waiting");
    expect(await shownId()).toBe("e2e-a2");
    await clickArmed('[data-testid="caged-ask-allow"]');
    await browser.waitUntil(async () => (await shownId()) === "e2e-a3", { timeout: 5_000, timeoutMsg: "the next ask never showed" });
    expect(await textOf('[data-testid="caged-ask-name"]')).toBe("second-one");
    expect(await browser.execute(() => !!document.querySelector('[data-testid="caged-ask-more"]'))).toBe(false);
    await clickPresent('[data-testid="caged-ask-deny"]');
    await waitGone('[data-testid="caged-ask"]');
    await waitGone(bell());
  });

  it("counts down, and a timeout closes it with the refused toast", async () => {
    await emit("caged-spawn://ask", ask("e2e-a4", { timeoutMs: 9_000 }));
    await waitVisible('[data-testid="caged-ask-countdown"]');
    const first = await textOf('[data-testid="caged-ask-countdown"]');
    expect(first).toMatch(/Refused in 0:0[89]/);
    await browser.waitUntil(async () => (await textOf('[data-testid="caged-ask-countdown"]')) !== first,
      { timeout: 5_000, timeoutMsg: "the countdown never ticked" });
    await snap("caged-spawn-08-countdown.png");
    // Rust ends the ask and says so; the window only displays the clock
    await emit("caged-spawn://ask-closed", {
      requestId: "e2e-a4", reason: "timeout", callerTaskId: caller, callerName: "caged-asker", projectName: "fixture-repo", waitedMs: 120_000,
    });
    await waitGone('[data-testid="caged-ask"]');
    await browser.waitUntil(async () => (await toasts()).includes("Request refused: no answer"),
      { timeout: 5_000, timeoutMsg: "no refused toast" });
    expect(await toasts()).toContain("caged-asker asked for a task in fixture-repo and waited 2 minutes.");
    await snap("caged-spawn-09-timeout-toast.png");
  });

  it("a Never project: setup is shown uncaged, with Skip preselected over Run uncaged", async () => {
    await emit("caged-spawn://ask", ask("e2e-n1", {
      approval: "allow",
      setup: { scripts: [{ label: "fixture-repo", script: "npm ci" }], caged: false, choose: true },
    }));
    await waitVisible('[data-testid="caged-ask-setup-choice"]');
    expect(await textOf('[data-testid="caged-ask-setup"]')).toContain("fixture-repo: runs outside the sandbox");
    expect(await textOf('[data-testid="caged-ask-setup-choice"]')).toContain("fixture-repo runs setup outside the sandbox. Pick one:");
    const picked = () => browser.execute(() => ["skip", "run"].map(k =>
      (document.querySelector(`[data-testid="caged-ask-setup-${k}"]`) as HTMLInputElement).checked));
    expect(await picked()).toEqual([true, false]);
    // Allow does not skip this prompt, and the footer says so
    expect(await browser.execute(() => (document.querySelector('[role="dialog"]') as HTMLElement).innerText))
      .toContain("Approval is set to Allow, but this one needs you");
    await clickPresent('[data-testid="caged-ask-setup-run"]');
    expect(await picked()).toEqual([false, true]);
    await snap("caged-spawn-12-never-setup.png");
    // the caller is waiting on you, on the pill as on the sidebar
    await waitVisible(bell());
    await clickPresent('[data-testid="caged-ask-deny"]');
    await waitGone('[data-testid="caged-ask"]');
  });

  it("the tripwire: the diff leads, and Allow anyway needs a second, unfocused confirm", async () => {
    await emit("caged-spawn://ask", ask("e2e-t1", {
      approval: "allow",
      tripwire: [{
        repo: "/Users/u/code/api", baselineAtMs: Date.UTC(2026, 10, 28, 14, 2), baselineTask: "rate-limit-tests", baselineApproved: false,
        changes: [
          { key: "core.sshcommand", before: [], after: ["/Users/u/code/api/.tools/ssh-wrap"] },
          { key: "filter.lfs.smudge", before: ["git-lfs smudge -- %f"], after: ["./scripts/lfs-smudge.sh %f <b>x</b>"] },
        ],
        unchanged: 14,
      }],
    }));
    await waitVisible('[data-testid="caged-ask-tripwire"]');
    expect(await textOf('[data-testid="caged-ask"]')).toContain("Approval is set to Allow, but this one needs you.");
    // the request is folded to one line; the plain Allow is not offered
    expect(await browser.execute(() => !!document.querySelector('[data-testid="caged-ask-budget"]'))).toBe(false);
    expect(await browser.execute(() => !!document.querySelector('[data-testid="caged-ask-allow"]'))).toBe(false);
    const diff = await textOf('[data-testid="caged-ask-tripwire"]');
    expect(diff).toContain("+ core.sshcommand = /Users/u/code/api/.tools/ssh-wrap");
    expect(diff).toContain("- filter.lfs.smudge = git-lfs smudge -- %f");
    expect(diff).toContain("+ filter.lfs.smudge = ./scripts/lfs-smudge.sh %f <b>x</b>");
    expect(diff).toContain("you created rate-limit-tests");
    expect(diff).toContain("Unchanged: 14 other keys");
    expect(await browser.execute(() => document.querySelectorAll('[data-testid="caged-ask-tripwire"] b').length)).toBe(0);
    await snap("caged-spawn-10-tripwire.png");

    await clickPresent('[data-testid="caged-ask-summary"]');
    await waitVisible('[data-testid="caged-ask-budget"]');

    await clickArmed('[data-testid="caged-ask-allow-anyway"]');
    await waitVisible('[data-testid="caged-ask-confirm"]');
    expect(await textOf('[data-testid="caged-ask-confirm"]')).toContain("core.sshcommand, filter.lfs.smudge");
    expect(await browser.execute(() => document.activeElement?.getAttribute("data-testid"))).toBe("caged-ask-confirm");
    expect(await browser.execute(() => (document.querySelector('[data-testid="caged-ask-rebaseline"]') as HTMLInputElement).checked)).toBe(false);
    await snap("caged-spawn-11-tripwire-confirm.png");
    // Cancel goes back to the prompt, which still waits
    await clickPresent('[data-testid="caged-ask-confirm-cancel"]');
    await waitGone('[data-testid="caged-ask-confirm"]');
    expect(await shownId()).toBe("e2e-t1");

    await clickArmed('[data-testid="caged-ask-allow-anyway"]');
    await waitVisible('[data-testid="caged-ask-confirm"]');
    await clickPresent('[data-testid="caged-ask-rebaseline"]');
    await clickArmed('[data-testid="caged-ask-confirm-allow"]');
    await waitGone('[data-testid="caged-ask"]');
    await waitGone(bell());
  });
});

// "Setup scripts in the cage" (T11, mock 5): the per-project setting under the
// setup script, personal only.
describe("setup scripts in the cage: the project setting", () => {
  let projectId: string;
  const setting = () => browser.execute(async (id) =>
    ((await window.__termic!.ipc.projectsList()) as any[]).find(p => p.id === id)?.setup_cage ?? null, projectId);
  const checked = () => browser.execute(() => ["agent_created", "always", "never"].filter(v =>
    (document.querySelector(`[data-testid="setup-cage-${v}"]`) as HTMLInputElement | null)?.checked));

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    projectId = await browser.execute(() =>
      window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo")!.id);
    await browser.execute((id) => window.__termic!.useApp.getState().openSettings("repositories", id), projectId);
  });

  after(async () => {
    await browser.execute(async (id) => {
      const p = ((await window.__termic!.ipc.projectsList()) as any[]).find(x => x.id === id);
      if (p) await window.__termic!.ipc.projectUpdate({ ...p, setup_cage: "agent_created" });
      window.__termic!.useApp.getState().closeSettings();
    }, projectId).catch(() => {});
  });

  it("sits under the setup script, on Agent-created tasks by default", async () => {
    await waitVisible('[data-testid="setup-cage"]');
    expect(await checked()).toEqual(["agent_created"]);
    const text = await textOf('[data-testid="setup-cage"]');
    expect(text).toContain("Saved on this computer only, not in .termic.yaml.");
    expect(text).toContain("always asks you, even under Allow");
    await snap("caged-spawn-13-setup-setting.png");
  });

  it("saves each choice to the personal project, never the shared file", async () => {
    for (const v of ["never", "always", "agent_created"]) {
      await clickPresent(`[data-testid="setup-cage-${v}"]`);
      await browser.waitUntil(async () => (await setting()) === v, { timeout: 5_000, timeoutMsg: `setup_cage never saved as ${v}` });
      expect(await checked()).toEqual([v]);
    }
    const yaml = await browser.execute(async (id) => JSON.stringify(await window.__termic!.ipc.repoConfigLoad(id)), projectId);
    expect(yaml).not.toContain("setup_cage");
  });
});

// The setup tab after a failure in the cage (T11, mocks 3a/3b). A caged setup
// needs a task whose `created_by` is on disk, which only a caged `termic new`
// writes, so the run here is uncaged and the tab is marked caged in the store
// the way its spawn marks it. What is checked is the banner and the confirm.
describe("setup scripts in the cage: the failure banner and rerun uncaged", () => {
  let taskId: string;
  let tabId: string;
  const live = () => browser.execute((id, t) =>
    (window.__termic!.useApp.getState().tabs[id] ?? []).find((x: any) => x.id === t)?.runTab ?? null, taskId, tabId) as Promise<any>;
  const mark = (patch: Record<string, unknown>) => browser.execute((id, t, p) => {
    const app = window.__termic!.useApp.getState();
    const tab = (app.tabs[id] ?? []).find((x: any) => x.id === t) as any;
    app.patchTab(id, t, { runTab: { ...tab.runTab, ...p } });
  }, taskId, tabId, patch);

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("caged-setup", true);
    tabId = await browser.execute((id) => {
      const tid = crypto.randomUUID();
      window.__termic!.useApp.getState().addTabToActivePane(id, {
        id: tid, type: "terminal", title: "Setup", cli: "custom",
        command: "echo e2e-setup-ran; exit 3",
        runTab: { member: "", kind: "setup", previewUrl: null },
      });
      return tid;
    }, taskId);
    await dismissOverlays();
  });

  after(async () => {
    if (taskId) await archiveTask(taskId).catch(() => {});
  });

  it("a plain failed setup keeps the plain banner", async () => {
    await browser.waitUntil(async () => !!(await live())?.failed, { timeout: 20_000, timeoutMsg: "the setup never failed" });
    expect((await live()).cage).toBeUndefined();
    expect(await browser.execute(() => !!document.querySelector('[data-testid="setup-cage-failure"]'))).toBe(false);
  });

  it("a caged failure names the cage and offers the rerun beside Run setup again", async () => {
    await mark({ cage: "caged" });
    await waitVisible('[data-testid="setup-cage-failure"]');
    const text = await textOf('[data-testid="setup-cage-failure"]');
    expect(text).toContain("Setup failed in the cage (Enforcing).");
    expect(text).toContain("Run setup again");
    expect(text).toContain("Rerun setup uncaged…");
    await snap("caged-spawn-14-setup-failed.png");
  });

  it("the confirm names the risk, focuses Cancel, and a stray Enter does not run it", async () => {
    await browser.execute(() => {
      const b = [...document.querySelectorAll('[data-testid="setup-cage-failure"] button')]
        .find(x => (x as HTMLElement).innerText.includes("Rerun setup uncaged")) as HTMLElement;
      b.click();
    });
    await waitVisible('[data-testid="confirm-preview"]');
    expect(await textOf('[data-testid="confirm-preview"]')).toBe("echo e2e-setup-ran; exit 3");
    const body = await browser.execute(() => (document.querySelector('[role="dialog"]') as HTMLElement).innerText);
    expect(body).toContain("Run caged-setup's setup without the sandbox?");
    expect(body).toContain("they run as you");
    expect(body).toContain("This run only.");
    expect(body).not.toContain("Show this every time");
    expect(await browser.execute(() => document.activeElement?.getAttribute("data-testid"))).toBe("confirm-cancel");
    await snap("caged-spawn-15-rerun-confirm.png");
    await browser.keys("Enter");
    await waitGone('[data-testid="confirm-preview"]');
    // cancelled: still failed in the cage
    expect((await live()).failed).toBe(true);
    await waitVisible('[data-testid="setup-cage-failure"]');
  });

  it("confirming reruns this setup outside the cage", async () => {
    await browser.execute(() => {
      const b = [...document.querySelectorAll('[data-testid="setup-cage-failure"] button')]
        .find(x => (x as HTMLElement).innerText.includes("Rerun setup uncaged")) as HTMLElement;
      b.click();
    });
    await waitVisible('[data-testid="confirm-ok"]');
    await clickPresent('[data-testid="confirm-ok"]');
    // the rerun ran uncaged, so its spawn cleared the cage mark; it fails
    // again (exit 3) under the plain banner
    await browser.waitUntil(async () => { const r = await live(); return !!r?.failed && r.cage === undefined; },
      { timeout: 20_000, timeoutMsg: "the uncaged rerun never ran" });
    expect(await browser.execute(() => !!document.querySelector('[data-testid="setup-cage-failure"]'))).toBe(false);
  });

  it("a setup Rust refused to start says so, and offers the same way out", async () => {
    await mark({ cage: "refused", failed: true });
    await waitVisible('[data-testid="setup-cage-failure"]');
    expect(await textOf('[data-testid="setup-cage-failure"]')).toContain("Setup did not run: an agent created this task");
  });
});
