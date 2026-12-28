import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { dataDir } from "../../wdio.conf.js";
import { archiveTask, clearLanguagePref, clickPresent, clickWhenVisible, dismissOverlays, openTask, requireTermicApi, snap, textOf, waitForAppShell, waitForText, waitVisible } from "../helpers";


/** Click the [role="switch"] in the settings row whose label matches exactly.
 *  Toggle rows are label + switch inside one .justify-between wrapper
 *  (Controls.tsx / AppearanceSection.tsx, same markup). */
const clickToggleByLabel = (label: string) =>
  browser.execute((lbl) => {
    const labelEl = [...document.querySelectorAll("div")].find(
      (d) => d.textContent?.trim() === lbl,
    );
    const sw = labelEl
      ?.closest(".justify-between")
      ?.querySelector('[role="switch"]') as HTMLElement | null;
    if (!sw) throw new Error("toggle switch not found for: " + lbl);
    sw.click();
  }, label);

/** aria-checked of the switch in the settings row with this exact label. */
const ariaCheckedFor = (label: string) =>
  browser.execute((lbl) => {
    const labelEl = [...document.querySelectorAll("div")].find(
      (d) => d.textContent?.trim() === lbl,
    );
    return labelEl?.closest(".justify-between")
      ?.querySelector('[role="switch"]')?.getAttribute("aria-checked");
  }, label);

/** Click a segment of the renderer picker. Keyed off `data-renderer`, whose
 *  values are the pref values themselves, so copy edits to the visible labels
 *  cannot break the test the way matching on label text would. */
const selectRendererByValue = (value: "webgl" | "canvas" | "dom") =>
  browser.execute((v) => {
    const btn = document.querySelector(`[data-renderer="${v}"]`) as HTMLElement | null;
    if (!btn) throw new Error("renderer segment not found: " + v);
    btn.click();
  }, value);

// Settings/preferences subsystem. Guards that a real toggle in the Settings
// overlay flips the pref in the prefs store and the control reflects it.
describe("settings", () => {
  // The `workingIndicator` row, renamed when the marks got one switch
  // each (Settings -> Notifications, "Agent status marks").
  const LABEL = "Working";
  let original: boolean | undefined;

  after(async () => {
    // Restore the pref so repeated runs start from the same state (prefs
    // persist to the profile's settings.json).
    if (original === undefined) return;
    await browser.execute((v) => {
      window.__termic!.usePrefs.getState().setWorkingIndicator(v);
    }, original);
  });

  // Each switch draws the mark it governs, and the order is the model: every
  // mid-turn mark hangs off Working, so a user who turns that off does not
  // get a quieter ring in its place. The rows were four paragraphs
  // describing small circles before, which is the hardest way to answer
  // "which dot is that".
  it("shows one switch per mark, each drawing its own mark", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() =>
      window.__termic!.useApp.getState().openSettings("notifications"),
    );
    await waitForText("Agent status marks");

    const marks = await browser.execute(() => {
      const head = [...document.querySelectorAll("div")]
        .find(d => d.textContent?.trim() === "Agent status marks");
      const rows = head?.parentElement?.querySelectorAll('[data-testid="work-badge"]');
      return [...(rows ?? [])].map(el => (el as HTMLElement).dataset.workState);
    });
    expect(marks).toEqual(["working", "delegated", "partial", "done", "attention"]);
    await snap("settings-work-marks.png");
  });

  it("toggles a preference and it lands in the prefs store", async () => {
    await waitForAppShell();
    await requireTermicApi();

    // Open Settings -> Notifications, where the indicator toggles live since
    // General was split into per-domain pages.
    await browser.execute(() =>
      window.__termic!.useApp.getState().openSettings("notifications"),
    );
    await waitForText(LABEL);

    original = await browser.execute(
      () => window.__termic!.usePrefs.getState().workingIndicator,
    );

    // Click the actual toggle switch in that setting's row.
    await clickToggleByLabel(LABEL);

    // The prefs store must reflect the flip (poll, don't sleep).
    await browser.waitUntil(
      () =>
        browser.execute(
          (orig) =>
            window.__termic!.usePrefs.getState().workingIndicator !== orig,
          original,
        ),
      { timeout: 8_000, timeoutMsg: "workingIndicator pref never changed" },
    );

    // ...and the switch's aria-checked must agree with the new store value.
    const now = await browser.execute(
      () => window.__termic!.usePrefs.getState().workingIndicator,
    );
    const checked = await browser.execute((lbl) => {
      const labelEl = [...document.querySelectorAll("div")].find(
        (d) => d.textContent?.trim() === lbl,
      );
      return labelEl
        ?.closest(".justify-between")
        ?.querySelector('[role="switch"]')
        ?.getAttribute("aria-checked");
    }, LABEL);
    expect(checked).toBe(String(now));

    await snap("settings.png");
  });

  // Terminal history sharing is a per-spawn setting: Rust reads it once when
  // a shell starts, so the only thing the UI owns is the pref and its switch.
  // This pins both, and restores the default so the rest of the run (and the
  // next one, since the profile is shared) sees an untouched profile.
  // The app theme has a home in Settings, not only behind the sidebar footer's
  // palette button: on Linux that palette was reported closing the instant it
  // opened, which left no way to change the theme at all. A plain <select>
  // has no popup to lose.
  it("changes the app theme from Appearance > Interface", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("appearance"));
    await waitVisible('[data-appearance-tab="interface"]');
    await browser.execute(() =>
      (document.querySelector('[data-appearance-tab="interface"]') as HTMLElement).click());
    const SELECT = '[data-testid="settings-app-theme"]';
    await waitVisible(SELECT);
    await snap("settings-app-theme.png");

    const original = await browser.execute(() => window.__termic!.usePrefs.getState().themeMode);
    const target = original === "solarized" ? "cobalt" : "solarized";
    // Every built-in is listed, grouped by scheme like the palette.
    const options = await browser.execute((sel) =>
      [...(document.querySelector(sel) as HTMLSelectElement).options].map(o => o.value), SELECT);
    expect(options).toEqual(expect.arrayContaining(["auto", "light", "dark", "solarized", "cobalt"]));

    try {
      await browser.execute((sel, v) => {
        const el = document.querySelector(sel) as HTMLSelectElement;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, v);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }, SELECT, target);
      await browser.waitUntil(
        async () => (await browser.execute(() => window.__termic!.usePrefs.getState().themeMode)) === target,
        { timeout: 8_000, timeoutMsg: "picking a theme in Appearance never changed the theme" },
      );
      // What the user sees: the theme's class on the document.
      expect(await browser.execute((m) => document.documentElement.classList.contains(m), target)).toBe(true);
      // The select follows the store, so it reads the pick back.
      expect(await browser.execute((sel) =>
        (document.querySelector(sel) as HTMLSelectElement).value, SELECT)).toBe(target);
    } finally {
      await browser.execute((m) => window.__termic!.usePrefs.getState().setThemeMode(m), original);
    }
  });

  it("shares shell history across terminals from Appearance", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("appearance"));
    await waitVisible('[data-appearance-tab="terminal"]');
    // Appearance remembers the last sub-tab; this row lives on Terminal.
    await browser.execute(() =>
      (document.querySelector('[data-appearance-tab="terminal"]') as HTMLElement).click());

    const label = "Share shell history across terminals";
    await waitForText(label);
    const original = await browser.execute(
      () => window.__termic!.usePrefs.getState().shareShellHistory,
    );
    await clickToggleByLabel(label);
    await browser.waitUntil(
      () =>
        browser.execute(
          (o) => window.__termic!.usePrefs.getState().shareShellHistory !== o,
          original,
        ),
      { timeout: 8_000, timeoutMsg: "shareShellHistory pref never changed" },
    );
    const now = await browser.execute(
      () => window.__termic!.usePrefs.getState().shareShellHistory,
    );
    expect(await ariaCheckedFor(label)).toBe(String(now));

    // Restore through the control, not the store, so the switch is proven
    // to work in both directions.
    await clickToggleByLabel(label);
    await browser.waitUntil(
      () =>
        browser.execute(
          (o) => window.__termic!.usePrefs.getState().shareShellHistory === o,
          original,
        ),
      { timeout: 8_000, timeoutMsg: "shareShellHistory never restored" },
    );
    await snap("settings-share-shell-history.png");
  });
});

