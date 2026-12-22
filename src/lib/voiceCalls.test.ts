import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";

const h = vi.hoisted(() => ({ ptyWrite: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ptyWrite: h.ptyWrite }));
vi.mock("@/lib/platform", () => ({ IS_MAC: true }));

import { lookForCalls, muteOtherCalls, registerVoiceTab, setCallMuted, useVoiceCalls } from "@/lib/voiceCalls";
import type { VoiceAgent } from "@/lib/claudeVoice";

const ON = {
  claude: "  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up",
  agy: "  ● Live 00:03 · listening · f6 mute · esc hang up",
  codex: " voice ● listening      f9 mute     /voice stop",
};
const MUTED = {
  claude: "  ◯ Call muted · ctrl+x m to unmute · ctrl+x h to hang up",
  agy: "  ● Live 00:02 · muted · f6 unmute · esc hang up",
  codex: " voice ○ muted      f9 unmute   /voice stop",
};
/** A terminal whose bottom rows are `screen`, scrolled up to the top. */
function tab(id: string, agent: VoiceAgent, screen: string[]) {
  const s = { screen };
  const term = {
    rows: 10,
    buffer: { active: { baseY: 50, viewportY: 0, getLine: (i: number) => (i >= 50 ? { translateToString: () => s.screen[i - 50] ?? "" } : { translateToString: () => "history" }) } },
  } as unknown as Terminal;
  off.push(registerVoiceTab(id, { taskId: `task-${id}`, agent, term: () => term, pty: () => `pty-${id}` }));
  return s;
}
const off: (() => void)[] = [];
const sent = () => h.ptyWrite.mock.calls.map(([p, b]) => [p, String.fromCharCode(...b)]);

beforeEach(() => { vi.useFakeTimers(); h.ptyWrite.mockReset(); });
afterEach(() => { off.splice(0).forEach(f => f()); vi.useRealTimers(); });

describe("calls read from the agents' screens", () => {
  it.each(["claude", "agy", "codex"] as const)("%s: on, muted and ended, scrolled up or not", agent => {
    const s = tab("a", agent, ["› ", ON[agent], ""]);
    vi.advanceTimersByTime(1000);
    expect(useVoiceCalls.getState().calls).toEqual({ a: { taskId: "task-a", muted: false } });
    s.screen = ["› ", MUTED[agent], ""];
    vi.advanceTimersByTime(1000);
    expect(useVoiceCalls.getState().calls.a.muted).toBe(true);
    s.screen = ["› "];
    vi.advanceTimersByTime(1000);
    expect(useVoiceCalls.getState().calls).toEqual({});
  });

  it("writes nothing to the store while nothing changes, and stops with the last tab", () => {
    tab("a", "claude", [ON.claude]);
    lookForCalls();
    const seen = vi.fn();
    const stop = useVoiceCalls.subscribe(seen);
    vi.advanceTimersByTime(5000);
    expect(seen).not.toHaveBeenCalled();
    stop();
    off.splice(0).forEach(f => f());
    expect(useVoiceCalls.getState().calls).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("muting", () => {
  it("sends each agent its own key, and none when it is already so", () => {
    tab("a", "claude", [ON.claude]); tab("b", "agy", [ON.agy]); tab("c", "codex", [MUTED.codex]);
    expect(setCallMuted("a", true)).toBe(true);
    expect(setCallMuted("b", true)).toBe(true);
    expect(setCallMuted("c", true)).toBe(false);
    expect(setCallMuted("c", false)).toBe(true);
    expect(sent()).toEqual([["pty-a", "\x18m"], ["pty-b", "\x1b[17~"], ["pty-c", "\x1b[20~"]]);
  });

  it("sends nothing to an agent that is not on a call", () => {
    tab("a", "claude", ["❯ "]);
    expect(setCallMuted("a", true)).toBe(false);
    expect(h.ptyWrite).not.toHaveBeenCalled();
  });

  it("while dictating elsewhere: mutes the others, then unmutes only those", () => {
    const a = tab("a", "claude", [ON.claude]);
    tab("b", "agy", [MUTED.agy]); // muted by the user
    tab("c", "claude", ["❯ "]);   // dictating here
    const done = muteOtherCalls("c");
    expect(sent()).toEqual([["pty-a", "\x18m"]]);
    a.screen = [MUTED.claude];
    done();
    done();
    expect(sent()).toEqual([["pty-a", "\x18m"], ["pty-a", "\x18m"]]);
  });

  it("leaves alone a call the user unmuted, or that ended, meanwhile", () => {
    const a = tab("a", "claude", [ON.claude]);
    tab("c", "claude", ["❯ "]);
    const done = muteOtherCalls("c");
    a.screen = ["❯ "];
    done();
    expect(h.ptyWrite).toHaveBeenCalledTimes(1);
  });

  it("toggles twice before the agent has redrawn, then believes the screen again", () => {
    const a = tab("a", "claude", [ON.claude]);
    tab("c", "claude", ["❯ "]);
    muteOtherCalls("c")(); // a tap: the screen still says "on" when it ends
    expect(sent()).toEqual([["pty-a", "\x18m"], ["pty-a", "\x18m"]]);
    expect(useVoiceCalls.getState().calls.a.muted).toBe(false);
    // A key the agent dropped does not leave the badge wrong for good.
    setCallMuted("a", true);
    vi.advanceTimersByTime(1000);
    expect(useVoiceCalls.getState().calls.a.muted).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(useVoiceCalls.getState().calls.a.muted).toBe(false);
    a.screen = ["❯ "];
    vi.advanceTimersByTime(1000);
    expect(useVoiceCalls.getState().calls).toEqual({});
  });
});
