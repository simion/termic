import { describe, expect, it } from "vitest";

import { formatTerminalTitle, isConsoleHostTitle, lockableTitle } from "./terminalTitle";

describe("formatTerminalTitle", () => {
  it("says a pi task's name once, without pi's own π (GH #505)", () => {
    expect(formatTerminalTitle("π - pi-1 - pi-1", "pi", true)).toBe("pi-1");
    expect(formatTerminalTitle("π - fix login - fix-login", "pi", true)).toBe("fix login - fix-login");
    expect(formatTerminalTitle("π - app", "pi", true)).toBe("app");
    expect(formatTerminalTitle("π - pi-1 - pi-1", "codex", true)).toBe("π - pi-1 - pi-1");
    expect(formatTerminalTitle("some title", "pi", true)).toBe("some title");
  });

  it("removes Claude's idle brand glyph while Termic shows work", () => {
    expect(formatTerminalTitle("✳ Task name", "claude", true)).toBe(
      "Task name",
    );
  });

  it("removes one Claude Braille spinner glyph", () => {
    expect(formatTerminalTitle("⠋ Task name", "claude", true)).toBe(
      "Task name",
    );
  });

  it("removes multiple Claude Braille spinner glyphs", () => {
    expect(formatTerminalTitle("⠐ ⠂ Task name", "claude", true)).toBe(
      "Task name",
    );
  });

  it("removes the circle and star spinner families, not only Braille", () => {
    expect(formatTerminalTitle("◑ Task name", "claude", true)).toBe("Task name");
    expect(formatTerminalTitle("◐ Task name", "claude", true)).toBe("Task name");
    expect(formatTerminalTitle("✻ Task name", "claude", true)).toBe("Task name");
    expect(formatTerminalTitle("· Task name", "claude", true)).toBe("Task name");
  });

  it("never eats a title's own letters or ASCII punctuation", () => {
    expect(formatTerminalTitle("修复登录", "claude", true)).toBe("修复登录");
    expect(formatTerminalTitle("◑ 修复登录", "claude", true)).toBe("修复登录");
    expect(formatTerminalTitle("#12 fix", "claude", true)).toBe("#12 fix");
    expect(formatTerminalTitle("[wip] login", "claude", true)).toBe("[wip] login");
  });

  it("keeps a title's own leading non-ASCII punctuation", () => {
    expect(formatTerminalTitle("✳ 「修复」登录", "claude", true)).toBe("「修复」登录");
    expect(formatTerminalTitle("✳ ¿Qué falla?", "claude", true)).toBe("¿Qué falla?");
    expect(formatTerminalTitle("⠋ “Quote” fix", "claude", true)).toBe("“Quote” fix");
    expect(formatTerminalTitle("✳ …loading", "claude", true)).toBe("…loading");
  });

  it("falls back to the raw title when nothing but glyphs is left", () => {
    expect(formatTerminalTitle("⠋", "claude", true)).toBe("⠋");
    expect(formatTerminalTitle("✳", "claude", true)).toBe("✳");
    expect(formatTerminalTitle("✳ ", "claude", false)).toBe("✳ ");
  });

  it("keeps Claude's spinner when Termic draws no working badge", () => {
    expect(formatTerminalTitle("⠋ Task name", "claude", false)).toBe(
      "⠋ Task name",
    );
  });

  it("always removes the brand glyph: the icon beside the title says it", () => {
    expect(formatTerminalTitle("✳ Task name", "claude", false)).toBe("Task name");
  });

  it("does not modify other CLI titles", () => {
    expect(formatTerminalTitle("⠋ Task name", "codex", true)).toBe(
      "⠋ Task name",
    );
  });

  it("does not modify ordinary Claude titles", () => {
    expect(formatTerminalTitle("Task name", "claude", true)).toBe("Task name");
  });
});

describe("isConsoleHostTitle", () => {
  it("recognizes the path ConPTY announces as the title", () => {
    expect(isConsoleHostTitle("C:\\Program Files\\nodejs\\node.exe")).toBe(true);
    expect(isConsoleHostTitle("C:\\Windows\\system32\\cmd.exe")).toBe(true);
    expect(isConsoleHostTitle("D:\\a\\termic\\scripts\\fake-agent.cmd")).toBe(true);
    expect(isConsoleHostTitle("Administrator: C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe(true);
  });

  it("leaves a program's own title alone", () => {
    expect(isConsoleHostTitle("\u2733 fakeagent")).toBe(false);
    expect(isConsoleHostTitle("vim C:\\notes\\a.md")).toBe(false);
    expect(isConsoleHostTitle("C:\\repo")).toBe(false);
    expect(isConsoleHostTitle("~/src/app")).toBe(false);
  });
});

describe("lockableTitle", () => {
  it("drops a spinner frame even when the title on screen still shows it", () => {
    expect(lockableTitle("⠋ Busy agent", "claude")).toBe("Busy agent");
    expect(lockableTitle("✳ Idle agent", "claude")).toBe("Idle agent");
    expect(lockableTitle("⠙ codex task", "codex")).toBe("codex task");
  });
  it("leaves a shell's own title alone, and a title of nothing but frames", () => {
    expect(lockableTitle("→ deploy", "terminal")).toBe("→ deploy");
    expect(lockableTitle("⠋", "claude")).toBe("⠋");
  });
});