// The settings rail. General used to be an 18-block scroll; it is now split
// into General / Tasks / Notifications / Sandbox / CLI, with two settings
// rehomed into Appearance and Agents & Terminals. These cases pin each page
// to a control that lives ONLY there, so a section landing on the wrong rail
// item fails here instead of in a bug report.
describe("settings rail", () => {
  /** Snapshot for the GPU-toggle case below. The case restores in its own
   *  finally (so the NEXT case in this file never sees a flipped pref: the
   *  preview case asserts a canvas mounts, and the DOM renderer creates
   *  none); this after() is the backstop for the shared profile when the
   *  whole run dies mid-case. Same discipline as the signal-inspector
   *  snapshot. */
  let gpuOriginal: "webgl" | "canvas" | "dom" | undefined;
  /** Same discipline for the two editor-theme prefs: the case below writes
   *  both, and later specs in the run read the editor. */
  let editorThemeOriginals: { dark: string; light: string } | undefined;

  after(async () => {
    if (gpuOriginal !== undefined) {
      await browser.execute((v) => {
        window.__termic!.usePrefs.getState().setTerminalRenderer(v);
      }, gpuOriginal);
    }
    if (editorThemeOriginals) {
      await browser.execute((o) => {
        const p = window.__termic!.usePrefs.getState();
        p.setEditorThemeIdDark(o.dark);
        p.setEditorThemeIdLight(o.light);
      }, editorThemeOriginals);
    }
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  /** Click a rail item by its label. Not clickByText: the CLI item carries an
   *  "exp" badge inside the button, so its textContent is "CLIexp". Scoped to
   *  the settings rail, since the app's own sidebar is an <aside> too and sits
   *  in the DOM behind the overlay. */
  const clickRail = (label: string) =>
    browser.execute((l) => {
      const el = [
        ...document.querySelectorAll('[data-testid="settings-rail"] button'),
      ].find((b) => b.querySelector("span")?.textContent?.trim() === l);
      if (!el) throw new Error(`no rail item: ${l}`);
      (el as HTMLElement).click();
    }, label);

  /** Appearance's sub-tab strip (Editor / Terminal / Interface). */
  const clickAppearanceTab = (id: string) =>
    browser.execute((t) => {
      const el = document.querySelector(`[data-appearance-tab="${t}"]`);
      if (!el) throw new Error(`no appearance tab: ${t}`);
      (el as HTMLElement).click();
    }, id);

  /** Visible text of the content pane only, so a negative assertion can't be
   *  satisfied (or defeated) by the sidebar behind the overlay. */
  const paneText = () =>
    browser.execute(
      () =>
        (document.querySelector('[data-testid="settings-pane"]') as HTMLElement | null)
          ?.innerText ?? "",
    );

  // Rail order, top to bottom, each pinned to a control that lives ONLY on
  // that page. Band order is meaningful (opened-by-choice, set-once, then the
  // perimeter — see docs/ui.md), so the sequence is asserted, not just the
  // membership.
  const pages: Array<[string, string, string]> = [
    ["general", "General", "Repos directory"],
    ["appearance", "Appearance", "Terminal font"],
    ["agents", "Agents & Terminals", "Copy on select"],
    // MCP & CLI, right under Agents: how agents on this computer drive
    // Termic, one page. Its marker is the MCP master toggle, the tab it
    // opens on.
    ["cli", "MCP & CLI", "Enable MCP endpoint"],
    // Mobile (docs/remote.md): the phone app. Pair computers: other
    // computers on this network.
    ["mobile", "Mobile", "Enable mobile remote control"],
    ["remote", "Pair computers", "Share on this network"],
    // Servers: where a project's tasks run over SSH, its own page.
    ["servers", "Servers", "Add a server"],
    ["tasks", "Tasks", "Branch prefix"],
    ["notifications", "Notifications", "Desktop notifications"],
    ["prompts", "Prompts", "Prompts"],
    ["shortcuts", "Shortcuts", "Shortcuts"],
    // GH #280. Sits in the same band as Shortcuts, and its marker is the
    // DORMANT copy: the fixture profile has no profiles, which is the state
    // this page has to be reachable in (the sidebar footer lands here, and it
    // is where the first profile is made).
    ["profiles", "Profiles", "You have one setup, and no profiles yet."],
    // Config sync. Its marker is the never-synced note, which every state of
    // the page shows (the fixture profile is not connected).
    ["sync", "Sync", "Stays on this machine"],
    ["sandbox", "Sandbox", "Global sandbox defaults"],
    // The Add button renders only once settings have loaded, so it also
    // proves the page got past its loading state.
    ["secrets", "Secrets", "Add secret"],
    // Marker has to be above the master toggle: everything else on this
    // page renders only once Docker sandboxing is enabled, and the fixture
    // profile leaves it off.
    ["docker", "Docker Sandbox", "Enable Docker sandbox"],
  ];

  // The Linux AppImage's launcher entry. The e2e binary is normally NOT an
  // AppImage (no $APPIMAGE), so the row must be ABSENT, on every platform this
  // suite runs on including the Linux job.
  //
  // That is the assertion worth having: the feature writes into the user's
  // ~/.local/share, and a row offering to do that on a build where it cannot
  // work is how someone ends up with a desktop entry pointing at nothing. It
  // is gated on the environment, not on the OS, and this is what pins that.
  //
  // The suite CAN be pointed at a packaged e2e AppImage (TERMIC_E2E_BINARY,
  // see docs/e2e-tests.md), and then the premise flips: the row must be there
  // and must work. That is the second case, and the only place the feature
  // is driven for real.
  const packaged = (process.env.TERMIC_E2E_BINARY ?? "").endsWith(".AppImage");

  (packaged ? it.skip : it)("hides the desktop-entry row on a build that is not an AppImage", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    await waitForText("Repos directory");
    const state = await browser.execute(() => ({
      row: !!document.querySelector('[data-testid="desktop-entry-toggle"]'),
      block: !!document.querySelector("#setting-desktop-entry"),
    }));
    expect(state.row).toBe(false);
    expect(state.block).toBe(false);
    // And the backend agrees, rather than the row merely failing to render.
    const st = await browser.execute(async () => await window.__termic!.invoke("desktop_integration_status"));
    expect((st as { available: boolean }).available).toBe(false);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  (packaged ? it : it.skip)("on an AppImage, adds the desktop entry and removes it again", async () => {
    type Status = { available: boolean; integrated: boolean; appimage_path: string; desktop_path: string };
    const status = () => browser.execute(
      async () => await window.__termic!.invoke("desktop_integration_status"),
    ) as unknown as Promise<Status>;
    const TOGGLE = '[data-testid="desktop-entry-toggle"]';

    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    await waitVisible(TOGGLE);
    const before = await status();
    expect(before.available).toBe(true);
    expect(before.appimage_path).toBe(process.env.TERMIC_E2E_BINARY);
    // The run's own XDG data home (wdio.conf.ts), never the developer's
    // ~/.local/share: if this fails, do not click anything.
    expect(before.desktop_path.startsWith(path.join(dataDir, "xdg-data"))).toBe(true);
    expect(before.integrated).toBe(false);

    await browser.execute((sel) => (document.querySelector(sel) as HTMLElement).click(), TOGGLE);
    await browser.waitUntil(async () => (await status()).integrated, {
      timeout: 15_000, timeoutMsg: "adding the desktop entry never took",
    });
    const entry = readFileSync(before.desktop_path, "utf8");
    expect(entry).toContain(`Exec=${before.appimage_path} %u`);
    expect(entry).toContain("MimeType=x-scheme-handler/termic;");
    // What GNOME matches the window to; a mismatch here is the generic cog
    // in the dock (docs/gotchas.md, the AppImage environment entry).
    expect(entry).toContain("StartupWMClass=Termic");
    expect(entry).toContain("X-AppImage-Integrate=false");
    const icon = path.join(dataDir, "xdg-data", "icons/hicolor/256x256/apps", `${path.basename(before.desktop_path, ".desktop")}.png`);
    expect(existsSync(icon)).toBe(true);
    await snap("settings-desktop-entry-added.png");

    await browser.execute((sel) => (document.querySelector(sel) as HTMLElement).click(), TOGGLE);
    await browser.waitUntil(async () => !(await status()).integrated, {
      timeout: 15_000, timeoutMsg: "removing the desktop entry never took",
    });
    expect(existsSync(before.desktop_path)).toBe(false);
    expect(existsSync(icon)).toBe(false);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  // The bug that started the Linux pass, pinned where it lives: an AppImage's
  // own environment (LD_LIBRARY_PATH and friends, all pointing into its mount)
  // reaching the agents it spawns. Read from /proc, which is what the agent
  // really got, not what the app meant to give it.
  (packaged ? it : it.skip)("on an AppImage, an agent gets the host's environment and a CLI outside the mount", async () => {
    const id = await openTask("e2e-appimage-env");
    let env: Record<string, string> | null = null;
    await browser.waitUntil(() => {
      for (const pid of readdirSync("/proc").filter(n => /^[0-9]+$/.test(n))) {
        let raw: string;
        try { raw = readFileSync(`/proc/${pid}/environ`, "utf8"); } catch { continue; }
        if (!raw.includes(`TERMIC_TASK_ID=${id}`)) continue;
        env = Object.fromEntries(raw.split("\0").filter(Boolean).map(kv => {
          const i = kv.indexOf("=");
          return [kv.slice(0, i), kv.slice(i + 1)];
        }));
        return true;
      }
      return false;
    }, { timeout: 20_000, timeoutMsg: "no process carrying this task's id ever appeared" });
    const e = env!;
    // The app itself still has these (its WebKit helpers need them); a child
    // must not. Any value under an AppImage mount is ours, whatever its name.
    for (const k of ["LD_LIBRARY_PATH", "APPDIR", "APPIMAGE", "GTK_PATH", "GIO_EXTRA_MODULES", "PYTHONHOME", "GDK_BACKEND"]) {
      expect(e[k]).toBeUndefined();
    }
    const leaked = Object.entries(e).filter(([, v]) => /\/\.mount_/.test(v)).map(([k]) => k);
    expect(leaked).toEqual([]);
    // Hooks write here, so it had better be a real terminal device.
    expect(e.TERMIC_PTY).toMatch(/^\/dev\/pts\/[0-9]+$/);
    // The mount's path changes every launch and dies with the app; the CLI an
    // agent is handed must outlive both.
    expect(e.TERMIC_CLI).toBe(path.join(dataDir, "bin", "termic-cli"));
    expect(statSync(e.TERMIC_CLI).mode & 0o111).not.toBe(0);
    const help = execSync(`"${e.TERMIC_CLI}" --version`, { encoding: "utf8", env: { ...process.env, LD_LIBRARY_PATH: "" } });
    expect(help).toMatch(/[0-9]+\.[0-9]+\.[0-9]+/);
    await archiveTask(id);
  });

  describe("choosing a language server", () => {
    // The Django lesson made concrete: the fix for a server answering badly is
    // a DIFFERENT server, and until now the resolution order was ours alone.
    // This drives the picker the way a person does, and asserts the two things
    // that make it real: the choice is remembered, and it reaches the code
    // that resolves a binary.
    const openServers = async () => {
      // This describe can run first, so the shell and the bridge are not
      // somebody else's precondition.
      await waitForAppShell();
      await requireTermicApi();
      await browser.execute(() => window.__termic!.useApp.getState().openSettings("appearance"));
      // The tab control, not a label from one particular tab: Appearance
      // remembers which sub-tab was last open, so waiting for "Terminal font"
      // waits for a tab this page may not be showing.
      await waitVisible('[data-appearance-tab="editor"]');
      await browser.execute(() =>
        (document.querySelector('[data-appearance-tab="editor"]') as HTMLElement).click());
      await waitVisible('[data-testid="code-intel-settings"]');
      // TOGGLE, so clicking blindly closes it for the case that follows. The
      // list is collapsed by default and stays open once expanded, so this
      // clicks only when the catalog is not already on screen.
      const listed = async () => await browser.execute(() =>
        !!document.querySelector('[data-testid="lsp-catalog-python"]')) as boolean;
      if (!await listed()) {
        await browser.execute(() => {
          const el = document.querySelector('[data-testid="lsp-servers-toggle"]') as HTMLElement;
          el?.click();
        });
      }
      await waitVisible('[data-testid="lsp-catalog-python"]');
    };

    const chosen = () => browser.execute(() =>
      window.__termic!.usePrefs.getState().codeIntelServers) as Promise<Record<string, string>>;

    after(async () => {
      await browser.execute(() =>
        window.__termic!.usePrefs.getState().setCodeIntelServer("python", null));
    });

    it("starts on Automatic, which is termic's own order", async () => {
      await openServers();
      expect(await chosen()).toEqual({});
      const autoChecked = await browser.execute(() =>
        (document.querySelector('[data-testid="lsp-pick-python-auto"]') as HTMLInputElement)
          ?.checked);
      expect(autoChecked).toBe(true);
    });

    it("remembers a pick, and the resolver is told about it", async () => {
      await openServers();
      await browser.execute(() =>
        (document.querySelector('[data-testid="lsp-pick-python-ty"]') as HTMLElement).click());
      await browser.waitUntil(async () => (await chosen()).python === "ty", {
        timeout: 5_000, timeoutMsg: "the pick was not remembered",
      });

      // The half that matters: what the app asks Rust for. `lsp_offer`
      // answers about the process that would ACTUALLY start, so a pick that
      // never reached it would leave the chip naming one server while another
      // ran (rule 1 in docs/lsp.md).
      const offered = await browser.execute(async () =>
        await window.__termic!.invoke("lsp_offer", {
          root: window.__termic!.useApp.getState().projects[0]?.root_path,
          language: "python",
          preferred: "ty",
        })) as { exe: string | null };
      // Only assert the shape: whether ty is installed is this machine's
      // business, and a spec that needs it installed is a spec that fails on
      // somebody else's laptop.
      expect(offered).toHaveProperty("exe");
    });

    it("goes back to Automatic", async () => {
      await openServers();
      await browser.execute(() =>
        (document.querySelector('[data-testid="lsp-pick-python-auto"]') as HTMLElement).click());
      await browser.waitUntil(async () => (await chosen()).python === undefined, {
        timeout: 5_000, timeoutMsg: "clearing the pick did not stick",
      });
    });

    it("runs a command of your own, ahead of everything termic ships", async () => {
      // The escape hatch: a server we do not ship (pyright, jedi, a wrapper
      // script). It is the reason the catalog can stay a closed set.
      await openServers();
      // A REAL focus/blur. React maps onBlur to `focusout`, so a synthetic
      // "blur" event reaches nothing; the field commits on blur rather than
      // per keystroke because each write stops the running server.
      await browser.execute(() => {
        const el = document.querySelector('[data-testid="lsp-command-python"]') as HTMLInputElement;
        el.focus();
        el.value = "pyright-langserver --stdio";
        el.blur();
      });
      await browser.waitUntil(async () => {
        const cmds = await browser.execute(() =>
          window.__termic!.usePrefs.getState().codeIntelCommands) as Record<string, string>;
        return cmds.python === "pyright-langserver --stdio";
      }, { timeout: 5_000, timeoutMsg: "the command was not remembered" });

      // And it reaches resolution: lsp_offer answers about the process that
      // would actually start, so the command has to come back as the exe.
      const offered = await browser.execute(async () =>
        await window.__termic!.invoke("lsp_offer", {
          root: window.__termic!.useApp.getState().projects[0]?.root_path,
          language: "python",
          custom: "/usr/bin/true --stdio",
        })) as { exe: string | null };
      expect(offered.exe).toBe("/usr/bin/true");

      // Clearing it goes back to the servers above.
      await browser.execute(() => {
        const el = document.querySelector('[data-testid="lsp-command-python"]') as HTMLInputElement;
        el.focus();
        el.value = "";
        el.blur();
      });
      await browser.waitUntil(async () => {
        const cmds = await browser.execute(() =>
          window.__termic!.usePrefs.getState().codeIntelCommands) as Record<string, string>;
        return cmds.python === undefined;
      }, { timeout: 5_000, timeoutMsg: "clearing the command did not stick" });
    });

    it("lets a project override what the machine is set to", async () => {
      // "This repo needs pyright" is a narrower statement than "on this
      // machine I like zuban", so it wins. Driven through the IPC rather than
      // the Repository page's form, which is a separate surface with its own
      // debounce: what this asserts is the precedence, not the form.
      const project = await browser.execute(() =>
        window.__termic!.useApp.getState().projects[0]) as any;
      await browser.execute(async (p) => {
        await window.__termic!.ipc.projectUpdate({ ...p, code_intel_servers: { python: "ty" } });
        await window.__termic!.useApp.getState().loadAll();
      }, project);

      await browser.execute(() =>
        window.__termic!.usePrefs.getState().setCodeIntelServer("python", "zuban"));
      const stored = await browser.execute(() =>
        window.__termic!.useApp.getState().projects[0]?.code_intel_servers) as Record<string, string>;
      expect(stored.python).toBe("ty");
      // The precedence itself is unit-tested (`serverChoice.test.ts`), which
      // is where it belongs: it is a pure function over these two records, and
      // driving it from here would test the same thing through a window.
      const machine = await browser.execute(() =>
        window.__termic!.usePrefs.getState().codeIntelServers) as Record<string, string>;
      expect(machine.python).toBe("zuban");

      await browser.execute(async (p) => {
        await window.__termic!.ipc.projectUpdate({ ...p, code_intel_servers: {} });
        await window.__termic!.useApp.getState().loadAll();
      }, project);
      await browser.execute(() =>
        window.__termic!.usePrefs.getState().setCodeIntelServer("python", null));
    });

    it("offers no choice for a language with only one server", async () => {
      // A radio group of one asks the reader to decide something already
      // decided. Rust and Go have exactly one server each.
      await openServers();
      const radios = await browser.execute(() =>
        document.querySelectorAll('[data-testid="lsp-catalog-rust"] input[type="radio"]').length);
      expect(radios).toBe(0);
    });
  });

  it("lists every page in band order", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    await waitForText("Repos directory");

    const ids = await browser.execute(() =>
      [...document.querySelectorAll("[data-rail-item]")].map((b) =>
        b.getAttribute("data-rail-item"),
      ),
    );
    expect(ids).toEqual(pages.map(([id]) => id));
  });

  it("opens each page from the rail", async () => {
    for (const [, label, marker] of pages) {
      await clickRail(label);
      await waitForText(marker);
    }
    await snap("settings-rail.png");
  });

  // The version footer. It reads `useUpdate.currentVersion`, which resolves
  // asynchronously from `getVersion()` at boot, so the failure this catches is
  // a footer that renders "Termic " with nothing after it, or one pushed off
  // the bottom by a long project list.
  it("prints the running version at the foot of the rail", async () => {
    await waitForAppShell();
    // The store resolves it asynchronously, so wait for the text rather than
    // reading once. The regex is the assertion: the line is the bare number,
    // and an unresolved read renders nothing.
    await browser.waitUntil(
      async () =>
        /^\d+\.\d+\.\d+/.test(
          await browser.execute(
            () => document.querySelector('[data-testid="settings-version"]')?.textContent ?? "",
          ),
        ),
      { timeout: 8_000, timeoutMsg: "the settings rail never printed a version" },
    );
  });

  // The download itself cannot run here (a dev build has nothing to verify
  // against): this is what the window says and keeps about it.
  it("offers a restart once an update is downloaded, and the plain update before that", async () => {
    const card = () => browser.execute(() => (document.querySelector('[data-testid="update-card"]') as HTMLElement)?.innerText ?? "");
    const set = (ready: unknown) => browser.execute((r) => window.__termic!.useUpdate.setState({
      update: { version: "99.0.0", date: new Date().toISOString() } as never, currentVersion: "2.0.0", dismissedVersion: "", ready: r as never,
    }), ready);
    const was = await browser.execute(() => window.__termic!.useUpdate.getState().currentVersion);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    try {
      await set(null);
      await browser.waitUntil(async () => (await card()).includes("Update now"), { timeout: 4_000, timeoutMsg: "no Update now" });
      await set({ version: "99.0.0", on_quit: true });
      await browser.waitUntil(async () => (await card()).includes("Restart to update"), { timeout: 4_000, timeoutMsg: "no Restart to update" });
      await snap("update-ready.png");
      // Settings' version row carries the same action on its right.
      const row = () => browser.execute(() => (document.querySelector('[data-testid="settings-install-update"]') as HTMLElement)?.innerText ?? "");
      await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
      await browser.waitUntil(async () => (await row()) === "Restart", { timeout: 4_000, timeoutMsg: "the settings version row offered no Restart" });
      await snap("settings-update-row.png");
      await set(null);
      await browser.waitUntil(async () => (await row()) === "Update", { timeout: 4_000, timeoutMsg: "the settings version row offered no Update" });
      await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
      await set({ version: "99.0.0", on_quit: true });
      // An older download is not the pending release.
      await set({ version: "98.0.0", on_quit: true });
      await browser.waitUntil(async () => (await card()).includes("Update now"), { timeout: 4_000, timeoutMsg: "an older download offered a restart" });
    } finally {
      await browser.execute((v) => window.__termic!.useUpdate.setState({ update: null, ready: null, currentVersion: v }), was);
    }
  });

  // "Updated to" after a patch: a notice with the changelog on its right,
  // gone by itself after 10 s unless the pointer is on it.
  it("shows Updated to with a changelog link, and lets it go after 10 s", async () => {
    const row = () => browser.execute(() => (document.querySelector('[data-testid="update-patch"]') as HTMLElement)?.innerText ?? null);
    const was = await browser.execute(() => {
      const s = window.__termic!.useUpdate.getState();
      return { currentVersion: s.currentVersion, lastSeenVersion: s.lastSeenVersion, changelog: s.changelog };
    });
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    const show = () => browser.execute(() => window.__termic!.useUpdate.setState({
      update: null, currentVersion: "99.0.1", lastSeenVersion: "99.0.0",
      changelog: [{ version: "99.0.1", date: "2026-12-10", summary: "A patch." }] as never,
    }));
    try {
      await show();
      await browser.waitUntil(async () => (await row())?.includes("Changelog") ?? false, { timeout: 4_000, timeoutMsg: "no Updated row with a Changelog link" });
      expect(await row()).toContain("Updated to");
      // Held while hovered, past its 10 s (the screenshot is slow, so it is
      // taken while held).
      // WebDriver's pointer does not reach React's mouse handlers in this
      // WebView (app.e2e.ts dispatches too): enter and leave as React sees them.
      const pointer = (type: "mouseover" | "mouseout") => browser.execute((t) => {
        document.querySelector('[data-testid="update-patch"]')!.dispatchEvent(new MouseEvent(t, { bubbles: true, relatedTarget: document.body }));
      }, type);
      await pointer("mouseover");
      await snap("update-updated-row.png");
      // A negative against the row's own 10 s countdown: held, it must NOT go.
      await browser.pause(11_000);
      expect(await row()).not.toBeNull();
      // Let go: it leaves within what was left.
      await pointer("mouseout");
      await browser.waitUntil(async () => (await row()) === null, { timeout: 12_000, timeoutMsg: "Updated to did not go by itself" });
      // Its Changelog opens the notes and dismisses it too.
      await show();
      await browser.waitUntil(async () => (await row()) !== null, { timeout: 4_000, timeoutMsg: "no row the second time" });
      await browser.execute(() => (document.querySelector('[data-testid="update-patch-changelog"]') as HTMLElement).click());
      await browser.waitUntil(async () => (await row()) === null, { timeout: 4_000, timeoutMsg: "Changelog did not dismiss it" });
    } finally {
      await browser.keys("Escape");
      await browser.execute((w) => window.__termic!.useUpdate.setState(w as never), was);
    }
  });

  it("opens Updates from the version line, which is lit while it is open", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    const lit = () => browser.execute(() => document.querySelector('[data-testid="settings-version"]')?.getAttribute("aria-current"));
    expect(await lit()).toBe(null);
    await clickWhenVisible('[data-testid="settings-version"]');
    await waitVisible('[data-testid="updates-changelog"]');
    await browser.waitUntil(async () => (await lit()) === "page", { timeout: 4_000, timeoutMsg: "the version line is not lit on Updates" });
    await snap("updates.png");
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    await browser.waitUntil(async () => (await lit()) === null, { timeout: 4_000, timeoutMsg: "the version line stayed lit off Updates" });
  });

  it("keeps the automatic download switch, on unless turned off", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("updates"));
    const sel = '#setting-auto-update [role="switch"]';
    const on = () => browser.execute((s) => document.querySelector(s)?.getAttribute("aria-checked"), sel);
    await browser.waitUntil(async () => (await on()) === "true", { timeout: 8_000, timeoutMsg: "automatic downloads are not on by default" });
    await browser.execute((s) => document.querySelector(s)!.scrollIntoView({ block: "center" }), sel);
    await snap("auto-update.png");
    const stored = () => browser.executeAsync((done: (v: unknown) => void) => {
      (window as any).__TAURI_INTERNALS__.invoke("update_auto_get").then(done, (e: unknown) => done(String(e)));
    });
    await clickWhenVisible(sel);
    await browser.waitUntil(async () => (await stored()) === false, { timeout: 4_000, timeoutMsg: "turning it off was not stored" });
    await clickWhenVisible(sel);
    await browser.waitUntil(async () => (await stored()) === true, { timeout: 4_000, timeoutMsg: "turning it on was not stored" });
  });

  it("joins and leaves the Beta channel, and a beta's pill leads back to the switch", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("updates"));
    const sel = "#setting-beta-updates";
    const join = '[data-testid="channel-option-beta"]';
    const leave = '[data-testid="channel-option-stable"]';
    const on = () => browser.execute((s) => String((document.querySelector(`${s} input`) as HTMLInputElement | null)?.checked), join);
    const stored = () => browser.executeAsync((done: (v: unknown) => void) => {
      (window as any).__TAURI_INTERNALS__.invoke("update_channel_get").then(done, (e: unknown) => done(String(e)));
    });
    const hint = () => browser.execute(() => (document.querySelector("#setting-beta-updates") as HTMLElement | null)?.innerText ?? "");
    const was = await browser.execute(() => ({ currentVersion: window.__termic!.useUpdate.getState().currentVersion }));
    try {
      await browser.waitUntil(async () => (await on()) === "false", { timeout: 8_000, timeoutMsg: "Beta is not off by default" });
      expect(await stored()).toBe("stable");
      // The channel beside the version line: says which, and leads to the switch.
      const label = () => browser.execute(() => document.querySelector('[data-testid="channel-label"]')?.textContent ?? "");
      expect(await label()).toBe("Stable");
      await clickWhenVisible(join);
      await browser.waitUntil(async () => (await stored()) === "beta", { timeout: 4_000, timeoutMsg: "joining Beta was not stored" });
      await browser.waitUntil(async () => (await label()) === "Beta", { timeout: 4_000, timeoutMsg: "the channel label did not follow the switch" });
      await clickWhenVisible('[data-testid="channel-label"]');
      await waitVisible(sel);

      // Running a beta and leaving: told when Stable comes, nothing downgrades.
      await browser.execute(() => window.__termic!.useUpdate.setState({ currentVersion: "9.9.9-beta" }));
      // The badge: on by default, shown only once Beta is on, and it hides the pill.
      const badge = '#setting-beta-badge [role="switch"]';
      const pill = () => browser.execute(() => !!document.querySelector('[data-testid="beta-channel-pill"]'));
      await browser.waitUntil(async () => (await browser.execute((s) => document.querySelector(s)?.getAttribute("aria-checked"), badge)) === "true", { timeout: 4_000, timeoutMsg: "the BETA badge is not on by default" });
      await browser.waitUntil(pill, { timeout: 4_000, timeoutMsg: "no BETA pill on a beta" });
      await clickWhenVisible(badge);
      await browser.waitUntil(async () => !(await pill()), { timeout: 4_000, timeoutMsg: "the badge switch did not hide the pill" });
      await clickWhenVisible(badge);
      await browser.waitUntil(pill, { timeout: 4_000, timeoutMsg: "the pill did not come back" });
      await clickWhenVisible(leave);
      await browser.waitUntil(async () => (await stored()) === "stable", { timeout: 4_000, timeoutMsg: "leaving Beta was not stored" });
      await browser.waitUntil(async () => (await hint()).includes("next Stable release"), { timeout: 4_000, timeoutMsg: "no word on when Stable comes" });
      await browser.execute((s) => document.querySelector(s)!.scrollIntoView({ block: "center" }), sel);
      await snap("beta-updates.png");

      await browser.keys("Escape");
      await clickWhenVisible('[data-testid="beta-channel-pill"]');
      await waitVisible(sel);
    } finally {
      await browser.keys("Escape");
      await browser.execute((w) => window.__termic!.useUpdate.setState(w as never), was);
      await browser.executeAsync((done: () => void) => {
        (window as any).__TAURI_INTERNALS__.invoke("update_channel_set", { beta: false }).then(done, done);
      });
      await browser.executeAsync((done: () => void) => {
        (window as any).__TAURI_INTERNALS__.invoke("update_beta_badge_set", { on: true }).then(done, done);
      });
    }
  });

  // The same action the command palette offers, on the row where the user is
  // already looking at their version number.
  it("checks for updates from the version row and reports the outcome", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
    await waitVisible('[data-testid="settings-check-updates"]');

    // Icon-only control: the accessible name is the only name it has, so it is
    // worth pinning. Losing it leaves a button nobody can identify.
    const label = await browser.execute(() =>
      document.querySelector('[data-testid="settings-check-updates"]')!.getAttribute("aria-label"));
    expect(label).toBe("Check for updates");

    await clickWhenVisible('[data-testid="settings-check-updates"]');

    // Every outcome reports: available, up to date, or the check failed. Which
    // one depends on what the updater can reach from this machine, so the
    // assertion is that the user is TOLD, not which answer they got. A silent
    // button is the regression worth catching.
    await browser.waitUntil(
      async () => {
        const txt = await browser.execute(() => document.body.innerText);
        return /Update available|You're up to date|Update check failed/.test(txt);
      },
      { timeout: 20_000, timeoutMsg: "checking for updates reported nothing to the user" },
    );

    // The spinner stops and the control comes back, so a second check is
    // possible without reopening settings.
    await browser.waitUntil(
      async () => !(await browser.execute(() =>
        // A found update replaces the button with Update/Restart.
        (document.querySelector('[data-testid="settings-check-updates"]') as HTMLButtonElement | null)?.disabled ?? false)),
      { timeout: 20_000, timeoutMsg: "the check-for-updates button never re-enabled" },
    );

    // Let the toast go before handing the window to the next test. It is an
    // overlay, and an overlay left up is how an earlier spec breaks a later
    // one: the next case in this file waits on an agent row becoming VISIBLE,
    // and a toast sitting over it fails that while the row is perfectly
    // present. This case passed alone and took that one down in a full suite.
    await browser.waitUntil(
      async () => !(await browser.execute(() =>
        /Update available|You're up to date|Update check failed/.test(document.body.innerText))),
      { timeout: 20_000, timeoutMsg: "the update toast never cleared" },
    );
    await dismissOverlays();
  });

  // A rail entry whose tab id has no route in Settings.tsx renders an empty
  // pane: the click "works", the page is blank. Walk the rail from the DOM
  // (not a hard-coded list) so a future entry is covered the day it is added.
  it("routes every rail entry to a non-empty page", async () => {
    const ids: string[] = await browser.execute(() =>
      [...document.querySelectorAll("[data-rail-item]")].map(
        (b) => b.getAttribute("data-rail-item") as string,
      ),
    );
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      await browser.execute((t) => {
        (document.querySelector(`[data-rail-item="${t}"]`) as HTMLElement).click();
      }, id);
      await browser.waitUntil(
        async () => ((await paneText()).trim().length ?? 0) > 40,
        { timeout: 8_000, timeoutMsg: `rail item "${id}" rendered an empty pane` },
      );
    }
  });

  // The CLI graduated in 0.26.0 and MCP with LAN pairing. Inverted rather
  // than deleted: a badge reappearing on either is a decision to catch, not
  // drift. The check is per-title (and the rail item), never page-wide text.
  // The badge is CSS-uppercased, so assertions read textContent, not innerText.
  it("badges neither the graduated CLI nor MCP", async () => {
    const badgeOf = (title: string) => browser.execute((tt) =>
      [...document.querySelectorAll("h1")].find((h) => h.textContent === tt)
        ?.parentElement?.querySelector("span")?.textContent ?? null, title);
    await clickRail("MCP & CLI");
    await waitForText("Enable MCP endpoint");
    expect(await badgeOf("MCP endpoint")).toBe(null);
    await clickPresent('[data-testid="access-tab-cli"]');
    await waitForText("Enable CLI");
    expect(await badgeOf("Termic CLI")).toBe(null);
    const railText = await browser.execute(
      () => (document.querySelector('[data-rail-item="cli"]') as HTMLElement)?.textContent ?? "",
    );
    expect(railText.toLowerCase()).not.toContain("exp");
    // The rail keeps the old names in sight, faded, after the rename.
    expect(railText).toContain("MCP & CLI");
  });

  it("shows the live URL and registration commands that carry no secret", async () => {
    // The seeded profile enables the endpoint, so the section must show
    // the real bound URL (mcp_status reads the live handle) plus a
    // registration command per client.
    await clickRail("MCP & CLI");
    await waitForText("Connect an agent");
    // One client at a time, Claude Code first, its command folded away.
    expect(await paneText()).toContain("Add to Claude Code");
    expect(await paneText()).not.toContain("Add to Codex");
    expect(await paneText()).not.toContain("claude mcp add-json");
    // Read every client tab with its block open; the assertions below are
    // about what the section offers in all, wherever it sits.
    let pane = "";
    for (const c of ["claude", "codex", "agy", "other"]) {
      await clickPresent(`[data-testid="mcp-client-${c}"]`);
      if (c !== "other") {
        await clickPresent('[data-testid="mcp-show-block"]');
        // the block draws once its command is built, which is async (the
        // CLI sidecar's path on Windows) and can land after the click.
        const marker = c === "claude" ? "claude mcp add-json" : c === "codex" ? "[mcp_servers.termic]" : "agy mcp add";
        await browser.waitUntil(async () => (await paneText()).includes(marker),
          { timeout: 8_000, timeoutMsg: `the ${c} block never rendered` });
      }
      if (c === "other") {
        await browser.waitUntil(
          async () => (await paneText()).includes("http://127.0.0.1:"),
          { timeout: 8_000, timeoutMsg: "the bound MCP URL never rendered" },
        );
      }
      if (c === "codex" || c === "agy") await snap(`mcp-client-${c}.png`);
      pane += await paneText();
    }
    // One rule for both clients: a helper command that reads the token
    // file at connect time. A token is minted on every bind, so anything
    // that pasted the VALUE would stop working after a restart.
    expect(pane).toContain("[mcp_servers.termic]");      // codex, TOML
    expect(pane).toContain("claude mcp add-json");        // claude, its own CLI
    expect(pane).toContain("headersHelper");
    expect(pane).toContain("http_headers_helper");
    expect(pane).toContain("mcp_2026_07_28");
    expect(pane).not.toContain("--bearer-token-env-var");
    // And the one-click path exists, so the blocks are the fallback.
    expect(pane).toContain("Add to Codex");
    expect(pane).toContain("Add to Claude Code");
    expect(pane).toContain("claude mcp add");
    // Antigravity stores a copy, which its command reads from the file as it
    // runs. Its button is not clicked here: it writes the real home's config.
    expect(pane).toContain("Add to Antigravity");
    expect(pane).toContain('agy mcp add -H "X-Termic-Token: $(cat ');
    // One credential path for both clients: the custom header, which is
    // what lets codex's headers helper carry it at all (it refuses
    // Authorization as reserved). Windows names no header in the text: its
    // helper is the CLI sidecar (`termic-cli.exe mcp-headers <file>`), which
    // prints the header itself, because claude runs a helper through cmd.exe
    // there and the POSIX one-liner prints nothing. This asserted the POSIX
    // text on every platform and failed every Windows run.
    expect(pane).toContain(process.platform === "win32" ? "mcp-headers" : "X-Termic-Token");
    // The shell setup reads the token file, so the file stays the one
    // durable copy.
    expect(pane).toContain("mcp-token");
    // And the token VALUE never renders, only its path (the copy
    // affordance fetches it straight to the clipboard).
    const token = readFileSync(path.join(dataDir, "mcp-token"), "utf8").trim();
    expect(pane).not.toContain(token);
  });

  // Agent access is two tabs: MCP first, and the CLI. Pairing other
  // computers lives in Remote now, with phones and servers.
  it("opens on MCP, keeps the CLI on its own tab, and has no pairing", async () => {
    await clickRail("MCP & CLI");
    await waitForText("Enable MCP endpoint");
    const order = () => browser.execute(() => {
      const p = (document.querySelector('[data-testid="settings-pane"]') as HTMLElement).innerText;
      return ["Share on this network", "Enable MCP endpoint", "Enable CLI"]
        .map((x) => [x, p.indexOf(x)] as const).filter(([, i]) => i >= 0)
        .sort((x, y) => x[1] - y[1]).map(([x]) => x);
    });
    const selected = () => browser.execute(() =>
      [...document.querySelectorAll('[data-testid^="access-tab-"]')]
        .filter((b) => b.getAttribute("aria-selected") === "true")
        .map((b) => b.getAttribute("data-testid")));
    expect(await order()).toEqual(["Enable MCP endpoint"]);
    expect(await selected()).toEqual(["access-tab-mcp"]);
    expect(await textOf('[data-testid="access-tab-mcp"]')).toContain("orchestrate new tasks");
    await snap("agent-access-mcp.png");
    await clickPresent('[data-testid="access-tab-cli"]');
    await waitForText("Enable CLI");
    expect(await order()).toEqual(["Enable CLI"]);
    expect(await selected()).toEqual(["access-tab-cli"]);
    // The rail item stays lit on both tabs.
    expect(await browser.execute(() =>
      document.querySelector('[data-rail-item="cli"]')!.className.includes("color-sel"))).toBe(true);
    await snap("agent-access-cli.png");
  });

  it("documents that agents in tasks can drive the CLI", async () => {
    // Task PTYs carry TERMIC_CLI / TERMIC_TASK_ID (lib.rs), so an unsandboxed
    // agent can spawn sibling tasks. The page has to say so: it is the least
    // guessable thing the CLI does.
    await clickRail("MCP & CLI");
    await clickPresent('[data-testid="access-tab-cli"]');
    await waitForText("Agents can drive it too");
    const pane = await paneText();
    expect(pane).toContain("$TERMIC_CLI");
    expect(pane).toContain("enforced sandbox");
  });

  it("lets the getting-started commands be selected for copying", async () => {
    // index.css turns selection off app-wide, so these copy-me commands have to
    // opt back in. Read off the command text, not the `data-selectable`
    // attribute, so only losing selectability fails.
    await clickRail("MCP & CLI");
    await clickPresent('[data-testid="access-tab-cli"]');
    await waitForText("Getting started");
    const selectable = await browser.execute(() => {
      const cmd = [
        ...document.querySelectorAll('[data-testid="settings-pane"] span'),
      ].find((s) => s.textContent?.includes("fix the login redirect"));
      if (!cmd) throw new Error("no getting-started command line");
      // WKWebView only resolves the prefixed longhand.
      return getComputedStyle(cmd).getPropertyValue("-webkit-user-select");
    });
    expect(selectable).toBe("text");
  });

  it("keeps General short: task, sandbox and notification settings moved off it", async () => {
    await clickRail("General");
    await waitForText("Repos directory");
    const pane = await paneText();
    for (const gone of ["Branch prefix", "Desktop notifications", "Sandbox new tasks by default", "Enable CLI"]) {
      expect(pane).not.toContain(gone);
    }
  });

  // The language picker (i18n). Switching applies live through i18next, so
  // the assertions are on what the pane renders and on <html lang>, not on
  // the pref blob alone.
  describe("language picker", () => {
    after(async () => {
      // Leave the profile with NO stored pick for every spec that follows in
      // the run: their markers ("Repos directory", rail labels) are English
      // copy. Writing "system" would look equivalent and is not: a stored
      // pref beats the English default an e2e build applies when nothing is
      // stored (GH #338), so on a zh-CN box the rest of the run renders in
      // Chinese, and the pref follows the contributor into their own app.
      await clearLanguagePref();
    });

    it("switches the UI to Simplified Chinese and back, live", async () => {
      await waitForAppShell();
      await requireTermicApi();
      await browser.execute(() => window.__termic!.useApp.getState().openSettings("general"));
      await waitVisible('[data-testid="language-select"]');

      // Deterministic start: WKWebView localStorage outlives the throwaway
      // profile (it lives in the app container), so a previous run's pick
      // may still be there. "system" is the no-pick default and the state
      // the after() hook restores.
      await clearLanguagePref();
      const initial = await browser.execute(() =>
        (document.querySelector('[data-testid="language-select"]') as HTMLSelectElement).value);
      expect(initial).toBe("system");

      const pick = (v: string) =>
        browser.execute((val) => {
          const sel = document.querySelector('[data-testid="language-select"]') as HTMLSelectElement;
          sel.value = val;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        }, v);

      await pick("zh-CN");
      // The picker's own block re-renders in Chinese, live, no reload.
      await waitForText("语言");
      expect(await browser.execute(() => document.documentElement.lang)).toBe("zh-CN");
      expect(await browser.execute(() => window.__termic!.usePrefs.getState().language)).toBe("zh-CN");
      await snap("settings-language-zh.png");

      await pick("en");
      await waitForText("Language");
      expect(await browser.execute(() => document.documentElement.lang)).toBe("en");
    });
  });

  it("rehomes task expand behavior to Appearance and copy on select to Agents & Terminals", async () => {
    await clickRail("Appearance");
    await clickAppearanceTab("interface");
    await waitForText("Task expand behavior");
    await clickRail("Agents & Terminals");
    await waitForText("Copy on select");
  });

  // Appearance carries three sub-tabs. Terminal leads (the embedded terminal
  // is the product), which is why the live preview is click-armed: see the
  // pty case below.
  it("splits Appearance into Terminal, Editor and Interface", async () => {
    await clickRail("Appearance");
    await waitForText("Terminal font");

    const ids = await browser.execute(() =>
      [...document.querySelectorAll("[data-appearance-tab]")].map((b) =>
        b.getAttribute("data-appearance-tab"),
      ),
    );
    expect(ids).toEqual(["terminal", "editor", "interface"]);

    // Landing tab is Terminal, and the editor controls are not on it.
    const terminalPane = await paneText();
    expect(terminalPane).toContain("Terminal scrollback");
    expect(terminalPane).not.toContain("Code ligatures");

    await clickAppearanceTab("editor");
    await waitForText("Code ligatures");
    const editorPane = await paneText();
    expect(editorPane).toContain("Editor font");
    expect(editorPane).not.toContain("Terminal scrollback");

    await clickAppearanceTab("interface");
    await waitForText("UI zoom");
    const interfacePane = await paneText();
    expect(interfacePane).toContain("Dim inactive split panes");
    expect(interfacePane).not.toContain("Terminal font");
  });

  // GH #312: off by default, since every row in the compact rail already
  // carries an instant Tip, so the overlay slide-in is a preference to
  // restore, not something the rail needs for icons to stay legible.
  it("gates the compact sidebar's hover reveal, off by default", async () => {
    const LABEL = "Hover to reveal the collapsed sidebar";
    let original: boolean | undefined;
    try {
      await clickRail("Appearance");
      await clickAppearanceTab("interface");
      await waitForText(LABEL);

      original = await browser.execute(
        () => window.__termic!.usePrefs.getState().sidebarHoverReveal,
      );
      expect(original).toBe(false);

      await clickToggleByLabel(LABEL);
      await browser.waitUntil(
        async () =>
          (await browser.execute(
            () => window.__termic!.usePrefs.getState().sidebarHoverReveal,
          )) === true,
        { timeout: 8_000, timeoutMsg: "sidebarHoverReveal pref never flipped on" },
      );
      expect(await ariaCheckedFor(LABEL)).toBe("true");
    } finally {
      if (original !== undefined) {
        await browser.execute((v) => {
          window.__termic!.usePrefs.getState().setSidebarHoverReveal(v);
        }, original);
      }
    }
  });

  // GH #140: the renderer control used to be hidden behind !IS_MAC, forcing
  // Mac users to hand-edit localStorage to escape WebGL. It is now a three-way
  // picker (webgl / canvas / dom) on every platform. The suite runs on macOS,
  // so asserting the control exists IS the regression guard for the exposure.
  //
  // Canvas is the case worth driving through the real <select>: it is the only
  // value the legacy boolean could not express, so a regression that dropped
  // the enum back to a toggle would still pass a webgl <-> dom test.
  it("exposes the three-way renderer picker on the Terminal tab and it lands in prefs", async () => {
    // Explicitly select the Terminal sub-tab: a click on the rail item is a
    // no-op when Appearance is already open, and the previous case leaves it
    // on Interface.
    await clickRail("Appearance");
    await clickAppearanceTab("terminal");
    await waitForText("Terminal renderer");

    const original = await browser.execute(
      () => window.__termic!.usePrefs.getState().terminalRenderer,
    );
    gpuOriginal = original;
    const pref = () =>
      browser.execute(() => window.__termic!.usePrefs.getState().terminalRenderer);

    // The finally puts the pref back through the setter even when an assertion
    // mid-case throws, so the next case (which asserts a canvas mounts in the
    // preview) never runs on the DOM renderer, which creates none.
    try {
      // All three values must be reachable from the control. Guards against a
      // regression that drops the picker back to a two-state toggle, which a
      // webgl <-> dom test alone would still pass.
      const options = await browser.execute(() =>
        [...document.querySelectorAll("[data-renderer]")].map(
          (b) => (b as HTMLElement).dataset.renderer,
        ),
      );
      expect(options).toEqual(["webgl", "canvas", "dom"]);

      // canvas: the value the legacy boolean could not express at all.
      await selectRendererByValue("canvas");
      await browser.waitUntil(async () => (await pref()) === "canvas", {
        timeout: 8_000,
        timeoutMsg: "terminalRenderer never became canvas",
      });
      // The legacy boolean is a second view of the same setting, so it has to
      // follow: a drift here means the toggle and the mounted renderer disagree.
      expect(
        await browser.execute(() => window.__termic!.usePrefs.getState().terminalGpuEnabled),
      ).toBe(false);

      // dom: the other non-default, and the one the old toggle's "off" meant.
      await selectRendererByValue("dom");
      await browser.waitUntil(async () => (await pref()) === "dom", {
        timeout: 8_000,
        timeoutMsg: "terminalRenderer never became dom",
      });
      expect(
        await browser.execute(() => window.__termic!.usePrefs.getState().terminalGpuEnabled),
      ).toBe(false);

      await selectRendererByValue("webgl");
      await browser.waitUntil(async () => (await pref()) === "webgl", {
        timeout: 8_000,
        timeoutMsg: "terminalRenderer never went back to webgl",
      });
      expect(
        await browser.execute(() => window.__termic!.usePrefs.getState().terminalGpuEnabled),
      ).toBe(true);
    } finally {
      await browser.execute((v) => {
        window.__termic!.usePrefs.getState().setTerminalRenderer(v);
      }, original);
    }
  });

  it("does not spawn the preview pty until the preview is armed", async () => {
    // TerminalPreview is a real AuxTerminal. Terminal being the landing tab
    // must not mean a settings visit forks a shell in $HOME, so a fresh open
    // shows the placeholder and mounts nothing.
    await clickRail("General");
    await clickRail("Appearance");
    await waitForText("Terminal font");
    // The terminal, not its canvas: with no GPU (the Intel CI runner) xterm
    // draws in the DOM and there is none.
    const terminalsOnArrival = await browser.execute(
      () =>
        document.querySelectorAll('[data-testid="settings-pane"] .xterm-screen').length,
    );
    expect(terminalsOnArrival).toBe(0);

    await browser.execute(() => {
      const btn = document.querySelector('[data-testid="terminal-preview-start"]');
      if (!btn) throw new Error("preview placeholder missing on the landing tab");
      (btn as HTMLElement).click();
    });
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document.querySelectorAll('[data-testid="settings-pane"] .xterm-screen')
              .length,
        )) > 0,
      // 30s, not 10: mounting a terminal is a PTY spawn plus a WebGL context,
      // and a hosted macOS runner took longer than 10s once (one run in six
      // that day, every other one passing in well under a second).
      { timeout: 30_000, timeoutMsg: "terminal preview never mounted after arming" },
    );

    // Armed stays armed for this Appearance session: leaving and returning to
    // the tab mounts the preview straight away, no second click.
    await clickAppearanceTab("editor");
    await waitForText("Code ligatures");
    await clickAppearanceTab("terminal");
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document.querySelectorAll('[data-testid="settings-pane"] .xterm-screen')
              .length,
        )) > 0,
      { timeout: 10_000, timeoutMsg: "preview did not re-mount when armed" },
    );
    // Leave on Editor so the preview pty is torn down for the next case.
    await clickAppearanceTab("editor");
  });

  it("still deep-links the remote-images row on General", async () => {
    // The markdown preview's blocked-images banner opens Settings with this
    // highlight; the row has to be on the page the link targets.
    await browser.execute(() =>
      window.__termic!.useApp.getState().openSettings("general", undefined, "load-remote-images"),
    );
    await waitForText("Load remote images in markdown and HTML previews");
    const found = await browser.execute(
      () => !!document.getElementById("setting-load-remote-images"),
    );
    expect(found).toBe(true);
  });

  // The syntax theme is per app mode now (dark and light are separate prefs).
  // The rendered result is pinned in editor.e2e.ts; this is the control side:
  // Appearance -> Editor must offer BOTH selects, and each must write only its
  // own pref. A single-select regression fails on the second half.
  it("offers a dark and a light editor theme, each writing its own pref", async () => {
    await clickRail("Appearance");
    await clickAppearanceTab("editor");
    await waitForText("Editor theme (dark)");
    const pane = await paneText();
    expect(pane).toContain("Editor theme (dark)");
    expect(pane).toContain("Editor theme (light)");

    const before = await browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      return { dark: p.editorThemeIdDark, light: p.editorThemeIdLight };
    });
    editorThemeOriginals = before;

    /** The <select> in the row whose label matches, driven through a real
     *  change event so React's onChange runs (setting .value alone does not). */
    const pickTheme = (label: string, id: string) =>
      browser.execute(
        (lbl, val) => {
          const labelEl = [
            ...document.querySelectorAll('[data-testid="settings-pane"] div'),
          ].find((d) => d.textContent?.trim() === lbl);
          const sel = labelEl
            ?.closest(".justify-between")
            ?.querySelector("select") as HTMLSelectElement | null;
          if (!sel) throw new Error("no select for: " + lbl);
          const setter = Object.getOwnPropertyDescriptor(
            HTMLSelectElement.prototype,
            "value",
          )!.set!;
          setter.call(sel, val);
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        },
        label,
        id,
      );

    await pickTheme("Editor theme (light)", "github-light");
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () => window.__termic!.usePrefs.getState().editorThemeIdLight,
        )) === "github-light",
      { timeout: 8_000, timeoutMsg: "editorThemeIdLight never took" },
    );
    // The light pick must not have dragged the dark pref along with it.
    const darkAfterLight = await browser.execute(
      () => window.__termic!.usePrefs.getState().editorThemeIdDark,
    );
    expect(darkAfterLight).toBe(before.dark);

    await pickTheme("Editor theme (dark)", "github-dark");
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () => window.__termic!.usePrefs.getState().editorThemeIdDark,
        )) === "github-dark",
      { timeout: 8_000, timeoutMsg: "editorThemeIdDark never took" },
    );
    const lightAfterDark = await browser.execute(
      () => window.__termic!.usePrefs.getState().editorThemeIdLight,
    );
    expect(lightAfterDark).toBe("github-light");
  });

  // WKWebView paints its own bevelled gradient over a <select> no matter what
  // background/border CSS the element carries, which read as a stray system
  // widget on the light theme's flat panels. The reset is a bare-element rule
  // in index.css, so it is one deletion away from coming back on every select
  // at once; assert it on every select the settings pane renders.
  it("strips the native chrome from every settings select", async () => {
    await clickRail("Appearance");
    await clickAppearanceTab("editor");
    await waitForText("Editor font");

    const selects = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="settings-pane"] select')].map(
        (s) => {
          const cs = getComputedStyle(s);
          return {
            appearance: cs.appearance,
            webkit: cs.webkitAppearance,
            image: cs.backgroundImage,
            padRight: parseFloat(cs.paddingRight),
          };
        },
      ),
    );
    expect(selects.length).toBeGreaterThan(0);
    for (const s of selects) {
      expect(s.appearance).toBe("none");
      expect(s.webkit).toBe("none");
      // appearance:none drops the native arrow too, so the rule repaints one.
      expect(s.image).toContain("svg");
      // ...and the instance has to reserve room for it, or the longest option
      // label runs under the chevron. `pr-8` is 32px at 100% UI zoom; assert
      // the property (clears the 14px glyph + its 0.6em inset) not the class.
      expect(s.padRight).toBeGreaterThanOrEqual(24);
    }
    await snap("settings-select-chrome.png");
  });
});

