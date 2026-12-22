// The footer's voice buttons (VoiceButtons.tsx) follow the tab's agent:
// Claude Code and Antigravity dictate and call, Codex only calls (its
// `/voice` conversation has no dictation), and any other agent gets none.
// Each tooltip names the agent and its call command. macOS only: the
// buttons drive a Mac's own microphone.
import path from "node:path";
import { archiveTask, clickPresent, createWorktreeTask, requireTermicApi, snap, waitForAppShell, waitGone, waitVisible } from "../helpers.js";

// Scoped to the task on screen: an earlier task's footer stays mounted, hidden.
let task = "";
const BTN = (id: string) => `[data-task-id="${task}"] [data-testid="voice-${id}"]`;
const title = (id: string) => browser.execute((sel) => document.querySelector(sel)?.getAttribute("title") ?? null, BTN(id)) as Promise<string | null>;

describe("footer voice buttons per agent", () => {
  const made: string[] = [];
  // One worktree task per agent: the repo's main checkout is a single task.
  const open = async (cli: string) => { task = await createWorktreeTask(`e2e voice ${cli}`, `e2e-voice-${cli}`, true, cli); made.push(task); };
  after(async () => { for (const id of made) await archiveTask(id); });
  before(async function () {
    if (process.platform !== "darwin") this.skip();
    await waitForAppShell();
    await requireTermicApi();
  });

  it("gives Antigravity dictation and a call, named for it", async () => {
    await open("agy");
    await waitVisible(BTN("call"));
    await waitVisible(BTN("hold"));
    await waitVisible(BTN("tap"));
    expect(await title("call")).toContain("Antigravity");
    expect(await title("call")).toContain("/voice live");
    expect(await title("tap")).toContain("Antigravity");
    await snap("voice-footer-agy.png");
  });

  it("gives Codex a call and no dictation", async () => {
    await open("codex");
    await waitVisible(BTN("call"));
    await waitGone(BTN("hold"));
    await waitGone(BTN("tap"));
    expect(await title("call")).toContain("Codex");
    await snap("voice-footer-codex.png");
  });

  it("keeps Claude Code's, and gives an agent without a voice none", async () => {
    await open("claude");
    await waitVisible(BTN("hold"));
    expect(await title("call")).toContain("/voice call");
    await open("fakeagent");
    await waitGone(BTN("call"));
  });
});

