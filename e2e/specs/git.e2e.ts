import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { archiveTask, clickByText, clickMenuItem, clickWhenVisible, createWorktreeTask, dismissOverlays, ensureActiveTask, openRightTab, flushEditorMeasure, openTask, requireTermicApi, setInputValue, snap, waitForAppShell, waitForText, waitForTextGone, waitGone, waitVisible, waitForAttr, rmTree, textOf, newTaskSection, settledSnap } from "../helpers";

/** `execSync` for git against the shared fixture, retrying a moment on
 *  `index.lock`. The app runs its own git on this repo (the Git panel's status
 *  refresh), so a spec's `git commit` can land in the few milliseconds that
 *  process holds the index lock and fail with "File exists". It did, twice in
 *  one day's full runs, and passed on its own every time. Any other failure
 *  throws at once. */
function execGit(cmd: string, opts?: Parameters<typeof execSync>[1]): Buffer {
  for (let attempt = 1; ; attempt++) {
    try {
      return execSync(cmd, opts) as Buffer;
    } catch (e: any) {
      const msg = `${e?.message ?? ""}${e?.stderr ?? ""}`;
      if (attempt >= 40 || !msg.includes("index.lock")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

// Git integration is central to termic (every task is a worktree/checkout).
// This guards the Git panel: switching to it shows the working-tree status.
// The seeded fixture-repo has a single commit and no edits, so the state is
// deterministically clean.
describe("git panel", () => {
  let taskId!: string;
  after(async () => {
    if (taskId) await archiveTask(taskId);
  });

  it("shows a clean working tree for the fixture repo", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-git");

    // Switch the right panel from "All files" to "Git" (a real click).
    await openRightTab("Git");
    await selectGitView("commit");

    // The Git status is fetched async; the clean-tree copy appears once it
    // resolves. waitForText auto-retries, so no sleep and no flake.
    await waitForText("Working tree is clean");

    await snap("git-panel.png");
  });
});

// P0: the Git panel must reflect real working-tree changes. Modifies README on
// disk, forces a git refresh, and asserts the panel leaves the clean state and
// git status reports the file. Restores README on teardown so the clean-tree
// spec (git-panel) is unaffected.
describe("git dirty tree", () => {
  let taskId!: string;
  let original: string | undefined;

  after(async () => {
    if (taskId && original !== undefined) {
      await browser.execute(
        (id, c) => window.__termic!.ipc.taskFileWrite(id, "README.md", c),
        taskId,
        original,
      );
    }
    // The section-collapse flags are global and outlive the task; leave none
    // behind for the suites after this one. Same for the theme: the contrast
    // case below flips it, and a failure mid-flip would hand every later spec
    // file a light window.
    await browser.execute(() => {
      localStorage.removeItem("gitUnstagedCollapsed");
      localStorage.removeItem("gitStagedCollapsed");
      window.__termic!.usePrefs.getState().setThemeMode("dark");
    });
    if (taskId) await archiveTask(taskId);
  });

  /** WCAG contrast between the chip's ink and its fill, read from COMPUTED
   *  style — the point is what actually renders under the live theme, which
   *  no token-level assertion can answer. */
  const chipContrast = () =>
    browser.execute(() => {
      const chip = document.querySelector(
        '[data-testid="git-file-row"][data-pane="unstaged"] span',
      ) as HTMLElement | null;
      if (!chip) return null;
      const cs = getComputedStyle(chip);
      const lum = (rgb: string) => {
        const [r, g, b] = (rgb.match(/[\d.]+/g) ?? ["0", "0", "0"]).slice(0, 3).map(Number);
        const ch = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      };
      const a = lum(cs.color), b = lum(cs.backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    }) as Promise<number | null>;

  const paneCollapsed = (pane: "unstaged" | "staged") =>
    browser.execute((p) => {
      const el = document.querySelector(
        `[data-testid="git-pane-header"][data-pane="${p}"]`,
      );
      return el?.getAttribute("data-collapsed") ?? null;
    }, pane) as Promise<string | null>;

  const rowCount = (pane: "unstaged" | "staged") =>
    browser.execute(
      (p) =>
        document.querySelectorAll(`[data-testid="git-file-row"][data-pane="${p}"]`)
          .length,
      pane,
    ) as Promise<number>;

  const togglePane = async (pane: "unstaged" | "staged") => {
    await browser.execute((p) => {
      const el = document.querySelector(
        `[data-testid="git-pane-header"][data-pane="${p}"]`,
      ) as HTMLElement | null;
      el?.click();
    }, pane);
  };

  it("lists a modified file after the tree changes", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-git-dirty");
    original = await browser.execute(
      (id) => window.__termic!.ipc.taskFileRead(id, "README.md"),
      taskId,
    );

    // Open the Commit panel (starts clean).
    await openRightTab("Git");
    await selectGitView("commit");

    // Dirty the tree, then force the panel's git poll to re-fetch.
    await browser.execute(async (id, c) => {
      await window.__termic!.ipc.taskFileWrite(id, "README.md", c + "\nedited by e2e\n");
      window.__termic!.useApp.getState().bumpGitRevision(id);
    }, taskId, original);

    // The clean-tree message goes away...
    await waitForTextGone("Working tree is clean");

    // ...and git status reports README as changed.
    await browser.waitUntil(
      () =>
        browser.execute(async (id) => {
          const st = await window.__termic!.ipc.taskGitStatus(id);
          return JSON.stringify(st).includes("README.md");
        }, taskId),
      { timeout: 10_000, timeoutMsg: "git status never reported README changed" },
    );

    await snap("git-dirty.png");
  });

  // Reported from the light theme: the "modified" chip is a solid fill with a
  // 10.5px letter on it, and light darkens --color-accent for text on cream,
  // which left black ink on it at 4.96:1 and muddy. Asserting the RATIO rather
  // than a colour keeps this true for every theme, including ones not written
  // yet. The bar is 5.5 and not WCAG's 4.5: the reported bug CLEARED 4.5, so a
  // floor there would have watched it ship. Measured today: 6.73 dark (black
  // ink on the terracotta accent), 5.98 light (white on --color-accent-deep).
  it("keeps the status chip readable in both themes", async () => {
    expect(await chipContrast()).toBeGreaterThanOrEqual(5.5);

    await browser.execute(() =>
      window.__termic!.usePrefs.getState().setThemeMode("light"));
    await browser.waitUntil(
      () => browser.execute(() => document.documentElement.classList.contains("light")),
      { timeout: 5_000, timeoutMsg: "the app never switched to the light theme" },
    );
    expect(await chipContrast()).toBeGreaterThanOrEqual(5.5);

    await browser.execute(() =>
      window.__termic!.usePrefs.getState().setThemeMode("dark"));
    await browser.waitUntil(
      () => browser.execute(() => !document.documentElement.classList.contains("light")),
      { timeout: 5_000, timeoutMsg: "the app never switched back to dark" },
    );
  });

  it("opens a diff tab for the changed file", async () => {
    // README is dirty from the previous case; open its unstaged diff.
    await browser.execute((id) => {
      window.__termic!.useApp.getState().openPreviewTab(id, {
        type: "diff",
        path: "README.md",
        title: "README.md",
        scope: "unstaged",
      });
    }, taskId);
    await browser.waitUntil(
      () =>
        browser.execute(
          (id) =>
            (window.__termic!.useApp.getState().tabs[id] ?? []).some(
              (t: any) => t.type === "diff" && t.path === "README.md",
            ),
          taskId,
        ),
      { timeout: 8_000, timeoutMsg: "diff tab never opened" },
    );
  });

  it("finds text in the diff with the editor's find bar, in either mode", async () => {
    const MOD = process.platform === "darwin" ? "Meta" : "Control";
    /** The query in the VISIBLE diff pane's find bar, scoped to one side. */
    const bar = (side: string) => browser.execute((sd) => {
      const pane = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null);
      const host = sd ? pane?.querySelector<HTMLElement>(sd) : pane;
      const panel = host?.querySelector<HTMLElement>(".cm-search");
      return {
        open: !!panel,
        focused: !!panel && panel.contains(document.activeElement),
        matches: host?.querySelectorAll(".cm-searchMatch").length ?? 0,
      };
    }, side);
    const focusSide = (sel: string) => browser.execute((q) => {
      const pane = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null);
      const el = pane?.querySelector<HTMLElement>(q);
      if (!el) throw new Error(`no ${q} in the diff pane`);
      el.focus();
    }, sel);
    const pressFind = () => browser.keys([MOD, "f"]);
    await browser.waitUntil(async () => browser.execute(() =>
      document.querySelector('[data-testid="diff-pane"]')?.getAttribute("data-diff-loaded") === "1"),
      { timeoutMsg: "the diff never finished loading" });
    await browser.execute(() => (document.querySelector('[data-testid="diff-mode-unified"]') as HTMLElement).click());

    // One plain word: browser.keys types through the keyboard layout, and a
    // space or a y/z did not arrive as typed on a non-US one.
    // Unified: one editor. ⌘F opens the bar with its field focused, the query
    // marks the edited line, Esc closes it again.
    await focusSide(".cm-content");
    await pressFind();
    await browser.waitUntil(async () => (await bar("")).focused,
      { timeout: 5_000, timeoutMsg: "⌘F did not open the find bar in the unified diff" });
    await browser.keys("edited".split(""));
    await browser.waitUntil(async () => (await bar("")).matches > 0,
      { timeout: 5_000, timeoutMsg: "the query never marked a match in the diff" });
    await snap("git-diff-find-unified.png");
    await browser.keys("Escape");
    await browser.waitUntil(async () => !(await bar("")).open,
      { timeout: 5_000, timeoutMsg: "Esc did not close the find bar" });

    // Side by side: each side has its own bar, opened where the focus is.
    await browser.execute(() => (document.querySelector('[data-testid="diff-mode-side"]') as HTMLElement).click());
    await browser.waitUntil(async () => browser.execute(() =>
      !![...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null)?.querySelector(".cm-merge-b")),
      { timeout: 8_000, timeoutMsg: "the side-by-side view never mounted" });
    await focusSide(".cm-merge-b .cm-content");
    await pressFind();
    await browser.waitUntil(async () => (await bar(".cm-merge-b")).focused,
      { timeout: 5_000, timeoutMsg: "⌘F did not open the find bar on the new side" });
    expect((await bar(".cm-merge-a")).open).toBe(false);
    await browser.keys("edited".split(""));
    await browser.waitUntil(async () => (await bar(".cm-merge-b")).matches > 0,
      { timeout: 5_000, timeoutMsg: "the new side never marked the added line" });
    await snap("git-diff-find-side.png");
    await browser.keys("Escape");
    await browser.waitUntil(async () => !(await bar(".cm-merge-b")).open,
      { timeout: 5_000, timeoutMsg: "Esc did not close the side's find bar" });
    // The old side never had the line: its own bar finds nothing.
    await focusSide(".cm-merge-a .cm-content");
    await pressFind();
    await browser.waitUntil(async () => (await bar(".cm-merge-a")).focused,
      { timeout: 5_000, timeoutMsg: "⌘F did not open the find bar on the old side" });
    await browser.keys("edited".split(""));
    expect((await bar(".cm-merge-a")).matches).toBe(0);
    await browser.keys("Escape");
    await browser.execute(() => (document.querySelector('[data-testid="diff-mode-unified"]') as HTMLElement).click());
  });

  // GH #266: a diff tab must not keep showing content the agent has since
  // rewritten. It deliberately does NOT live-update - the content moving
  // under a reader mid-review is worse than it being old - so the contract
  // is: say it is out of date, and re-read when asked.
  it("flags an open diff as stale once the file changes underneath it", async () => {
    const dirty = await browser.execute((id) =>
      (window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id))!.path as string, taskId);
    // Wait for the pane to have actually READ the file: staleness is a
    // fingerprint comparison, so before the first read there is nothing to
    // compare against and a bump is correctly ignored.
    await browser.waitUntil(async () => browser.execute(() =>
      document.querySelector('[data-testid="diff-pane"]')?.getAttribute("data-diff-loaded") === "1"),
      { timeoutMsg: "the diff never finished loading" });
    // The tab from the previous case is open on README.md.
    writeFileSync(path.join(dirty, "README.md"), `# changed by an agent ${Date.now()}\n`);
    // `fsRevision` is the "files may have changed" tick an agent bumps when
    // it settles; driving it directly is what a settling agent would do.
    await browser.execute((id) => window.__termic!.useApp.getState().bumpFsRevision(id), taskId);
    await waitVisible('[data-testid="diff-stale-banner"]');

    // Refresh clears it, and the tab is re-read rather than reopened: the
    // nonce is what the pane watches.
    const before = await browser.execute((id) =>
      ((window.__termic!.useApp.getState().tabs[id] ?? [])
        .find((t: any) => t.type === "diff") as any)?.reloadNonce ?? 0, taskId);
    await clickWhenVisible('[data-testid="diff-stale-refresh"]');
    await browser.waitUntil(async () => {
      const after = await browser.execute((id) =>
        ((window.__termic!.useApp.getState().tabs[id] ?? [])
          .find((t: any) => t.type === "diff") as any)?.reloadNonce ?? 0, taskId);
      return (after as number) > (before as number);
    }, { timeoutMsg: "Refresh did not ask the pane to re-read" });
    await waitGone('[data-testid="diff-stale-banner"]', 8_000);
  });

  it("re-reads an already-open diff when the same file is opened again", async () => {
    // "At minimum, make re-clicking the file in the Git panel reload the
    // already-open tab instead of just focusing it" - the tab exists, so this
    // is the branch that used to return the list untouched.
    const nonceOf = () => browser.execute((id) =>
      ((window.__termic!.useApp.getState().tabs[id] ?? [])
        .find((t: any) => t.type === "diff" && t.path === "README.md") as any)?.reloadNonce ?? 0, taskId);
    const before = await nonceOf() as number;
    await browser.execute((id) => {
      window.__termic!.useApp.getState().openPreviewTab(id, {
        type: "diff", path: "README.md", title: "README.md", scope: "unstaged",
      });
    }, taskId);
    await browser.waitUntil(async () => (await nonceOf() as number) > before,
      { timeoutMsg: "re-opening the same diff did not re-read it" });
  });

  it("shows a new file as the file, and keeps the add/remove washes for a changed one", async () => {
    const dir = await browser.execute((id) =>
      (window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id))!.path as string, taskId);
    writeFileSync(path.join(dir, "NEW-NOTES.md"), "# Notes\n\nfirst line\nsecond line\n");
    // The VISIBLE pane: README's diff tab from the cases above stays mounted
    // (display: none) beside the new one.
    const washes = () => browser.execute(() => {
      const pane = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null);
      return {
        inserted: pane?.querySelectorAll(".cm-insertedLine, .cm-changedLine").length ?? 0,
        lines: pane?.querySelectorAll(".cm-line").length ?? 0,
        text: pane?.querySelector(".cm-content")?.textContent ?? "",
      };
    });
    const open = async (file: string) => {
      await browser.execute((id, f) => {
        window.__termic!.useApp.getState().openPreviewTab(id, { type: "diff", path: f, title: f, scope: "unstaged" });
      }, taskId, file);
      await browser.waitUntil(async () => (await washes()).text.length > 0,
        { timeout: 8_000, timeoutMsg: `the diff of ${file} never loaded` });
    };
    const inVisible = (sel: string) => browser.execute((q) => {
      const pane = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null);
      const el = pane?.querySelector<HTMLElement>(q);
      return el ? { shown: el.offsetParent !== null, text: el.textContent ?? "", sandbox: el.getAttribute("sandbox"), kind: el.getAttribute("data-kind") } : null;
    }, sel);
    try {
      await browser.execute(() => localStorage.removeItem("diffNewFileView"));
      await open("NEW-NOTES.md");
      // A new markdown file opens RENDERED: the heading is a heading.
      await browser.waitUntil(async () => (await inVisible('[data-testid="diff-new-preview"] h1'))?.text === "Notes",
        { timeout: 8_000, timeoutMsg: "the new markdown file was not rendered" });
      expect((await inVisible('[data-testid="diff-new-preview"]'))?.kind).toBe("markdown");
      expect((await inVisible('[data-testid="diff-new-preview"]'))?.shown).toBe(true);
      await snap("git-diff-new-file-preview.png");
      // Source shows the text, with no insertion wash, and is remembered.
      await clickWhenVisible('[data-testid="diff-new-view-source"]');
      await browser.waitUntil(async () => !(await inVisible('[data-testid="diff-new-preview"]')),
        { timeout: 5_000, timeoutMsg: "Source did not leave the preview" });
      expect(await browser.execute(() => localStorage.getItem("diffNewFileView"))).toBe("source");
      await browser.waitUntil(async () => (await washes()).text.includes("second line"),
        { timeout: 8_000, timeoutMsg: "the new file's text never showed" });
      const fresh = await washes();
      // Every line is there, and none is painted as an insertion.
      expect(fresh.lines).toBeGreaterThanOrEqual(4);
      expect(fresh.inserted).toBe(0);
      await snap("git-diff-new-file.png");
      // A new HTML file renders in the same empty sandbox HtmlPane uses.
      writeFileSync(path.join(dir, "NEW-REPORT.html"), "<h2>Report</h2><p>ok</p>\n");
      await open("NEW-REPORT.html");
      // Source was chosen above and is remembered, so this opens as source.
      await waitVisible('[data-testid="diff-new-view-source"][aria-checked="true"]');
      await clickWhenVisible('[data-testid="diff-new-view-preview"]');
      await browser.waitUntil(async () => (await inVisible('[data-testid="diff-new-preview"] iframe')) != null,
        { timeout: 8_000, timeoutMsg: "the new HTML file was not rendered" });
      expect((await inVisible('[data-testid="diff-new-preview"] iframe'))?.sandbox).toBe("");
      // The control: a file with a before still gets its washes, and has no
      // preview switch, because a rendered page cannot show what changed.
      await open("README.md");
      await browser.waitUntil(async () => (await washes()).inserted > 0,
        { timeout: 8_000, timeoutMsg: "a changed file lost its add/remove washes" });
      expect(await inVisible('[data-testid="diff-new-preview"]')).toBe(null);
      expect(await inVisible('[data-testid="diff-new-view-source"]')).toBe(null);
    } finally {
      rmSync(path.join(dir, "NEW-NOTES.md"), { force: true });
      rmSync(path.join(dir, "NEW-REPORT.html"), { force: true });
      await browser.execute(() => localStorage.removeItem("diffNewFileView"));
    }
  });

  it("collapses the Unstaged section to its header", async () => {
    // The panel's 4s git poll is skipped while the window is unfocused, and a
    // parallel suite run leaves it unfocused. Drive the fetch instead of
    // waiting for a tick that may never come.
    await browser.execute((id) => {
      window.__termic!.useApp.getState().bumpGitRevision(id);
    }, taskId);
    await browser.waitUntil(async () => (await rowCount("unstaged")) > 0, {
      timeout: 15_000,
      timeoutMsg: "the unstaged section never listed a file",
    });

    await togglePane("unstaged");

    await browser.waitUntil(async () => (await rowCount("unstaged")) === 0, {
      timeout: 4_000,
      timeoutMsg: "the unstaged rows survived the collapse",
    });
    expect(await paneCollapsed("unstaged")).toBe("true");
    await snap("git-pane-collapsed.png");
  });

  it("expands the Unstaged section again", async () => {
    await togglePane("unstaged");

    await browser.waitUntil(async () => (await rowCount("unstaged")) > 0, {
      timeout: 4_000,
      timeoutMsg: "the unstaged rows never came back",
    });
    expect(await paneCollapsed("unstaged")).toBe("false");
  });

  it("remembers the Staged section state in localStorage", async () => {
    await togglePane("staged");
    await browser.waitUntil(
      async () => (await paneCollapsed("staged")) === "true",
      { timeout: 4_000, timeoutMsg: "the staged section never collapsed" },
    );
    expect(
      await browser.execute(() => localStorage.getItem("gitStagedCollapsed")),
    ).toBe("1");

    await togglePane("staged");
    await browser.waitUntil(
      async () => (await paneCollapsed("staged")) === "false",
      { timeout: 4_000, timeoutMsg: "the staged section never expanded" },
    );
    expect(
      await browser.execute(() => localStorage.getItem("gitStagedCollapsed")),
    ).toBe("0");
  });
});