// Getting INTO settings, and back out. Every entry point in the app funnels
// through openSettings (store/app.ts), and each one names a tab: a tab id that
// no longer routes anywhere opens a blank pane rather than failing loudly, so
// these cases exercise the payloads the real call sites send.
describe("settings navigation", () => {
  const paneText = () =>
    browser.execute(
      () =>
        (document.querySelector('[data-testid="settings-pane"]') as HTMLElement | null)
          ?.innerText ?? "",
    );
  const settingsOpen = () =>
    browser.execute(() => !!window.__termic!.useApp.getState().view.settingsOpen);

  after(async () => {
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("opens on General with no tab argument (gear, Cmd+comma, dashboard)", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await browser.execute(() => window.__termic!.useApp.getState().openSettings());
    await waitForText("Repos directory");
    expect(await settingsOpen()).toBe(true);
  });

  it("opens a project's settings from the rail's Projects list", async () => {
    const projectId = await browser.execute(
      () => window.__termic!.useApp.getState().projects[0]?.id,
    );
    await browser.execute(
      (id) => window.__termic!.useApp.getState().openSettings("repositories", id),
      projectId,
    );
    // Sub-tab label of a single-repo project; the page title is an editable
    // input, so its text is a value, not innerText.
    await waitForText("Scripts & run");
  });

  it("shows the empty state when a repositories link carries no project", async () => {
    await browser.execute(() =>
      window.__termic!.useApp.getState().openSettings("repositories"),
    );
    await waitForText("Pick a project on the left");
  });

  it("exposes one command-palette row per settings page", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await browser.execute(() => window.__termic!.useUI.getState().openCommandPalette());
    await waitVisible('input[placeholder*="Type a command"]', 8_000);
    await browser.execute(() => {
      const input = document.querySelector(
        'input[placeholder*="Type a command"]',
      ) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, "settings");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // The palette's deep links must keep pace with the rail: one row per page
    // (Prompts and Shortcuts are labelled without the word "settings", and the
    // per-project rows vary, so assert the ones that carry it).
    const labels: string[] = await browser.execute(() =>
      [...document.querySelectorAll("[data-row]")].map((r) => r.textContent ?? ""),
    );
    for (const needle of [
      "General settings",
      "Appearance settings",
      "Task settings",
      "Notification settings",
      "Sandbox settings",
      "MCP & CLI settings",
      "Remote control settings",
      "Servers settings",
    ]) {
      expect(labels.some((l) => l.includes(needle))).toBe(true);
    }
    await browser.execute(() => window.__termic!.useUI.getState().closeCommandPalette?.());
  });

  it("closes and reopens on General", async () => {
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("sandbox"));
    await waitForText("Global sandbox defaults");
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
    await browser.waitUntil(async () => (await settingsOpen()) === false, {
      timeout: 5_000,
      timeoutMsg: "settings never closed",
    });
    await browser.execute(() => window.__termic!.useApp.getState().openSettings());
    await waitForText("Repos directory");
    expect(await paneText()).not.toContain("Global sandbox defaults");
  });
});

