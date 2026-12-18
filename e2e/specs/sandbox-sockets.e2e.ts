// Allowed sockets (GH #508): the unix-socket bind dirs an Enforce cage lets
// an agent create sockets in. Drives the task Sandbox dialog (the field shows
// only under Enforce, saves, and is seeded from the global + project defaults
// when the cage is switched on) and the global default in Settings → Sandbox.
// macOS only: the rule is Seatbelt's, and there is no Enforce elsewhere.
//
// Fixtures use placeholder paths only ($HOME/..., /Users/u).
import { archiveTask, clickByText, clickWhenVisible, openTask, requireTermicApi, snap, setInputValue, waitForAppShell, waitGone, waitVisible } from "../helpers";

(process.platform !== "darwin" ? describe.skip : describe)("sandbox: allowed sockets", () => {
  const sb = '[role="dialog"]:has([data-testid="sandbox-save-no-restart"])';
  const field = `${sb} [data-testid="sandbox-sockets"]`;
  let taskId: string | null = null;
  let prevSettings = "";
  let prevProject = "";

  const stored = () => browser.execute((id) =>
    window.__termic!.useApp.getState().tasks.find((t: any) => t.id === id)?.sandbox_socket_paths ?? [], taskId!);
  const present = () => browser.execute((s) => !!document.querySelector(s), field);
  const openDialog = async () => {
    await browser.execute((id) => window.__termic!.useUI.getState().openSandbox(id), taskId!);
    await waitVisible(`${sb} [data-sandbox-option="off"]`);
  };
  const closeDialog = async () => {
    await browser.keys(["Escape"]);
    await waitGone(sb);
  };
  // the shot is of the new field, which sits below the fold in both places.
  const scrollTo = (sel: string) => browser.execute((s) => document.querySelector(s)!.scrollIntoView({ block: "center" }), sel);
  const setTask = (mode: string, sockets: string[]) => browser.execute(async (id, m, s) => {
    const t = window.__termic!;
    await t.ipc.taskSetSandbox(id, m, [], [], false, undefined, s);
    await t.useApp.getState().loadAll();
  }, taskId!, mode, sockets);

  before(async () => {
    await waitForAppShell();
    await requireTermicApi();
    prevSettings = await browser.execute(async () => JSON.stringify(await window.__termic!.ipc.settingsLoad()));
    prevProject = await browser.execute(() => JSON.stringify(
      window.__termic!.useApp.getState().projects.find((p: any) => p.name === "fixture-repo")));
    taskId = await openTask("sockets-e2e");
  });

  after(async () => {
    if (await browser.execute((s) => !!document.querySelector(s), sb)) await closeDialog();
    if (taskId) await archiveTask(taskId);
    await browser.execute(async (prevS, prevP) => {
      const t = window.__termic!;
      await t.ipc.settingsSave(JSON.parse(prevS));
      await t.ipc.projectUpdate(JSON.parse(prevP));
      await t.useApp.getState().loadAll();
      t.useApp.getState().closeSettings();
    }, prevSettings, prevProject);
  });

  it("shows the field only under Enforce", async () => {
    await setTask("enforce-fs", []);
    await openDialog();
    expect(await present()).toBe(false);
    await clickWhenVisible(`${sb} [data-sandbox-option="monitor"]`);
    expect(await present()).toBe(false);
    await clickWhenVisible(`${sb} [data-sandbox-option="enforce"]`);
    await waitVisible(field);
    await scrollTo(field);
    await snap("sandbox-sockets-empty.png");
    await closeDialog();
  });

  it("saves the list onto the task, and an unchanged form stays clean", async () => {
    await setTask("enforce", []);
    await openDialog();
    await waitVisible(field);
    const saveDisabled = () => browser.execute((s) =>
      (document.querySelector(`${s} [data-testid="sandbox-save-no-restart"]`) as HTMLButtonElement).disabled, sb);
    expect(await saveDisabled()).toBe(true);
    await setInputValue(field, "$HOME/.tf-sockets\n\n  regex:^/private/tmp/plugin[0-9]+$  ");
    expect(await saveDisabled()).toBe(false);
    await scrollTo(field);
    await snap("sandbox-sockets-filled.png");
    await clickWhenVisible(`${sb} [data-testid="sandbox-save-no-restart"]`);
    await clickWhenVisible('[data-testid="confirm-ok"]');
    await waitGone(sb);
    // blank lines dropped, whitespace trimmed.
    expect(await stored()).toEqual(["$HOME/.tf-sockets", "regex:^/private/tmp/plugin[0-9]+$"]);
    // reopening shows what was saved, and nothing is dirty.
    await openDialog();
    await waitVisible(field);
    expect(await browser.execute((s) => (document.querySelector(s) as HTMLTextAreaElement).value, field))
      .toBe("$HOME/.tf-sockets\nregex:^/private/tmp/plugin[0-9]+$");
    expect(await saveDisabled()).toBe(true);
    await closeDialog();
  });

  it("a save that sends no socket list keeps the stored one", async () => {
    // an older caller of task_set_sandbox sends no socket list: it must not clear one.
    await browser.execute(async (id) => {
      const t = window.__termic!;
      await t.ipc.taskSetSandbox(id, "enforce", [], [], false);
      await t.useApp.getState().loadAll();
    }, taskId!);
    expect(await stored()).toEqual(["$HOME/.tf-sockets", "regex:^/private/tmp/plugin[0-9]+$"]);
  });

  it("switching the cage on from off seeds the global and project defaults", async () => {
    await browser.execute(async () => {
      const t = window.__termic!;
      const s = await t.ipc.settingsLoad();
      await t.ipc.settingsSave({ ...s, sandbox_default_socket_paths: ["/Users/u/.global-sock"] });
      const p = t.useApp.getState().projects.find((p: any) => p.name === "fixture-repo");
      await t.ipc.projectUpdate({ ...p, sandbox_socket_paths: ["$HOME/.project-sock"] });
      await t.useApp.getState().loadAll();
    });
    await setTask("off", []);
    // leaving the cage turns YOLO off for the running agent, which asks to
    // restart it; answer Later so the prompt does not sit over later shots.
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="confirm-cancel"]')),
      { timeout: 3_000 }).then(() => clickWhenVisible('[data-testid="confirm-cancel"]'), () => {});
    await openDialog();
    await clickWhenVisible(`${sb} [data-sandbox-option="enforce"]`);
    await waitVisible(field);
    await browser.waitUntil(async () => (await browser.execute((s) =>
      (document.querySelector(s) as HTMLTextAreaElement).value, field)) === "/Users/u/.global-sock\n$HOME/.project-sock",
    { timeout: 5_000, timeoutMsg: "the socket field was never seeded from the defaults" });
    await closeDialog();
  });

  it("Settings → Sandbox saves the global default", async () => {
    await browser.execute(async () => {
      const t = window.__termic!;
      const s = await t.ipc.settingsLoad();
      await t.ipc.settingsSave({ ...s, sandbox_default_socket_paths: [] });
      t.useApp.getState().openSettings("sandbox");
    });
    const global = 'textarea[placeholder="~/.tf-sockets"]';
    await waitVisible(global);
    await setInputValue(global, "~/.tf-sockets");
    await scrollTo(global);
    expect(await browser.execute(() => !!document.querySelector('[data-testid="confirm-cancel"]'))).toBe(false);
    await snap("settings-sandbox-sockets.png");
    await clickByText("Save defaults");
    await browser.waitUntil(async () => JSON.stringify(await browser.execute(async () =>
      (await window.__termic!.ipc.settingsLoad()).sandbox_default_socket_paths ?? [])) === '["~/.tf-sockets"]',
    { timeout: 5_000, timeoutMsg: "the global socket default never saved" });
  });
});