// A diff is not always the right reader for a changed file. A doc added in
// one commit renders as an unbroken wall of `+`, and a markdown file loses
// its preview entirely - so every row offers the file itself as well as its
// diff, through the context menu and an ⌥-click fast path.
// The right side of a diff is the file on disk for "unstaged", "base:" and
// no scope, and there it is editable: an edit re-diffs live, ⌘S writes the
// file, the tab carries the dirty dot. "staged" and "commit:" stay read-only
// and say why, and so does a diff whose file has unsaved changes in an editor.
//
// Edits go in through CodeMirror's own view (`dispatch` with a user event),
// like editor.e2e.ts does: WebDriver's character keys follow the host's
// keyboard layout, so a typed string is not the string that arrives.
describe("diff: edit the working side", () => {
  const MOD = process.platform === "darwin" ? "Meta" : "Control";
  let taskId!: string;
  let dir!: string;
  let original = "";
  const readme = () => readFileSync(path.join(dir, "README.md"), "utf8");

  /** The VISIBLE diff pane: every visited task's tabs stay mounted. */
  const pane = () => browser.execute(() => {
    const p = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null);
    const ro = p?.querySelector<HTMLElement>('[data-testid="diff-readonly"]');
    const right = p?.querySelector(".cm-merge-b .cm-content") ?? p?.querySelector(".cm-content");
    const view = (right as any)?.cmTile?.root?.view;
    return {
      loaded: p?.getAttribute("data-diff-loaded") === "1",
      readOnlyChip: ro ? ro.getAttribute("data-reason") : null,
      readOnly: view ? !!view.state.readOnly : null,
      right: view ? String(view.state.doc.toString()) : "",
      // changed lines of the right side, in either mode
      changed: right?.querySelectorAll(".cm-changedLine, .cm-insertedLine").length ?? 0,
      stale: !!p?.querySelector('[data-testid="diff-stale-banner"]'),
      dismissable: !!p?.querySelector('[data-testid="diff-stale-dismiss"]'),
      // Side by side is off for a one-sided diff (a deleted file), and only
      // a finished load sets that.
      oneSided: !!p?.querySelector<HTMLButtonElement>('[data-testid="diff-mode-side"]')?.disabled,
    };
  });
  /** An edit on the visible diff's right side, as a user's input would make
   *  it; with `focus`, the side then holds the keyboard (for ⌘S). */
  const edit = (where: "start" | "end", text: string) => browser.execute((w, t) => {
    const p = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null);
    const right = p?.querySelector(".cm-merge-b .cm-content") ?? p?.querySelector(".cm-content");
    const view = (right as any)?.cmTile?.root?.view;
    if (!view) throw new Error("no right side in the diff pane");
    view.focus();
    const at = w === "start" ? 0 : view.state.doc.length;
    view.dispatch({ changes: { from: at, insert: t }, selection: { anchor: at + t.length }, userEvent: "input.type" });
  }, where, text);
  const focusRight = () => browser.execute(() => {
    const p = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null);
    const right = p?.querySelector(".cm-merge-b .cm-content") ?? p?.querySelector(".cm-content");
    (right as any)?.cmTile?.root?.view?.focus();
  });
  const save = async () => { await focusRight(); await browser.keys([MOD, "s"]); };
  const diffTab = (scope?: string): Promise<any> => browser.execute((id: string, sc: string | null) =>
    (window.__termic!.useApp.getState().tabs[id] ?? []).find((t: any) => t.type === "diff" && t.path === "README.md" && (t.scope ?? null) === sc),
  taskId, scope ?? null);
  const dirtyDot = (tabId: string) => browser.execute((tid) =>
    !!document.querySelector(`[data-tab-id="${tid}"] [data-testid="tab-dirty-dot"]`), tabId);
  const openDiff = async (scope?: string, file = "README.md") => {
    await browser.execute((id, sc, f) => {
      window.__termic!.useApp.getState().openPreviewTab(id, { type: "diff", path: f, title: f, scope: sc as any, permanent: true });
    }, taskId, scope as any, file);
    await browser.waitUntil(async () => { const s = await pane(); return s.loaded && s.right.length > 0; },
      { timeout: 8_000, timeoutMsg: `the ${scope ?? "default"} diff never loaded` });
  };
  /** The visible editor tab's text (not the diff's), for the two-buffer
   *  cases; with `insert`, an edit at its start first. */
  const editorText = (insert?: string) => browser.execute((ins) => {
    const v = [...document.querySelectorAll<HTMLElement>(".cm-editor")]
      .filter(e => e.offsetParent !== null && !e.closest('[data-testid="diff-pane"]'))
      .map(e => (e.querySelector(".cm-content") as any)?.cmTile?.root?.view).find(Boolean);
    if (!v) return "";
    if (ins) v.dispatch({ changes: { from: 0, insert: ins }, userEvent: "input.type" });
    return String(v.state.doc.toString());
  }, insert ?? "");
  const dialog = (title: string) => browser.execute((tt) =>
    !![...document.querySelectorAll('[role="dialog"]')].find(d => (d.textContent ?? "").includes(tt)), title);
  const clickInDialog = (title: string, testid: string) => browser.execute((tt, tid) => {
    const d = [...document.querySelectorAll('[role="dialog"]')].find(x => (x.textContent ?? "").includes(tt));
    (d?.querySelector(`[data-testid="${tid}"]`) as HTMLElement | null)?.click();
  }, title, testid);
  const activate = (tabId: string) => browser.execute((id, tid) =>
    window.__termic!.useApp.getState().setActiveTabId(id, tid), taskId, tabId);
  const addEditTab = () => browser.execute((id) => {
    const tid = crypto.randomUUID();
    window.__termic!.useApp.getState().addTab(id, { id: tid, type: "edit", path: "README.md", title: "README.md" } as any);
    return tid;
  }, taskId);

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-diff-edit");
    dir = await browser.execute((id) =>
      (window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id))!.path as string, taskId);
    original = readme();
    writeFileSync(path.join(dir, "README.md"), original + "\nchanged by the agent\n");
  });

  after(async () => {
    if (!dir) return;
    execGit(`git -C "${dir}" reset -q -- README.md`);
    writeFileSync(path.join(dir, "README.md"), original);
    await browser.execute((id) => {
      const s = window.__termic!.useApp.getState();
      // Straight through the store: the close prompts are the subject of
      // these cases, not something teardown should click through.
      for (const t of s.tabs[id] ?? []) if (t.type === "diff" || t.type === "edit") s.closeTab(id, t.id);
      localStorage.removeItem("diffMode");
    }, taskId);
    if (taskId) await archiveTask(taskId);
  });

  it("re-diffs on an edit to the right side, in either mode, and marks the tab dirty", async () => {
    await browser.execute(() => localStorage.setItem("diffMode", "unified"));
    await openDiff("unstaged");
    const s0 = await pane();
    expect(s0.readOnlyChip).toBe(null);
    expect(s0.readOnly).toBe(false);
    const tab = await diffTab("unstaged");
    expect(await dirtyDot(tab.id)).toBe(false);
    await edit("end", "\ntyped in the diff\n");
    await browser.waitUntil(async () => (await pane()).changed > s0.changed,
      { timeout: 5_000, timeoutMsg: "an edit did not add a changed line to the unified diff" });
    await browser.waitUntil(() => dirtyDot(tab.id), { timeout: 5_000, timeoutMsg: "no dirty dot after an edit" });
    await snap("git-diff-edit-unified.png");

    // Switching modes keeps the unsaved text, and the side view re-diffs too.
    await browser.execute(() => (document.querySelector('[data-testid="diff-mode-side"]') as HTMLElement).click());
    await browser.waitUntil(async () => browser.execute(() =>
      !![...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null)?.querySelector(".cm-merge-b")),
      { timeout: 8_000, timeoutMsg: "the side-by-side view never mounted" });
    await browser.waitUntil(async () => (await pane()).right.includes("typed in the diff"),
      { timeout: 5_000, timeoutMsg: "switching to side by side lost the unsaved edit" });
    const sideBefore = (await pane()).changed;
    await edit("end", "and on the side\n");
    await browser.waitUntil(async () => (await pane()).changed > sideBefore,
      { timeout: 5_000, timeoutMsg: "an edit on the side did not re-diff" });
    expect(await dirtyDot(tab.id)).toBe(true);
    await snap("git-diff-edit-side.png");
    await browser.execute(() => (document.querySelector('[data-testid="diff-mode-unified"]') as HTMLElement).click());
    await browser.waitUntil(async () => (await pane()).right.includes("and on the side"),
      { timeout: 5_000, timeoutMsg: "switching back to unified lost the edit" });
    // Nothing reached the disk yet.
    expect(readme()).not.toContain("typed in the diff");
  });

  it("moves a review comment with its line as text is typed above it", async () => {
    const line = (await pane()).right.split("\n").indexOf("changed by the agent") + 1;
    expect(line).toBeGreaterThan(0);
    const cid: string = await browser.execute((id: string, l: number) => window.__termic!.useReviewComments.getState().add({
      taskId: id, file: "README.md", startLine: l, endLine: l, quote: "changed by the agent", body: "e2e anchor", source: "diff",
    } as any), taskId, line);
    try {
      await browser.waitUntil(async () => browser.execute(() =>
        !![...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null)?.querySelector(".tc-comment-card")),
        { timeout: 5_000, timeoutMsg: "the comment card never rendered" });
      await edit("start", "a\nb\n");
      await browser.waitUntil(async () => (await browser.execute((id: string, c: string) =>
        (window.__termic!.useReviewComments.getState().byTask[id] ?? []).find((x: any) => x.id === c)?.startLine, taskId, cid)) === line + 2,
        { timeout: 5_000, timeoutMsg: "the comment did not move down with its line" });
    } finally {
      await browser.execute((id, c) => window.__termic!.useReviewComments.getState().remove(id, c), taskId, cid);
    }
  });

  it("writes the file on ⌘S and clears the dirty dot", async () => {
    const tab = await diffTab("unstaged");
    await save();
    await browser.waitUntil(async () => readme().includes("and on the side"),
      { timeout: 8_000, timeoutMsg: "⌘S did not write the file" });
    expect(readme()).toContain("typed in the diff");
    expect(readme().startsWith("a\nb\n")).toBe(true);
    await browser.waitUntil(async () => !(await dirtyDot(tab.id)), { timeout: 5_000, timeoutMsg: "the dirty dot stayed after saving" });
    // Our own write is not news: no stale banner after the fs tick.
    await browser.execute((id) => window.__termic!.useApp.getState().bumpFsRevision(id), taskId);
    // The pane's stale check is one diff-sides read; one of our own, issued
    // after it, comes back after it.
    await browser.execute(async (id) => { await window.__termic!.ipc.taskFileDiffSides(id, "README.md", "unstaged"); }, taskId);
    expect((await pane()).stale).toBe(false);
  });

  it("asks before overwriting a file that changed on disk while the diff held edits", async () => {
    await edit("end", "mine\n");
    const theirs = original + "\nwritten by the agent meanwhile\n";
    writeFileSync(path.join(dir, "README.md"), theirs);
    await browser.execute((id) => window.__termic!.useApp.getState().bumpFsRevision(id), taskId);
    await browser.waitUntil(async () => (await pane()).stale, { timeout: 8_000, timeoutMsg: "no stale banner" });
    // The edit is still there: no auto-reload.
    expect((await pane()).right).toContain("mine");
    await snap("git-diff-edit-stale.png");

    await save();
    await browser.waitUntil(() => dialog("File changed on disk"), { timeout: 5_000, timeoutMsg: "save did not ask before overwriting" });
    await snap("git-diff-edit-overwrite.png");
    await clickInDialog("File changed on disk", "confirm-cancel");
    await browser.waitUntil(async () => !(await dialog("File changed on disk")), { timeout: 5_000 });
    expect(readme()).toBe(theirs);

    await save();
    await browser.waitUntil(() => dialog("File changed on disk"), { timeout: 5_000, timeoutMsg: "second save did not ask" });
    await clickInDialog("File changed on disk", "confirm-ok");
    await browser.waitUntil(async () => readme().includes("mine"), { timeout: 8_000, timeoutMsg: "Overwrite did not write" });
    await browser.waitUntil(async () => !(await pane()).stale, { timeout: 5_000, timeoutMsg: "the banner stayed after saving" });
  });

  it("goes read-only while an editor tab holds unsaved changes to the same file", async () => {
    const diffId = (await diffTab("unstaged")).id;
    const editId = await addEditTab();
    await browser.waitUntil(async () => (await editorText()).length > 0, { timeout: 8_000, timeoutMsg: "the editor tab never loaded" });
    await editorText("editor edit ");
    await browser.waitUntil(() => dirtyDot(editId), { timeout: 5_000, timeoutMsg: "the editor never went dirty" });

    await activate(diffId);
    await browser.waitUntil(async () => (await pane()).readOnlyChip === "editor",
      { timeout: 5_000, timeoutMsg: "the diff did not say it is read-only for the dirty editor" });
    expect((await pane()).readOnly).toBe(true);
    await snap("git-diff-edit-editor-dirty.png");

    // The editor lets go (closed without saving): the diff is editable again.
    await browser.execute((id, tid) => window.__termic!.useApp.getState().closeTab(id, tid), taskId, editId);
    await activate(diffId);
    await browser.waitUntil(async () => { const s = await pane(); return s.readOnlyChip === null && s.readOnly === false; },
      { timeout: 5_000, timeoutMsg: "the diff stayed read-only after the editor closed" });
  });

  it("reloads a clean editor tab on the same file after a save in the diff", async () => {
    const diffId = (await diffTab("unstaged")).id;
    const editId = await addEditTab();
    await browser.waitUntil(async () => (await editorText()).length > 0, { timeout: 8_000, timeoutMsg: "editor never loaded" });
    await activate(diffId);
    await browser.waitUntil(async () => (await pane()).readOnly === false, { timeout: 5_000 });
    await edit("end", "saved from the diff\n");
    await save();
    await browser.waitUntil(async () => readme().includes("saved from the diff"), { timeout: 8_000, timeoutMsg: "save did not land" });
    await activate(editId);
    await browser.waitUntil(async () => (await editorText()).includes("saved from the diff"),
      { timeout: 8_000, timeoutMsg: "the clean editor tab did not pick up the diff's save" });
    await browser.execute((id, tid) => window.__termic!.useApp.getState().closeTab(id, tid), taskId, editId);
    await activate(diffId);
  });

  it("keeps unsaved edits, read-only under the banner, when the file is deleted and the view rebuilds", async () => {
    const tab = await diffTab("unstaged");
    await browser.waitUntil(async () => (await pane()).readOnly === false, { timeout: 5_000 });
    await edit("end", "kept through the delete\n");
    await browser.waitUntil(() => dirtyDot(tab.id), { timeout: 5_000, timeoutMsg: "no dirty dot after an edit" });
    const file = path.join(dir, "README.md");
    const onDisk = readme();
    rmSync(file);
    try {
      await browser.execute((id) => window.__termic!.useApp.getState().bumpFsRevision(id), taskId);
      await browser.waitUntil(async () => (await pane()).stale, { timeout: 8_000, timeoutMsg: "no stale banner after the delete" });
      // Still editable until the rebuild, so the banner can still be dismissed.
      expect((await pane()).dismissable).toBe(true);

      // A mode switch rebuilds the view from a fresh read, which now finds no
      // file. Wait for that read to have LANDED (the diff turns one-sided), not
      // for `data-diff-loaded`: a deleted file has no fingerprint, so that flag
      // is "0" once the load is done, and "1" only in the gap before it, where
      // the old view already reads as read-only. Polling caught that gap on
      // macOS and missed it on Windows.
      await browser.execute(() => (document.querySelector('[data-testid="diff-mode-side"]') as HTMLElement).click());
      await browser.waitUntil(async () => { const s = await pane(); return s.oneSided && s.readOnly === true; },
        { timeout: 8_000, timeoutMsg: "the diff did not go read-only once the file was gone" });
      const s = await pane();
      expect(s.right).toContain("kept through the delete");
      expect(s.stale).toBe(true);
      // Refresh is the only way out now, so the banner cannot be dismissed.
      expect(s.dismissable).toBe(false);
      expect(await dirtyDot(tab.id)).toBe(true);
    } finally {
      // Back on disk even when the case failed half way, or every later case
      // reading README fails on ENOENT instead of on its own subject.
      if (!existsSync(file)) writeFileSync(file, onDisk);
    }

    // Refresh is the one way to drop them, and it asks.
    await browser.execute(() => (document.querySelector('[data-testid="diff-stale-refresh"]') as HTMLElement).click());
    await browser.waitUntil(() => dialog("Discard unsaved changes?"), { timeout: 5_000, timeoutMsg: "Refresh did not ask before discarding" });
    await clickInDialog("Discard unsaved changes?", "confirm-ok");
    await browser.waitUntil(async () => { const p = await pane(); return !p.stale && p.readOnly === false && !p.right.includes("kept through the delete"); },
      { timeout: 8_000, timeoutMsg: "Refresh did not reload the file" });
    expect(await dirtyDot(tab.id)).toBe(false);
    await browser.execute(() => (document.querySelector('[data-testid="diff-mode-unified"]') as HTMLElement).click());
  });

  it("keeps a CRLF file CRLF on ⌘S after an edit and a mode switch", async () => {
    const file = path.join(dir, "README.md");
    const onDisk = readme();
    const crlf = onDisk.replace(/\r?\n/g, "\r\n");
    writeFileSync(file, crlf);
    try {
      // A fresh load, so the view is built from the CRLF file.
      const old = await diffTab("unstaged");
      if (old) await browser.execute((id, tid) => window.__termic!.useApp.getState().closeTab(id, tid), taskId, old.id);
      await openDiff("unstaged");
      const tab = await diffTab("unstaged");
      await browser.waitUntil(async () => (await pane()).readOnly === false, { timeout: 5_000, timeoutMsg: "the CRLF diff never became editable" });
      await edit("start", "crlf kept ");
      await browser.waitUntil(() => dirtyDot(tab.id), { timeout: 5_000, timeoutMsg: "no dirty dot after an edit" });

      // The switch rebuilds the view from the carried buffer, which is where
      // the separator used to be lost.
      await browser.execute(() => (document.querySelector('[data-testid="diff-mode-side"]') as HTMLElement).click());
      await browser.waitUntil(async () => browser.execute(() =>
        !![...document.querySelectorAll<HTMLElement>('[data-testid="diff-pane"]')].find(el => el.offsetParent !== null)?.querySelector(".cm-merge-b")),
        { timeout: 8_000, timeoutMsg: "the side-by-side view never mounted" });
      await browser.waitUntil(async () => (await pane()).right.startsWith("crlf kept "),
        { timeout: 5_000, timeoutMsg: "switching to side by side lost the unsaved edit" });
      // Still one line per line: the carried text must not run together.
      expect((await pane()).right.split("\n").length).toBe(crlf.split("\r\n").length);

      await save();
      await browser.waitUntil(async () => readme().startsWith("crlf kept "), { timeout: 8_000, timeoutMsg: "⌘S did not write the file" });
      expect(readme()).toBe("crlf kept " + crlf);
      await browser.waitUntil(async () => !(await dirtyDot(tab.id)), { timeout: 5_000, timeoutMsg: "the dirty dot stayed after saving" });
      await browser.execute(() => (document.querySelector('[data-testid="diff-mode-unified"]') as HTMLElement).click());
    } finally {
      writeFileSync(file, onDisk);
      await browser.execute((id) => window.__termic!.useApp.getState().bumpFsRevision(id), taskId);
    }
  });

  it("keeps a staged diff and a historical one read-only, and says why", async () => {
    execGit(`git -C "${dir}" add README.md`);
    writeFileSync(path.join(dir, "README.md"), readme() + "\nunstaged on top\n");
    await openDiff("staged");
    await browser.waitUntil(async () => (await pane()).readOnlyChip === "staged",
      { timeout: 5_000, timeoutMsg: "a staged diff did not say it is read-only" });
    expect((await pane()).readOnly).toBe(true);
    await snap("git-diff-edit-staged.png");
    const staged = await diffTab("staged");
    expect(await dirtyDot(staged.id)).toBe(false);

    // The last commit that touched README, so the file is text on both sides.
    const sha = execGit(`git -C "${dir}" log -1 --format=%H -- README.md`).toString().trim();
    await browser.execute((id, s) => {
      window.__termic!.useApp.getState().openPreviewTab(id, { type: "diff", path: "README.md", title: "README.md", scope: `commit:${s}` as any, permanent: true });
    }, taskId, sha);
    await browser.waitUntil(async () => (await pane()).readOnlyChip === "commit",
      { timeout: 8_000, timeoutMsg: "a historical diff did not say it is read-only" });
    expect((await pane()).readOnly).toBe(true);
  });
});