// P2: preference setters persist to the prefs store. Cases: global default
// sandbox toggle, editor font, terminal font. Each restores its original.
describe("preferences", () => {
  const orig: Record<string, unknown> = {};
  const get = (k: string) =>
    browser.execute((key) => (window.__termic!.usePrefs.getState() as any)[key], k);

  after(async () => {
    await browser.execute((o) => {
      const p = window.__termic!.usePrefs.getState();
      if ("globalDefaultSandboxKind" in o)
        p.setGlobalDefaultSandboxKind(o.globalDefaultSandboxKind);
      if ("editorFontId" in o) p.setEditorFontId(o.editorFontId);
      if ("terminalFontId" in o) p.setTerminalFontId(o.terminalFontId);
    }, orig);
  });

  // Docker sandboxing turned this from a boolean into a three-way choice
  // (`globalDefaultSandboxKind`: a SandboxMode, or "docker"), so the pref a
  // new task inherits is now a KIND, not on/off. Flip to a value that is
  // never the current one so the assertion holds whatever it starts at.
  it("switches the global default sandbox kind", async () => {
    await waitForAppShell();
    await requireTermicApi();
    orig.globalDefaultSandboxKind = await get("globalDefaultSandboxKind");
    await browser.execute(
      (v) => window.__termic!.usePrefs.getState()
        .setGlobalDefaultSandboxKind(v === "off" ? "enforce" : "off"),
      orig.globalDefaultSandboxKind,
    );
    await browser.waitUntil(
      async () => (await get("globalDefaultSandboxKind")) !== orig.globalDefaultSandboxKind,
      { timeout: 5_000, timeoutMsg: "sandbox default never changed" },
    );
  });

  it("sets the editor font", async () => {
    orig.editorFontId = await get("editorFontId");
    await browser.execute(() =>
      window.__termic!.usePrefs.getState().setEditorFontId("jetbrains-mono"),
    );
    await browser.waitUntil(
      async () => (await get("editorFontId")) === "jetbrains-mono",
      { timeout: 5_000, timeoutMsg: "editor font never applied" },
    );
  });

  it("sets the terminal font", async () => {
    orig.terminalFontId = await get("terminalFontId");
    await browser.execute(() =>
      window.__termic!.usePrefs.getState().setTerminalFontId("jetbrains-mono"),
    );
    await browser.waitUntil(
      async () => (await get("terminalFontId")) === "jetbrains-mono",
      { timeout: 5_000, timeoutMsg: "terminal font never applied" },
    );
    await snap("prefs.png");
  });
});

