import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataDir } from "../../wdio.conf.js";
import { clickWhenVisible, dismissOverlays, pointerDrag, requireTermicApi, rmTree, snap, textOf, waitForAppShell, waitForText, waitForTextGone, waitGone, waitVisible } from "../helpers";

describe("settings reorder drags", () => {
  after(async () => {
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  describe("prompt library", () => {
    let original: string[] = [];

    const domOrder = () =>
      browser.execute(
        () =>
          [...document.querySelectorAll("[data-prompt-id]")].map(
            (e) => (e as HTMLElement).dataset.promptId as string,
          ),
      );
    const grip = (id: string) => `[data-prompt-id="${id}"] [title="Drag to reorder"]`;

    before(async () => {
      await waitForAppShell();
      await requireTermicApi();
      await dismissOverlays();
      await browser.execute(() =>
        window.__termic!.useApp.getState().openSettings("prompts"),
      );
      await waitVisible("[data-prompt-id]");
      original = (await browser.execute(() =>
        window.__termic!.usePromptLibrary.getState().prompts.map((p: any) => p.id as string),
      )) as string[];
    });

    after(async () => {
      // Put the library back exactly as found (the order lives in the
      // profile's localStorage, so a drift would leak into later runs).
      await browser.execute((ids) => {
        // Re-read the store each pass: every reorder rewrites the list, so a
        // snapshot taken once would compute the second index against a list
        // that no longer exists.
        for (let to = 0; to < ids.length; to++) {
          const st = window.__termic!.usePromptLibrary.getState();
          const from = st.prompts.findIndex((p: any) => p.id === ids[to]);
          if (from !== to && from >= 0) st.reorderPrompts(from, to);
        }
      }, original);
    });

    it("reorders prompts by dragging the grip handle", async () => {
      const before = (await domOrder()) as string[];
      expect(before.length).toBeGreaterThan(1);

      // Carry the second prompt above the first.
      await pointerDrag(grip(before[1]), `[data-prompt-id="${before[0]}"]`, { land: "top" });
      await browser.waitUntil(
        async () => ((await domOrder()) as string[])[0] === before[1],
        { timeout: 8_000, timeoutMsg: "dragging the grip did not reorder the prompts" },
      );
      // A reorder, not a duplication or a drop.
      const after = (await domOrder()) as string[];
      expect(after.length).toBe(before.length);
      expect(after[1]).toBe(before[0]);
      // ...and it reached the store that persists it, not just the DOM.
      const stored = (await browser.execute(() =>
        window.__termic!.usePromptLibrary.getState().prompts.map((p: any) => p.id as string),
      )) as string[];
      expect(stored[0]).toBe(before[1]);
      await snap("prompt-reorder.png");
    });

    it("a grip click without movement leaves the order alone", async () => {
      const before = (await domOrder()) as string[];
      await browser.execute((sel) => {
        const el = document.querySelector(sel) as HTMLElement;
        const opts = { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" } as any;
        el.dispatchEvent(new PointerEvent("pointerdown", opts));
        el.dispatchEvent(new PointerEvent("pointerup", opts));
      }, grip(before[1]));
      expect(await domOrder()).toEqual(before);
    });
  });

  describe("agent pills", () => {
    let original: string[] = [];

    const agentIds = () =>
      browser.execute(() =>
        window
          .__termic!.useApp.getState()
          .agents.map((a: any) => a.id as string),
      );
    const pill = (id: string) => `[data-agent-id="${id}"]`;

    /** The page debounces its write by 500ms and shows "Saved" when it lands.
     *  Restoring before that fires would be undone by the pending save — which
     *  is how an earlier version of this spec left the shared profile with the
     *  pills still swapped. */
    const waitForSaved = () =>
      browser.waitUntil(
        () =>
          browser.execute(() =>
            document.body.innerText.includes("Saved"),
          ),
        { timeout: 8_000, timeoutMsg: "the agents page never confirmed its save" },
      );

    before(async () => {
      await waitForAppShell();
      await requireTermicApi();
      await dismissOverlays();
      await browser.execute(() =>
        window.__termic!.useApp.getState().openSettings("agents"),
      );
      await waitVisible('[data-agent-id][data-kind="agent"]');
      original = (await agentIds()) as string[];
    });

    after(async () => {
      // Restore the exact order and persist it, so the shared profile ends the
      // run byte-identical to how it started. The drag's own debounced save
      // must have landed first (see waitForSaved), or it would overwrite this.
      await browser.execute(async (ids) => {
        const app = window.__termic!.useApp.getState();
        const byId = new Map(app.agents.map((a: any) => [a.id, a]));
        const restored = ids.map((i) => byId.get(i)).filter(Boolean);
        // Keep anything that appeared since the snapshot rather than deleting
        // it — this file is shared, and a dropped agent would outlive the run.
        const extras = app.agents.filter((a: any) => !ids.includes(a.id));
        await window.__termic!.ipc.agentsSave([...restored, ...extras]);
        await window.__termic!.useApp.getState().loadAll();
      }, original);
    });

    // A vertical list beside the card: a dozen agents no longer fit a
    // horizontal strip, so every one is stacked and the list never scrolls sideways.
    it("lists agents vertically beside the card", async () => {
      const layout = await browser.execute(() => {
        const strip = document.querySelector('[data-testid="agents-strip"]') as HTMLElement;
        const pills = [...strip.querySelectorAll<HTMLElement>("[data-agent-id]")].map(p => p.getBoundingClientRect());
        const card = document.querySelector("[data-agent-card]")!.getBoundingClientRect();
        return {
          count: pills.length,
          sameLeft: pills.every(r => Math.abs(r.left - pills[0].left) < 1),
          descending: pills.every((r, i) => i === 0 || r.top > pills[i - 1].top),
          sideways: strip.scrollWidth > strip.clientWidth + 1,
          cardRightOfList: card.left >= strip.getBoundingClientRect().right,
        };
      });
      expect(layout.count).toBeGreaterThan(1);
      expect(layout).toEqual({ ...layout, sameLeft: true, descending: true, sideways: false, cardRightOfList: true });
      await snap("agents-vertical-list.png");
    });

    it("reorders agent pills within their kind", async () => {
      const kindOrder = (await browser.execute(() =>
        [...document.querySelectorAll('[data-agent-id][data-kind="agent"]')].map(
          (e) => (e as HTMLElement).dataset.agentId as string,
        ),
      )) as string[];
      expect(kindOrder.length).toBeGreaterThan(1);

      // The list is vertical: to move up, land on the target's top edge.
      await pointerDrag(pill(kindOrder[1]), pill(kindOrder[0]), { land: "top" });
      await browser.waitUntil(
        async () => {
          const ids = (await agentIds()) as string[];
          return ids.indexOf(kindOrder[1]) < ids.indexOf(kindOrder[0]);
        },
        { timeout: 8_000, timeoutMsg: "dragging an agent pill did not reorder the strip" },
      );
      // Every agent is still there — a move, not a drop.
      expect(((await agentIds()) as string[]).slice().sort()).toEqual(original.slice().sort());
      // The reorder is persisted, not just in memory.
      await waitForSaved();
      await snap("agent-reorder.png");
    });
  });
});

// Every built-in agent ships as DATA (`default_agents()` in lib.rs) but needs
// two hand-written frontend pieces to look like itself: a `case` in
// `CliIcon` and an entry in `CLI_BRAND_COLOR`. Miss either and the agent still
// works, so nothing fails, it just draws the generic terminal chevron in an
// untinted grey. That is the exact seam a new built-in is added through, so
// this walks the registry rather than naming agents: adding one to Rust and
// forgetting its icon fails here.
describe("every built-in agent renders as itself", () => {
  const builtinIds = () =>
    browser.execute(() =>
      window.__termic!.useApp.getState().agents
        .filter((a: any) => a.builtin && (a.kind ?? "agent") === "agent")
        .map((a: any) => a.id as string),
    ) as Promise<string[]>;

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    await browser.execute(() =>
      window.__termic!.useApp.getState().openSettings("agents"),
    );
    await waitVisible('[data-agent-id][data-kind="agent"]');
  });

  after(async () => {
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("gives each one a pill with its own brand mark, not the fallback glyph", async () => {
    const ids = await builtinIds();
    // The seeded profile's settings.json predates several built-ins, so this
    // also proves load_settings_inner still merges new ones in on upgrade
    // rather than only seeding them on a fresh install.
    expect(ids.length).toBeGreaterThan(1);

    const missing = (await browser.execute(
      (wanted: string[]) =>
        wanted.filter((id) => !document.querySelector(`[data-agent-id="${id}"]`)),
      ids,
    )) as string[];
    expect(missing).toEqual([]);

    // `data-cli-icon="fallback"` is set only by CliIcon's default branch, so
    // its presence inside a pill IS the missing-case bug.
    const fallbacks = (await browser.execute(
      (wanted: string[]) =>
        wanted.filter((id) => !!document.querySelector(
          `[data-agent-id="${id}"] [data-cli-icon="fallback"]`)),
      ids,
    )) as string[];
    expect(fallbacks).toEqual([]);

    // And the tint: an id with no CLI_BRAND_COLOR entry falls back to
    // fg-dim, which is what an unstyled brand icon looks like.
    const untinted = (await browser.execute(
      (wanted: string[]) =>
        wanted.filter((id) => {
          const el = document.querySelector(`[data-agent-id="${id}"] [data-icon-id]`);
          return !el || !(el as HTMLElement).className.includes(`--color-cli-${id}`);
        }),
      ids,
    )) as string[];
    expect(untinted).toEqual([]);
  });

  it("mounts the picked agent's card with the command it will actually spawn", async () => {
    const ids = await builtinIds();
    // Walk them all: only the ACTIVE agent's card is mounted, so a built-in
    // whose card throws on a field the others do not set is invisible until
    // someone clicks it.
    for (const id of ids) {
      await browser.execute((a) => {
        const p = document.querySelector(`[data-agent-id="${a}"]`) as HTMLElement | null;
        if (!p) throw new Error(`no agent pill for ${a}`);
        p.click();
      }, id);
      await browser.waitUntil(
        async () => (await browser.execute(
          (a) => !!document.querySelector(`[data-agent-card="${a}"]`), id,
        )) as boolean,
        { timeout: 8_000, timeoutMsg: `the ${id} card never mounted` },
      );
      // The card is the only place the spawn command is editable, so what it
      // must show is the registry's own value. Matched against the store
      // rather than a hardcoded string, so this stays true for an agent
      // whose display name and binary differ (Antigravity / `agy`).
      const shown = (await browser.execute((a) => {
        const app = window.__termic!.useApp.getState();
        const want = app.agents.find((x: any) => x.id === a)?.command ?? "";
        const card = document.querySelector(`[data-agent-card="${a}"]`) as HTMLElement | null;
        const values = [...(card?.querySelectorAll("input") ?? [])]
          .map((i) => (i as HTMLInputElement).value);
        return { want, hasCommandField: !!card?.innerText.includes("Command"), values };
      }, id)) as { want: string; hasCommandField: boolean; values: string[] };
      // Compared as objects carrying `id`, so a failure inside the loop says
      // WHICH built-in broke. A bare boolean assertion here reports only
      // "expected false to be true" and leaves you rerunning to find out.
      expect({ id, command: shown.want.length > 0 }).toEqual({ id, command: true });
      expect({ id, commandField: shown.hasCommandField }).toEqual({ id, commandField: true });
      expect({ id, shows: shown.values.includes(shown.want) })
        .toEqual({ id, shows: true });
    }
  });
});

// A project's Default CLI is a stored agent id, and the agent registry it
// names is edited on another page entirely (reordered, renamed, removed). The
// three tests here pin the contract between the two: the settings control
// shows what is SAVED (a <select> whose value matches no <option> gets
// silently re-pointed at the first one by React, which made the page claim a
// default the project was never set to), and a registry edit either leaves the
// saved value alone or carries it along.
describe("project default CLI vs the agent registry", () => {
  let projectId: string;
  let originalDefault = "";
  let originalAgents: string[] = [];

  const agentIds = () =>
    browser.execute(() =>
      window.__termic!.useApp.getState().agents.map((a: any) => a.id as string),
    ) as Promise<string[]>;

  const storedDefault = () =>
    browser.execute(
      (id) => window.__termic!.useApp.getState()
        .projects.find((p: any) => p.id === id)?.default_cli ?? null,
      projectId,
    ) as Promise<string | null>;

  const setDefault = (cli: string) =>
    browser.execute(async (id, value) => {
      const app = window.__termic!.useApp.getState();
      const p = app.projects.find((x: any) => x.id === id);
      await window.__termic!.ipc.projectUpdate({ ...p, default_cli: value });
      await window.__termic!.useApp.getState().loadAll();
    }, projectId, cli);

  /** Open the project page's More sub-tab, where Default CLI lives. */
  const openMore = async () => {
    await browser.execute(
      (id) => window.__termic!.useApp.getState().openSettings("repositories", id),
      projectId,
    );
    await waitVisible('[data-repo-tab="advanced"]');
    await clickWhenVisible('[data-repo-tab="advanced"]');
    await browser.waitUntil(
      async () => (await browser.execute(
        () => document.body.innerText.includes("Default CLI"),
      )) as boolean,
      { timeout: 8_000, timeoutMsg: "the More tab never rendered Default CLI" },
    );
  };

  /** The Default CLI <select> is the only one on the page offering "shell". */
  const cliSelect = () =>
    browser.execute(() => {
      const sel = [...document.querySelectorAll("select")].find(
        (s) => [...(s as HTMLSelectElement).options].some((o) => o.value === "shell"),
      ) as HTMLSelectElement | undefined;
      return sel
        ? { value: sel.value, label: sel.selectedOptions[0]?.textContent ?? "" }
        : null;
    }) as Promise<{ value: string; label: string } | null>;

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    projectId = (await browser.execute(() =>
      window.__termic!.useApp.getState()
        .projects.find((p: any) => p.name === "fixture-repo").id as string,
    )) as string;
    originalDefault = (await storedDefault()) ?? "claude";
    originalAgents = await agentIds();
  });

  after(async () => {
    // Leave the project page on its landing sub-tab and shut the overlay:
    // RepositorySection keeps its sub-tab while the same project stays
    // selected, so a spec that opens this project next would otherwise find
    // itself on More instead of Scripts.
    await browser.execute(() => {
      (document.querySelector('[data-repo-tab="scripts"]') as HTMLElement | null)?.click();
      window.__termic!.useApp.getState().closeSettings();
    });
    // Shared profile: put both sides back, registry order included.
    await browser.execute(async (ids, id, def) => {
      const app = window.__termic!.useApp.getState();
      const byId = new Map(app.agents.map((a: any) => [a.id, a]));
      const restored = ids
        .filter((i: string) => !i.startsWith("rename"))
        .map((i: string) => byId.get(i))
        .filter(Boolean);
      await window.__termic!.ipc.agentsSave(restored);
      const p = window.__termic!.useApp.getState().projects.find((x: any) => x.id === id);
      await window.__termic!.ipc.projectUpdate({ ...p, default_cli: def });
      await window.__termic!.useApp.getState().loadAll();
    }, originalAgents, projectId, originalDefault);
  });

  it("shows the saved agent even when the registry no longer offers it", async () => {
    await setDefault("ghost-agent");
    await openMore();
    const sel = await cliSelect();
    expect(sel?.value).toBe("ghost-agent");
    expect(sel?.label).toContain("not in your agents list");
    // Reading the page must not have rewritten what it was reading.
    expect(await storedDefault()).toBe("ghost-agent");
  });

  it("keeps the saved default when the agent strip is reordered", async () => {
    const ids = await agentIds();
    const last = ids[ids.length - 1];
    await setDefault(last);

    await browser.execute(() => window.__termic!.useApp.getState().openSettings("agents"));
    await waitVisible('[data-agent-id][data-kind="agent"]');
    const strip = (await browser.execute(() =>
      [...document.querySelectorAll('[data-agent-id][data-kind="agent"]')].map(
        (e) => (e as HTMLElement).dataset.agentId as string,
      ),
    )) as string[];
    await pointerDrag(
      `[data-agent-id="${strip[strip.length - 1]}"]`,
      `[data-agent-id="${strip[0]}"]`,
      { land: "top" },
    );
    await browser.waitUntil(
      async () => (await agentIds())[0] === strip[strip.length - 1],
      { timeout: 8_000, timeoutMsg: "the drag never reordered the strip" },
    );

    expect(await storedDefault()).toBe(last);
    await openMore();
    expect((await cliSelect())?.value).toBe(last);
  });

  it("carries the default along when its agent is renamed", async () => {
    // Settings closed BEFORE the save: an Agents page still open from the
    // case above holds its own copy of the list and writes it back on its
    // debounced save, over an agent saved underneath it. Failed this way on
    // all three CI runners in one run; reopened afterwards, the page mounts
    // on the saved list.
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await waitForTextGone("Close settings");
    // And past its pending save: the page writes its copy 500 ms after an
    // edit (AgentsSection's `mutate`), and the timer outlives the page.
    await browser.pause(1_000);
    // A custom agent, since built-ins can't be renamed (their id is fixed).
    await browser.execute(async () => {
      const app = window.__termic!.useApp.getState();
      const fresh = {
        id: "rename-me", display_name: "Rename me", command: "true", args: [],
        icon_id: "lucide:terminal", color: "#9aa0a6", builtin: false,
        capabilities: { yolo_args: [], runtime_yolo_command: "" },
        sandbox_allowed_paths: [],
      };
      // Drop any leftover from an interrupted earlier run: the commit is a
      // no-op when the id it would mint is already taken, so a stray
      // "renamed-agent" in the shared profile would quietly pass this test.
      const keep = app.agents.filter((a: any) => !a.id.startsWith("rename"));
      await window.__termic!.ipc.agentsSave([...keep, fresh]);
      await window.__termic!.useApp.getState().loadAll();
    });
    await setDefault("rename-me");

    await browser.execute(() => window.__termic!.useApp.getState().openSettings("agents"));
    await waitVisible('[data-agent-id="rename-me"]');
    await clickWhenVisible('[data-agent-id="rename-me"]');
    await waitVisible('[data-agent-card="rename-me"] input');
    // The card's name input is what mints the id: type a new name, blur.
    await browser.execute(() => {
      const input = document.querySelector(
        '[data-agent-card="rename-me"] input',
      ) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value",
      )!.set!;
      setter.call(input, "Renamed agent");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Blur in a separate round trip: the commit reads the name off the
    // re-rendered card, so blurring inside the same tick as the input event
    // would commit the name the card still had. Focus immediately before it,
    // too: blur() fires nothing on an element that does not have focus.
    await browser.waitUntil(
      async () => (await browser.execute(() => (document.querySelector(
        '[data-agent-card="rename-me"] input',
      ) as HTMLInputElement | null)?.value === "Renamed agent")) as boolean,
      { timeout: 4_000, timeoutMsg: "the agent name input never took the new name" },
    );
    const blurred = await browser.execute(() => {
      const input = document.querySelector(
        '[data-agent-card="rename-me"] input',
      ) as HTMLInputElement;
      input.focus();
      const focused = document.activeElement === input;
      input.blur();
      return focused;
    });
    expect(blurred).toBe(true);

    // The registry keeps the new id (the repoint must not reload the page's
    // own un-saved edit out from under it) ...
    await browser.waitUntil(
      async () => ((await agentIds()) as string[]).includes("renamed-agent"),
      { timeout: 8_000, timeoutMsg: "the rename never reached the registry" },
    );
    // ... and the project that was pinned to the old id follows it.
    await browser.waitUntil(
      async () => (await storedDefault()) === "renamed-agent",
      { timeout: 8_000, timeoutMsg: "the project default did not follow the rename" },
    );
    // Let the page's own debounced write land before after() restores the
    // registry, or the pending save would put the renamed agent back on disk
    // for whatever spec runs next (the agent-pill spec above hit this too).
    await browser.waitUntil(
      async () => (await browser.execute(
        () => document.body.innerText.includes("Saved"),
      )) as boolean,
      { timeout: 8_000, timeoutMsg: "the agents page never confirmed its save" },
    );

    await openMore();
    const sel = await cliSelect();
    expect(sel?.value).toBe("renamed-agent");
    expect(sel?.label).toBe("Renamed agent");
  });
});

// Extra named ports (GH #196): the Repo Settings field writes the personal
// (projects.json) list — the fixture repo has no .termic.yaml, so the
// storage target auto-defaults to Personal — and flags invalid/reserved
// names inline. Port ALLOCATION from this list is covered in task.e2e.ts.
describe("extra named ports settings", () => {
  let projectId: string;

  const typePorts = (value: string) =>
    browser.execute((v) => {
      const input = document.querySelector(
        '[data-testid="extra-named-ports-input"]',
      ) as HTMLTextAreaElement;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype, "value",
      )!.set!;
      setter.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
  const stored = () =>
    browser.execute(
      (id) => window.__termic!.useApp.getState()
        .projects.find((p: any) => p.id === id)?.extra_named_ports ?? null,
      projectId,
    );

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    projectId = await browser.execute(() =>
      window.__termic!.useApp.getState()
        .projects.find((p: any) => p.name === "fixture-repo").id as string,
    );
  });

  after(async () => {
    // Reset the personal list so later spec files see a clean project.
    await browser.execute(async (id) => {
      const t = window.__termic!;
      const p = t.useApp.getState().projects.find((x: any) => x.id === id);
      await t.ipc.projectUpdate({ ...p, extra_named_ports: [] });
      await t.useApp.getState().loadAll();
    }, projectId);
  });

  it("persists typed names to the personal list", async () => {
    await browser.execute(
      (id) => window.__termic!.useApp.getState().openSettings("repositories", id),
      projectId,
    );
    await waitVisible('[data-testid="extra-named-ports-input"]');
    await typePorts("API_PORT\nDB_PORT");
    // The field autosaves (500ms debounce) into projects.json. 20s, not 8:
    // the Windows runner once missed 8s on 1.25.4's commit and passed on a
    // rerun, with nothing in the save path changed.
    await browser.waitUntil(
      async () => JSON.stringify(await stored()) === JSON.stringify(["API_PORT", "DB_PORT"]),
      { timeout: 20_000, timeoutMsg: "typed port names never autosaved to the project" },
    );
    await snap("extra-named-ports.png");
  });

  it("warns on invalid and reserved names and keeps them out of the saved list", async () => {
    await typePorts("API_PORT\n2BAD\nPATH");
    await waitVisible('[data-testid="extra-named-ports-warning"]');
    const warning = await browser.execute(
      () => document.querySelector('[data-testid="extra-named-ports-warning"]')!.textContent,
    );
    expect(warning).toContain("2BAD");
    expect(warning).toContain("PATH");
    // The raw lines still save (the freeze at task create drops them);
    // the warning is the user-facing signal. Valid name stays present.
    await browser.waitUntil(
      async () => ((await stored()) ?? []).includes("API_PORT"),
      { timeout: 8_000, timeoutMsg: "valid name missing from the saved list" },
    );
    await snap("extra-named-ports-warning.png");
  });
});

// Which browser opens preview URLs and terminal links (GH #245).
//
// The e2e binary RECORDS the argv instead of launching anything (see
// `open_external_url` / `open_url_default` in lib.rs): a suite that actually
// opened Chrome would put a browser window over the window under test on every
// run, and on CI there is no browser to open. The log is therefore the only
// surface that can show which browser was chosen — the visible outcome of this
// feature happens outside the app.
//
// `<default>` in the log means the OS-default path, i.e. the byte-identical
// code path that shipped before this setting existed.
describe("preview browser (GH #245)", () => {
  const browserLog = path.join(process.cwd(), ".e2e", "profile", "e2e-browser.log");
  const URL_WITH_QUERY = "http://localhost:4173/?a=1&b=2";
  let projectId!: string;

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    projectId = await browser.execute(
      () => window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo").id,
    );
    // Close Settings before touching the project. RepositorySection holds a
    // DRAFT of the whole project and debounce-saves it; left mounted from an
    // earlier describe, that pending write lands on top of the project this
    // spec just wrote and silently reverts preview_browser. It presented as
    // "the project override is ignored" on roughly one run in three.
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  after(async () => {
    rmSync(browserLog, { force: true });
    // Leave the profile as we found it: the global setting is shared with
    // every later spec file, and a stray browser command would redirect
    // their link opens too.
    await browser.execute(async () => {
      const t = window.__termic!;
      const s = await t.ipc.settingsLoad();
      await t.ipc.settingsSave({ ...s, preview_browser: "" });
      t.useApp.setState({ previewBrowser: "" });
    });
    await setProjectBrowser(undefined);
    // Close the Settings overlay this describe opened. The window is REUSED
    // across spec files, and an overlay left up covers the drop point of
    // every pointer drag in the next file: tabs-layout lost 8 tests to it,
    // none of which mention settings or browsers. See the e2e skill, "Drags".
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await dismissOverlays();
  });

  /** Recorded opens, newest last. Missing file = nothing opened yet. */
  const opens = async (): Promise<string[][]> => {
    try {
      return readFileSync(browserLog, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const clearLog = () => rmSync(browserLog, { force: true });

  /** The argv of the most recent open, waited for rather than slept on. The
   *  LAST line, not the first: an open from the previous case can still be
   *  landing when this one clears the log, and reading [0] would then assert
   *  against the wrong case's argv. */
  const nextOpen = async (): Promise<string[]> => {
    await browser.waitUntil(async () => (await opens()).length > 0, {
      timeout: 8_000, timeoutMsg: "nothing was recorded as opened",
    });
    const all = await opens();
    return all[all.length - 1];
  };

  const setGlobalBrowser = (cmd: string) =>
    browser.execute(async (c) => {
      const t = window.__termic!;
      const s = await t.ipc.settingsLoad();
      await t.ipc.settingsSave({ ...s, preview_browser: c });
      t.useApp.setState({ previewBrowser: c });
    }, cmd);

  const setProjectBrowser = (cmd: string | undefined) =>
    browser.execute(async (id, c, unset) => {
      const t = window.__termic!;
      const proj = t.useApp.getState().projects.find((p: any) => p.id === id);
      const next = { ...proj };
      if (unset) delete next.preview_browser; else next.preview_browser = c;
      await t.ipc.projectUpdate(next);
      await t.useApp.getState().loadAll();
    }, projectId, cmd ?? "", cmd === undefined).then(async () => {
      // Confirm the value survived. See the closeSettings note above: a
      // clobbered write is invisible until an assertion fails much later.
      await browser.waitUntil(async () => {
        const got = await browser.execute(
          (id) => window.__termic!.useApp.getState().projects.find((p: any) => p.id === id)?.preview_browser,
          projectId,
        );
        return cmd === undefined ? got === undefined || got === null : got === cmd;
      }, { timeout: 5_000, timeoutMsg: `project preview_browser never became ${JSON.stringify(cmd)}` });
    });

  /** Open a URL through the very helper both preview buttons and the two
   *  terminal link openers delegate to, so this exercises the real resolution
   *  path rather than a spec-local reimplementation of it. */
  const openThroughApp = (url: string) =>
    browser.execute(async (id, u) => {
      const t = window.__termic!;
      const st = t.useApp.getState();
      const proj = st.projects.find((p: any) => p.id === id);
      await t.previewBrowser.openWebUrlForProject(u, st.previewBrowser, proj);
    }, projectId, url);

  it("uses the OS default when no browser is configured", async () => {
    await setGlobalBrowser("");
    await setProjectBrowser(undefined);
    clearLog();
    await openThroughApp(URL_WITH_QUERY);
    expect(await nextOpen()).toEqual(["<default>", URL_WITH_QUERY]);
  });

  it("uses the app-wide browser command, with the URL appended", async () => {
    await setGlobalBrowser('open -a "Google Chrome"');
    await setProjectBrowser(undefined);
    clearLog();
    await openThroughApp(URL_WITH_QUERY);
    // Three argv entries: the quoted app name stays ONE argument, and the
    // query string is not split on its `&`.
    expect(await nextOpen()).toEqual(["open", "-a", "Google Chrome", URL_WITH_QUERY]);
  });

  it("lets a project override the app-wide browser", async () => {
    await setGlobalBrowser('open -a "Google Chrome"');
    await setProjectBrowser("firefox -P work");
    clearLog();
    await openThroughApp(URL_WITH_QUERY);
    expect(await nextOpen()).toEqual(["firefox", "-P", "work", URL_WITH_QUERY]);
  });

  it("lets a project force the OS default despite an app-wide browser", async () => {
    // The state a plain string could not express: empty on the project means
    // "system default here", NOT "inherit the global".
    await setGlobalBrowser('open -a "Google Chrome"');
    await setProjectBrowser("");
    clearLog();
    await openThroughApp(URL_WITH_QUERY);
    expect(await nextOpen()).toEqual(["<default>", URL_WITH_QUERY]);
  });

  it("falls back to the OS default rather than leaving the link dead", async () => {
    // An unparseable template (unterminated quote). A link that silently does
    // nothing is the exact complaint this feature exists to fix, so a broken
    // command must still open the page somewhere.
    await setGlobalBrowser('open -a "Google Chrome');
    await setProjectBrowser(undefined);
    clearLog();
    await openThroughApp(URL_WITH_QUERY);
    expect(await nextOpen()).toEqual(["<default>", URL_WITH_QUERY]);
  });

  it("substitutes {url} instead of appending it", async () => {
    await setGlobalBrowser("mybrowser {url} --tail");
    await setProjectBrowser(undefined);
    clearLog();
    await openThroughApp(URL_WITH_QUERY);
    expect(await nextOpen()).toEqual(["mybrowser", URL_WITH_QUERY, "--tail"]);
  });

  it("saves a browser command from the General settings page", async () => {
    await setGlobalBrowser("");
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    await waitVisible('[data-testid="general-browser-input"]');
    await browser.execute(() => {
      const el = document.querySelector('[data-testid="general-browser-input"]') as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(el, "open -a Safari");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickWhenVisible('[data-testid="general-browser-save"]');
    // Persisted to settings.json...
    await browser.waitUntil(
      async () => (await browser.execute(async () =>
        (await window.__termic!.ipc.settingsLoad()).preview_browser)) === "open -a Safari",
      { timeout: 8_000, timeoutMsg: "the browser command never reached settings.json" },
    );
    // ...and written through to the store, which is what terminal link
    // clicks read. Without this an open tab keeps using the old browser
    // until the app restarts.
    expect(await browser.execute(() => window.__termic!.useApp.getState().previewBrowser))
      .toBe("open -a Safari");
    await snap("preview-browser-general.png");
  });

  it("rejects a launcher that is not installed", async () => {
    await browser.execute(() => {
      const el = document.querySelector('[data-testid="general-browser-input"]') as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(el, "termic-no-such-browser-xyz");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Debounced validation (400ms), waited for as a condition.
    await waitVisible('[data-testid="general-browser-error"]');
    const msg = await browser.execute(
      () => document.querySelector('[data-testid="general-browser-error"]')!.textContent,
    );
    expect(msg).toContain("termic-no-such-browser-xyz");
    await snap("preview-browser-invalid.png");
  });
});

// Docker Sandbox → Command preview.
//
// The task sandbox dialog has had a per-task preview since Docker mode
// shipped; this is the same answer while you are still CONFIGURING the image,
// before any task is on Docker. It matters because it is rendered by Rust
// through the very `build_spec` / `render_argv` a real spawn uses, against a
// placeholder task, so it cannot drift into a comforting fiction. The agent's
// own command is appended, so the tail of the argv is what runs in the
// container.
//
// Needs no Docker daemon: an unbuilt image renders as a placeholder tag and
// everything else (mounts, env, hardening flags) is computed, not probed.
describe("docker command preview", () => {
  let wasEnabled: boolean | null = null;

  const setEnabled = (v: boolean) => browser.execute(async (on) => {
    const t = window.__termic!;
    const s = await t.ipc.settingsLoad();
    await t.ipc.settingsSave({ ...s, docker_sandbox_enabled: on });
  }, v);

  after(async () => {
    // Restore the fixture: leaving Docker on would put Docker UI in front of
    // every later spec that opens a sandbox dialog.
    if (wasEnabled !== null) await setEnabled(wasEnabled);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("renders the real docker run argv, agent command included", async () => {
    await waitForAppShell();
    await requireTermicApi();
    wasEnabled = await browser.execute(async () =>
      (await window.__termic!.ipc.settingsLoad()).docker_sandbox_enabled ?? false) as boolean;
    await setEnabled(true);

    await browser.execute(() => window.__termic!.useApp.getState().openSettings("docker"));
    await waitForText("Enable Docker sandbox");
    // By test id, not text: the toggle's textContent carries its hint line
    // too, so an exact-text match never hits it.
    await clickWhenVisible('[data-testid="docker-preview-toggle"]');

    const argv = await browser.waitUntil(async () => {
      const t = await browser.execute(() =>
        document.querySelector('[data-testid="docker-preview-argv"]')?.textContent ?? "");
      return t && t.trim() ? t : false;
    }, { timeoutMsg: "the command preview never rendered" }) as string;

    // The shape a reader is checking for: it is a `docker run`, the container
    // is hardened, and the agent's own command is on the end. Asserting the
    // whole argv would pin every flag and break on any unrelated addition.
    expect(argv).toContain("docker");
    expect(argv).toContain("run");
    expect(argv).toContain("--cap-drop");
    // The placeholder worktree, proving this is the task-less variant rather
    // than a real task's paths leaking into a settings page.
    expect(argv).toContain("/path/to/your/task-worktree");
  });

  it("mounts the Dockerfile editor only while its section is open", async () => {
    // Collapsed by default, and not merely hidden: CodeMirror plus a dynamic
    // import of the dockerfile grammar used to mount on every visit to this
    // page for a section most visits never open. The reopen half matters as
    // much as the collapse - the init effect bails when a view already
    // exists, so a destroy that did not clear the ref would leave the second
    // open with an empty box and no way back short of leaving the page.
    const editors = () => browser.execute(() =>
      document.querySelectorAll(".cm-content").length);
    expect(await editors()).toBe(0);

    // One control, in the Image row: it answers "is this still the shipped
    // file?" and opens the editor directly underneath. There used to be a
    // second toggle in a section further down, which is exactly the split
    // this replaced.
    await clickWhenVisible('[data-testid="docker-dockerfile-status"]');
    await browser.waitUntil(async () => (await editors()) > 0,
      { timeoutMsg: "the Dockerfile editor never mounted after expanding" });
    // Its real content, not an empty box swapped in a tick later.
    const text = await browser.execute(() =>
      document.querySelector(".cm-content")?.textContent ?? "");
    expect(text).toContain("FROM");

    await clickWhenVisible('[data-testid="docker-dockerfile-status"]');
    await browser.waitUntil(async () => (await editors()) === 0,
      { timeoutMsg: "the editor stayed mounted after collapsing" });

    await clickWhenVisible('[data-testid="docker-dockerfile-status"]');
    await browser.waitUntil(async () => (await editors()) > 0,
      { timeoutMsg: "the editor did not come back on a second open" });
    await clickWhenVisible('[data-testid="docker-dockerfile-status"]');
  });

  it("wires the shared gh / glab / az login into every container", async () => {
    // The forge CLIs are only useful if their config dir survives `--rm`,
    // and the preview is the one place that claim is checkable without
    // running a container. Asserted through the real argv rather than the
    // Rust unit test alone, because the mount has to reach the spawn path,
    // not just build_spec.
    const argv = await browser.execute(() =>
      document.querySelector('[data-testid="docker-preview-argv"]')?.textContent ?? "");
    expect(argv).toContain("/root/.config/gh");
    expect(argv).toContain("/root/.config/glab-cli");
    expect(argv).toContain("/root/.azure");
    expect(argv).toContain("GH_CONFIG_DIR=/root/.config/gh");
    expect(argv).toContain("GLAB_CONFIG_DIR=/root/.config/glab-cli");
    expect(argv).toContain("AZURE_CONFIG_DIR=/root/.azure");
    // Shared, not per-agent: the host side is docker-forge, never the
    // docker-agents/<agent> tree the config-dir mounts use.
    expect(argv).toContain("docker-forge");
    // And never the user's own gh login, which on macOS is a Keychain entry
    // anyway (so the mount would hand the container an unauthenticated gh)
    // and which Seatbelt hard-denies.
    expect(argv).not.toContain("/.config/gh:/root/.config/gh");
  });

  it("re-renders for the agent picked, not just the first one", async () => {
    const agents = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="docker-preview-agent"] option')]
        .map(o => (o as HTMLOptionElement).value)
        .filter(Boolean));
    // Nothing to switch between on a profile with a single agent; the
    // picker's own behaviour is what this case exists for.
    if (agents.length < 1) return;

    const first = await browser.execute(() =>
      document.querySelector('[data-testid="docker-preview-argv"]')?.textContent ?? "");
    await browser.execute((id) => {
      const sel = document.querySelector('[data-testid="docker-preview-agent"]') as HTMLSelectElement;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
      setter.call(sel, id);
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }, agents[agents.length - 1]);

    // Either the argv changes (different agent command / config mount) or it
    // legitimately matches; what must NOT happen is the panel going blank.
    await browser.waitUntil(async () => {
      const t = await browser.execute(() =>
        document.querySelector('[data-testid="docker-preview-argv"]')?.textContent ?? "");
      return !!t && t.trim().length > 0;
    }, { timeoutMsg: "the preview blanked after switching agent" });

    expect(first.trim().length).toBeGreaterThan(0);
  });
});


// Agent hooks (#269): the one place termic writes into a file the USER owns.
// The install/remove round trip is asserted against the file on disk, because
// a writer that eats someone's hand-written hooks is the failure that matters
// and no badge would show it.
//
// `TERMIC_E2E_AGENT_HOME` (wdio.conf.ts, honoured only by the e2e-feature
// binary) points that write at the throwaway profile, so a run never touches
// the developer's real ~/.claude/settings.json.
describe("agent hooks", () => {
  const settingsPath = `${dataDir}/.claude/settings.json`;
  const scriptDir = `${dataDir}/.claude/termic-hooks`;
  // Deliberately not alphabetical, and with a hook of the user's own: both are
  // things a careless writer destroys.
  const userConfig = `{
  "model": "opus",
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/usr/local/bin/my-own-hook"
          }
        ]
      }
    ]
  },
  "alwaysThinkingEnabled": true
}
`;

  // The Agent hooks block renders NOTHING unless a supported agent CLI is
  // actually on PATH (`present.filter(supported)` in AgentHooksBlock), and CI
  // installs none: no claude, no grok, no agy, no opencode. The fixture's
  // `fakeagent` cannot stand in, because it is deliberately not one of the four
  // and the row test below asserts it is absent.
  //
  // So the spec was asserting on whatever the runner happened to have, and
  // failed with `text never appeared: Agent hooks` whenever it had nothing.
  // Same message every time, but not every run, which reads as flake and is
  // really an environment dependency.
  //
  // Seed the detection this block reads instead. Detection itself is covered by
  // its own specs; what is under test here is what the block DOES with a
  // detected, supported agent, and that must not depend on the machine.
  let savedClis: unknown;
  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    savedClis = await browser.execute(() => window.__termic!.useApp.getState().detectedClis);
  });
  // Put it back: the store is shared with every spec after this one, and a
  // claude that does not exist would make them assert against a phantom agent.
  after(async () => {
    await browser.execute((prev) => {
      window.__termic!.useApp.setState({ detectedClis: prev as never });
    }, savedClis);
  });

  it("merges into the user's config and restores it byte-for-byte", async () => {
    await waitForAppShell();
    await requireTermicApi();
    mkdirSync(`${dataDir}/.claude`, { recursive: true });
    writeFileSync(settingsPath, userConfig);

    const after = await browser.execute(async () =>
      await window.__termic!.invoke("agent_hooks_install", { agentId: "claude" }));
    expect((after as { host: { installed: boolean } }).host.installed).toBe(true);

    const merged = JSON.parse(readFileSync(settingsPath, "utf8"));
    // Ours landed...
    expect(merged.hooks.PermissionRequest[0].hooks[0].command).toContain("termic-hooks");
    // ...and nothing of theirs moved.
    expect(merged.hooks.Stop[0].hooks[0].command).toBe("/usr/local/bin/my-own-hook");
    expect(merged.model).toBe("opus");
    expect(merged.alwaysThinkingEnabled).toBe(true);
    // The usage status line lands in the same write (GH #277). It is claimed
    // only because this fixture leaves the slot empty; a user with their own
    // status line keeps it, which `merge_statusline`'s Rust tests cover.
    expect(merged.statusLine.command).toContain("termic-hooks");
    expect(merged.statusLine.type).toBe("command");
    // Key ORDER survives too: serde_json sorts by default, which silently
    // rewrites a config the user hand-ordered. The user's own three keep both
    // their order and their position, and ours is APPENDED after them rather
    // than sorted into the middle of a config they hand-wrote.
    expect(Object.keys(merged)).toEqual([
      "model", "hooks", "alwaysThinkingEnabled", "statusLine",
    ]);

    // The script is executable, or claude cannot run it and the hook is inert.
    // One script per signal, named for what it reports. claude registers only
    // attention, since its terminal already gets working and done right.
    expect(existsSync(`${scriptDir}/attention.sh`)).toBe(true);
    // Windows has no mode bits: Git Bash runs the script by its path.
    if (process.platform !== "win32") expect(statSync(`${scriptDir}/attention.sh`).mode & 0o111).toBeGreaterThan(0);

    await browser.execute(async () =>
      await window.__termic!.invoke("agent_hooks_remove", { agentId: "claude" }));

    // Byte for byte, statusLine included: removal has to hand back a slot it
    // borrowed, or uninstalling leaves a config pointing at a script that is
    // no longer there.
    expect(readFileSync(settingsPath, "utf8")).toBe(userConfig);
    expect(existsSync(scriptDir)).toBe(false);
    rmSync(`${dataDir}/.claude`, { recursive: true, force: true, maxRetries: 10 });
  });

  // Only claude's hooks run on Windows so far (docs/windows.md).
  (process.platform === "win32" ? it.skip : it)("installs into devin's config.json and restores it byte-for-byte", async () => {
    // devin is the one agent whose settings_rel is `config.json` rather than
    // `settings.json`: same claude-shaped `hooks` merge, different file. The
    // user's own keys (here `devin.org_id`) must survive the round trip.
    const devinDir = `${dataDir}/.config/devin`;
    const devinConfig = `${devinDir}/config.json`;
    const devinScripts = `${devinDir}/termic-hooks`;
    const userDevinConfig = `{
  "devin": { "org_id": "org-e2e" },
  "theme_mode": "dark"
}
`;
    mkdirSync(devinDir, { recursive: true });
    writeFileSync(devinConfig, userDevinConfig);

    const after = await browser.execute(async () =>
      await window.__termic!.invoke("agent_hooks_install", { agentId: "devin" }));
    expect((after as { host: { installed: boolean } }).host.installed).toBe(true);

    const merged = JSON.parse(readFileSync(devinConfig, "utf8"));
    expect(merged.hooks.SessionStart[0].hooks[0].command).toContain("termic-hooks");
    expect(merged.hooks.PermissionRequest[0].hooks[0].command).toContain("termic-hooks");
    expect(merged.devin.org_id).toBe("org-e2e");
    expect(merged.theme_mode).toBe("dark");
    expect(existsSync(`${devinScripts}/ready.sh`)).toBe(true);

    await browser.execute(async () =>
      await window.__termic!.invoke("agent_hooks_remove", { agentId: "devin" }));
    expect(readFileSync(devinConfig, "utf8")).toBe(userDevinConfig);
    expect(existsSync(devinScripts)).toBe(false);
    rmTree(devinDir, { bestEffort: true });
  });

  // opencode's install is two files: the module opencode 1 and 2 both load,
  // and opencode 2's TUI plugin, which opencode 2 finds only as a DIRECTORY
  // under plugins/ (docs/agent-hooks.md "opencode 2"). Both go on install,
  // both go on remove, and a plugin of the user's beside them stays.
  (process.platform === "win32" ? it.skip : it)("installs opencode's module and its opencode 2 TUI plugin, and removes only those", async () => {
    const st = await browser.execute(async () =>
      await window.__termic!.invoke("agent_hooks_status", { agentId: "opencode" }));
    const mod = (st as { host: { settings_path: string } }).host.settings_path;
    expect(mod.endsWith("/plugins/termic.js")).toBe(true);
    const plugins = mod.slice(0, -"/termic.js".length);
    const tuiDir = `${plugins}/termic`;
    const theirs = `${plugins}/mine.js`;
    mkdirSync(plugins, { recursive: true });
    writeFileSync(theirs, "export default {};\n");

    const after = await browser.execute(async () =>
      await window.__termic!.invoke("agent_hooks_install", { agentId: "opencode" }));
    expect((after as { host: { installed: boolean } }).host.installed).toBe(true);
    // One default export for both loaders, no named one.
    const body = readFileSync(mod, "utf8");
    expect(body).toContain('export default { id: "termic", server: TermicStatus, setup() {} };');
    expect(body).not.toContain("export const");
    expect(readFileSync(`${tuiDir}/tui.js`, "utf8")).toContain("termic agent hook for opencode 2");

    await browser.execute(async () =>
      await window.__termic!.invoke("agent_hooks_remove", { agentId: "opencode" }));
    expect(existsSync(mod)).toBe(false);
    expect(existsSync(tuiDir)).toBe(false);
    expect(readFileSync(theirs, "utf8")).toBe("export default {};\n");
    rmTree(plugins, { bestEffort: true });
  });

  it("refuses a malformed config rather than clobbering it", async () => {
    mkdirSync(`${dataDir}/.claude`, { recursive: true });
    writeFileSync(settingsPath, "{ this is not json");

    const err = await browser.execute(async () => {
      try {
        await window.__termic!.invoke("agent_hooks_install", { agentId: "claude" });
        return null;
      } catch (e) { return String(e); }
    });
    expect(err).toBeTruthy();
    // Untouched: a config we could not parse is a config we must not rewrite.
    expect(readFileSync(settingsPath, "utf8")).toBe("{ this is not json");
    rmSync(`${dataDir}/.claude`, { recursive: true, force: true, maxRetries: 10 });
  });

  it("shows an honest per-agent row instead of pretending every agent is wired", async () => {
    // Agents, not Notifications: it writes into an agent's own config and
    // changes how that agent reports state, so it belongs where agents are
    // configured. Notifications keeps a pointer, since its indicators are
    // downstream of what this decides.
    await browser.execute(() =>
      window.__termic!.useApp.getState().openSettings("agents"));
    // Reproduce the CI condition first, so this spec verifies its own
    // mechanism on any machine. With no supported agent detected the block
    // renders nothing (`present.filter(supported)` is empty), which is exactly
    // the state that made this fail on a runner with no agent CLI installed
    // while passing on every developer laptop that has claude.
    // Re-applied on every poll, for the same reason the seed below is: the
    // startup `refreshClis()` spawns a login shell to resolve PATH and lands
    // whenever it lands, so a single clear before this wait is simply
    // overwritten by a detection that finished a moment later. Clearing once
    // and waiting passed on a warm machine and failed on a cold runner, which
    // is the only place the detection is slow enough to land inside the wait.
    await browser.waitUntil(async () => {
      await browser.execute(() => window.__termic!.useApp.setState({ detectedClis: {} }));
      return await browser.execute(() => !document.body.innerText.includes("Agent hooks"));
    }, { timeout: 15_000, timeoutMsg: "the hooks block never went away with no agent detected" });
    // Seeded on every poll, not once. `refreshClis()` is fired at startup and
    // resolves asynchronously - it spawns a login shell to resolve PATH, which
    // is slow on a cold runner - and lands with `set({ detectedClis })`, so a
    // single seed before this point is simply overwritten by a detection that
    // finds nothing. Re-applying until the block renders survives whichever
    // async writer wins, and costs nothing once it has.
    await browser.waitUntil(
      () => browser.execute(() => {
        const store = window.__termic!.useApp;
        if (!store.getState().detectedClis.claude?.found) {
          store.setState({
            detectedClis: {
              claude: { name: "claude", found: true, path: "/usr/bin/claude", version: "e2e" },
            },
          });
        }
        return document.body.innerText.includes("Agent hooks");
      }),
      { timeout: 20_000, timeoutMsg: "Agent hooks block never rendered with a seeded agent" },
    );
    // Collapsed by default: expanded, this pushed the per-agent tabs (the
    // reason anyone opens the page) below the fold behind two paragraphs of
    // protocol detail.
    // Clicked until it opens: the block re-renders as the seeded detection
    // lands, and a click on the node it replaces changes nothing.
    await browser.waitUntil(() => browser.execute(() => {
      const t = document.querySelector('[data-testid="agent-hooks-toggle"]') as HTMLElement | null;
      const w = window as any;
      // At most one click a second, so a slow re-render is never clicked
      // shut again.
      if (t?.getAttribute("aria-expanded") !== "true" && Date.now() - (w.__e2eHooksClick ?? 0) > 1000) {
        w.__e2eHooksClick = Date.now();
        t?.click();
      }
      return t?.getAttribute("aria-expanded") === "true";
    }), { timeout: 10_000, interval: 300, timeoutMsg: "the Agent hooks block never expanded" });
    // Only agents that can actually be wired get a row. An agent the installer
    // cannot help ("not supported yet", "not needed, its terminal already
    // reports this") is a row you can do nothing with, and there were more of
    // those than real ones. fakeagent is seeded and detected and is NOT one of
    // the four, so it must be absent rather than present-and-useless.
    await waitVisible('[data-testid="agent-hooks-toggle"][aria-expanded="true"]');
    const rows = await browser.execute(() => document.body.innerText);
    expect(rows).not.toContain("not supported yet");
    // The collapsed row's coverage summary. `5 of 5` and `3 of 5` are the same
    // dim grey sentence apart from one digit, so the state is carried by
    // colour and an icon and pinned here as `data-state` rather than by
    // asserting a class name. On a scratch profile nothing is installed, which
    // is the third state and deliberately NOT a warning: an untouched install
    // has done nothing wrong, so it gets the invitation and no icon.
    const summary = await browser.execute(() => {
      const el = document.querySelector('[data-testid="agent-hooks-summary"]');
      return el ? { state: el.getAttribute("data-state"), text: el.textContent, icons: el.querySelectorAll("svg").length } : null;
    });
    expect(summary).not.toBeNull();
    expect(summary!.state).toBe("none");
    expect(summary!.text).toContain("Let agents report their own state");
    expect(summary!.icons).toBe(0);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });
});

// Cloning an agent, end to end through the real UI and the real save path.
//
// A clone used to be a full COPY taken once, which is a snapshot that rots:
// when a vendor renames a flag the built-in entry moves with the app and every
// clone keeps the old value forever. It had already happened, a clone carrying
// the parent's literal $HOME/.claude sandbox paths while its own config lived
// elsewhere, so the cage denied it its own login.
//
// Only the FUNCTIONAL half is asserted here: what gets stored, what resolves,
// and what the two buttons do. The banner, the badge and the placeholders are
// wording, and a spec that pinned those would break on every copy edit while
// catching nothing.
describe("cloned agents inherit rather than copy", () => {
  let cloneId: string | null = null;

  const agentIds = () => browser.execute(() =>
    window.__termic!.useApp.getState().agents.map((a: { id: string }) => a.id));
  const record = (id: string) => browser.execute((i) =>
    window.__termic!.useApp.getState().agents.find((a: { id: string }) => a.id === i) ?? null, id);

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("agents"));
    await waitVisible('[data-agent-id][data-kind="agent"]');
  });

  after(async () => {
    // The profile is shared across this file, so a clone left behind would
    // outlive the run and show up in someone else's assertions.
    if (!cloneId) return;
    await browser.execute(async (id) => {
      const app = window.__termic!.useApp.getState();
      await window.__termic!.ipc.agentsSave(
        app.agents.filter((a: { id: string }) => a.id !== id));
      await window.__termic!.useApp.getState().loadAll();
    }, cloneId);
  });

  it("stores ONLY identity, so every other field resolves through the parent", async () => {
    const before = (await agentIds()) as string[];
    await browser.execute(() => {
      const card = document.querySelector('[data-agent-card="claude"]');
      (card?.querySelector('[data-testid="clone-agent"]') as HTMLElement | null)?.click();
    });
    await browser.waitUntil(async () => ((await agentIds()) as string[]).length > before.length, {
      timeout: 10_000, timeoutMsg: "cloning claude never added an agent",
    });
    cloneId = ((await agentIds()) as string[]).find(i => !before.includes(i))!;
    // The panel mirrors the clone into the store at once but writes it to disk
    // on a 500ms debounce. Moving on before that lands lets the pending save
    // overwrite the next case's agentsSave with the clone's original fields,
    // so the override is gone from disk and the remounted panel never offers
    // a reset. Reproduced locally by reading settings_load after the write.
    await browser.waitUntil(() => browser.execute(async (id) => {
      const s = await window.__termic!.invoke("settings_load") as { agents: { id: string }[] };
      return s.agents.some(a => a.id === id);
    }, cloneId), { timeout: 10_000, timeoutMsg: "the clone never reached disk" });

    const stored = await record(cloneId) as Record<string, unknown>;
    expect(stored.extends).toBe("claude");
    // The whole point: a snapshot is NOT taken. These stay empty and are
    // answered by the parent at read time.
    expect(stored.command).toBe("");
    expect(stored.args).toEqual([]);
    expect(stored.icon_id).toBe("");
    expect(stored.sandbox_allowed_paths ?? []).toEqual([]);

    // And the inheritance is VISIBLE, which is the half a user notices: the
    // clone's pill draws its parent's brand icon even though its own
    // `icon_id` is empty. Reported as "the icon was lost" when this read the
    // field raw.
    const iconOf = (id: string) => browser.execute((i) => (document.querySelector(
      `[data-agent-id="${i}"] [data-icon-id]`) as HTMLElement | null)?.dataset.iconId ?? null, id);
    await browser.waitUntil(async () => (await iconOf(cloneId!)) !== null,
      { timeout: 10_000, timeoutMsg: "the clone never appeared in the agent strip" });
    expect(await iconOf(cloneId!)).toBe(await iconOf("claude"));
  });

  it("keeps an override, and follows the parent on every field it did not", async () => {
    await browser.execute((id) => {
      const app = window.__termic!.useApp.getState();
      const next = app.agents.map((a: { id: string }) =>
        a.id === id ? { ...a, args: ["--mine"] } : a);
      return window.__termic!.ipc.agentsSave(next).then(() => app.loadAll());
    }, cloneId!);

    const stored = await record(cloneId!) as Record<string, unknown>;
    expect(stored.args).toEqual(["--mine"]);
    // Overriding ONE field must not freeze the rest, which is the same rot one
    // level down: `command` stays empty, so it still resolves to the parent.
    expect(stored.command).toBe("");
    // Still visibly a claude agent.
    const iconOf = (id: string) => browser.execute((i) => (document.querySelector(
      `[data-agent-id="${i}"] [data-icon-id]`) as HTMLElement | null)?.dataset.iconId ?? null, id);
    expect(await iconOf(cloneId!)).toBe(await iconOf("claude"));
  });

  it("the reset button clears every override and keeps identity", async () => {
    // The agents panel keeps its OWN loaded copy of the registry, so the
    // previous test's write through ipc.agentsSave is invisible to it until it
    // remounts. Navigating away and back is the remount; without it the reset
    // button never renders (overrideCount is stale at 0) and the failure reads
    // as "reset did nothing".
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    // Wait for the panel to actually GO before asking for it back: two store
    // writes back to back can land in one render, and then nothing remounts.
    // (The reset button going missing in CI was the clone's debounced save,
    // handled in the first case.)
    await browser.waitUntil(
      () => browser.execute(() => !document.querySelector('[data-agent-id][data-kind="agent"]')),
      { timeout: 10_000, timeoutMsg: "the agents panel never unmounted, so it cannot have reloaded" });
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("agents"));
    await waitVisible('[data-agent-id][data-kind="agent"]');

    // Only the SELECTED agent renders a card, so the clone's pill has to be
    // clicked first. Without that the button simply is not in the DOM, which
    // looks exactly like a reset that did nothing. Clicked until the card is
    // there: the panel's load is async, and a click that lands before it
    // settles selects a pill the load then replaces.
    const RESET = `[data-agent-card="${cloneId}"] [data-testid="reset-overrides"]`;
    await browser.waitUntil(() => browser.execute((id, sel) => {
      if (document.querySelector(sel)) return true;
      (document.querySelector(`[data-agent-id="${id}"]`) as HTMLElement | null)?.click();
      return false;
    }, cloneId!, RESET), { timeout: 15_000, timeoutMsg: `never became visible: ${RESET}` });
    await browser.execute((id) => {
      const card = document.querySelector(`[data-agent-card="${id}"]`);
      (card?.querySelector('[data-testid="reset-overrides"]') as HTMLElement | null)?.click();
    }, cloneId!);

    await browser.waitUntil(async () => {
      const a = await record(cloneId!) as Record<string, unknown> | null;
      return !!a && (a.args as unknown[]).length === 0;
    }, { timeout: 10_000, timeoutMsg: "reset never cleared the override" });

    const after = await record(cloneId!) as Record<string, unknown>;
    // Identity survives: this is the escape hatch for a clone made before
    // agents inherited, not a way to delete it.
    expect(after.id).toBe(cloneId);
    expect(after.extends).toBe("claude");
    expect(after.args).toEqual([]);
    expect(after.command).toBe("");
  });
});


// "Install hooks for every agent": one switch, visible without expanding the
// block, persisted in settings.json, and wiring every supported agent on PATH.
// The seeded fake clones (fakeclaude, fakegrok, ...) are on PATH everywhere
// because their command is an absolute script path, so this does not depend
// on what the runner has installed. Installs land in the throwaway profile
// (`TERMIC_E2E_AGENT_HOME`), never a real config.
describe("install hooks for every agent", () => {
  // The agent the re-wire cases take apart. Only claude's hooks run on
  // Windows so far (docs/windows.md), so there it is the claude clone.
  const REWIRE = process.platform === "win32" ? "fakeclaude" : "fakegrok";
  const status = (id: string) => browser.execute(async (a) =>
    (await window.__termic!.invoke("agent_hooks_status", { agentId: a })).host.installed as boolean, id);
  const removeAll = () => browser.execute(async () => {
    const t = window.__termic!;
    await t.invoke("agent_hooks_auto_set", { on: false });
    for (const a of t.useApp.getState().agents) {
      try { await t.invoke("agent_hooks_remove", { agentId: a.id }); } catch { /* unsupported */ }
    }
    await t.useApp.getState().refreshAgentHooks();
  });

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await removeAll();
  });
  after(async () => {
    await removeAll();
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await dismissOverlays();
  });

  it("wires every supported agent from one switch, without expanding the block", async () => {
    expect(await status(REWIRE)).toBe(false);
    expect(await status("fakeclaude")).toBe(false);
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("agents"));
    await waitVisible('[data-testid="agent-hooks-auto"] [role="switch"]');
    // Collapsed: the switch is reachable without opening the list.
    expect(await browser.execute(() =>
      document.querySelector('[data-testid="agent-hooks-toggle"]')?.getAttribute("aria-expanded"))).toBe("false");
    await clickWhenVisible('[data-testid="agent-hooks-auto"] [role="switch"]');
    await browser.waitUntil(async () => (await status(REWIRE)) && (await status("fakeclaude")),
      { timeout: 30_000, timeoutMsg: "turning the switch on did not install hooks for every agent" });
    // An agent that is not a hooks target (the plain fixture agent) is left alone.
    expect(await status("fakeagent")).toBe(false);
    // Persisted, not a view state.
    expect(await browser.execute(() => window.__termic!.invoke("agent_hooks_auto_get"))).toBe(true);
    const notInstalled = () => browser.execute(async () => {
      const t = window.__termic!;
      const found = t.useApp.getState().detectedClis as Record<string, { found: boolean }>;
      const out: string[] = [];
      for (const a of t.useApp.getState().agents) {
        if (!found[a.id]?.found) continue;
        // codex hooks only count once codex itself has TRUSTED them, which
        // takes a real `codex app-server` to compute the hashes. A runner with
        // no codex installed can never get there, so a codex-based agent is
        // not part of what this case can assert (its trust path has its own
        // ignored live test, codex_hooks_install_is_trusted_by_codex...).
        if ((a.extends ?? a.id) === "codex") continue;
        const st = await t.invoke("agent_hooks_status", { agentId: a.id });
        if (st.supported && !st.host.installed) out.push(`${a.id}: ${st.host.error ?? "not installed"}`);
      }
      return out;
    });
    let missing: string[] = [];
    await browser.waitUntil(async () => (missing = await notInstalled()).length === 0,
      { timeout: 30_000, timeoutMsg: `not every detected agent got hooks: ${JSON.stringify(missing)}` })
      .catch(() => { throw new Error(`not every detected agent got hooks: ${JSON.stringify(missing)}`); });
    // And the block says so, without a reload. Any count past zero: codex's
    // row depends on a real codex being installed (see above), so "complete"
    // is machine-dependent while "installed" is not.
    await browser.waitUntil(async () => await browser.execute(() =>
      document.querySelector('[data-testid="agent-hooks-summary"]')?.getAttribute("data-state") !== "none"),
      { timeout: 10_000, timeoutMsg: "the summary never showed the installed hooks" });
    await snap("agent-hooks-install-all.png");
  });

  it("re-wires an agent whose hooks went missing on the next sync", async () => {
    // The "new agent" case, driven the way it happens: an agent with no hooks
    // while the setting is on gets them on the next sync (boot, or the page).
    await browser.execute(async (a) => {
      await window.__termic!.invoke("agent_hooks_remove", { agentId: a });
    }, REWIRE);
    expect(await status(REWIRE)).toBe(false);
    const wired = await browser.execute(() => window.__termic!.invoke("agent_hooks_sync")) as string[];
    // Asserted on the agent's STATUS, not on which id the sync names: a clone
    // that relocates nothing shares its base's config dir, so the sync wires
    // it through whichever of the two it reaches first (`grok` here).
    expect(wired.length).toBeGreaterThan(0);
    expect(await status(REWIRE)).toBe(true);
  });

  it("keeps what is installed when turned off", async () => {
    await clickWhenVisible('[data-testid="agent-hooks-auto"] [role="switch"]');
    await browser.waitUntil(async () =>
      (await browser.execute(() => window.__termic!.invoke("agent_hooks_auto_get"))) === false,
      { timeout: 10_000, timeoutMsg: "the switch never turned off" });
    expect(await status(REWIRE)).toBe(true);
    // And a sync with it off installs nothing new.
    await browser.execute(async (a) => {
      await window.__termic!.invoke("agent_hooks_remove", { agentId: a });
    }, REWIRE);
    await browser.execute(() => window.__termic!.invoke("agent_hooks_sync"));
    expect(await status(REWIRE)).toBe(false);
  });
});

