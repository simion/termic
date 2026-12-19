import { describe, expect, it } from "vitest";
import { boxText, inCall } from "./claudeVoice";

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