// P1: the archive confirmation prefs. Unticking "Show this every time" in the
// archive dialog is otherwise a one-way door, so Settings → Tasks is the ONLY
// way back and both halves of the stored answer have to be visible and
// reversible there.
describe("archive confirmation settings", () => {
  const CONFIRM_LABEL = "Confirm before archiving a task";
  const BRANCH_LABEL = "Delete the branch when archiving";
  let orig: { confirm: boolean; deleteBranch: boolean } | undefined;

  const prefs = () =>
    browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      return { confirm: p.confirmBeforeArchiveTask, deleteBranch: p.archiveDeleteBranch };
    });

  const ariaChecked = (label: string) =>
    browser.execute((lbl) => {
      const labelEl = [...document.querySelectorAll("div")].find(
        (d) => d.textContent?.trim() === lbl,
      );
      return labelEl?.closest(".justify-between")
        ?.querySelector('[role="switch"]')?.getAttribute("aria-checked");
    }, label);

  after(async () => {
    // The profile is shared with every later spec; a leaked opt-out would make
    // their archives skip the dialog.
    if (orig) {
      await browser.execute((o) => {
        const p = window.__termic!.usePrefs.getState();
        p.setConfirmBeforeArchiveTask(o.confirm);
        p.setArchiveDeleteBranch(o.deleteBranch);
      }, orig);
    }
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("shows the branch toggle while the confirmation is on", async () => {
    await waitForAppShell();
    await requireTermicApi();
    orig = await prefs();

    await browser.execute(() => {
      window.__termic!.usePrefs.getState().setConfirmBeforeArchiveTask(true);
      window.__termic!.useApp.getState().openSettings("tasks");
    });
    await waitForText(CONFIRM_LABEL);
    // The branch toggle used to be hidden here. It seeds the dialog's checkbox
    // now, so hiding it left someone who deletes branches every time re-ticking
    // the box on every archive with no way to change the default.
    await waitForText(BRANCH_LABEL);
    expect(await ariaChecked(CONFIRM_LABEL)).toBe("true");
  });

  it("keeps the branch toggle when archiving stops asking", async () => {
    // The state the dialog's opt-out leaves behind.
    await browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      p.setConfirmBeforeArchiveTask(false);
      p.setArchiveDeleteBranch(true);
    });
    await waitForText(BRANCH_LABEL);
    expect(await ariaChecked(CONFIRM_LABEL)).toBe("false");
    expect(await ariaChecked(BRANCH_LABEL)).toBe("true");
  });

  it("flips the remembered branch answer", async () => {
    const before = (await prefs()).deleteBranch;
    await clickToggleByLabel(BRANCH_LABEL);

    await browser.waitUntil(async () => (await prefs()).deleteBranch !== before,
      { timeout: 5_000, timeoutMsg: "archiveDeleteBranch never changed" });
    // Flipping one must not disturb the other: they answer different questions.
    expect((await prefs()).confirm).toBe(false);
    expect(await ariaChecked(BRANCH_LABEL)).toBe(String(!before));
    await snap("archive-settings.png");
  });

  it("turns the confirmation back on with the branch toggle still there", async () => {
    const branchBefore = (await prefs()).deleteBranch;
    await clickToggleByLabel(CONFIRM_LABEL);

    await browser.waitUntil(async () => (await prefs()).confirm === true,
      { timeout: 5_000, timeoutMsg: "confirmBeforeArchiveTask never came back on" });
    expect(await ariaChecked(CONFIRM_LABEL)).toBe("true");
    // Both stay reachable, and turning confirmation on does not silently
    // rewrite the branch answer the dialog is about to be seeded with.
    await waitForText(BRANCH_LABEL);
    expect(await ariaChecked(BRANCH_LABEL)).toBe(String(branchBefore));
  });
});