describe("git open whole file", () => {
  let taskId!: string;
  /** Working tree this spec dirties. Captured at describe scope so teardown
   *  can put it back after a throw ANYWHERE in the body, not only after the
   *  happy path: the deletion below is staged, and the next describe in this
   *  file makes a commit, which would otherwise commit it. */
  let root = "";
  /** Untracked file this spec adds. The fixture seed self-heals TRACKED
   *  paths and deliberately leaves untracked ones alone, so this is ours to
   *  remove or the NEXT run boots on a dirty tree (see the e2e skill). */
  let addedDoc = "";

  after(async () => {
    if (addedDoc) rmSync(addedDoc, { force: true });
    // Idempotent and correct whether or not the deletion was ever staged:
    // restores index and worktree from HEAD in one step, and is a no-op if
    // the body threw before touching README at all.
    if (root) {
      try { execSync("git checkout -q HEAD -- README.md", { cwd: root }); } catch { /* nothing to restore */ }
    }
    if (taskId) await archiveTask(taskId);
  });

  /** Dispatched, not driven: a WebDriver right-click does not reach Radix's
   *  onContextMenu in this WKWebView, so the spec goes in through the real
   *  trigger the way files.e2e.ts does. */
  const openRowMenu = async (testid: string, rel: string) => {
    // Tag whatever is already on screen, so the wait below can only be
    // satisfied by a NEW menu. Waiting for menus to DISAPPEAR does not work
    // here: helpers' dismissOverlays neutralises a stale Radix menu rather
    // than removing it (detaching a React-managed node tears down the root),
    // so "no menu in the DOM" is a state the app never reliably reaches.
    await browser.execute(() => {
      document.querySelectorAll('[role="menu"]').forEach(m => m.setAttribute("data-e2e-stale", "1"));
    });
    await browser.keys(["Escape"]);
    await browser.execute((sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) throw new Error(`no row ${sel}`);
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, button: 2,
        clientX: r.left + 10, clientY: r.top + 10,
      }));
    }, `[data-testid="${testid}"][data-path="${rel}"]`);
    await browser.waitUntil(async () => (await menuItems()).length > 0,
      { timeout: 8_000, timeoutMsg: `the context menu never opened for ${rel}` });
  };

  /** Scoped to the menu holding the path items, never a bare [role="menu"]:
   *  menus stack and a closing one can linger. Read from innerText, because
   *  ContextMenuItem leaves `role` undefined for plain items. */
  const menuItems = () => browser.execute(() => {
    const menu = [...document.querySelectorAll('[role="menu"]:not([data-e2e-stale])')]
      .find(m => (m as HTMLElement).innerText.includes("Copy path")) as HTMLElement | undefined;
    if (!menu) return [] as string[];
    return menu.innerText.split("\n").map(t => t.trim()).filter(Boolean);
  }) as Promise<string[]>;

  /** Local, NOT the shared helper: that one queries `[role="menuitem"]`, and
   *  ContextMenuItem leaves `role` undefined for plain items, so the ARIA
   *  selector matches nothing here (files.e2e.ts measured the same). */
  const clickItem = (label: string) => browser.execute((text) => {
    const menu = [...document.querySelectorAll('[role="menu"]:not([data-e2e-stale])')]
      .find(m => (m as HTMLElement).innerText.includes("Copy path")) as HTMLElement | undefined;
    if (!menu) throw new Error("the file context menu is not open");
    // Deepest node whose own text is exactly the label, so a wrapper that
    // merely contains it is never clicked instead.
    const item = [...menu.querySelectorAll("*")].reverse()
      .find(i => (i as HTMLElement).innerText?.trim() === text) as HTMLElement | undefined;
    if (!item) throw new Error(`no menu item "${text}"`);
    item.click();
  }, label);

  /** Every tab open on the task, as `${type}:${path}` - the assertion is
   *  about which READER opened, so the type is the whole point. */
  const openTabs = () => browser.execute((id) =>
    (window.__termic!.useApp.getState().tabs[id] ?? [])
      .filter((t: any) => t.type === "edit" || t.type === "diff")
      .map((t: any) => `${t.type}:${t.path}`), taskId) as Promise<string[]>;

  const waitForTab = async (want: string, msg: string) => {
    try {
      await browser.waitUntil(async () => (await openTabs()).includes(want), { timeout: 8_000 });
    } catch {
      // Name what DID open: "no edit tab" is a much slower thing to debug
      // than "a diff opened instead".
      throw new Error(`${msg} (open: ${JSON.stringify(await openTabs())})`);
    }
  };

  it("lists a new doc and a deleted file as changes", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-git-openfile");

    root = await browser.execute((id) =>
      (window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id))!.path as string, taskId) as string;
    // A NEW markdown file is the case that motivates the feature: its diff
    // is every line prefixed `+`, which is the worst way to read a spec.
    addedDoc = path.join(root, "OPENFILE-NOTES.md");
    writeFileSync(addedDoc, "# Notes\n\nA doc that reads better as itself.\n");
    // A DELETION is the negative case: there is no working-tree file, so
    // there is nothing to open and the item must not be offered.
    //
    // Deleted in the WORKING TREE, not staged (`git rm`): a staged row
    // renders in the Staged pane, and the preceding describe toggles that
    // pane's collapse state, so this spec would depend on which way it was
    // left. Both of this spec's files now live in Unstaged.
    rmSync(path.join(root, "README.md"), { force: true });

    await openRightTab("Git");
    await selectGitView("commit");
    // A collapsed pane renders no rows, and the collapse flag is global and
    // outlives the describe that set it, so ask rather than assume.
    await browser.execute(() => {
      const h = document.querySelector('[data-testid="git-pane-header"][data-pane="unstaged"]') as HTMLElement | null;
      if (h?.getAttribute("data-collapsed") === "true") h.click();
    });
    await browser.execute((id) => window.__termic!.useApp.getState().bumpGitRevision(id), taskId);
    await waitVisible('[data-testid="git-file-row"][data-path="OPENFILE-NOTES.md"]');
    await waitVisible('[data-testid="git-file-row"][data-path="README.md"]');
  });

  it("offers Open file on a changed row, and opens the file rather than its diff", async () => {
    await openRowMenu("git-file-row", "OPENFILE-NOTES.md");
    expect(await menuItems()).toContain("Open file");

    await clickItem("Open file");
    await waitForTab("edit:OPENFILE-NOTES.md", "Open file did not open an editor tab");

    // The point of the feature: this is NOT the diff reader. Nothing opened
    // a diff for the same path.
    expect(await openTabs()).not.toContain("diff:OPENFILE-NOTES.md");
    await snap("git-open-whole-file.png");
  });

  it("keeps the row selected so the list does not lose your place", async () => {
    // A state attribute, not the themed border class: the promise is "the
    // row is still the selected one", and a class string is not that.
    const selected = await browser.execute(() =>
      document.querySelector('[data-testid="git-file-row"][data-path="OPENFILE-NOTES.md"]')
        ?.getAttribute("data-selected"));
    expect(selected).toBe("true");
  });

  it("does not offer Open file for a deleted file", async () => {
    await openRowMenu("git-file-row", "README.md");
    const items = await menuItems();
    // The eye is hidden on a deletion for the same reason (no working-tree
    // content to anchor to); Open file follows it, rather than opening an
    // editor on a path that is gone.
    expect(items).not.toContain("Open file");
    // Proves the menu really is this row's and really opened, so the
    // assertion above is a real absence rather than an empty read. The path
    // items are split in two ("Copy path" alone is not an entry), and the
    // git actions name the pane the deletion is staged in.
    expect(items).toContain("Copy path (relative)");
    expect(items).toContain("Discard changes");
    // The next case clicks a row button for real, and an open menu is
    // hit-tested over it. dismissOverlays neutralises the menu (it cannot
    // remove it - see openRowMenu) which is exactly what a real click needs.
    await dismissOverlays();
  });

  it("puts an Open file button on the row itself", async () => {
    // The affordance the maintainer went looking for first: the menu and the
    // modifier are both invisible at rest, so the row carries the action too.
    const btn = '[data-testid="git-file-row"][data-path="OPENFILE-NOTES.md"] button[aria-label="Open file"]';
    await waitVisible(btn);

    // Drive it from a diff, so "it opened the file" is a real transition
    // rather than something a previous case already left on screen.
    await browser.execute((id) => {
      window.__termic!.useApp.getState().openPreviewTab(id, {
        type: "diff", path: "OPENFILE-NOTES.md", title: "Δ OPENFILE-NOTES.md", scope: "unstaged",
      });
    }, taskId);
    await waitForTab("diff:OPENFILE-NOTES.md", "the diff never opened to switch away from");

    await clickWhenVisible(btn);
    await waitForTab("edit:OPENFILE-NOTES.md", "the row button did not open the file");
  });

  it("does not stage the file when its row buttons are double-clicked", async () => {
    // The row's dblclick stages, so a read-only button that stops only
    // `click` mutates the index on the second one. Asserted through the
    // real staged/unstaged panes, which is what the user would see.
    const paneOf = (rel: string) => browser.execute((r) => {
      const row = document.querySelector(`[data-testid="git-file-row"][data-path="${r}"]`);
      return row?.getAttribute("data-pane") ?? null;
    }, rel);
    const dblClick = (sel: string) => browser.execute((s2) => {
      const el = document.querySelector(s2) as HTMLElement | null;
      if (!el) throw new Error(`no element ${s2}`);
      el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    }, sel);

    const row = '[data-testid="git-file-row"][data-path="OPENFILE-NOTES.md"]';
    expect(await paneOf("OPENFILE-NOTES.md")).toBe("unstaged");

    await dblClick(`${row} button[aria-label="Open file"]`);
    expect(await paneOf("OPENFILE-NOTES.md")).toBe("unstaged");

    // The eye had the same hole before this change, so it is pinned too.
    await dblClick(`${row} button[aria-pressed]`);
    expect(await paneOf("OPENFILE-NOTES.md")).toBe("unstaged");
  });

  it("has no Open file button on a deleted row", async () => {
    const gone = await browser.execute(() =>
      document.querySelectorAll('[data-testid="git-file-row"][data-path="README.md"] button[aria-label="Open file"]').length);
    expect(gone).toBe(0);
  });

  it("⌥-click opens the file, plain click still opens the diff", async () => {
    const clickRow = (rel: string, alt: boolean) => browser.execute((sel, withAlt) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) throw new Error(`no row ${sel}`);
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent("click", {
        bubbles: true, cancelable: true, altKey: withAlt,
        clientX: r.left + 10, clientY: r.top + 10,
      }));
    }, `[data-testid="git-file-row"][data-path="${rel}"]`, alt);

    // Plain click: the diff, which is what this panel is for.
    await clickRow("OPENFILE-NOTES.md", false);
    await waitForTab("diff:OPENFILE-NOTES.md", "a plain click did not open the diff");

    // ⌥-click: the file. It recycles the same preview slot, so the diff
    // gives way to the editor rather than both piling up.
    await clickRow("OPENFILE-NOTES.md", true);
    await waitForTab("edit:OPENFILE-NOTES.md", "⌥-click did not open the file");
    await browser.waitUntil(async () => !(await openTabs()).includes("diff:OPENFILE-NOTES.md"),
      { timeoutMsg: "the diff tab was left behind instead of being recycled" });
  });

  it("offers the same reading from the Compare tab", async () => {
    await selectGitView("compare");
    await waitVisible('[data-testid="compare-file-row"][data-path="OPENFILE-NOTES.md"]');

    await openRowMenu("compare-file-row", "OPENFILE-NOTES.md");
    expect(await menuItems()).toContain("Open file");
    await clickItem("Open file");
    await waitForTab("edit:OPENFILE-NOTES.md", "Compare's Open file did not open an editor tab");
    await selectGitView("commit");
  });

  // The happy-path restore. `after()` repeats it as the safety net, because
  // this `it` never runs if an earlier one throws.
  it("restores the fixture tree", async () => {
    execSync("git checkout -q HEAD -- README.md", { cwd: root });
    rmSync(addedDoc, { force: true });
    addedDoc = "";
    await browser.execute((id) => window.__termic!.useApp.getState().bumpGitRevision(id), taskId);
    await waitGone('[data-testid="git-file-row"][data-path="OPENFILE-NOTES.md"]', 8_000);
  });
});

// Tasks here open the repo ROOT, so every case below edits this one working
// tree and has to put it back.
/** Select one of the Git tab's sub-tabs. The choice is PERSISTED (a review
 *  outlives a task switch and a relaunch), and the e2e profile is reused
 *  between runs, so a spec that needs the staging view has to ask for it
 *  rather than assume the panel opens there. */
async function selectGitView(view: "commit" | "compare" | "history"): Promise<void> {
  await browser.waitUntil(
    () => browser.execute((v) => {
      const el = document.querySelector(`[data-testid="git-view-${v}"]`) as HTMLElement | null;
      if (!el) return false;
      el.click();
      return true;
    }, view),
    { timeout: 10_000, timeoutMsg: `the Git tab never offered the ${view} sub-tab` },
  );
}

const fixture = process.env.E2E_FIXTURE ?? path.join(process.cwd(), ".e2e", "fixture-repo");

// GH #199: committed work used to vanish from termic the moment the tree went
// clean, sending people to VS Code or Fork to see what an agent had just done.
// The Graph section of the Commit tab is that view: real commits, each expandable into
// the files it touched, each file opening a diff of THAT revision.
describe("git history tab", () => {
  let taskId!: string;
  /** Subject of the commit this spec makes, unique per run so a leftover
   *  fixture commit from an earlier run can't satisfy the assertions. */
  // Stamped, and so is the FILE. This spec used to commit a fixed
  // `history-probe.txt` containing a fixed "probe\n": on the second run
  // against a fixture repo that still had the first run's commit, `git add`
  // staged nothing, `git commit` exited non-zero, and the whole describe fell
  // over on an execSync throw. It also asserts the file is an ADD in this
  // commit, which is only true while the name is new.
  const stamp = Date.now();
  const subject = `e2e history probe ${stamp}`;
  const probe = `history-probe-${stamp}.txt`;
  /** The fixture's own branch, read rather than assumed: the picker lists it
   *  by name and `main` vs `master` depends on the seeding git's defaults. */
  const BRANCH = execGit(`git -C "${fixture}" branch --show-current`).toString().trim();

  after(async () => {
    if (taskId) await archiveTask(taskId);
    // The commit + its file are ours: drop them so the next run's clean-tree
    // and history specs start from the seeded fixture again.
    try {
      // Only ours: a reset that fired blind would throw away whatever the
      // fixture legitimately holds if this spec never got as far as committing.
      const head = execGit(`git -C "${fixture}" log -1 --pretty=%s`).toString().trim();
      if (head === subject) execGit(`git -C "${fixture}" reset --hard HEAD~1`, { stdio: "ignore" });
    } catch { /* the commit never landed */ }
  });

  /** Open the Git tab's History sub-tab. The graph was its own top-level tab
   *  (GH #199), then a collapsible section at the foot of the staging view;
   *  it is one of three sub-tabs now (Commit / Compare / History), full
   *  height, so reaching it is the tab plus one sub-tab click. */
  const openGraph = async () => {
    await openRightTab("Git");
    await selectGitView("history");
    await waitVisible('[data-testid="history-panel"]');
  };

  /** Subjects of the commit rows currently rendered, newest first. */
  const commitSubjects = () =>
    browser.execute(() =>
      [...document.querySelectorAll('[data-testid="history-subject"]')].map(
        (e) => (e as HTMLElement).innerText,
      ),
    ) as Promise<string[]>;

  /** The same, but only once the graph has finished fetching.
   *
   *  Changing the scope does not clear the list: `HistoryPanel` calls
   *  `setCommits` on success only, so the rows of the scope you just LEFT stay
   *  on screen until the new page lands. Reading between those two moments
   *  gives you the previous scope's commits, and they look exactly like a real
   *  answer. On this Mac the fetch lands before the next line runs, so the gap
   *  does not exist; on the CI runner it does, and this file failed there
   *  three releases running while passing everywhere else.
   *
   *  Hence the panel's own `data-loading`, not a count that stopped moving: a
   *  list is "stable" for the whole duration of a slow fetch, so quiet is not
   *  evidence of anything. */
  const settledSubjects = async (): Promise<string[]> => {
    await browser.waitUntil(
      () => browser.execute(() =>
        document.querySelector('[data-testid="history-panel"]')
          ?.getAttribute("data-loading") === "false"),
      { timeout: 15_000, timeoutMsg: "the commit graph never finished loading" },
    );
    return commitSubjects();
  };

  it("lists real commits, newest first", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-history");

    // A commit made OUTSIDE the app: the tab must read the repo, not some
    // in-app cache of what termic itself committed.
    writeFileSync(path.join(fixture, probe), "probe\n");
    execGit(`git -C "${fixture}" add "${probe}"`);
    execGit(`git -C "${fixture}" commit -q -m "${subject}"`);

    await openGraph();

    await browser.waitUntil(
      async () => (await commitSubjects())[0] === subject,
      { timeout: 15_000, timeoutMsg: "the new commit never appeared at the top of the Graph" },
    );
    // The seeded repo's own first commit is under it — this is a list, not a
    // single row.
    expect((await commitSubjects()).length).toBeGreaterThan(1);
    // Every row draws its lane gutter.
    const gutters = await browser.execute(() =>
      document.querySelectorAll('[data-testid="history-commit"] svg').length);
    expect(gutters).toBeGreaterThan(1);
    // The tip carries its branch as a ref chip.
    const refs = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="history-ref"]')].map(e => (e as HTMLElement).innerText));
    expect(refs.join(" ")).toContain("main");

    await snap("git-history.png");
  });

  it("expands a commit into the files it touched", async () => {
    await browser.execute(() => {
      const row = document.querySelector('[data-testid="history-commit-row"]') as HTMLElement;
      row.click();
    });
    await waitVisible('[data-testid="history-commit-detail"]');
    await browser.waitUntil(
      () =>
        // `probe` is PASSED, never closed over: this callback is serialised
        // and evaluated in the webview, where a Node-side variable does not
        // exist ("Can't find variable: probe").
        browser.execute((file) =>
          [...document.querySelectorAll('[data-testid="history-file-row"]')].some(
            (e) => e.getAttribute("data-path") === file,
          ), probe,
        ),
      { timeout: 10_000, timeoutMsg: "the commit's file list never appeared" },
    );
    // The expanded row shows the short sha, so the user can tell which
    // revision they are looking at.
    const detail = await browser.execute(() =>
      (document.querySelector('[data-testid="history-commit-detail"]') as HTMLElement).innerText);
    expect(detail).toMatch(/[0-9a-f]{7}/);
    await snap("git-history-expanded.png");
  });

  it("opens a file's diff AT that commit, not the working tree", async () => {
    // Dirty the file in the working tree first: a commit diff that leaked the
    // worktree side would show this text.
    writeFileSync(path.join(fixture, probe), "probe\nWORKTREE ONLY\n");

    await browser.execute((file) => {
      const f = [...document.querySelectorAll('[data-testid="history-file-row"]')].find(
        (e) => e.getAttribute("data-path") === file,
      ) as HTMLElement;
      f.click();
    }, probe);

    // The tab carries the commit scope...
    const scope = await browser.waitUntil(
      async () =>
        browser.execute((id, file) => {
          const tab = (window.__termic!.useApp.getState().tabs[id] ?? []).find(
            (t: any) => t.type === "diff" && t.path === file,
          );
          return tab?.scope ?? null;
        }, taskId, probe),
      { timeout: 10_000, timeoutMsg: "no diff tab opened for the commit's file" },
    ) as unknown as string;
    expect(scope).toMatch(/^commit:[0-9a-f]{7,}$/);

    // ...and the backend resolves that scope to the two REVISIONS: the file is
    // an add in this commit (no left side), and the right side is the
    // committed content, never the dirtied working tree.
    const sides = await browser.execute(
      (id, sc, file) => window.__termic!.ipc.taskFileDiffSides(id, file, sc),
      taskId,
      scope,
      probe,
    );
    expect(sides.original_exists).toBe(false);
    expect(sides.modified).toBe("probe\n");
    expect(sides.modified).not.toContain("WORKTREE ONLY");

    // Restore the working tree for the specs that follow.
    writeFileSync(path.join(fixture, probe), "probe\n");
  });

  it("keeps the review affordances off a historical diff", async () => {
    // The commit chip identifies the revision; "Mark as viewed" and "Comment"
    // (both of which address the LIVE file) must not be offered.
    await waitVisible('[data-testid="diff-commit-chip"]');
    const header = await browser.execute(() =>
      (document.querySelector('[data-testid="diff-commit-chip"]')!.parentElement as HTMLElement).innerText);
    expect(header).not.toContain("Mark as viewed");
    expect(header).not.toContain("Comment");
  });

  const trigger = '[data-testid="history-scope"]';
  const scope = () =>
    browser.execute((sel) => {
      const el = document.querySelector(sel);
      return { all: el?.getAttribute("data-all"), picked: el?.getAttribute("data-picked") };
    }, trigger);
  /** Radix opens on pointerdown, and WebKit's WebDriver click emits no
   *  pointer events at all (verified: a wdio click leaves aria-expanded
   *  false, a dispatched pointerdown/up pair flips it to true). So the pair
   *  is the only thing that opens this menu. NO trailing `el.click()`: on
   *  this trigger it toggles the menu straight back shut. */
  const openMenu = async () => {
    await browser.execute((sel) => {
      const el = document.querySelector(sel) as HTMLElement;
      const opts = { bubbles: true, cancelable: true, pointerType: "mouse", button: 0, isPrimary: true, pointerId: 1 } as any;
      el.dispatchEvent(new PointerEvent("pointerdown", opts));
      el.dispatchEvent(new PointerEvent("pointerup", opts));
    }, trigger);
    await waitVisible('[data-testid="history-scope-row"]');
  };
  /** Click a row in the open picker by the ref name it carries. The menu
   *  portals in asynchronously, so wait for the row rather than assuming. */
  const pick = async (name: string) => {
    await browser.waitUntil(
      async () => browser.execute((n) =>
        document.querySelector(`[data-testid="history-scope-row"][data-ref="${n}"]`) !== null, name),
      { timeout: 5_000, timeoutMsg: `no picker row for ${name}` },
    );
    await browser.execute((n) => {
      (document.querySelector(`[data-testid="history-scope-row"][data-ref="${n}"]`) as HTMLElement).click();
    }, name);
  };

  it("scopes the graph from the ref picker: Auto, All, and a named branch", async () => {
    await openGraph();

    // Auto is the default: HEAD alone, nothing picked.
    expect(await scope()).toEqual({ all: "false", picked: "0" });

    await openMenu();
    // All is a complete answer on its own, so it closes the menu.
    await pick("All");
    await browser.waitUntil(async () => (await scope()).all === "true",
      { timeout: 5_000, timeoutMsg: "All never took effect" });
    // --all must not empty the graph (the fixture has one branch, so the
    // contents match Auto; what matters is that the refetch returned rows).
    await browser.waitUntil(async () => (await commitSubjects()).length > 1,
      { timeout: 10_000, timeoutMsg: "the all-refs view came back empty" });

    // A named branch is a different scope again, and it is a MULTI-select, so
    // the menu STAYS open and the count is what changes.
    await openMenu();
    await pick(BRANCH);
    await browser.waitUntil(async () => {
      const s = await scope();
      return s.all === "false" && s.picked === "1";
    }, { timeout: 5_000, timeoutMsg: "picking a branch never registered" });
    await browser.waitUntil(async () => (await commitSubjects()).length > 1,
      { timeout: 10_000, timeoutMsg: "the picked-branch view came back empty" });

    // Unticking the last ref lands back on Auto, not on an empty graph. No
    // reopen needed: a ref row leaves the menu up, which is the point.
    await pick(BRANCH);
    await browser.waitUntil(async () => {
      const s = await scope();
      return s.all === "false" && s.picked === "0";
    }, { timeout: 5_000, timeoutMsg: "unticking the last ref never returned to Auto" });
    await browser.keys(["Escape"]);
  });

  it("collapses merged branches with First parent only", async () => {
    // The confusion it answers: picking one branch still drew a lane per
    // merged branch, because those commits ARE its ancestors. This is not a
    // fourth scope, it is how much of the topology to walk, so it stacks on
    // whatever scope is active and the menu stays open.
    await openGraph();
    // SETTLED, not sampled. The case before this one leaves the picker on Auto
    // and waits only for the scope ATTRIBUTES to say so, so the refetch back
    // to Auto can still be in flight here: an unsettled read returns the
    // all-refs list it was showing a moment ago, which on a machine with a
    // dozen branches from earlier specs is much longer than Auto's. `before`
    // is then a number the graph will never return to, and the last wait in
    // this case times out on a restore that did happen.
    const before = (await settledSubjects()).length;
    await openMenu();
    await pick("First parent only");
    const firstParent = (await settledSubjects()).length;
    expect(firstParent).toBeGreaterThan(0);
    // The fixture may have no merges, in which case the two walks agree; what
    // must never happen is the option emptying the graph or growing it.
    expect(firstParent).toBeLessThanOrEqual(before);
    await pick("First parent only");
    const restored = (await settledSubjects()).length;
    // Thrown with the NUMBERS in it. "did not restore the walk" is what this
    // failure said for three releases, and a bare count mismatch is exactly
    // the case where knowing which of the two moved is the whole diagnosis.
    if (restored !== before) {
      throw new Error(
        `first-parent off restored ${restored} rows, not the ${before} it started with ` +
        `(first-parent showed ${firstParent})`);
    }
    await browser.keys(["Escape"]);
  });

  it("searches commit messages across the branch, not just the loaded rows", async () => {
    await openGraph();
    const SEARCH = 'input[placeholder="Search messages"]';
    await setInputValue(SEARCH, subject.slice(0, 12));
    await browser.waitUntil(
      async () => {
        const s = await commitSubjects();
        return s.length > 0 && s.every(t => t.includes("e2e history probe"));
      },
      { timeout: 10_000, timeoutMsg: "the message search never narrowed the graph" },
    );
    // A query nothing matches is an empty graph with an explanation, not the
    // unfiltered list and not an error (the box takes literal text, so an
    // unbalanced bracket is a query with no hits).
    await setInputValue(SEARCH, "[no-such-commit");
    await browser.waitUntil(
      async () => (await commitSubjects()).length === 0,
      { timeout: 10_000, timeoutMsg: "a no-match search still listed commits" },
    );
    await setInputValue(SEARCH, "");
    await browser.waitUntil(
      async () => (await commitSubjects()).length > 1,
      { timeout: 10_000, timeoutMsg: "clearing the search did not restore the graph" },
    );
  });

  it("indents a commit's subject to its own lane", async () => {
    await openGraph();
    // The graph reads as VS Code's does: a row's text starts just past ITS
    // dot, so a branch's rows are a visibly indented run. Rows on the same
    // lane share an offset; a row on a deeper lane starts further right.
    const offsets = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="history-subject"]')]
        .slice(0, 12)
        .map(e => Math.round((e as HTMLElement).getBoundingClientRect().left)));
    expect(offsets.length).toBeGreaterThan(1);
    // Every row is inset past the gutter's first lane, never at 0.
    expect(Math.min(...offsets)).toBeGreaterThan(0);
  });
});

