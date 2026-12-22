import { describe, expect, it } from "vitest";
import { callState, agyInCall, boxText, codexInCall, inCall, voiceAgent } from "./claudeVoice";

const rule = "─".repeat(30);

describe("claudeVoice", () => {
  it("reads the input box under its rule, empty or not", () => {
    expect(boxText(["⏺ earlier", rule, "❯ ", rule, "  ⏵⏵ auto mode on"])).toBe("");
    expect(boxText([rule, "❯ half a draft", rule])).toBe("half a draft");
    // A rule carrying the session's name still counts.
    expect(boxText(["──────── claude-2 ─", "❯ hi", rule])).toBe("hi");
    // A `❯` in the conversation is not the box.
    expect(boxText(["❯ asd", "⏺ ok"])).toBeNull();
  });

  it("knows a call from its footer", () => {
    expect(inCall(["  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up"])).toBe(true);
    expect(inCall(["  … Call · connecting… · ctrl+x m to mute · ctrl+x h to hang up"])).toBe(true);
    expect(inCall(["  ◯ Call muted · ctrl+x m to unmute · ctrl+x h to hang up"])).toBe(true);
    expect(inCall(["  ⏵⏵ auto mode on (shift+tab to cycle)"])).toBe(false);
    expect(inCall(["⏺ press ctrl+x h to hang up"])).toBe(false);
  });
});

describe("agy voice", () => {
  it("sees a call", () => {
    expect(agyInCall(["  ● Live 00:08 · speaking · f6 mute · f7 hang up"])).toBe(true);
    expect(agyInCall(["  ● Live 00:02 · listening · f6 mute · esc hang up"])).toBe(true);
    expect(agyInCall(["● Recording 00:02  enter or f5 to insert · esc to discard"])).toBe(false);
  });
  it("knows which agents talk", () => {
    expect(voiceAgent("claude")).toBe("claude");
    expect(voiceAgent("agy")).toBe("agy");
    expect(voiceAgent("antigravity")).toBe("agy");
    expect(voiceAgent("codex")).toBe("codex");
    expect(voiceAgent("gemini")).toBeNull();
  });
});

describe("codex voice", () => {
  it("sees a call and the input row", () => {
    expect(codexInCall([" voice ● listening      f9 mute     /voice stop", "   mic ▁▁  codex ▁▁", "› "])).toBe(true);
    expect(codexInCall(["• Use /voice mute to mute or /voice stop to stop.", "› "])).toBe(false);
  });
});

// Each row as the real agent draws it from wide to narrow (Claude Code
// 2.1.355, agy 1.6.2, Codex 0.179): the hints go first, so nothing may depend
// on them. A muted call read as live would be UNMUTED by the next mute.
describe("a call in a narrow terminal", () => {
  const on = {
    claude: ["  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up", "  ✔ Call · listening · ctrl+x h to hang up", "  ✔ Call · listening", "  … Call · connecting…"],
    agy: ["  ● Live 00:07 · listening · f6 mute · esc hang up", "  ● Live 00:09 · listening · f6 mute · esc h…", "  ● Live 00:11 · listening · f6 m…"],
    codex: [" voice ● listening   f9 mute     /voice stop", " voice ●  f9 mute     /voice stop", " voice ⠋ connecting   f9 mute     /voice stop"],
  } as const;
  const muted = {
    claude: ["  ◯ Call muted · ctrl+x m to unmute · ctrl+x h to hang up", "  ◯ Call muted · ctrl+x h to hang up", "  ◯ Call muted"],
    agy: ["  ● Live 00:14 · muted · f6 unmute · esc han…", "  ● Live 00:12 · muted · f6 unmut…"],
    codex: [" voice ◌ muted       f9 unmute   /voice stop", " voice ◌  f9 unmute   /voice stop"],
  } as const;
  it.each(["claude", "agy", "codex"] as const)("%s", agent => {
    for (const r of on[agent]) expect(callState(agent, ["› ", r, ""]), r).toBe("on");
    for (const r of muted[agent]) expect(callState(agent, ["› ", r, ""]), r).toBe("muted");
    expect(callState(agent, ["⏺ Call muted · ctrl+x m to unmute", "- Call · listening", "Live 00:11 is the time", "• Use /voice mute to mute or /voice stop to stop."])).toBeNull();
  });
});