// The board's Archived column cap (PR #339 review: the column used to render
// every archived task). What the cap DOES is pinned in board.e2e.ts; what
// matters here is that Settings -> Tasks reaches it, and that the three-way
// control writes the pref pair the column reads.
describe("kanban archived column limit setting", () => {
  const prefs = () =>
    browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      return { mode: p.boardArchiveLimitMode, limit: p.boardArchiveLimit };
    });

  const pick = (v: string) =>
    browser.execute((val) => {
      const sel = document.querySelector(
        '[data-testid="board-archive-limit-select"]',
      ) as HTMLSelectElement;
      sel.value = val;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }, v);

  const typeLimit = (v: string) =>
    browser.execute((val) => {
      const input = document.querySelector(
        '[data-testid="board-archive-limit-input"]',
      ) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, val);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, v);

  after(async () => {
    // "default" is the factory answer and the state the board spec assumes;
    // a leaked custom cap would follow the next file into its board.
    await browser.execute(() => {
      const p = window.__termic!.usePrefs.getState();
      p.setBoardArchiveLimitMode("default");
      p.setBoardArchiveLimit(25);
      window.__termic!.useApp.getState().closeSettings();
    });
  });

  it("offers default, unlimited and custom, and keeps the custom number as typed", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useApp.getState().openSettings("tasks"));
    await waitForText("Kanban archived column limit");

    // Default lands with no number input on screen.
    expect((await prefs()).mode).toBe("default");
    expect(await browser.execute(() =>
      !!document.querySelector('[data-testid="board-archive-limit-input"]'))).toBe(false);

    // Custom reveals the input and the value goes through untouched: no
    // bounds, by design. 1000 reads back 1000, on screen and in the store.
    await pick("custom");
    await waitVisible('[data-testid="board-archive-limit-input"]');
    await typeLimit("1000");
    await browser.waitUntil(async () => (await prefs()).limit === 1000,
      { timeout: 5_000, timeoutMsg: "the custom limit never reached the store" });
    expect(await browser.execute(() =>
      (document.querySelector('[data-testid="board-archive-limit-input"]') as HTMLInputElement).value),
    ).toBe("1000");

    // Unlimited hides the input again; the stored number keeps its value for
    // the day custom comes back.
    const limitBefore = (await prefs()).limit;
    await pick("unlimited");
    await browser.waitUntil(async () => (await prefs()).mode === "unlimited",
      { timeout: 5_000, timeoutMsg: "the mode never reached unlimited" });
    expect(await browser.execute(() =>
      !!document.querySelector('[data-testid="board-archive-limit-input"]'))).toBe(false);
    expect((await prefs()).limit).toBe(limitBefore);
    await snap("board-archive-limit-settings.png");
  });
});