// P0: the Git tab's Compare mode (issue #208). The complaint it answers is
// that work an agent COMMITTED was invisible: the staging view shows the
// working tree only, so a task split across several commits read as an empty
// panel. These cases
// pin the one thing that must be true — committed, uncommitted and untracked
// work all appear in ONE list against a chosen ref — plus the merge-base
// semantics, the review flow that hangs off it, and the base picker.
//
// e2e tasks are REPO-ROOT tasks (`openTask` → `taskOpenRepo`), so the task's
// own `base_branch` is the branch it is already sitting on. That is why the
// spec pins its own `e2e-compare-base` at the pre-commit HEAD: comparing
// against a ref that genuinely predates the commit is the whole scenario, and
// a repo-root task's default base cannot supply one.
/** Opens a Radix dropdown from its trigger: Radix opens on pointerdown, so a
 *  bare .click() is not enough. */
async function openDropdown(trigger: string): Promise<void> {
  await browser.execute((sel) => {
    const el = document.querySelector(sel) as HTMLElement;
    const opts = { bubbles: true, pointerType: "mouse", button: 0 } as any;
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new PointerEvent("pointerup", opts));
    el.click();
  }, trigger);
  await waitVisible('[role="menu"]');
}

/** The names a branch menu shows, in order, by their data attribute. */
const menuNames = (sel: string, attr: string) =>
  browser.execute((s, a) =>
    [...document.querySelectorAll(`[role="menu"] ${s}`)].map(e => e.getAttribute(a)!), sel, attr) as Promise<string[]>;

describe("git compare mode", () => {
  let taskId!: string;
  let headSha = "";
  /** A ref parked at the pre-commit HEAD. Comparing against it is what makes
   *  committed work visible, which is the point of the tab. */
  const baseBranch = "e2e-compare-base";
  /** Unique per run: the fixture is shared and a crashed earlier run can leave
   *  this file already committed with identical bytes, in which case `git add`
   *  stages nothing and the commit below fails on an empty index. */
  const stamp = Date.now();
  const committedBody = `committed ${stamp}\n`;

  before(() => {
    headSha = execGit(`git -C "${fixture}" rev-parse HEAD`).toString().trim();
    execGit(`git -C "${fixture}" branch -f ${baseBranch} ${headSha}`);
  });
  after(async () => {
    // The Git tab's sub-tab is persisted, so leaving it on Compare would hand
    // the next spec a panel with no staging panes in it.
    await openChanges().catch(() => {});
    if (taskId) await archiveTask(taskId);
    // This spec COMMITS to the shared fixture checkout, so it has to put the
    // repo back exactly as it found it — the specs after this one assert on a
    // clean tree and would fail on the leftovers.
    execGit(`git -C "${fixture}" reset --hard ${headSha}`);
    execGit(`git -C "${fixture}" clean -fd`);
    try {
      execGit(`git -C "${fixture}" branch -D ${baseBranch}`, { stdio: "ignore" });
    } catch { /* never created */ }
  });

  /** Compare is one of the Git tab's three sub-tabs (Commit / Compare /
   *  History), so getting to it is the Git tab plus one sub-tab click. */
  const openCompare = async () => {
    await openRightTab("Git");
    await selectGitView("compare");
    await waitVisible('[data-testid="compare-panel"]');
  };

  /** Back to the staging view, so a later spec does not inherit Compare (the
   *  sub-tab is persisted on purpose: a review outlives one task switch). */
  const openChanges = () => selectGitView("commit");

  /** The compare rows on screen, as path → status. */
  const rows = () =>
    browser.execute(() =>
      Object.fromEntries(
        [...document.querySelectorAll('[data-testid="compare-file-row"]')].map((e) => [
          e.getAttribute("data-path"),
          e.getAttribute("data-status"),
        ]),
      ),
    ) as Promise<Record<string, string>>;

  const waitForRow = (path: string, msg: string) =>
    browser.waitUntil(async () => path in (await rows()), {
      timeout: 15_000,
      timeoutMsg: msg,
    });

  const currentBase = () =>
    browser.execute(() =>
      document.querySelector('[data-testid="compare-base"]')?.getAttribute("data-base"),
    ) as Promise<string | null>;

  it("compares against the task's own base and shows only uncommitted work", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-compare");

    // The three ways work can exist in a task: committed away from the base,
    // edited but not committed, and never added at all. README.md is the
    // modify case because it EXISTS at the base branch — a file first
    // committed after the base and then edited nets out to an add, not a
    // modify, which is git being right and not worth asserting twice.
    writeFileSync(path.join(fixture, "committed.txt"), committedBody);
    // Nested, so the tree view below has a real folder to group under. The
    // list is "one list" in the sense of not splitting committed from
    // uncommitted; it is NOT flat (GH #208 review) — it shares the Commit
    // tab's tree/list/combined mode through the same flattenRows.
    mkdirSync(path.join(fixture, "cmp-nested", "deep"), { recursive: true });
    writeFileSync(path.join(fixture, "cmp-nested", "deep", "buried.txt"), "buried\n");
    execGit(`git -C "${fixture}" add committed.txt cmp-nested`);
    execGit(`git -C "${fixture}" commit -q -m "e2e compare probe ${stamp}"`);
    writeFileSync(path.join(fixture, "README.md"), `# edited by the compare spec ${stamp}\n`);
    writeFileSync(path.join(fixture, "compare-untracked.txt"), "untracked\n");

    await openCompare();
    await waitForRow("README.md", "the edited file never appeared in the compare list");

    // A repo-root task's base IS the branch it sits on, so the merge base is
    // HEAD and only uncommitted work can differ. That is the three-dot
    // contract: commits already on the base are not this branch's changes.
    expect(await currentBase()).toContain("main");
    const seen = await rows();
    expect(seen["README.md"]).toBe("M");
    expect(seen["compare-untracked.txt"]).toBe("?");
    expect(seen["committed.txt"]).toBeUndefined();
  });

  it("brings committed work into the same list against an earlier ref", async () => {
    // The whole reason the tab exists: pick a ref from before the commits and
    // work that `git status` cannot see joins the uncommitted work in ONE list.
    // Radix opens on pointerdown, so a bare .click() isn't enough.
    await browser.execute(() => {
      const el = document.querySelector('[data-testid="compare-base"]') as HTMLElement;
      const opts = { bubbles: true, pointerType: "mouse", button: 0 } as any;
      el.dispatchEvent(new PointerEvent("pointerdown", opts));
      el.dispatchEvent(new PointerEvent("pointerup", opts));
      el.click();
    });
    await waitVisible('[role="menu"]');
    await browser.waitUntil(
      () => browser.execute((b) =>
        [...document.querySelectorAll('[role="menuitem"]')].some(
          (e) => (e as HTMLElement).textContent?.trim() === b), baseBranch),
      { timeout: 10_000, timeoutMsg: "the branch picker never listed the base branch" },
    );
    await clickMenuItem(baseBranch);

    await waitForRow("committed.txt", "picking an earlier base never surfaced the committed file");
    expect(await currentBase()).toBe(baseBranch);
    const seen = await rows();
    expect(seen["committed.txt"]).toBe("A");
    expect(seen["README.md"]).toBe("M");
    expect(seen["compare-untracked.txt"]).toBe("?");

    await snap("git-compare.png");
  });

  it("filters the base picker by a typed query, abbreviations included", async () => {
    const search = '[data-testid="compare-ref-search"]';
    await openDropdown('[data-testid="compare-base"]');
    await waitVisible(search);
    // The field has the keys: the menu opens with it focused, and a typed
    // letter lands in it instead of Radix's typeahead.
    await browser.waitUntil(() => browser.execute((s) => document.activeElement === document.querySelector(s), search),
      { timeout: 5_000, timeoutMsg: "the filter field never took focus when the menu opened" });
    await browser.waitUntil(async () => (await menuNames('[data-testid="compare-ref"]', "data-ref")).includes(baseBranch),
      { timeout: 10_000, timeoutMsg: "the picker never listed the base branch" });
    await browser.keys("c");
    await browser.waitUntil(() => browser.execute((s) => (document.querySelector(s) as HTMLInputElement).value === "c", search),
      { timeout: 5_000, timeoutMsg: "a typed letter did not land in the filter field" });
    // "cb": compare-base by its word starts; main has neither.
    await setInputValue(search, "cb");
    await browser.waitUntil(async () => {
      const names = await menuNames('[data-testid="compare-ref"]', "data-ref");
      return names.includes(baseBranch) && !names.some(n => n.endsWith("main"));
    }, { timeout: 5_000, timeoutMsg: "the picker did not narrow to the abbreviated branch" });
    await snap("branch-filter-01-compare.png");
    await setInputValue(search, "zzqq-nothing");
    await waitVisible('[data-testid="compare-ref-empty"]');
    expect(await menuNames('[data-testid="compare-ref"]', "data-ref")).toEqual([]);
    await browser.keys("Escape");
    await waitGone('[role="menu"]');
    // A reopened menu starts unfiltered.
    await openDropdown('[data-testid="compare-base"]');
    await browser.waitUntil(async () => (await menuNames('[data-testid="compare-ref"]', "data-ref")).length > 1,
      { timeout: 10_000, timeoutMsg: "the reopened picker kept the old query" });
    expect(await browser.execute((s) => (document.querySelector(s) as HTMLInputElement).value, search)).toBe("");
    await browser.keys("Escape");
    await waitGone('[role="menu"]');
  });

  it("groups the changed files into a folder tree, like the Commit tab", async () => {
    // The reviewer on GH #208 read "one flat list" as "no hierarchy". The list
    // is one list only in the sense that committed and uncommitted work sit
    // together in it; it renders through the SAME flattenRows the Commit tab
    // uses, in whichever of tree / list / combined is stored, defaulting to
    // tree. So a nested path must appear under folder rows, not as a full path
    // on one line.
    const dirs = () =>
      browser.execute(() =>
        [...document.querySelectorAll('[data-testid="compare-dir-row"]')].map(e =>
          e.getAttribute("data-dir")),
      ) as Promise<string[]>;

    await browser.waitUntil(async () => (await dirs()).includes("cmp-nested"), {
      timeout: 10_000,
      timeoutMsg: "the compare list never grouped the nested file under a folder",
    });
    // The whole chain is there, not just the first level.
    expect(await dirs()).toContain("cmp-nested/deep");
    // And the leaf is labelled by its BASENAME under those folders, which is
    // what makes the hierarchy readable rather than decorative.
    const leaf = await browser.execute(() => {
      const el = [...document.querySelectorAll('[data-testid="compare-file-row"]')].find(
        e => e.getAttribute("data-path") === "cmp-nested/deep/buried.txt");
      return el ? (el as HTMLElement).innerText.includes("buried.txt") : null;
    });
    expect(leaf).toBe(true);

    // Folders collapse, so a big feature can be read a directory at a time.
    await browser.execute(() => {
      const el = [...document.querySelectorAll('[data-testid="compare-dir-row"]')].find(
        e => e.getAttribute("data-dir") === "cmp-nested") as HTMLElement;
      el.click();
    });
    await browser.waitUntil(
      async () => !(await rows())["cmp-nested/deep/buried.txt"],
      { timeout: 8_000, timeoutMsg: "collapsing the folder did not hide its files" },
    );
    await browser.execute(() => {
      const el = [...document.querySelectorAll('[data-testid="compare-dir-row"]')].find(
        e => e.getAttribute("data-dir") === "cmp-nested") as HTMLElement;
      el.click();
    });
    await waitForRow("cmp-nested/deep/buried.txt", "re-expanding the folder did not restore it");
  });

  it("summarizes the comparison before you read a file", async () => {
    const summary = await browser.execute(() =>
      (document.querySelector('[data-testid="compare-summary"]') as HTMLElement).innerText);
    // Impact at a glance: a file count and a diffstat.
    expect(summary).toMatch(/\d+ files/);
    expect(summary).toMatch(/\+\d+/);
  });

  it("narrows the list with the filter", async () => {
    // The filter is GitPanel's, on the branch row and shared by all three
    // sub-tabs, so it is outside the compare panel in the DOM.
    const FILTER = 'input[placeholder="Filter"]';
    await setInputValue(FILTER, "committed");
    await browser.waitUntil(
      async () => {
        const r = await rows();
        return "committed.txt" in r && !("README.md" in r);
      },
      { timeout: 8_000, timeoutMsg: "the filter never narrowed the compare list" },
    );
    await setInputValue(FILTER, "");
    await waitForRow("README.md", "clearing the filter did not restore the list");
  });

  it("diffs a committed file against the base, not against HEAD", async () => {
    await browser.execute(() => {
      const row = [...document.querySelectorAll('[data-testid="compare-file-row"]')].find(
        (e) => e.getAttribute("data-path") === "committed.txt",
      ) as HTMLElement;
      row.click();
    });

    const scope = (await browser.waitUntil(
      async () =>
        browser.execute((id) => {
          const tab = (window.__termic!.useApp.getState().tabs[id] ?? []).find(
            (t: any) => t.type === "diff" && t.path === "committed.txt",
          );
          return tab?.scope ?? null;
        }, taskId),
      { timeout: 10_000, timeoutMsg: "no diff tab opened from the compare list" },
    )) as unknown as string;
    expect(scope).toMatch(/^base:[0-9a-f]{7,}$/);

    // The base predates the commit, so the file is an add there; the right
    // side is the LIVE file, which is what separates this from a History diff.
    const sides = await browser.execute(
      (id, sc) => window.__termic!.ipc.taskFileDiffSides(id, "committed.txt", sc),
      taskId,
      scope,
    );
    expect(sides.original_exists).toBe(false);
    expect(sides.modified).toBe(committedBody);
    // A real worktree fingerprint is what keeps "mark as viewed" anchored.
    expect(sides.fp).not.toBe("");
  });

  it("keeps the review affordances on, unlike a historical diff", async () => {
    // Same machinery as a History diff, opposite outcome: because the right
    // side is the working copy, both affordances a commit diff has to drop are
    // offered here.
    await waitForText("Mark as viewed");
    const chip = await browser.execute(() =>
      document.querySelector('[data-testid="diff-commit-chip"]') !== null);
    expect(chip).toBe(false);
  });

  it("flips to Commit and back without losing the chosen base", async () => {
    await openChanges();
    await browser.waitUntil(
      async () => browser.execute(() =>
        document.querySelector('[data-testid="compare-panel"]') === null),
      { timeout: 5_000, timeoutMsg: "Compare stayed mounted after switching to Commit" },
    );

    // Back to Compare: the mode switch UNMOUNTS this panel, so a deliberately
    // chosen base has to be remembered outside the component or it snaps to
    // the task default on every round trip.
    await openCompare();
    await waitForRow("committed.txt", "the compare list never came back");
    expect(await currentBase()).toBe(baseBranch);
  });
});