// The card's "Agent state" section: ONE place that says where an agent's state
// comes from, with the terminal patterns filed under it as live or as a
// fallback. It replaced "Work-done detection", four regex fields that looked
// live whether or not hooks had made them dormant, while the hooks themselves
// were installed from a table above the tabs that never mentioned them.
//
// Driven on the seeded fake clones for the same reason as the block above:
// they are on PATH on every runner, and installs land in the throwaway profile.
describe("agent state section", () => {
  const HOOKED = "fakeclaude";
  const PLAIN = "fakeagent";
  const card = (id: string, rest = "") => `[data-agent-card="${id}"] ${rest}`.trim();
  const source = (id: string) => card(id, '[data-testid="agent-state-source"]');
  const patterns = (id: string) => card(id, '[data-testid="agent-state-patterns-toggle"]');
  const openCard = async (id: string) => {
    await clickWhenVisible(`[data-agent-id="${id}"]`);
    await waitVisible(card(id, '[data-testid="agent-state"]'));
  };
  const sourceState = (id: string) => browser.execute(
    (sel) => document.querySelector(sel)?.getAttribute("data-state") ?? null, source(id));
  const waitSource = (id: string, want: string) => browser.waitUntil(
    async () => (await sourceState(id)) === want,
    { timeout: 20_000, timeoutMsg: `${id}'s source never read "${want}"` },
  ).catch(async () => { throw new Error(`${id}'s source never read "${want}", it reads "${await sourceState(id)}"`); });
  const patternsView = (id: string) => browser.execute((sel) => {
    const t = document.querySelector(sel);
    return {
      open: t?.getAttribute("aria-expanded"),
      role: t?.querySelector('[data-testid="agent-state-patterns-role"]')?.getAttribute("data-role"),
    };
  }, patterns(id));
  const hooksOn = (id: string) => browser.execute(async (a) =>
    (await window.__termic!.invoke("agent_hooks_status", { agentId: a })).host.installed as boolean, id);
  const clean = () => browser.execute(async () => {
    const t = window.__termic!;
    await t.invoke("agent_hooks_auto_set", { on: false });
    for (const a of t.useApp.getState().agents) {
      try { await t.invoke("agent_hooks_remove", { agentId: a.id }); } catch { /* unsupported */ }
    }
    await t.useApp.getState().refreshAgentHooks();
  });

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await dismissOverlays();
    await clean();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("agents"));
    await waitVisible('[data-agent-id][data-kind="agent"]');
  });
  after(async () => {
    await clean();
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await dismissOverlays();
  });

  it("recommends hooks on the card of an agent that could have them, with the patterns live", async () => {
    await openCard(HOOKED);
    await waitSource(HOOKED, "available");
    expect(await browser.execute(
      (sel) => !!document.querySelector(sel), card(HOOKED, '[data-testid="agent-state-install"]'))).toBe(true);
    // Guessing from the terminal means the patterns ARE the mechanism: open,
    // and said to be in use.
    expect(await patternsView(HOOKED)).toEqual({ open: "true", role: "live" });
    await snap("agent-state-available.png");
  });

  it("installs from the card, and the patterns fold away as a fallback", async () => {
    await clickWhenVisible(card(HOOKED, '[data-testid="agent-state-install"]'));
    await waitSource(HOOKED, "hooks");
    expect(await hooksOn(HOOKED)).toBe(true);
    // The whole point of the section: with hooks in, nothing may suggest the
    // regex fields are what is reading this agent.
    await browser.waitUntil(async () => (await patternsView(HOOKED)).open === "false",
      { timeout: 5_000, timeoutMsg: "the patterns stayed open after hooks were installed" });
    expect((await patternsView(HOOKED)).role).toBe("fallback");
    await snap("agent-state-hooks.png");

    // Still reachable: a fallback is folded, not removed, and says when it applies.
    await clickWhenVisible(patterns(HOOKED));
    await waitVisible(card(HOOKED, '[data-testid="agent-state-fallback-note"]'));
    await clickWhenVisible(patterns(HOOKED));
    await waitGone(card(HOOKED, '[data-testid="agent-state-fallback-note"]'));
  });

  it("counts the install in the block above the tabs without a reload", async () => {
    await browser.waitUntil(async () => await browser.execute(() =>
      document.querySelector('[data-testid="agent-hooks-summary"]')?.getAttribute("data-state") !== "none"),
      { timeout: 10_000, timeoutMsg: "the coverage summary never counted the card's install" });
    // And it no longer names this agent as one still read from the terminal.
    expect(await browser.execute((id) =>
      !!document.querySelector(`[data-testid="agent-hooks-gap-${id}"]`), HOOKED)).toBe(false);
  });

  it("removes from the card, back to a recommendation with the patterns open", async () => {
    await clickWhenVisible(card(HOOKED, '[data-testid="agent-state-remove"]'));
    await waitSource(HOOKED, "available");
    expect(await hooksOn(HOOKED)).toBe(false);
    await browser.waitUntil(async () => (await patternsView(HOOKED)).open === "true",
      { timeout: 5_000, timeoutMsg: "the patterns stayed folded after the hooks were removed" });
    expect((await patternsView(HOOKED)).role).toBe("live");
  });

  it("an agent with no hooks reads from the terminal, with nothing to install and no warning", async () => {
    await openCard(PLAIN);
    await waitSource(PLAIN, "terminal");
    expect(await browser.execute(
      (sel) => !!document.querySelector(sel), card(PLAIN, '[data-testid="agent-state-install"]'))).toBe(false);
    expect(await patternsView(PLAIN)).toEqual({ open: "true", role: "live" });
    await snap("agent-state-terminal.png");
  });

  it("the gap line above the tabs opens the card of the agent it names", async () => {
    // From another agent's tab, so the jump has something to do.
    const link = `[data-testid="agent-hooks-gap-${HOOKED}"]`;
    await waitVisible(link);
    await clickWhenVisible(link);
    await waitVisible(source(HOOKED));
    expect(await sourceState(HOOKED)).toBe("available");
  });

  it("switching state tracking off takes the source and the patterns with it", async () => {
    await openCard(PLAIN);
    const tracked = () => browser.execute(
      (sel) => document.querySelector(sel)?.getAttribute("data-tracked"), card(PLAIN, '[data-testid="agent-state"]'));
    expect(await tracked()).toBe("1");
    try {
      await clickWhenVisible(card(PLAIN, '[data-testid="agent-state-switch"]'));
      await browser.waitUntil(async () => (await tracked()) === "0",
        { timeout: 5_000, timeoutMsg: "the Agent state switch never turned off" });
      // Nothing left describing a machine that is not running.
      await waitGone(source(PLAIN));
      await waitGone(patterns(PLAIN));
      expect(await browser.execute((id) =>
        window.__termic!.useApp.getState().agents.find((a: any) => a.id === id)?.work_done, PLAIN)).toBe(false);
    } finally {
      if ((await tracked()) === "0") await clickWhenVisible(card(PLAIN, '[data-testid="agent-state-switch"]'));
    }
    await waitVisible(source(PLAIN));
  });
});