// A stand-in Claude Code (e2e/fixtures/voice-agent.mjs) with the real one's
// call row and keys, so two agents can be on a call and dictating with no
// microphone involved.
describe("a call shows in the sidebar, and is muted while dictating elsewhere", () => {
  const AGENT = "voicefake";
  let onCall = "", other = "";
  const state = () => browser.execute((id) => {
    const el = [...document.querySelectorAll<HTMLElement>('[data-testid="call-badge"]')].filter(e => e.offsetParent);
    const calls = Object.values((window.__termic as any).useVoiceCalls.getState().calls).filter((c: any) => c.taskId === id) as any[];
    return { badges: el.length, muted: el[0]?.dataset.muted ?? null, color: el[0] ? getComputedStyle(el[0]).backgroundColor : "", store: calls.map(c => c.muted) };
  }, onCall) as Promise<{ badges: number; muted: string | null; color: string; store: boolean[] }>;
  const until = (want: (s: Awaited<ReturnType<typeof state>>) => boolean, why: string) =>
    browser.waitUntil(async () => want(await state()), { timeout: 8_000, timeoutMsg: why });
  const started = (id: string) => browser.waitUntil(() => browser.execute((x) =>
    (window.__termic!.useApp.getState().tabs[x] ?? []).some((tb: any) => tb.ptyId), id), { timeout: 20_000, timeoutMsg: "the stand-in agent never started" });
  const on = async (id: string) => {
    task = id;
    await browser.execute((x) => window.__termic!.useApp.getState().setActiveTask(x), id);
    await started(id);
    await waitVisible(BTN("call"));
  };

  before(async function () {
    if (process.platform !== "darwin") this.skip();
    await browser.execute(async (id, command) => {
      const t = window.__termic!;
      const agents = t.useApp.getState().agents;
      await t.ipc.agentsSave([...agents.filter((a: any) => !a.id.startsWith(id)), {
        id, display_name: "Voice stand-in", command, args: [], extends: "claude", builtin: false, icon_id: "claude", color: "#9aa0a6",
        capabilities: {}, sandbox_allowed_paths: [], post_launch_capture: { command: "true" },
      } as any, {
        id: `${id}-agy`, display_name: "Voice stand-in (agy)", command, args: ["agy"], extends: "agy", builtin: false, icon_id: "agy", color: "#9aa0a6",
        capabilities: {}, sandbox_allowed_paths: [], post_launch_capture: { command: "true" },
      } as any]);
      await t.useApp.getState().loadAll();
    }, AGENT, path.resolve("e2e/fixtures/voice-agent.mjs"));
    onCall = await createWorktreeTask("on-a-call", "e2e-on-a-call", true, AGENT);
    other = await createWorktreeTask("dictating", "e2e-dictating", false, AGENT);
  });
  after(async () => {
    for (const id of [onCall, other].filter(Boolean)) await archiveTask(id);
    await browser.execute(async (id) => {
      const t = window.__termic!;
      await t.ipc.agentsSave(t.useApp.getState().agents.filter((a: any) => !a.id.startsWith(id)));
      await t.useApp.getState().loadAll();
    }, AGENT);
  });

  it("shows a red phone on the agent's row while the call is up", async () => {
    await on(other);
    await on(onCall);
    expect((await state()).badges).toBe(0);
    // Refused until the stand-in has drawn its input box; the badge follows an
    // accepted click within the second, so this never clicks twice into one.
    await browser.waitUntil(async () => {
      if ((await state()).badges === 1) return true;
      await clickPresent(BTN("call"));
      return false;
    }, { timeout: 20_000, interval: 2_000, timeoutMsg: "no call badge in the sidebar" });
    expect((await state()).muted).toBe("false");
    const err = await browser.execute(() => {
      const e = document.createElement("i"); e.style.color = "var(--color-err)"; document.body.append(e);
      const c = getComputedStyle(e).color; e.remove(); return c;
    });
    expect((await state()).color).toBe(err);
    await waitVisible(BTN("mute"));
    await snap("voice-call-01-badge.png");
  });

  it("stays on the row, and mutes from it, with another task on screen", async () => {
    await on(other);
    await until(s => s.badges === 1, "the badge went with the task");
    await clickPresent('[data-testid="call-badge"]');
    await until(s => s.muted === "true", "a click on the badge did not mute");
    expect(await browser.execute(() => window.__termic!.useApp.getState().activeTaskId)).toBe(other);
    await snap("voice-call-02-muted.png");
    await clickPresent('[data-testid="call-badge"]');
    await until(s => s.muted === "false", "a second click did not unmute");
  });

  // CI's small window found it: the row lost its key hints, and the call with them.
  it("still knows the call, and whether it is muted, in a narrow terminal", async () => {
    const size = await browser.execute(() => (window.__termic as any).usePrefs.getState().terminalFontSize as number);
    const setSize = (n: number) => browser.execute((x) => (window.__termic as any).usePrefs.getState().setTerminalFontSize(x), n);
    const shown = () => browser.execute((id) => {
      const st = window.__termic!.useApp.getState();
      const t = (window.__termic as any).voiceTabTerm((st.activeTab as any)[id]);
      return Array.from({ length: t.rows }, (_, i) => t.buffer.active.getLine(t.buffer.active.baseY + i)?.translateToString(true) ?? "").join("\n") as string;
    }, onCall);
    await on(onCall);
    try {
      await setSize(24);
      await browser.waitUntil(async () => { const x = await shown(); return x.includes("Call · listening") && !x.includes("to mute"); },
        { timeout: 8_000, timeoutMsg: "the terminal never got narrow enough to drop the mute hint" });
      await until(s => s.badges === 1 && s.muted === "false", "the call was lost in a narrow terminal");
      await clickPresent('[data-testid="call-badge"]');
      await browser.waitUntil(async () => (await shown()).includes("Call muted"), { timeout: 8_000, timeoutMsg: "not muted" });
      // Three looks at the screen: a muted row taken for a live one flips the badge.
      await browser.pause(3000);
      expect((await state()).muted).toBe("true");
      await clickPresent('[data-testid="call-badge"]');
      await browser.waitUntil(async () => (await shown()).includes("Call · listening"), { timeout: 8_000, timeoutMsg: "not unmuted" });
    } finally { await setSize(size); }
    await on(other);
  });

  it("mutes the call while dictating to the other agent, and unmutes it after", async () => {
    await clickPresent(BTN("tap"));
    await until(s => s.muted === "true", "dictating did not mute the call");
    // The watcher looks once a second: the 1 s look at the screen must agree with what was sent, not undo it.
    await browser.pause(1500);
    expect((await state()).muted).toBe("true");
    await snap("voice-call-03-dictating.png");
    await clickPresent(BTN("tap"));
    await until(s => s.muted === "false", "the call stayed muted after dictating");
  });

  it("leaves a call the user muted, muted", async () => {
    await clickPresent('[data-testid="call-badge"]');
    await until(s => s.muted === "true", "not muted");
    await clickPresent(BTN("tap"));
    // The watcher looks once a second: proving nothing changes needs time to pass.
    await browser.pause(1500);
    await clickPresent(BTN("tap"));
    // The watcher looks once a second: as above, after the dictation stopped.
    await browser.pause(1500);
    expect((await state()).muted).toBe("true");
  });

  it("goes when the call ends", async () => {
    await on(onCall);
    await clickPresent(BTN("call"));
    await until(s => s.badges === 0 && s.store.length === 0, "the badge outlived the call");
    await waitGone(BTN("mute"));
  });

  // Reported: "Clear Antigravity's input box first", with an empty box.
  it("dictates into a draft and calls around it, never asking for an empty box", async () => {
    const row = (id: string) => browser.execute((x) => {
      const t = (window.__termic as any).voiceTabTerm((window.__termic!.useApp.getState().activeTab as any)[x]);
      return t ? (t.buffer.active.getLine(1)?.translateToString(true) ?? "") : "";
    }, id) as Promise<string>;
    const type = (id: string, text: string) => browser.execute((x, s) => {
      const st = window.__termic!.useApp.getState();
      const tab = (st.tabs[x] ?? []).find((tb: any) => tb.id === (st.activeTab as any)[x]) as any;
      return window.__termic!.ipc.ptyWrite(tab.ptyId, Array.from(new TextEncoder().encode(s)));
    }, id, text);
    const says = (id: string, want: RegExp, why: string) =>
      browser.waitUntil(async () => want.test(await row(id)), { timeout: 10_000, timeoutMsg: why });
    const calling = (id: string) => browser.execute((x) => Object.values((window.__termic as any).useVoiceCalls.getState().calls).some((c: any) => c.taskId === x), id);
    const agy = await createWorktreeTask("agy-draft", "e2e-agy-draft", true, `${AGENT}-agy`);
    try {
      await on(agy);
      await says(agy, /^> Auto mode/, "the stand-in never drew its hint");
      await type(agy, "my draft");
      await says(agy, /^> my draft$/, "the draft was not typed");
      await clickPresent(BTN("tap"));
      await clickPresent(`${BTN("tap")}[aria-label="Stop"]`);
      await says(agy, /^> my draft DICTATED$/, "the words did not join the draft");
      await clickPresent(BTN("call"));
      await browser.waitUntil(() => calling(agy), { timeout: 8_000, timeoutMsg: "no call with a draft in the box" });
      expect(await row(agy)).toBe("> my draft DICTATED");
      await snap("voice-call-04-draft.png");
    } finally { await archiveTask(agy); }

    // Claude Code: the call is a typed command, so the draft is stashed for it.
    await on(onCall);
    await type(onCall, "half a thought");
    await says(onCall, /^❯ half a thought$/, "the draft was not typed");
    await clickPresent(BTN("call"));
    await browser.waitUntil(() => calling(onCall), { timeout: 8_000, timeoutMsg: "no call with a draft in Claude Code's box" });
    await says(onCall, /^❯ half a thought$/, "the draft was lost to the call");
  });
});