// P1: a diff on a PNG renders pictures, not the screenful of U+FFFD that a
// lossy decode of `git show HEAD:shot.png` used to produce. The fixture repo
// carries a committed 1x1 PNG (scripts/e2e-seed.mjs), so both sides exist.
describe("image diff", () => {
  let taskId!: string;
  // Different bytes, still a valid PNG (2x1 instead of 1x1) so the After side
  // decodes and reports its own dimensions.
  const EDITED_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGO4WR7+H4QBF40FTdFBOmcAAAAASUVORK5CYII=";

  after(async () => {
    if (taskId) await archiveTask(taskId);
    // Tasks open the repo ROOT (taskOpenRepo), so these cases dirty the shared
    // fixture in place — restore both files or the commit spec below sees a
    // tree that never goes clean.
    execGit(`git -C "${fixture}" checkout -- shot.png README.md`);
  });

  const diffPaneText = () =>
    browser.execute((id) => {
      const pane = document.querySelector(`[data-task-id="${id}"]`) ?? document.body;
      return (pane as HTMLElement).innerText;
    }, taskId);

  it("renders both sides of a changed PNG as images", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-image-diff");

    // Write the new bytes straight into the task worktree: taskFileWrite is
    // String-only, and this file is binary by design.
    const taskPath = await browser.execute(
      (id) => window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id)?.path,
      taskId,
    );
    writeFileSync(path.join(taskPath as string, "shot.png"), Buffer.from(EDITED_PNG_B64, "base64"));

    await browser.execute((id) => {
      window.__termic!.useApp.getState().bumpGitRevision(id);
      window.__termic!.useApp.getState().openPreviewTab(id, {
        type: "diff",
        path: "shot.png",
        title: "Δ shot.png",
        scope: "unstaged",
      });
    }, taskId);

    // Two <img>, one per side, both fed by the base64 diff channel.
    await browser.waitUntil(
      async () => {
        const n = await browser.execute(() =>
          document.querySelectorAll('img[src^="data:image/png;base64,"]').length);
        return n === 2;
      },
      { timeout: 10_000, timeoutMsg: "the image diff never rendered two <img> sides" },
    );

    // Dimensions are read off the decoded images, so this also proves the
    // bytes survived the round trip rather than arriving corrupted.
    await browser.waitUntil(
      async () => {
        const txt = await diffPaneText();
        return txt.includes("1×1") && txt.includes("2×1");
      },
      { timeout: 10_000, timeoutMsg: "per-side dimensions never appeared" },
    );

    // Case-insensitive: the labels are CSS-uppercased, and innerText only
    // reflects that while the window is actually rendering — occluded, it
    // falls back to the raw "Before"/"After".
    const txt = (await diffPaneText()).toUpperCase();
    expect(txt).toContain("BEFORE");
    expect(txt).toContain("AFTER");
    // The bug this replaces: a wall of replacement characters.
    expect(txt).not.toContain("�");

    await snap("image-diff.png");
  });

  it("does not mount a CodeMirror editor for the image diff", async () => {
    const editors = await browser.execute((id) => {
      const pane = document.querySelector(`[data-task-id="${id}"]`);
      return pane ? pane.querySelectorAll(".cm-editor").length : -1;
    }, taskId);
    expect(editors).toBe(0);
  });

  it("still renders a text diff as CodeMirror in the same task", async () => {
    // Negative control: the kind branch must not swallow ordinary files.
    await browser.execute(async (id) => {
      const orig = await window.__termic!.ipc.taskFileRead(id, "README.md");
      await window.__termic!.ipc.taskFileWrite(id, "README.md", orig + "\nimage-diff control\n");
      window.__termic!.useApp.getState().bumpGitRevision(id);
      window.__termic!.useApp.getState().openPreviewTab(id, {
        type: "diff",
        path: "README.md",
        title: "Δ README.md",
        scope: "unstaged",
      });
    }, taskId);

    await browser.waitUntil(
      async () => {
        const n = await browser.execute((id) => {
          const pane = document.querySelector(`[data-task-id="${id}"]`);
          return pane ? pane.querySelectorAll(".cm-editor").length : 0;
        }, taskId);
        return n > 0;
      },
      { timeout: 10_000, timeoutMsg: "the text diff never mounted CodeMirror" },
    );
  });

  it("renders a deleted PNG as a single Deleted image", async () => {
    // The deleted-file half of the image diff: the worktree path no longer
    // exists, so the backend's image probe has nothing to canonicalize and
    // used to fall back to kind "binary" - the "Binary file · deleted" line.
    const taskPath = await browser.execute(
      (id) => window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id)?.path,
      taskId,
    );
    rmSync(path.join(taskPath as string, "shot.png"));

    await browser.execute((id) => {
      window.__termic!.useApp.getState().bumpGitRevision(id);
      window.__termic!.useApp.getState().openPreviewTab(id, {
        type: "diff",
        path: "shot.png",
        title: "Δ shot.png",
        scope: "unstaged",
      });
    }, taskId);

    // One <img> (the HEAD side) on the removed-wash panel, no summary line.
    await browser.waitUntil(
      async () => {
        const n = await browser.execute(() =>
          document.querySelectorAll('img[src^="data:image/png;base64,"]').length);
        return n === 1;
      },
      { timeout: 10_000, timeoutMsg: "the deleted image never rendered its <img>" },
    );
    const txt = (await diffPaneText()).toUpperCase();
    expect(txt).toContain("DELETED");
    expect(txt).not.toContain("BINARY FILE");

    await snap("image-diff-deleted.png");
  });
});

// P1: the staging + commit backend (Fork-style). Cases: a changed file can be
// staged (moves to the staged list), and committing it leaves the tree clean.
// Teardown hard-resets the fixture repo so its HEAD/tree are exactly restored.
describe("git stage & commit", () => {
  let taskId!: string;
  let headSha = "";

  before(() => {
    headSha = execGit(`git -C "${fixture}" rev-parse HEAD`).toString().trim();
  });
  after(async () => {
    if (taskId) await archiveTask(taskId);
    execGit(`git -C "${fixture}" reset --hard ${headSha}`);
    execGit(`git -C "${fixture}" clean -fd`);
  });

  const status = () =>
    browser.execute(
      (id) => window.__termic!.ipc.taskGitStatus(id),
      taskId,
    ) as Promise<any>;

  it("stages a changed file", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-commit");

    // Modify README, then stage it via the app's own IPC.
    await browser.execute(async (id) => {
      const orig = await window.__termic!.ipc.taskFileRead(id, "README.md");
      await window.__termic!.ipc.taskFileWrite(id, "README.md", orig + "\ncommit-test\n");
    }, taskId);
    await browser.execute(
      (id) => window.__termic!.ipc.taskStage(id, "", ["README.md"]),
      taskId,
    );

    await browser.waitUntil(
      async () => {
        const st = await status();
        return (st.repos?.[0]?.staged ?? []).some((f: any) =>
          f.path.includes("README"),
        );
      },
      { timeout: 8_000, timeoutMsg: "README never appeared in the staged list" },
    );
  });

  it("unstages the file (back to unstaged)", async () => {
    await browser.execute(
      (id) => window.__termic!.ipc.taskUnstage(id, "", ["README.md"]),
      taskId,
    );
    await browser.waitUntil(
      async () => {
        const st = await status();
        const repo = st.repos?.[0];
        return (
          !(repo?.staged ?? []).some((f: any) => f.path.includes("README")) &&
          (repo?.unstaged ?? []).some((f: any) => f.path.includes("README"))
        );
      },
      { timeout: 8_000, timeoutMsg: "unstage did not move README back to unstaged" },
    );
  });

  it("commits the staged change and the tree goes clean", async () => {
    // Re-stage (the previous case unstaged it), then commit.
    await browser.execute(
      (id) => window.__termic!.ipc.taskStage(id, "", ["README.md"]),
      taskId,
    );
    await browser.execute(
      (id) =>
        window.__termic!.ipc.taskCommit(id, "", "e2e commit", "", false, false),
      taskId,
    );
    await browser.waitUntil(
      async () => (await status()).total_changed === 0,
      { timeout: 8_000, timeoutMsg: "tree was not clean after commit" },
    );
    await snap("git-commit.png");
  });
});

// P1: commit-and-push. Points the fixture at a throwaway bare remote, commits
// with push=true, and asserts the remote received the commit. Fully restores
// the fixture (reset, remove remote, clean) on teardown.

describe("git commit & push", () => {
  let taskId!: string;
  let headSha = "";
  let bare = "";

  before(() => {
    headSha = execGit(`git -C "${fixture}" rev-parse HEAD`).toString().trim();
    bare = mkdtempSync(path.join(os.tmpdir(), "e2e-bare-"));
    execSync(`git init --bare -q "${bare}"`);
    try {
      execGit(`git -C "${fixture}" remote remove origin`, { stdio: "ignore" });
    } catch {
      /* none */
    }
    execGit(`git -C "${fixture}" remote add origin "${bare}"`);
  });
  after(async () => {
    if (taskId) await archiveTask(taskId);
    try {
      execGit(`git -C "${fixture}" branch --unset-upstream`, { stdio: "ignore" });
    } catch {
      /* no upstream */
    }
    execGit(`git -C "${fixture}" reset --hard ${headSha}`);
    // Restore the fixture's SEEDED origin (the sibling bare repo the seed set
    // up), not just drop the throwaway one: later specs (the agent-race test)
    // create worktrees off the project default base `origin/main`, so that ref
    // must resolve again. Without this restore the race spawn dies with
    // "not a valid object name: origin/main". Idempotent + best-effort.
    const seedOrigin = `${fixture}-origin.git`;
    try {
      execGit(`git -C "${fixture}" remote remove origin`, { stdio: "ignore" });
    } catch {
      /* none */
    }
    if (existsSync(seedOrigin)) {
      execGit(`git -C "${fixture}" remote add origin "${seedOrigin}"`);
      execGit(`git -C "${fixture}" fetch -q origin`, { stdio: "ignore" });
      try {
        execGit(`git -C "${fixture}" branch --set-upstream-to=origin/main main`, {
          stdio: "ignore",
        });
      } catch {
        /* upstream already set */
      }
    }
    execGit(`git -C "${fixture}" clean -fd`);
    rmTree(bare, { bestEffort: true });
  });

  it("commits and pushes to the remote", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-push");

    await browser.execute(async (id) => {
      const orig = await window.__termic!.ipc.taskFileRead(id, "README.md");
      await window.__termic!.ipc.taskFileWrite(id, "README.md", orig + "\npush-test\n");
      await window.__termic!.ipc.taskStage(id, "", ["README.md"]);
      await window.__termic!.ipc.taskCommit(
        id,
        "",
        "e2e push commit",
        "",
        false,
        true, // push
      );
    }, taskId);

    // The bare remote received the commit.
    // No shell redirection: execSync runs cmd.exe on Windows, which has no
    // /dev/null and no `true`.
    let log = "";
    try {
      log = execSync(`git -C "${bare}" log --oneline main`, { stdio: ["ignore", "pipe", "ignore"] }).toString();
    } catch { /* no main on the remote yet */ }
    expect(log).toContain("e2e push commit");
    await snap("commit-push.png");
  });

  // GH #426: a plain Commit of every file leaves the tree clean, and the
  // clean tree used to drop the whole commit form, Push with it.
  it("keeps Push on a clean tree after a commit without push", async () => {
    await browser.execute(async (id) => {
      const orig = await window.__termic!.ipc.taskFileRead(id, "README.md");
      await window.__termic!.ipc.taskFileWrite(id, "README.md", orig + "\nunpushed\n");
      await window.__termic!.ipc.taskStage(id, "", ["README.md"]);
      await window.__termic!.ipc.taskCommit(id, "", "e2e unpushed commit", "", false, false);
    }, taskId);

    await openRightTab("Git");
    await selectGitView("commit");
    await waitForText("Working tree is clean");
    await waitForAttr('[data-testid="git-push"]', "data-ahead", "1", 8_000);
    await snap("git-clean-push.png");

    await clickWhenVisible('[data-testid="git-push"]');
    await browser.waitUntil(
      () => {
        try {
          return execSync(`git -C "${bare}" log --oneline main`, { stdio: ["ignore", "pipe", "ignore"] })
            .toString()
            .includes("e2e unpushed commit");
        } catch {
          return false;
        }
      },
      { timeout: 10_000, timeoutMsg: "Push from the clean tree did not reach the remote" },
    );
  });
});

// GH #157: inline review comments are CodeMirror block widgets, and CodeMirror
// sizes the line-number gutter from a height map it fills by measuring each
// widget's border box. Vertical margin on the measured element is space it
// never counts, so the gutter sheared away from the code, ~12px per comment.
// Only a real layout engine can see that, so it lives here rather than in
// reviewCommentsExt.test.ts (happy-dom has no layout).
describe("review comment alignment", () => {
  let taskId!: string;
  let original: string | undefined;
  after(async () => {
    // Restore README: without this the 30 appended align lines survive
    // the run, and the NEXT run's clean-tree spec boots against a dirty
    // fixture whose "Git" tab wears a count badge, so its exact-text
    // click misses (the suite then fails one file per run, one run late).
    if (taskId && original !== undefined) {
      await browser.execute(
        (id, c) => window.__termic!.ipc.taskFileWrite(id, "README.md", c),
        taskId,
        original,
      );
    }
    if (taskId) await archiveTask(taskId);
  });

  /**
   * Vertical offset between each gutter element and the content block beside
   * it. A constant offset is fine (the columns can share a padding); what #157
   * produced was a SPREAD, the offset growing line by line down the file.
   */
  const gutterDrift = async () => {
    // The harness window is occluded, so CM's rAF-scheduled measure never
    // runs and its height map would still hold the unmeasured 14px default:
    // a 6px-per-line drift that no wait clears and that this spec would
    // report as the regression it guards. See flushEditorMeasure.
    const flushed = await flushEditorMeasure();
    if (!flushed) throw new Error("no CodeMirror editor to flush: has the view handle moved?");
    return browser.execute(() => {
      const ed = [...document.querySelectorAll(".cm-editor")]
        .find((e) => e.getBoundingClientRect().height > 0);
      if (!ed) return null;
      const lines = [...(ed.querySelector(".cm-content")?.children ?? [])]
        .filter((el) => el.classList.contains("cm-line"));
      // One gutter element per rendered line, in the same order (CodeMirror's
      // lineNumbers has no widget marker, so block widgets get none) — EXCEPT
      // the zero-height hidden spacer that sizes the column to the widest
      // number. Pair by index once that is dropped; the counts matching is the
      // proof the pairing is real, so report them.
      const nums = [...ed.querySelectorAll(".cm-lineNumbers .cm-gutterElement")]
        .filter((el) => getComputedStyle(el).visibility !== "hidden");
      const drifts = lines.map((line, i) =>
        (nums[i]?.getBoundingClientRect().top ?? NaN) - line.getBoundingClientRect().top);
      return {
        lines: lines.length,
        nums: nums.length,
        spread: drifts.length ? Math.max(...drifts) - Math.min(...drifts) : NaN,
      };
    });
  };

  /**
   * Leave a comment the way a user does: select the line, click the tooltip
   * button that raises, type, save. Selecting is the only step that needs care
   * — CodeMirror reads the DOM selection inside its content into state (a
   * read-only editor doesn't even need focus for that), and a non-empty
   * selection is what makes the "Comment on line N" tooltip appear.
   */
  async function addCommentOnLine(lineText: string, body: string) {
    // Through CodeMirror's own state, not a DOM selection: the diff is an
    // editable (readOnly) content DOM now so ⌘F can bind, and CodeMirror
    // adopts a DOM selection only in a focused editor, which the occluded
    // e2e window never is.
    await browser.execute((text) => {
      const ed = [...document.querySelectorAll(".cm-editor")]
        .find((e) => e.getBoundingClientRect().height > 0);
      const view = (ed?.querySelector(".cm-content") as any)?.cmTile?.root?.view;
      if (!view) throw new Error("no CodeMirror view in the diff");
      const doc = view.state.doc;
      let hit = 0;
      for (let n = 1; n <= doc.lines; n++) if (doc.line(n).text.trim() === text) { hit = n; break; }
      if (!hit) throw new Error(`no diff line reading: ${text}`);
      view.dispatch({ selection: { anchor: doc.line(hit).from, head: doc.line(hit).to } });
    }, lineText);

    await waitVisible(".tc-add-comment-btn");
    await browser.execute(() => {
      // The tooltip button commits on mousedown, so that the editor can't clear
      // the selection out from under it first. `.click()` alone does nothing.
      document.querySelector(".tc-add-comment-btn")!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });

    await waitVisible(".tc-comment-textarea");
    await browser.execute((text) => {
      const ta = document.querySelector(".tc-comment-textarea") as HTMLTextAreaElement;
      ta.value = text;
      ta.dispatchEvent(new Event("input", { bubbles: true })); // also runs autoGrow
      // "Add to pending" queues the comment card; the primary CTA is now Send,
      // which ships it to the agent instead of mounting a card.
      (document.querySelector(".tc-comment-composer .tc-btn-queue") as HTMLElement).click();
    }, body);
    await waitGone(".tc-comment-textarea");
  }

  it("keeps the line numbers level with the code across several comments", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-comment-align");

    // A diff long enough that drift below the comments is unmistakable. Append
    // rather than rewrite: an added-only diff keeps @codemirror/merge's own
    // deleted-chunk widgets out of the measurement.
    original = await browser.execute(
      (id) => window.__termic!.ipc.taskFileRead(id, "README.md"),
      taskId,
    );
    await browser.execute(async (id, orig) => {
      const t = window.__termic!;
      const added = Array.from({ length: 30 }, (_, i) => `align line ${i + 1}`).join("\n");
      await t.ipc.taskFileWrite(id, "README.md", `${orig}\n${added}\n`);
      t.useApp.getState().openPreviewTab(id, {
        type: "diff",
        path: "README.md",
        title: "README.md",
        scope: "unstaged",
      });
    }, taskId, original);

    await browser.waitUntil(async () => ((await gutterDrift())?.lines ?? 0) >= 10, {
      timeout: 15_000,
      timeoutMsg: "the diff never rendered enough lines to measure",
    });

    // Baseline: no comment widgets in the content column yet.
    const before = (await gutterDrift())!;
    expect(before.nums).toEqual(before.lines);
    expect(before.spread).toBeLessThan(2);

    for (const n of [2, 5, 8]) await addCommentOnLine(`align line ${n}`, `comment on ${n}`);

    await browser.waitUntil(
      () => browser.execute(() => document.querySelectorAll(".tc-comment-card").length === 3),
      { timeout: 10_000, timeoutMsg: "the three comment cards never mounted" },
    );

    // The cards push the code down; the numbers have to move with it. Before
    // the fix this was ~36px by the bottom of the file.
    //
    // Poll rather than measure the instant the third card mounts: each card is
    // sized by a ResizeObserver and CodeMirror re-measures its height map on
    // the following frame, so a single sample can land mid-layout and read a
    // drift that is gone a frame later. The regression this guards is a
    // PERMANENT offset, so settling for it is the honest wait; the assertions
    // below still have to hold on the real sample.
    await browser.waitUntil(
      async () => {
        const m = await gutterDrift();
        return !!m && m.nums === m.lines && m.spread < 2;
      },
      { timeout: 10_000, timeoutMsg: "the gutter never settled level with the code" },
    );
    const after = (await gutterDrift())!;
    expect(after.nums).toEqual(after.lines);
    expect(after.spread).toBeLessThan(2);
    await snap("comment-alignment.png");
  });
});