// The GitHub API budget: a top-bar pill that appears ONLY while background
// GitHub polling is paused, and the Settings > General block with the
// numbers. No fixture repo talks to GitHub, so the ledger is seeded through
// the store's mirror (the Rust side is unit-tested in forge_rate.rs).
//
// The mirror is HELD on the seed for the whole describe: the app inherits
// this machine's `gh` login, so the launch probe, the block's own probe and
// any real `gh` call feed the real ledger, whose events would replace the
// seed mid-case (a flake) and put the machine's real hostnames into the
// screenshot (a leak, see CLAUDE.md "Fixtures"). The forge CLI status is
// held too, for the same reason: the block above the budget prints the
// signed-in `gh` account and its hosts. Cases: no pill with no pause; a
// pause shows the pill with its kind; the pill opens Settings scrolled to
// the block, which shows GitHub's window, termic's spend by feature and the
// pause, and no real account; a pause whose time has passed shows no pill.
describe("GitHub API budget", () => {
  const PILL = '[data-testid="forge-rate-pill"]';
  const BLOCK = '[data-testid="forge-rate-block"]';
  const host = (paused: null | { until: number; kind: string }) => ({
    host: "github.com",
    buckets: [
      {
        bucket: "graphql",
        window: { limit: 5000, remaining: 4512, used: 488, reset_at: Math.floor(Date.now() / 1000) + 1800 },
        spent: 42, estimated: 12, cap: 1000,
        by_feature: [
          { feature: "pr_status", cost: 30, estimated: 0 },
          { feature: "lists", cost: 12, estimated: 12 },
        ],
      },
      { bucket: "core", window: null, spent: 0, estimated: 0, cap: 300, by_feature: [] },
    ],
    paused,
  });
  // What `gh auth status` would say, in placeholders.
  const FORGES = [{
    id: "gh", provider: "github", found: true, path: "/usr/local/bin/gh", version: "2.60.0",
    authed: true, account: "alice", hosts: ["github.com", "ghe.acme.com"],
  }];
  // `refreshForges` is the only writer of `forges`, so swapping it for a
  // no-op holds them without touching usePr's setState (the PR store keeps
  // working for everything else).
  const holdForges = () =>
    browser.execute((forges) => {
      const w = window as unknown as { __forgesHeld?: { forges: unknown; refreshForges: unknown } };
      const pr = window.__termic!.usePr;
      if (!w.__forgesHeld) {
        const st = pr.getState();
        w.__forgesHeld = { forges: st.forges, refreshForges: st.refreshForges };
      }
      pr.setState({ forges, refreshForges: async () => {} });
    }, FORGES);
  const releaseForges = () =>
    browser.execute(() => {
      const w = window as unknown as { __forgesHeld?: { forges: unknown; refreshForges: unknown } };
      if (!w.__forgesHeld) return;
      window.__termic!.usePr.setState(w.__forgesHeld);
      delete w.__forgesHeld;
    });
  // Real writes (the event listener's, the block's refresh) go nowhere
  // while held; only `seed` writes, through the store's real setState.
  const seed = (paused: null | { until: number; kind: string }) =>
    browser.execute((h) => {
      const w = window as unknown as { __forgeRateHeld?: { set: (p: unknown) => void; refresh: unknown } };
      const store = window.__termic!.useForgeRate;
      if (!w.__forgeRateHeld) {
        w.__forgeRateHeld = { set: store.setState, refresh: store.getState().refresh };
        store.setState = () => {};
      }
      w.__forgeRateHeld.set({ hosts: [h], refresh: async () => {} });
    }, host(paused));
  const release = () =>
    browser.execute(() => {
      const w = window as unknown as { __forgeRateHeld?: { set: (p: unknown) => void; refresh: unknown } };
      const held = w.__forgeRateHeld;
      if (!held) return;
      window.__termic!.useForgeRate.setState = held.set;
      held.set({ hosts: [], refresh: held.refresh });
      delete w.__forgeRateHeld;
    });
  const inTenMinutes = () => Math.floor(Date.now() / 1000) + 600;

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    await holdForges();
  });
  after(async () => {
    await release();
    await releaseForges();
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await dismissOverlays();
  });

  it("shows no pill while nothing is paused", async () => {
    await seed(null);
    await waitGone(PILL);
  });

  it("shows the pill, with its kind, while background polling is paused", async () => {
    await seed({ until: inTenMinutes(), kind: "floor" });
    await waitVisible(PILL);
    expect(await browser.execute((s) => document.querySelector(s)?.getAttribute("data-kind"), PILL)).toBe("floor");
    expect(await textOf(PILL)).toContain("GitHub polling paused until");
    await snap("forge-rate-pill.png");
  });

  it("opens Settings on the budget block, with GitHub's window, termic's spend and the pause", async () => {
    await clickWhenVisible(PILL);
    await waitVisible(BLOCK);
    // Scrolled to: the block's top is on screen, not wherever General
    // happened to open.
    await browser.waitUntil(() => browser.execute((s) => {
      const r = document.querySelector(s)!.getBoundingClientRect();
      return r.top >= 0 && r.top < window.innerHeight;
    }, BLOCK), { timeout: 5000, timeoutMsg: "the budget block was never scrolled into view" });
    const text = await textOf(BLOCK);
    expect(text).toContain("4,512 of 5,000 left");
    expect(text).toContain("Termic this hour: 42 of 1,000");
    expect(text).toContain("(12 estimated)");
    expect(text).toContain("PR status 30");
    expect(text).toContain("Limit not reported yet");
    await waitVisible('[data-testid="forge-rate-paused"]');
    // The account line above the block is the placeholder, never the
    // machine's real `gh` login.
    const page = await browser.execute(() => document.body.innerText);
    expect(page).toContain("alice");
    await snap("forge-rate-settings.png");
  });

  it("shows no pill for a pause whose time has already passed", async () => {
    // A seed that is already over, not a visible pill expiring: the lift
    // timer that drops a live pill is unit-tested in forgeRate.test.ts.
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await seed({ until: Math.floor(Date.now() / 1000) - 5, kind: "limited" });
    await waitGone(PILL);
  });
});