// P2: the branch-as-task-name toggle (GH #260). What the pref DOES is pinned
// in task.e2e.ts; what matters here is that Settings -> Tasks can reach it,
// since it is app-wide and the sidebar offers no other way in.
describe("task name source setting (GH #260)", () => {
  const LABEL = "Use the branch name as the task name";
  let original = false;

  const pref = () =>
    browser.execute(() => window.__termic!.usePrefs.getState().useBranchAsTaskName);

  after(async () => {
    // Shared profile: a leaked "on" would relabel every later spec's rows.
    await browser.execute((v) => {
      window.__termic!.usePrefs.getState().setUseBranchAsTaskName(v);
    }, original);
    await browser.execute(() => window.__termic!.useApp.getState().closeSettings());
  });

  it("ships off, next to the branch prefix it belongs with", async () => {
    await waitForAppShell();
    await requireTermicApi();
    original = await pref();
    await browser.execute((v) => {
      window.__termic!.usePrefs.getState().setUseBranchAsTaskName(v);
      window.__termic!.useApp.getState().openSettings("tasks");
    }, false);
    await waitForText(LABEL);
    await waitForText("Branch prefix");
    expect(await ariaCheckedFor(LABEL)).toBe("false");
  });

  it("turns on from the toggle and back off again", async () => {
    await clickToggleByLabel(LABEL);
    await browser.waitUntil(async () => (await pref()) === true,
      { timeout: 5_000, timeoutMsg: "useBranchAsTaskName never turned on" });
    expect(await ariaCheckedFor(LABEL)).toBe("true");

    await clickToggleByLabel(LABEL);
    await browser.waitUntil(async () => (await pref()) === false,
      { timeout: 5_000, timeoutMsg: "useBranchAsTaskName never turned back off" });
    expect(await ariaCheckedFor(LABEL)).toBe("false");
  });
});