// Multi-repo Git panel. A multi task's status carries the host repo FIRST
// (dir_name ""), then one entry per member — so "the repo with the changes" is
// almost never the first one. Opening the panel has to land on a changed repo
// by itself; it used to open on the empty host and sit there until the user
// clicked a pill (the mount-time reset raced the auto-select and won).
//
// Fixture: a non-git wrapper host plus two throwaway member repos, all under
// one tmp dir. Torn down completely (task archived, project removed, tmp
// deleted) so the profile is left exactly as it was found.
describe("git multi-repo panel", () => {
  let tmp = "";
  let projectId!: string;
  let taskId!: string;

  const member = (name: string) => path.join(tmp, name);

  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "e2e-multi-"));
    mkdirSync(path.join(tmp, "host"));
    for (const name of ["alpha", "beta"]) {
      const p = member(name);
      mkdirSync(p);
      execSync(`git init -b main -q "${p}"`);
      writeFileSync(path.join(p, "README.md"), `# ${name}\n`);
      execSync(`git -C "${p}" add .`);
      execSync(
        `git -C "${p}" -c user.email=e2e@termic.dev -c user.name=e2e commit -q -m init`,
      );
    }
  });

  after(async () => {
    if (taskId) await archiveTask(taskId);
    if (projectId) {
      await browser.execute(async (id) => {
        await window.__termic!.ipc.projectRemove(id);
        await window.__termic!.useApp.getState().loadAll();
      }, projectId);
    }
    rmTree(tmp, { bestEffort: true });
  });

  /** The repo pills, in render order. There is exactly one Git panel in the
   *  DOM (RightPanel is an App-level singleton over the active task), so these
   *  need no per-task scoping. */
  const pills = () =>
    browser.execute(() =>
      [...document.querySelectorAll('[data-testid="repo-pill"]')].map((e) => ({
        dir: e.getAttribute("data-repo-dir"),
        active: e.getAttribute("data-active") === "true",
      })),
    ) as Promise<Array<{ dir: string | null; active: boolean }>>;

  /** Listed file rows as `<pane>:<repo-relative path>`. */
  const rows = () =>
    browser.execute(() =>
      [...document.querySelectorAll('[data-testid="git-file-row"]')].map(
        (e) => `${e.getAttribute("data-pane")}:${e.getAttribute("data-path")}`,
      ),
    ) as Promise<string[]>;

  it("creates a task spanning two member repos", async () => {
    await waitForAppShell();
    await requireTermicApi();

    const created = await browser.execute(
      async (host, alpha, beta) => {
        const t = window.__termic!;
        // A run that died before its teardown leaves the project behind: the
        // host path is fresh every time but the NAME is not, and the sidebar
        // would accumulate them. Drop any stale one first.
        for (const p of t.useApp.getState().projects.filter((p: any) => p.name === "e2e-multi")) {
          try { await t.ipc.projectRemove(p.id); } catch { /* has live tasks */ }
        }
        const spec = (root_path: string, name: string) => ({
          root_path,
          name,
          // Explicit: these repos have no remote, and an empty base would be
          // filled in as "/main" (remote + "/" + branch) and never resolve.
          base_branch: "main",
          setup_script: "",
          run_script: "",
          archive_script: "",
        });
        const proj = await t.ipc.projectAddMulti(
          host,
          "e2e-multi",
          [spec(alpha, "alpha"), spec(beta, "beta")],
          true, // non-git wrapper host
        );
        // Member paths come back CANONICALIZED (/var/folders/… →
        // /private/var/folders/… on macOS), and task_create_multi matches a
        // requested member against the project's list by exact string — so
        // feed it what the project stored, not what we passed in.
        const at = (n: string) =>
          proj.members!.find((m: any) => m.name === n)!.root_path;
        const task = await t.ipc.taskCreateMulti({
          project_id: proj.id,
          name: "e2e-multi-git",
          cli: "fakeagent",
          branch: "e2e-multi-git",
          members: [
            { root_path: at("alpha"), mode: "worktree" as const },
            { root_path: at("beta"), mode: "worktree" as const },
          ],
        });
        await t.useApp.getState().loadAll();
        t.useApp.getState().setActiveTask(task.id);
        return { projectId: proj.id, taskId: task.id as string };
      },
      path.join(tmp, "host"),
      member("alpha"),
      member("beta"),
    );
    projectId = created.projectId;
    taskId = created.taskId;

    // Both members are checked out inside the wrapper, each on the task branch.
    const st = await browser.execute(
      (id) => window.__termic!.ipc.taskGitStatus(id),
      taskId,
    );
    expect(st.repos.map((r: any) => r.dir_name)).toEqual(["", "alpha", "beta"]);
  });

  it("opens on the changed member repo with its files listed, no click", async () => {
    // Start from "All files" so switching to Git below is a real mount of the
    // panel against an ALREADY dirty status — that is the regression window.
    await openRightTab("All files");

    // Dirty the SECOND member only: the host (repos[0], the default before any
    // selection) and alpha both stay clean, so a panel that fails to auto-select
    // shows an empty file list.
    await browser.execute(async (id) => {
      await window.__termic!.ipc.taskFileWrite(id, "beta/README.md", "# beta\nedited by e2e\n");
      window.__termic!.useApp.getState().bumpGitRevision(id);
    }, taskId);
    await browser.waitUntil(
      () =>
        browser.execute(async (id) => {
          const s = await window.__termic!.ipc.taskGitStatus(id);
          return s.repos_changed === 1;
        }, taskId),
      { timeout: 10_000, timeoutMsg: "git status never reported the member change" },
    );

    await openRightTab("Git");

    // Only the changed repo gets a pill, and it is selected without a click.
    await browser.waitUntil(
      async () => {
        const p = await pills();
        return p.length === 1 && p[0].dir === "beta" && p[0].active;
      },
      { timeout: 10_000, timeoutMsg: "the changed member repo was never auto-selected" },
    );
    // ...and its file list is populated, not the empty host's.
    expect(await rows()).toEqual(["unstaged:README.md"]);
    await snap("git-multi-repo.png");
  });

  it("keeps the selection put when a second repo goes dirty", async () => {
    await browser.execute(async (id) => {
      await window.__termic!.ipc.taskFileWrite(id, "alpha/README.md", "# alpha\nedited by e2e\n");
      window.__termic!.useApp.getState().bumpGitRevision(id);
    }, taskId);

    // The new pill appears in repo order (alpha before beta)...
    await browser.waitUntil(
      async () => (await pills()).length === 2,
      { timeout: 10_000, timeoutMsg: "the second changed repo never got a pill" },
    );
    const p = await pills();
    expect(p.map((r) => r.dir)).toEqual(["alpha", "beta"]);
    // ...without stealing the selection, and the file list is still beta's.
    expect(p.find((r) => r.dir === "beta")!.active).toBe(true);
    expect(await rows()).toEqual(["unstaged:README.md"]);
  });

  it("swaps the file list when another repo pill is clicked", async () => {
    await browser.execute(() => {
      const el = document.querySelector(
        '[data-testid="repo-pill"][data-repo-dir="alpha"]',
      ) as HTMLElement;
      el.click();
    });
    await browser.waitUntil(
      async () => (await pills()).find((r) => r.dir === "alpha")!.active,
      { timeout: 8_000, timeoutMsg: "clicking the alpha pill never selected it" },
    );

    // Staging inside the selected member must hit THAT repo: the row moves to
    // the staged pane and beta's own file is untouched.
    await browser.execute((id) =>
      window.__termic!.ipc.taskStage(id, "alpha", ["README.md"]),
      taskId,
    );
    await browser.execute((id) =>
      window.__termic!.useApp.getState().bumpGitRevision(id), taskId);
    await browser.waitUntil(
      async () => (await rows()).includes("staged:README.md"),
      { timeout: 10_000, timeoutMsg: "the staged file never moved panes" },
    );
    const st = await browser.execute(
      (id) => window.__termic!.ipc.taskGitStatus(id),
      taskId,
    );
    const alpha = st.repos.find((r: any) => r.dir_name === "alpha");
    const beta = st.repos.find((r: any) => r.dir_name === "beta");
    expect(alpha.staged.map((f: any) => f.path)).toEqual(["README.md"]);
    expect(beta.staged).toEqual([]);
    expect(beta.unstaged.map((f: any) => f.path)).toEqual(["README.md"]);
  });

  // The host of a multi-repo project is routinely a PLAIN FOLDER holding real
  // git repos, so `Project.non_git` is true while every pill above these views
  // points at a genuine repository. Both used to ask the project that question
  // and answer "this project is not a git repository" over a selected member's
  // history.
  it("shows History and Compare for the selected member, not a non-git notice", async () => {
    const panelText = () =>
      browser.execute(() =>
        (document.querySelector('[data-testid="git-panel-body"]')
          ?? document.querySelector('[role="tabpanel"]')
          ?? document.body).textContent ?? "");

    for (const view of ["history", "compare"] as const) {
      await selectGitView(view);
      await waitVisible(
        view === "history"
          ? '[data-testid="history-panel"]'
          : '[data-testid="compare-panel"]',
      );
      await browser.waitUntil(
        async () => !(await panelText()).includes("not a git repository"),
        { timeout: 8_000, timeoutMsg: `${view} claimed the member repo is not a git repository` },
      );
    }

    // History is the one that can prove it reached the right repo: the member
    // fixtures carry exactly one commit, "init".
    await selectGitView("history");
    await browser.waitUntil(
      async () => {
        const subjects = await browser.execute(() =>
          [...document.querySelectorAll('[data-testid="history-subject"]')].map(
            (e) => (e as HTMLElement).innerText));
        return subjects.includes("init");
      },
      { timeout: 10_000, timeoutMsg: "the member repo's history never listed its commit" },
    );

    // Leave the panel on Commit: the sub-tab is persisted.
    await selectGitView("commit");
  });
});

// Long branch names are the normal case, and both rows of the Git tab share
// their width with something else: the filter on Commit, the base-ref picker
// on Compare. Sized to its content, the name took the whole row and left the
// other control its own padding (a stub with no room for a character) or a
// single glyph ("d…"). Geometry, so it can only be measured in a real window:
// happy-dom has no layout, and asserting the class names would pass just as
// happily on the markup that broke.
describe("git branch bar layout", () => {
  let taskId!: string;
  let original = "";
  /** A real branch name off a real report, and the length that matters: on
   *  its own it fits the panel (265px inner in this window, ~36 monospace
   *  characters), two of them do not. A name longer than the panel truncates
   *  however the row is laid out, which would prove nothing about either fix. */
  const longBranch = "feature/title-authoring-model";

  before(() => {
    original = execGit(`git -C "${fixture}" rev-parse --abbrev-ref HEAD`).toString().trim();
    // -B, not -b: a crashed earlier run can leave the branch behind.
    execGit(`git -C "${fixture}" checkout -q -B ${longBranch}`);
  });

  after(async () => {
    await selectGitView("commit").catch(() => {});
    if (taskId) await archiveTask(taskId);
    execGit(`git -C "${fixture}" checkout -q ${original}`);
    try {
      execGit(`git -C "${fixture}" branch -D ${longBranch}`, { stdio: "ignore" });
    } catch { /* already gone */ }
  });

  /** Widths in CSS pixels, plus the row's own content box (its width minus the
   *  padding its children are laid out inside). */
  const measure = () =>
    browser.execute(() => {
      const box = (el: HTMLElement) => {
        const r = el.getBoundingClientRect();
        return {
          width: r.width, height: r.height,
          left: r.left, right: r.right, top: r.top, bottom: r.bottom,
          // A truncated element scrolls wider than it renders. This is how
          // "did it end in an ellipsis" is asked without reading pixels.
          clipped: el.scrollWidth > el.clientWidth + 1,
          // What it would take to show the whole label, ellipsis or not.
          natural: el.scrollWidth,
        };
      };
      const rowBox = (el: HTMLElement) => {
        const row = el.parentElement as HTMLElement;
        const cs = getComputedStyle(row);
        const r = row.getBoundingClientRect();
        return {
          inner: row.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
          height: r.height,
          right: r.right - parseFloat(cs.paddingRight),
        };
      };
      const chip = document.querySelector('[data-testid="branch-chip"]') as HTMLElement | null;
      if (!chip) throw new Error("the branch chip is not on screen");
      const base = document.querySelector('[data-testid="compare-base"]') as HTMLElement | null;
      const target = document.querySelector('[data-testid="compare-target"]') as HTMLElement | null;
      const filter = document.querySelector(
        'input[placeholder="Filter"], input[placeholder="Search messages"]',
      ) as HTMLElement | null;
      return {
        branchRow: rowBox(chip),
        chip: box(chip),
        filter: filter ? box(filter) : null,
        compareRow: base ? rowBox(base) : null,
        base: base ? box(base) : null,
        target: target ? box(target) : null,
      };
    });

  it("leaves the filter its 30% of the branch row, however long the name", async () => {
    await waitForAppShell();
    await requireTermicApi();
    taskId = await openTask("e2e-branch-bar");
    await openRightTab("Git");
    await selectGitView("commit");
    await waitVisible('[data-testid="branch-chip"]');

    // The chip really is holding the long name — without that, everything
    // below passes on an empty row and proves nothing.
    await browser.waitUntil(
      async () => (await measure()).chip.width > 0,
      { timeout: 10_000, timeoutMsg: "the branch chip never rendered" },
    );
    const m = await measure();
    expect(m.filter).not.toBe(null);

    // The point of the fix: the filter keeps its share instead of collapsing
    // to its own padding. Sub-pixel slack, since 30% of an odd width rounds.
    expect(m.filter!.width).toBeGreaterThanOrEqual(m.branchRow.inner * 0.3 - 1);
    // And the chip yields rather than overflowing the panel.
    expect(m.chip.right).toBeLessThanOrEqual(m.branchRow.right + 0.5);
    expect(m.chip.width).toBeLessThanOrEqual(m.branchRow.inner * 0.7 + 1);
    // It stays on ONE row: this panel drags down to 220px, so the filter row
    // is not allowed to grow a second line the way Compare's bar may.
    // Asked as a relationship, not a pixel count: WebKit takes its minimum
    // font size from the system, so a Mac set to larger text renders these
    // controls taller than a hard-coded ceiling would allow, and the test
    // would fail for a machine's accessibility setting rather than a bug.
    expect(m.filter!.top).toBeLessThan(m.chip.bottom);        // same line
    expect(m.branchRow.height).toBeLessThan(m.chip.height * 2);
  });

  it("filters the branch menu by a typed query and sets the update actions aside", async () => {
    const search = '[data-testid="branch-search"]';
    await openDropdown('[data-testid="branch-chip"]');
    await waitVisible(search);
    await browser.waitUntil(() => browser.execute((s) => document.activeElement === document.querySelector(s), search),
      { timeout: 5_000, timeoutMsg: "the filter field never took focus when the menu opened" });
    await browser.waitUntil(async () => {
      const names = await menuNames('[data-testid="branch-item"]', "data-branch");
      return names.includes(longBranch) && names.includes(original);
    }, { timeout: 10_000, timeoutMsg: "the branch menu never listed both branches" });
    // "tam": title-authoring-model by its word starts.
    await setInputValue(search, "tam");
    await browser.waitUntil(async () =>
      JSON.stringify(await menuNames('[data-testid="branch-item"]', "data-branch")) === JSON.stringify([longBranch]),
    { timeout: 5_000, timeoutMsg: "the branch menu did not narrow to the abbreviated branch" });
    const bold = await browser.execute(() =>
      [...document.querySelectorAll('[role="menu"] [data-testid="branch-item"] b')].map(b => b.textContent).join(""));
    expect(bold).toBe("tam");
    await snap("branch-filter-02-branch-chip.png");
    await setInputValue(search, "zzqq-nothing");
    await waitVisible('[data-testid="branch-search-empty"]');
    await browser.keys("Escape");
    await waitGone('[role="menu"]');
    // Nothing was switched by filtering.
    expect(execGit(`git -C "${fixture}" rev-parse --abbrev-ref HEAD`).toString().trim()).toBe(longBranch);
  });

  it("wraps the compare bar to a second row instead of crushing the base ref", async () => {
    await selectGitView("compare");
    await waitVisible('[data-testid="compare-panel"]');
    await browser.waitUntil(
      async () => (await measure()).target !== null,
      { timeout: 10_000, timeoutMsg: "the compare bar never named the target branch" },
    );

    const m = await measure();
    // Both names are readable in full. Neither is allowed to end in an
    // ellipsis while the other one keeps its name, which is what one row of
    // proportional shrinking did to the picker.
    //
    // Only asked when a row of its own would actually hold the name, which is
    // this block's stated premise rather than a given: WebKit's minimum font
    // size comes from the system, and on a Mac set to larger text these 12px
    // labels render at 18px, where the name outgrows the panel under every
    // possible layout. Wrapping cannot rescue a name that does not fit a full
    // row, so there is nothing left for these two to prove.
    const fitsOwnRow = m.target!.natural <= m.compareRow!.inner;
    if (fitsOwnRow) {
      expect(m.base!.clipped).toBe(false);
      expect(m.target!.clipped).toBe(false);
    }
    // The target took a row of its own: it starts below the picker's bottom.
    // (A panel wide enough to fit both keeps them on one row, and then the two
    // assertions above are the ones carrying the weight.)
    if (m.target!.top >= m.base!.bottom) {
      expect(m.compareRow!.height).toBeGreaterThan(m.base!.height);
    }
    // Wrapped or not, nothing hangs outside the panel.
    expect(m.target!.right).toBeLessThanOrEqual(m.compareRow!.right + 0.5);
    expect(m.base!.right).toBeLessThanOrEqual(m.compareRow!.right + 0.5);
  });
});

