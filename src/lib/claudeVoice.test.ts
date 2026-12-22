import { describe, expect, it } from "vitest";
import { agyBoxText, agyInCall, boxText, codexBoxText, codexInCall, inCall, voiceAgent } from "./claudeVoice";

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
    expect(inCall(["  ⏵⏵ auto mode on (shift+tab to cycle)"])).toBe(false);
  });
});

describe("agy voice", () => {
  const rule = "─".repeat(30);
  it("reads Antigravity's box", () => {
    expect(agyBoxText(["> earlier", "  an answer", rule, ">", rule])).toBe("");
    expect(agyBoxText([rule, "> half a draft", rule, "● Recording 00:02  enter or f5 to insert · esc to discard"])).toBe("half a draft");
    expect(agyBoxText(["> earlier", "  an answer"])).toBeNull();
  });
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
    expect(codexBoxText(["─".repeat(9), "›"])).toBe("");
    expect(codexBoxText(["› draft"])).toBe("draft");
    expect(codexBoxText(["no prompt"])).toBeNull();
  });
});
