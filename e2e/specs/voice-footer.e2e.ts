// The footer's voice buttons (VoiceButtons.tsx) follow the tab's agent:
// Claude Code and Antigravity dictate and call, Codex only calls (its
// `/voice` conversation has no dictation), and any other agent gets none.
// Each tooltip names the agent and its call command. macOS only: the
// buttons drive a Mac's own microphone.
import { archiveTask, createWorktreeTask, requireTermicApi, snap, waitForAppShell, waitGone, waitVisible } from "../helpers.js";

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