describe("pr card (#21)", () => {
  let taskId: string | undefined;

  after(async () => {
    if (taskId) await archiveTask(taskId);
  });

  /** Seed a lookup and wait for `text`, RE-SEEDING on every poll.
   *
   *  A real lookup landing mid-assertion overwrites the seeded one, and the
   *  fixture repo is not on a forge, so the real answer is
   *  "unsupported-remote" - for which the card renders nothing and the wait
   *  times out. Several things trigger a real lookup (an agent PTY spawning,
   *  the panel's own refresh), so which case lost the race varied between
   *  runs; it presented as two adjacent tests taking turns to fail.
   *
   *  Re-asserting the seed each poll makes the race unlosable without
   *  disabling `refresh`, which other cases in this file legitimately need. */
  const seedPrAndWaitForText = async (lookup: unknown, texts: string[]) => {
    await seedPr(lookup);
    await browser.waitUntil(async () => {
      await browser.execute(
        (id, lk) => {
          window.__termic!.usePr.setState((s: any) => ({
            byTask: { ...s.byTask, [id!]: { lookup: lk, loading: false, fetchedAt: Date.now() } },
          }));
        }, taskId, lookup);
      // ALL of them in one poll. Asserting them one after another let the
      // seed be clobbered between assertions: the first passed, the card
      // reverted to the real (card-less) lookup, and the second timed out.
      return browser.execute(
        (ts) => ts.every(t => document.body.innerText.includes(t)), texts);
    }, { timeoutMsg: `never appeared together with the lookup held in place: ${texts.join(", ")}` });
  };

  /** Let the card finish its own first lookup, then overwrite it. */
  const seedPr = async (lookup: unknown) => {
    await browser.waitUntil(
      () =>
        browser.execute((id) => {
          const e = window.__termic!.usePr.getState().byTask[id!];
          return !!e && !e.loading && e.fetchedAt > 0;
        }, taskId),
      { timeout: 20_000, timeoutMsg: "the PR card never completed its initial lookup" },
    );
    await browser.execute(
      (id, lk) => {
        window.__termic!.usePr.setState((s: any) => ({
          byTask: { ...s.byTask, [id!]: { lookup: lk, loading: false, fetchedAt: Date.now() } },
        }));
      },
      taskId,
      lookup,
    );
  };

  const OPEN_PR = {
    provider: "github",
    remote_url: "https://github.com/acme/widgets.git",
    status: "ok",
    message: "",
    pr: {
      provider: "github",
      number: 4242,
      url: "https://github.com/acme/widgets/pull/4242",
      title: "Teach the parser about trailing commas",
      state: "open",
      checks: "passing",
      review: "changes_requested",
      base: "main",
      head: "feature/commas",
    },
  };

  it("renders nothing at all on a repo that is not hosted on a forge", async () => {
    await waitForAppShell();
    await requireTermicApi();
    // A worktree task, not a main checkout: PR/MR surfaces are scoped to a
    // real branch, and a main checkout sits on the project's default branch
    // by definition (never gets a card at all - see the main-checkout case
    // below).
    taskId = await createWorktreeTask("e2e-pr-card", "wt-pr-card");

    await clickByText("Git");
    // The fixture's origin is a local bare repo: neither GitHub nor GitLab,
    // and not an instance any CLI is signed in to. A repo gh/glab could
    // never help with gets no PR surface and no install nagging, so the
    // card must be absent, not explaining itself.
    await browser.waitUntil(
      () =>
        browser.execute((id) => {
          const e = window.__termic!.usePr.getState().byTask[id!];
          return !!e && !e.loading && e.fetchedAt > 0;
        }, taskId),
      { timeout: 20_000, timeoutMsg: "the PR lookup never settled" },
    );
    const status = await browser.execute(
      (id) => window.__termic!.usePr.getState().byTask[id!]?.lookup?.status,
      taskId,
    );
    expect(status).toBe("unsupported-remote");
    await waitGone("[data-testid='pr-card']");
  });

  it("names the missing CLI and how to install it", async () => {
    await seedPrAndWaitForText({
      provider: "github",
      remote_url: "https://github.com/acme/widgets.git",
      status: "cli-missing",
      message: "",
      pr: null,
    }, ["need the gh CLI", process.platform === "win32" ? "winget install GitHub.cli" : "brew install gh"]);
  });

  it("tells the user to sign in when the CLI is unauthenticated", async () => {
    await seedPrAndWaitForText({
      provider: "gitlab",
      remote_url: "https://gitlab.com/acme/widgets.git",
      status: "cli-unauthed",
      message: "glab is not authenticated.",
      pr: null,
    }, ["Sign in to GitLab", "glab auth login"]);
  });

  const NO_PR = {
    provider: "github",
    remote_url: "https://github.com/acme/widgets.git",
    status: "ok",
    message: "",
    pr: null,
  };

  // Held in place like the others (seedPrAndWaitForText): a real lookup, now
  // also fired on window focus, answers "unsupported-remote" for the fixture
  // and takes the card away between the seed and the assertion.
  it("offers to create one when the branch has no PR", async () => {
    await seedPrAndWaitForText(NO_PR, ["No pull request yet"]);
  });

  it("opens the create dialog from the card, prefilled", async () => {
    // Re-seed and click in one step, until the dialog is up: the card's
    // Create button only exists while the seeded lookup does.
    await browser.waitUntil(async () => {
      await browser.execute((id, lk) => {
        window.__termic!.usePr.setState((s: any) => ({
          byTask: { ...s.byTask, [id!]: { lookup: lk, loading: false, fetchedAt: Date.now() } },
        }));
      }, taskId, NO_PR);
      return browser.execute(() => {
        if (document.body.innerText.includes("Create pull request")) return true;
        const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Create");
        (btn as HTMLElement | undefined)?.click();
        return false;
      });
    }, { timeout: 15_000, interval: 300, timeoutMsg: "the card's Create never opened the dialog" });
    await waitForText("Create pull request");
    // Seeded from the fixture's last commit subject, not left blank.
    const title = await browser.execute(
      () =>
        (document.querySelector("input[placeholder='Title']") as HTMLInputElement | null)?.value ?? "",
    );
    expect(title.length).toBeGreaterThan(0);
    await clickByText("Cancel");
    await waitForTextGone("Description (optional)");
  });

  it("renders an open PR with its number, title, checks and review", async () => {
    await seedPr(OPEN_PR);
    // The number + title live in a truncating flex child, which a narrow
    // right panel collapses out of innerText — read the card's textContent.
    await browser.waitUntil(
      async () => {
        const t = await browser.execute(
          () => document.querySelector("[data-testid='pr-card']")?.textContent ?? "",
        );
        return t.includes("#4242") && t.includes("Teach the parser about trailing commas");
      },
      { timeout: 8_000, timeoutMsg: "the card never rendered the PR number + title" },
    );
    // State pill, CI rollup and review decision all render.
    await waitForText("Open");
    await waitForText("CI");
    await waitForText("Changes requested");
    await snap("pr-card-open.png");
  });

  it("badges the task row in the sidebar and links out to the PR (#21)", async () => {
    const badge = "[data-testid='task-pr-badge']";
    await waitVisible(badge);
    await browser.waitUntil(
      () =>
        browser.execute(
          (sel) => document.querySelector(sel)?.getAttribute("data-pr-state") === "open",
          badge,
        ),
      { timeout: 8_000, timeoutMsg: "sidebar PR badge never showed the open state" },
    );
  });

  it("follows the PR into merged, in the card and in the sidebar", async () => {
    await seedPr({
      ...OPEN_PR,
      pr: { ...OPEN_PR.pr, state: "merged", checks: "none", review: "none" },
    });
    await waitForText("Merged");
    await waitForTextGone("Changes requested");
    await waitVisible("[data-testid='pr-create-new']");
    await browser.waitUntil(
      () =>
        browser.execute(
          () =>
            document
              .querySelector("[data-testid='task-pr-badge']")
              ?.getAttribute("data-pr-state") === "merged",
        ),
      { timeout: 8_000, timeoutMsg: "sidebar PR badge never followed the merge" },
    );
    await snap("pr-card-merged.png");
  });

  // GitLab is a first-class provider, not a GitHub special case: same card,
  // same states, MR wording and `!` numbering throughout (forge.rs maps
  // glab's payloads onto the identical vocabulary, including the review
  // decision it reconstructs from reviewer state + the approvals endpoint).
  it("renders a GitLab MR with merge-request wording and ! numbering", async () => {
    await seedPr({
      provider: "gitlab",
      remote_url: "https://gitlab.com/acme/widgets.git",
      status: "ok",
      message: "",
      pr: {
        provider: "gitlab",
        number: 77,
        url: "https://gitlab.com/acme/widgets/-/merge_requests/77",
        title: "Drop the legacy importer",
        state: "draft",
        checks: "pending",
        review: "approved",
        base: "main",
        head: "chore/importer",
      },
    });
    await browser.waitUntil(
      async () => {
        const t = await browser.execute(
          () => document.querySelector("[data-testid='pr-card']")?.textContent ?? "",
        );
        return t.includes("!77") && t.includes("Drop the legacy importer");
      },
      { timeout: 8_000, timeoutMsg: "the card never rendered the MR number + title" },
    );
    await waitForText("Draft");
    await waitForText("Approved");
    await browser.waitUntil(
      () =>
        browser.execute(
          () =>
            document
              .querySelector("[data-testid='task-pr-badge']")
              ?.getAttribute("data-pr-state") === "draft",
        ),
      { timeout: 8_000, timeoutMsg: "sidebar badge never showed the draft MR" },
    );
    await snap("pr-card-gitlab.png");
  });

  it("uses merge-request wording in the create dialog for GitLab", async () => {
    await seedPr({
      provider: "gitlab",
      remote_url: "https://gitlab.com/acme/widgets.git",
      status: "ok",
      message: "",
      pr: null,
    });
    await waitForText("No merge request yet");
    await clickByText("Create");
    await waitForText("Create merge request");
    await waitForText("glab");
    await clickByText("Cancel");
    await waitForTextGone("Description (optional)");
  });

  it("drops the card entirely for a repo with no remote at all", async () => {
    await seedPr({
      provider: null,
      remote_url: "",
      status: "no-remote",
      message: "No git remote configured.",
      pr: null,
    });
    // Nothing PR-shaped is left in the panel — a local-only repo gets no
    // "install gh" nagging, which is the whole point of the no-remote arm.
    await waitForTextGone("Teach the parser about trailing commas");
    await waitGone("[data-testid='task-pr-badge']");
  });

  it("refreshes immediately when the task's Git tab regains focus after being backgrounded", async () => {
    // taskId stays mounted (display:none) once backgrounded - the point of
    // this case is that switching back to it doesn't just resume the stale
    // 60s tick, it forces an immediate lookup.
    const before = await browser.execute(
      (id) => window.__termic!.usePr.getState().byTask[id!]?.fetchedAt ?? 0,
      taskId,
    );
    const otherTaskId = await createWorktreeTask("e2e-pr-card-focus", "wt-pr-card-focus");
    try {
      await ensureActiveTask(taskId!);
      await browser.waitUntil(
        async () => {
          const after = await browser.execute(
            (id) => window.__termic!.usePr.getState().byTask[id!]?.fetchedAt ?? 0,
            taskId,
          );
          return after > before;
        },
        { timeout: 5_000, timeoutMsg: "regaining focus never forced a fresh PR lookup" },
      );
    } finally {
      await archiveTask(otherTaskId);
    }
  });

  it("looks up a main checkout's PR by its current branch, without a PR card", async () => {
    const mainTaskId = await openTask("e2e-pr-card-main");
    try {
      await clickByText("Git");
      await waitForText("Working tree is clean");
      // The checkout's branch can have a PR (a branch switched to there, or
      // one checked out from a remote), so focusing it looks one up. The
      // card itself stays a worktree task's.
      await browser.waitUntil(async () => (await browser.execute(
        (id) => window.__termic!.usePr.getState().byTask[id!]?.fetchedAt ?? 0, mainTaskId)) > 0,
        { timeout: 15_000, timeoutMsg: "a main checkout never looked up its branch's PR" });
      await waitGone("[data-testid='pr-card']");
    } finally {
      await archiveTask(mainTaskId);
    }
  });

  it("keeps the badge current on a task whose PR card is not mounted (#281)", async () => {
    // Every FOREGROUND refresh hangs off PrCard, which renders only while
    // the right panel is open on its Git tab. Off that tab (or on a task
    // never opened this session) nothing polled at all: the sidebar badge
    // sat on its grey "state unknown" glyph for good and no poll arrived to
    // notice a merge. The background poller is what covers those rows.
    const badge = "[data-testid='task-pr-badge']";
    const prState = () =>
      browser.execute(
        (sel) => document.querySelector(sel)?.getAttribute("data-pr-state") ?? null, badge);
    await ensureActiveTask(taskId!);
    try {
      // Leave the Git tab FIRST: the card goes, and with it every poll this
      // row used to get. Whatever the badge does from here is the background
      // poller's doing and nothing else's.
      await openRightTab("All files");
      await waitGone("[data-testid='pr-card']");

      // A real PR puts its identity on the task record (Rust persists it),
      // and that record is what draws the badge. Behind it, a snapshot
      // claiming something the backend will not confirm. Stamped as just
      // fetched, so the poller's own tick leaves it alone until this case
      // says otherwise.
      const seed = () => browser.execute((id) => {
        const t = window.__termic!;
        t.useApp.setState((s: any) => ({
          tasks: s.tasks.map((w: any) => w.id === id
            ? {
              ...w,
              pr_url: "https://github.com/acme/widgets/pull/4242",
              pr_number: 4242,
              pr_provider: "github",
            }
            : w),
        }));
        t.usePr.setState((s: any) => ({
          byTask: {
            ...s.byTask,
            [id!]: {
              // `loading` is left as it is: a real lookup still in flight
              // (leaving the Git tab starts one) must stay visible, see below.
              ...s.byTask[id!],
              lookup: {
                provider: "github",
                remote_url: "https://github.com/acme/widgets.git",
                status: "ok",
                message: "",
                pr: {
                  provider: "github", number: 4242,
                  url: "https://github.com/acme/widgets/pull/4242",
                  title: "Teach the parser about trailing commas",
                  state: "merged", checks: "none", review: "none",
                  base: "main", head: "feat",
                },
              },
              fetchedAt: Date.now(),
            },
          },
        }));
      }, taskId);
      // RE-SEEDED on every poll, the way every other seeded case in this file
      // is: `loadAll()` re-reads every task from disk on window focus and on
      // any archive, and the identity below lives only in memory, so a single
      // seed can be wiped between the write and the read.
      //
      // And not until no real lookup is in flight. One that started before
      // the seed lands as "raced" (the seed replaced the lookup it began
      // from): it keeps the seed but stamps `fetchedAt`, and the batch below
      // then drops its own answer as older than that landing. On Windows the
      // lookup's `git` spawn is slow enough to land inside the pass, every
      // run. Once it has landed, the seed's fresh `fetchedAt` holds the
      // store's refresh floor shut until the pass has run.
      await browser.waitUntil(async () => {
        await seed();
        const idle = await browser.execute(
          (id) => !window.__termic!.usePr.getState().byTask[id!]?.loading, taskId);
        return idle && await prState() === "merged";
      }, { timeout: 8_000, timeoutMsg: "the seeded state never reached the badge" });

      // Age the snapshot past the background cadence and run one pass, in a
      // single step so no real tick can slip in between and make the result
      // ambiguous. (One landing there would be the same feature working, but
      // this case should prove it, not depend on luck.) The seeded PR is
      // merged, which the poller only rechecks hourly (SETTLED_STALE_MS in
      // store/pr.ts), so it has to be older than that, not just the
      // few-minute cadence an open PR gets.
      await browser.execute(async (id) => {
        const t = window.__termic!;
        t.usePr.setState((s: any) => ({
          byTask: {
            ...s.byTask,
            [id!]: { ...s.byTask[id!], fetchedAt: Date.now() - 2 * 60 * 60_000 },
          },
        }));
        await t.prStatusPassNow();
      }, taskId);

      // The fixture repo is not on a forge, so the truthful answer has no PR
      // at all and the badge drops the merged glyph it was holding. Which
      // direction it moves is incidental (no fixture can produce a real
      // green one) - what this pins is that a row with no card behind it
      // still tracks the backend.
      await browser.waitUntil(async () => await prState() === "unknown",
        { timeout: 8_000, timeoutMsg: "the badge never followed a background poll" });
      await waitGone("[data-testid='pr-card']");
    } finally {
      // The identity is seeded in memory only (nothing on disk knows about
      // it); drop it so no later spec inherits a pollable task.
      await browser.execute((id) => {
        window.__termic!.useApp.setState((s: any) => ({
          tasks: s.tasks.map((w: any) => w.id === id
            ? { ...w, pr_url: null, pr_number: null, pr_provider: null }
            : w),
        }));
      }, taskId);
      await openRightTab("Git");
    }
  });
});

// ─────────────────── Start a task from an issue ───────────────────
//
// The forge half needs a live gh/glab, which an offline fixture run has
// none of, so this covers the parts that must hold regardless: the
// affordance only exists for repos actually hosted on a forge, the prompt
// composed for the agent carries the issue and tells it to read the thread
// itself, and the branch/name derivation is traceable back to the issue.
// The prompt composition itself is unit-tested in src/lib/issuePrompt.test.ts.

describe("start a task from an issue", () => {
  let taskId: string | undefined;
  after(async () => {
    if (taskId) await archiveTask(taskId);
  });

  // Starting a task from a PULL REQUEST. The list is only YOUR open PRs and
  // anything else is reached by number, because "every open PR" does not scale
  // (the maintainer's work repo has ~1,300). Like the issue cases beside it,
  // this asserts the parts that do not need a live gh: the no-forge answer,
  // and the number parsing that decides what gets looked up.
  it("reports no pull requests for a repo that is not on a forge", async () => {
    await waitForAppShell();
    await requireTermicApi();
    const res = await browser.execute(async () => {
      const t = window.__termic!;
      const proj = t.useApp.getState().projects.find((p: any) => p.name === "fixture-repo");
      return await t.invoke("project_forge_prs", { projectId: proj.id, limit: null, number: null });
    }) as { status: string; prs: unknown[]; message: string };
    // A status the dialog can draw a sentence from, never a thrown error: the
    // fixture pushes to a local bare repo, which is not a failure.
    expect(["no-remote", "unsupported-remote"]).toContain(res.status);
    expect(res.prs).toEqual([]);
    expect(res.message.length).toBeGreaterThan(0);
  });

  it("resolves the fixture repo as NOT a forge, so no issue UI is offered", async () => {
    await waitForAppShell();
    await requireTermicApi();
    // The fixture pushes to a local bare repo. Nothing GitHub/GitLab-shaped
    // may appear for it - that is the "only on GitHub/GitLab repos" rule.
    const provider = await browser.execute(async () => {
      const t = window.__termic!;
      const proj = t.useApp.getState().projects.find((p: any) => p.name === "fixture-repo");
      const r = await t.invoke("project_forge_provider", { projectId: proj.id });
      return r.provider;
    });
    expect(provider).toBe(null);
  });

  it("reports the exact reason instead of an empty list", async () => {
    const lookup = await browser.execute(async () => {
      const t = window.__termic!;
      const proj = t.useApp.getState().projects.find((p: any) => p.name === "fixture-repo");
      return t.invoke("project_forge_issues", { projectId: proj.id, limit: 5 });
    });
    // A local bare remote is not a forge, and saying so beats a silent
    // empty list the user cannot act on.
    expect(lookup.status).toBe("unsupported-remote");
    expect(lookup.issues).toEqual([]);
  });

  it("composes a prompt that carries the issue and defers the thread", async () => {
    const built = await browser.execute(() =>
      window.__termic!.issuePrompt.buildIssuePrompt({
        provider: "github",
        number: 21,
        title: "Auto-archive when PR merges",
        url: "https://github.com/simion/termic/issues/21",
        body: "I would like to archive worktrees automatically.",
        author: "adamatan",
        comments: 4,
        labels: ["enhancement"],
        updated_at: "2026-07-01T10:00:00Z",
      }));
    expect(built).toContain("GitHub issue #21: Auto-archive when PR merges");
    expect(built).toContain("archive worktrees automatically");
    // 4 comments exist and are NOT inlined; the agent fetches them.
    expect(built).toContain("4 comments");
    expect(built).toContain("gh issue view 21 --comments");
    expect(built).toContain("Work on the issue above.");
    expect(built).toContain("Do not close the issue");
  });

  it("seeds the composed prompt into a fresh task's agent", async () => {
    taskId = await openTask("e2e-issue-task");
    await browser.execute((id) => {
      // 3-arg signature: (taskId, prompt, deadlineMs). A 4th argument used
      // to be passed here, which silently made the DEADLINE 0 - the seeder
      // then gave up on its first poll and the prompt never landed.
      window.__termic!.seedPrompt.seedPromptWhenReady(id!, "ISSUE-PROMPT-MARKER", 20000);
    }, taskId);

    // Terminal content is a WebGL canvas, so assert the store's record of
    // input having been written (same signal the race spec uses).
    await browser.waitUntil(
      () =>
        browser.execute(
          (id) =>
            (window.__termic!.useApp.getState().tabs[id!] ?? []).some(
              (t: any) => t.type === "terminal" && t.is_default && !!t.lastInputAt,
            ),
          taskId,
        ),
      { timeout: 25_000, timeoutMsg: "the issue prompt never reached the agent" },
    );
  });
});

// The route in: a palette row of its own, the shared project picker, then the
// standard New Task dialog already showing its issue split. Every step here is
// real UI. What CANNOT be exercised on this fixture is picking an actual issue
// (a local bare remote is not a forge, by design of the fixture - see the
// describe above), so the prompt auto-fill that a pick triggers is covered by
// src/lib/issuePrompt.test.ts instead.
describe("the route into an issue task", () => {
  const dialogOpen = () =>
    browser.execute(() => !!window.__termic!.useUI.getState().newTaskProjectId);

  /** Click a picker row by name. Not `clickByText`: a row's text is its name
   *  AND its path, and the name itself is split into per-character <b>s by the
   *  fuzzy highlighter, so there is no element whose exact text is the name.
   *  Scoped to the picker so it can never grab a command-palette row, which
   *  carries the same `data-row` attribute. */
  const pickProject = (name: string) =>
    browser.execute((n) => {
      const picker = document.querySelector('[data-testid="project-picker"]');
      if (!picker) throw new Error("project picker is not open");
      const row = [...picker.querySelectorAll("[data-row]")].find(
        (e) => e.textContent?.includes(n),
      );
      if (!row) throw new Error(`no picker row for: ${n}`);
      (row as HTMLElement).click();
    }, name);

  after(async () => {
    await browser.execute(() => {
      const ui = window.__termic!.useUI.getState();
      ui.closeCommandPalette?.();
      ui.closeProjectPicker?.();
      ui.closeNewTask?.();
    });
  });

  it("offers it as its own palette row, not buried in the New Task dialog", async () => {
    await waitForAppShell();
    await requireTermicApi();
    await browser.execute(() => window.__termic!.useUI.getState().openCommandPalette());
    // Discovery is the point of the row existing: you should not have to be
    // creating a task already to find out you can start from an issue.
    await waitForText("New task from an issue…");
    await clickByText("New task from an issue…");
  });

  it("asks which project through the SAME picker, flagged as an issue pick", async () => {
    // One picker, two intents. The placeholder is how the user can tell which
    // question they are answering.
    await waitVisible('[data-testid="project-picker"][data-intent="issue"]');
    await waitVisible('input[placeholder="Search a project to pick an issue from"]');
  });

  it("opens the standard New Task dialog straight onto the issue split", async () => {
    await pickProject("fixture-repo");
    await browser.waitUntil(dialogOpen, { timeoutMsg: "New Task never opened" });
    // Not a second dialog: the same one, with one more column.
    await waitVisible('[data-testid="issue-column"]');
    // The column's own heading is uppercased in CSS, and innerText returns it
    // transformed - so assert on the hint below it, which is not.
    await waitForText("Open issues, most recently updated first.");
    // And the fields a pick fills are right there beside it, in the same
    // Task pane. The agent moved to its own section of the rail.
    await waitVisible('[data-testid="task-type-worktree"]');
    await waitVisible('[data-testid="new-task-pane-task"] [data-testid="new-task-name"]');
  });

  it("says why a non-forge repo has no issues instead of showing an empty list", async () => {
    // The fixture pushes to a local bare repo. An empty list would read as
    // "no open issues", which is a different and wrong statement.
    await waitForText("is not a GitHub, GitLab, or Azure DevOps host");
  });

  it("drops back to a blank form, split and all", async () => {
    // The source sub-tab, not the old title-line button: leaving issue mode is
    // now "pick a different source" rather than a dedicated exit.
    await clickWhenVisible('[data-source-tab="new"]');
    await waitGone('[data-testid="issue-column"]');
    // The dialog stays open on the ordinary form rather than closing under
    // the user: they still wanted a task, just not from an issue.
    expect(await dialogOpen()).toBe(true);
    await browser.execute(() => window.__termic!.useUI.getState().closeNewTask());
  });
});

// The PR pane asks two questions at once: your open PRs, and the ones waiting
// on your review. The fixture's remote is a local bare repo, not a forge, so
// what can be exercised here is the pane opening, both lookups answering, and
// the review section staying out of the way when its lookup is not "ok". The
// `gh` query itself is pinned in forge.rs; a populated list needs a real
// GitHub repo and is a manual check.
describe("the forge pickers: work that pulled you in", () => {
  let projectId!: string;
  after(async () => {
    await browser.execute((id) => {
      window.__termic!.useUI.getState().closeNewTask();
      const pr = window.__termic!.usePr;
      const next = { ...pr.getState().providerByProject };
      delete next[id];
      pr.setState({ providerByProject: next });
    }, projectId);
  });

  it("opens the PR pane with no review section on a repo with no forge", async () => {
    await waitForAppShell();
    await requireTermicApi();
    projectId = await browser.execute(() => {
      const t = window.__termic!;
      return t.useApp.getState().projects.find((p: any) => p.name === "fixture-repo")!.id as string;
    });
    // The "From a PR" tab only shows once a forge is known for the project.
    // Seeded, because the fixture has none; the Rust side still resolves the
    // provider from the real remote, which is what the pane then reports.
    // AFTER the dialog's own resolveProvider has answered: it writes `null`
    // for this remote, and a seed placed before it would be overwritten.
    //
    // The key is DROPPED first, so "the key is there" means this open's
    // resolve answered. An earlier block in this file resolves the same
    // project, and with its answer still in the map the wait below passed at
    // once, the seed went in early, and the dialog's own resolve then wrote
    // `null` over it: no source tabs, and all four cases here failed. Seen in
    // two full runs out of six, never with the file run alone.
    await browser.execute((id) => {
      const pr = window.__termic!.usePr;
      const next = { ...pr.getState().providerByProject };
      delete next[id];
      pr.setState({ providerByProject: next });
      window.__termic!.useUI.getState().openNewTask(id);
    }, projectId);
    await browser.waitUntil(
      () => browser.execute((id) => id in window.__termic!.usePr.getState().providerByProject, projectId),
      { timeout: 10_000, timeoutMsg: "the dialog never resolved the project's forge" },
    );
    // Seeded until it STICKS: more than one component resolves a project, and
    // a second answer landing after the seed would undo it the same way.
    await browser.waitUntil(
      () => browser.execute((id) => {
        const pr = window.__termic!.usePr;
        if (pr.getState().providerByProject[id] !== "github") {
          pr.setState({ providerByProject: { ...pr.getState().providerByProject, [id]: "github" } });
          return false;
        }
        return !!document.querySelector('[data-source-tab="pr"]');
      }, projectId),
      { timeout: 10_000, timeoutMsg: "the seeded forge never produced the From a PR tab" },
    );
    await clickWhenVisible('[data-source-tab="pr"]');
    await waitVisible('[data-testid="pr-column"]');
    await waitForText("Your open pull requests, and the ones waiting on your review.");
    // The first lookup lands as a sentence, never a list...
    await browser.waitUntil(
      () => browser.execute(() => {
        const col = document.querySelector('[data-testid="pr-column"]') as HTMLElement | null;
        return !!col && /not a GitHub, GitLab, or Azure DevOps host|No git remote/.test(col.innerText);
      }),
      { timeout: 15_000, timeoutMsg: "the PR lookup never reported the fixture's remote" },
    );
    expect(await browser.execute(() => document.querySelectorAll('[data-testid="pr-row"]').length)).toBe(0);
    // ...and the review lookup adds nothing. It may still be in flight, which
    // does not matter: on this remote it can only answer a non-"ok" status,
    // and the section draws for "ok" with rows and nothing else.
    expect(await browser.execute(() => !!document.querySelector('[data-testid="pr-review-section"]'))).toBe(false);
    // No For you / All open chips either: the sentence already says why the
    // forge cannot be reached, and All open would only fail the same way.
    expect(await browser.execute(() => !!document.querySelector('[data-testid="pr-scope"]'))).toBe(false);
    await snap("pr-pane-no-forge.png");
  });

  it("lists your PRs and the review queue in one scroller, rows truncated", async () => {
    // Seeded through the shared list cache (the fixture is no forge, so the
    // re-fetch fails and the painted rows stay). Long titles are the case:
    // they used to push a sideways scrollbar under the review list, and yours
    // grew to the bottom with a gap above the review queue.
    const pr = (n: number, title: string, draft = false) => ({
      provider: "github", number: n, title, url: "", body: "", author: "alice",
      head_ref: `feature/e2e-${n}`, cross_repository: false, draft, updated_at: "2026-11-01T10:00:00Z",
    });
    const long = "Add a read-only integration API with personal access tokens and per-project scopes";
    await browser.execute((id, mine, review) => {
      const t = window.__termic!;
      const entry = (scope: string, prs: unknown[]) => ({
        query: { projectId: id, kind: "prs", scope }, status: "ok", okAt: Date.now(), fetchedAt: Date.now(),
        ok: { provider: "github", remote_url: "", status: "ok", message: "", prs },
      });
      t.useForgeLists.setState((s: any) => ({
        entries: { ...s.entries, [`${id}:prs:mine:30`]: entry("mine", mine), [`${id}:prs:review:30`]: entry("review", review) },
      }));
    }, projectId, [pr(23, long, true)], [pr(30, long), pr(28, long, true), pr(27, "Short one")]);
    await clickWhenVisible('[data-source-tab="new"]');
    await clickWhenVisible('[data-source-tab="pr"]');
    await waitVisible('[data-testid="pr-review-section"]');
    // the column slides in from the right (termic-slide-in-right); measure
    // and snap it where it lands, not mid-slide.
    const slid = () => browser.execute(() => (document.querySelector('[data-testid="new-task-picker"]') as HTMLElement)
      .getAnimations().every(a => a.playState === "finished"));
    await browser.waitUntil(slid, { timeout: 3_000, timeoutMsg: "the picker never finished sliding in" });
    const m = await browser.execute(() => {
      const lists = document.querySelector('[data-testid="pr-lists"]') as HTMLElement;
      const mine = lists.querySelector("ul")!.getBoundingClientRect();
      const review = document.querySelector('[data-testid="pr-review-section"]')!.getBoundingClientRect();
      return { overflowX: lists.scrollWidth - lists.clientWidth, gap: Math.round(review.top - mine.bottom), rows: lists.querySelectorAll('[data-testid="pr-row"]').length };
    });
    expect(m.rows).toBe(4);
    expect(m.overflowX).toBe(0);
    expect(m.gap).toBeLessThanOrEqual(16);
    await snap("pr-pane-lists.png");
    // a worktree offers every source; they still sit on one line.
    await clickWhenVisible('[data-testid="task-type-worktree"]');
    await browser.waitUntil(() => browser.execute(() => document.querySelectorAll('[data-source-tab]').length >= 4),
      { timeout: 5_000, timeoutMsg: "the worktree sources never showed" });
    // switching the task type keeps the same column: no second slide.
    expect(await browser.execute(() => (document.querySelector('[data-testid="new-task-picker"]') as HTMLElement)
      .getAnimations().filter(a => a.playState === "running").length)).toBe(0);
    const tops = await browser.execute(() => [...new Set([...document.querySelectorAll('[data-source-tab]')]
      .map(b => Math.round(b.getBoundingClientRect().top)))].length);
    expect(tops).toBe(1);
    await snap("pr-pane-lists-worktree.png");
    // leaving the source shrinks a stand-in away while the form grows back.
    await clickWhenVisible('[data-source-tab="new"]');
    await waitGone('[data-testid="new-task-picker"]');
    await browser.waitUntil(() => browser.execute(() => !document.querySelector('[data-testid="new-task-picker-leaving"]')),
      { timeout: 3_000, timeoutMsg: "the closing stand-in never went away" });
    // back on the PR source, as the next case expects it.
    await clickWhenVisible('[data-source-tab="pr"]');
    await waitVisible('[data-testid="pr-column"]');
  });

  // The picker sits in Task, beside the fields a pick fills. How the task
  // runs moved to other sections of the rail, whose entries say what they hold,
  // and a YOLO warning in one of them is flagged from wherever you are.
  it("keeps the picker in Task and flags the Agent section from it", async () => {
    const state = () => browser.execute(() => {
      const shown = (sel: string) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        return el ? el.getClientRects().length > 0 : null;
      };
      return {
        section: document.querySelector("#new-task-form")?.getAttribute("data-section"),
        picker: shown('[data-testid="pr-column"]'),
        inTask: !!document.querySelector('[data-testid="new-task-pane-task"] [data-testid="pr-column"]'),
      };
    });
    const size = () => browser.execute(() => {
      const b = document.querySelector("#new-task-form")!.closest('[role="dialog"]')!.getBoundingClientRect();
      return { w: Math.round(b.width), h: Math.round(b.height) };
    });
    const agentWarn = () => browser.execute(() =>
      document.querySelector('[data-testid="rail-agent"] [data-testid="rail-warn"]')?.getAttribute("data-warn") ?? null);
    const pickerSize = await size();
    expect(await state()).toEqual({ section: "task", picker: true, inTask: true });
    expect(await textOf('[data-testid="rail-task-sub"]')).toMatch(/, from a PR$/);
    await browser.execute(() => {
      const box = document.querySelector('[data-testid="pr-number-input"]') as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "4242");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await newTaskSection("isolation");
    // Hidden, NOT unmounted: the picker keeps what was typed into it.
    expect(await state()).toEqual({ section: "isolation", picker: false, inTask: true });
    expect(await size()).toEqual(pickerSize);
    await clickWhenVisible('[role="dialog"] [data-sandbox-option="off"]');
    expect(await textOf('[data-testid="rail-isolation-sub"]')).toBe("Off");

    // Uncaged YOLO must be flagged from the picker. YOLO only exists for an
    // agent, so pick one rather than trusting the project default.
    await newTaskSection("agent");
    await browser.execute(() => {
      const dlg = document.querySelector("#new-task-form")!.closest('[role="dialog"]')!;
      ([...dlg.querySelectorAll("button")].find((b) => b.textContent?.trim() === "FakeAgent") as HTMLElement).click();
    });
    const yoloBox = '[data-testid="new-task-yolo"] input[type="checkbox"]';
    await waitVisible(yoloBox);
    const yoloOn = () => browser.execute((s) => (document.querySelector(s) as HTMLInputElement).checked, yoloBox);
    const wasOn = await yoloOn();
    if (!wasOn) await clickWhenVisible(yoloBox);
    await newTaskSection("task");
    expect(await state()).toEqual({ section: "task", picker: true, inTask: true });
    expect(await agentWarn()).toBe("uncaged");
    expect(await browser.execute(() =>
      (document.querySelector('[data-testid="pr-number-input"]') as HTMLInputElement).value)).toBe("4242");
    await settledSnap("new-task-c-pr-picker.png");
    // A files-only cage turns YOLO on with the network open, and the entry
    // says so too, in amber. Enforcing (FS) is Seatbelt, so macOS only.
    await newTaskSection("isolation");
    const fsOk = await browser.execute(() =>
      !((document.querySelector('[role="dialog"] [data-sandbox-option="enforce-fs"]') as HTMLButtonElement | null)?.disabled ?? true));
    if (fsOk) {
      await clickWhenVisible('[role="dialog"] [data-sandbox-option="enforce-fs"]');
      await browser.waitUntil(async () => (await agentWarn()) === "net-open",
        { timeoutMsg: "Enforcing (FS) with YOLO did not flag the open network" });
      await clickWhenVisible('[role="dialog"] [data-sandbox-option="off"]');
    }
    // Back to how the next case expects it.
    if (!wasOn) {
      await newTaskSection("agent");
      await clickWhenVisible(yoloBox);
      await browser.waitUntil(async () => (await agentWarn()) === null, { timeoutMsg: "the YOLO flag stayed after unticking" });
    }
    await newTaskSection("task");
  });

  it("leaving the PR source closes the pane", async () => {
    await clickWhenVisible('[data-source-tab="new"]');
    await waitGone('[data-testid="pr-column"]');
    expect(await browser.execute(() => !!document.querySelector('[data-testid="pr-review-section"]'))).toBe(false);
  });

  // The issue half of "work that pulled you in": scope chips over the issue
  // list. Still the GitHub-seeded fixture, so each scope's fetch answers the
  // same non-forge sentence; what is under test is the chips themselves.
  const pressedScope = () =>
    browser.execute(() =>
      [...document.querySelectorAll('[data-testid="issue-scope"] [data-issue-scope]')]
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.getAttribute("data-issue-scope")),
    );
  const issueColumnSays = (re: RegExp) =>
    browser.waitUntil(
      () => browser.execute((src) => {
        const col = document.querySelector('[data-testid="issue-column"]') as HTMLElement | null;
        return !!col && new RegExp(src).test(col.innerText);
      }, re.source),
      { timeout: 15_000, timeoutMsg: `the issue column never said ${re}` },
    );

  it("offers All / Assigned to you / Mentions you, starting on All", async () => {
    await clickWhenVisible('[data-source-tab="issue"]');
    await waitVisible('[data-testid="issue-scope"]');
    const labels = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="issue-scope"] [data-issue-scope]')]
        .map((b) => (b as HTMLElement).innerText.trim()),
    );
    expect(labels).toEqual(["All", "Assigned to you", "Mentions you"]);
    expect(await pressedScope()).toEqual(["all"]);
    // Pressed has to be SEEN, not just carried in aria-pressed: measured,
    // because in a screenshot a faint fill on this pane reads as no fill.
    const fills = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="issue-scope"] [data-issue-scope]')]
        .map((b) => getComputedStyle(b as HTMLElement).backgroundColor),
    );
    expect(fills[0]).not.toBe(fills[1]);
    await issueColumnSays(/not a GitHub, GitLab, or Azure DevOps host|No git remote/);
    // Here, not after a chip click: a snap taken right after a click catches
    // the 150ms transition-colors mid-flight and shows no pressed fill at all,
    // which reads as a bug the measurement above says is not there.
    await snap("issue-scope-chips.png");
  });

  it("switches scope on click, one pressed at a time, and fetches again", async () => {
    for (const scope of ["assigned", "mentions", "all"]) {
      await clickWhenVisible(`[data-testid="issue-scope"] [data-issue-scope="${scope}"]`);
      await browser.waitUntil(async () => (await pressedScope()).join() === scope, {
        timeout: 5_000, timeoutMsg: `scope ${scope} never became the pressed one`,
      });
      // The refetch for this scope lands as the same sentence, not an empty
      // "nothing assigned to you", which would misreport an unreachable forge.
      await issueColumnSays(/not a GitHub, GitLab, or Azure DevOps host|No git remote/);
    }
  });

  it("paints a cached list at once and keeps it when the re-fetch fails, saying why", async () => {
    // The shared list cache (src/store/forgeLists.ts) as Todos or the launch
    // snapshot leaves it. The fixture is not a forge, so the re-fetch behind
    // the paint fails, which is the case under test: the rows stay, and the
    // pane says the list is the last one rather than swapping it for the
    // error sentence.
    const CACHED = "e2e-cached-assigned-issue";
    await browser.execute((id, title) => {
      const t = window.__termic!;
      const query = { projectId: id, kind: "issues", scope: "assigned", limit: 50 };
      t.useForgeLists.setState((s: any) => ({
        entries: {
          ...s.entries,
          [`${id}:issues:assigned:50`]: {
            query, status: "ok", okAt: Date.now(), fetchedAt: Date.now(),
            ok: {
              provider: "github", remote_url: "", status: "ok", message: "",
              issues: [{
                provider: "github", number: 42, title, url: "", body: "", author: "alice",
                comments: 0, labels: [], updated_at: "2026-10-24T10:00:00Z",
              }],
            },
          },
        },
      }));
    }, projectId, CACHED);
    try {
      await clickWhenVisible('[data-testid="issue-scope"] [data-issue-scope="assigned"]');
      await issueColumnSays(new RegExp(CACHED));
      await waitVisible('[data-testid="list-refresh-failed"]');
      const notice = (await browser.execute(
        () => (document.querySelector('[data-testid="list-refresh-failed"]') as HTMLElement).innerText,
      )) as string;
      expect(notice).toMatch(/^Showing the last list\. Refreshing it failed: /);
      expect(notice).toMatch(/not a GitHub, GitLab, or Azure DevOps host|No git remote/);
      // Still the cached row, after the failure landed.
      await issueColumnSays(new RegExp(CACHED));
      await snap("issue-list-cached-refresh-failed.png");

      // Another scope is a different list: its own answer, and no notice.
      await clickWhenVisible('[data-testid="issue-scope"] [data-issue-scope="all"]');
      await issueColumnSays(/not a GitHub, GitLab, or Azure DevOps host|No git remote/);
      expect(await browser.execute(() => !!document.querySelector('[data-testid="list-refresh-failed"]'))).toBe(false);
    } finally {
      await browser.execute(() => window.__termic!.clearForgeLists());
    }
  });

  it("re-entering the issue source starts back on All", async () => {
    await clickWhenVisible('[data-testid="issue-scope"] [data-issue-scope="mentions"]');
    await browser.waitUntil(async () => (await pressedScope()).join() === "mentions", {
      timeout: 5_000, timeoutMsg: "mentions never pressed",
    });
    await clickWhenVisible('[data-source-tab="new"]');
    await waitGone('[data-testid="issue-column"]');
    await clickWhenVisible('[data-source-tab="issue"]');
    await waitVisible('[data-testid="issue-scope"]');
    expect(await pressedScope()).toEqual(["all"]);
  });

  it("offers All / Assigned to you on GitLab and Azure DevOps", async () => {
    await browser.execute((id) => {
      const pr = window.__termic!.usePr;
      pr.setState({ providerByProject: { ...pr.getState().providerByProject, [id]: "gitlab" } });
    }, projectId);
    await waitVisible('[data-testid="issue-scope"]');
    const labels = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="issue-scope"] [data-issue-scope]')]
        .map((b) => (b as HTMLElement).innerText.trim()),
    );
    expect(labels).toEqual(["All", "Assigned to you"]);
    await browser.execute((id) => {
      const pr = window.__termic!.usePr;
      pr.setState({ providerByProject: { ...pr.getState().providerByProject, [id]: "github" } });
    }, projectId);
  });
});
