// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import {
  computeImeDelta,
  isForwardedInputType,
  setupImeReplacementBridge,
} from "@/lib/ime";

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get IS_MAC() { return platform.mac; },
}));

const DEL = 0x7f;
const enc = (s: string) => Array.from(new TextEncoder().encode(s));

// ── computeImeDelta ────────────────────────────────────────────────────
// Diffs the textarea value (code-point aware) into DEL backspaces + the new
// tail. This is the core of the WebKit IME fix.

describe("computeImeDelta", () => {
  it("encodes a fresh append from empty", () => {
    expect(computeImeDelta("", "아")).toEqual(enc("아"));
  });

  it("returns nothing when unchanged", () => {
    expect(computeImeDelta("안", "안")).toEqual([]);
    expect(computeImeDelta("", "")).toEqual([]);
  });

  it("replaces the composing syllable (ㅇ -> 아)", () => {
    expect(computeImeDelta("ㅇ", "아")).toEqual([DEL, ...enc("아")]);
  });

  it("keeps the common prefix and only rewrites the tail (안ㄴ -> 안녀)", () => {
    // common prefix "안"; backspace the trailing ㄴ, send 녀.
    expect(computeImeDelta("안ㄴ", "안녀")).toEqual([DEL, ...enc("녀")]);
  });

  it("handles Korean final-consonant migration (안 -> 아나)", () => {
    // The trailing ㄴ of 안 migrates to start the next syllable. Diffing the
    // whole value (not just the last char) gets this right: DEL 안, send 아나.
    expect(computeImeDelta("안", "아나")).toEqual([DEL, ...enc("아나")]);
  });

  it("emits a bare backspace when the value shrinks", () => {
    expect(computeImeDelta("안녕", "안")).toEqual([DEL]);
  });

  it("counts a surrogate-pair grapheme as ONE backspace", () => {
    // 👍 and 👋 are each a single code point spanning two UTF-16 units. A
    // naive .length diff would emit two backspaces; code-point diffing emits one.
    expect(computeImeDelta("👍", "👋")).toEqual([DEL, ...enc("👋")]);
  });
});

// ── isForwardedInputType ───────────────────────────────────────────────
// xterm forwards only "insertText"; everything composition-related it drops,
// so those are the events the bridge must forward.

describe("isForwardedInputType", () => {
  it("does NOT forward insertText (xterm handles it)", () => {
    expect(isForwardedInputType("insertText")).toBe(false);
  });

  it("does NOT forward paste or line breaks (xterm/keydown handle them)", () => {
    expect(isForwardedInputType("insertFromPaste")).toBe(false);
    expect(isForwardedInputType("insertLineBreak")).toBe(false);
    expect(isForwardedInputType("insertParagraph")).toBe(false);
  });

  it("forwards composition refinements and composition deletes", () => {
    expect(isForwardedInputType("insertReplacementText")).toBe(true);
    expect(isForwardedInputType("insertCompositionText")).toBe(true);
    expect(isForwardedInputType("deleteContentBackward")).toBe(true);
  });
});

// ── setupImeReplacementBridge (DOM) ────────────────────────────────────

function mountTerminal() {
  const host = document.createElement("div");
  host.className = "xterm";
  const ta = document.createElement("textarea");
  ta.className = "xterm-helper-textarea";
  host.appendChild(ta);
  document.body.appendChild(host);
  return { host, ta };
}

function fireInput(ta: HTMLTextAreaElement, inputType: string, value: string, data: string | null) {
  ta.value = value;
  ta.dispatchEvent(new InputEvent("input", { inputType, data, bubbles: true }));
}

// Input during native composition; the final commit may be unflagged.
function fireComposingInput(ta: HTMLTextAreaElement, inputType: string, value: string, data: string | null) {
  ta.value = value;
  ta.dispatchEvent(new InputEvent("input", { inputType, data, isComposing: true, bubbles: true }));
}

describe("setupImeReplacementBridge", () => {
  const PID = "pty-1";

  it("forwards the first jamo when xterm drops insertText during a held IME key", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    const dispose = setupImeReplacementBridge(host, () => PID, write);

    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", keyCode: 229, bubbles: true }));
    ta.value = "ㄱ";
    ta.dispatchEvent(new InputEvent("input", {
      inputType: "insertText", data: "ㄱ", composed: true, bubbles: true,
    }));
    fireInput(ta, "insertReplacementText", "가", "가");

    expect(write.mock.calls.map(c => c[1])).toEqual([
      enc("ㄱ"),
      [DEL, ...enc("가")],
    ]);
    dispose();
    host.remove();
  });

  it("forwards repeated jamo inserts while the IME key remains held", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    const dispose = setupImeReplacementBridge(host, () => PID, write);

    for (let i = 1; i <= 3; i++) {
      ta.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Process", keyCode: 229, repeat: i > 1, bubbles: true,
      }));
      ta.value = "ㅋ".repeat(i);
      ta.dispatchEvent(new InputEvent("input", {
        inputType: "insertText", data: "ㅋ", composed: true, bubbles: true,
      }));
    }

    expect(write.mock.calls.map(c => c[1])).toEqual([enc("ㅋ"), enc("ㅋ"), enc("ㅋ")]);
    dispose();
    host.remove();
  });

  it.each([
    { name: "an ordinary key", keyCode: 65, composed: true, isComposing: false, keyup: false },
    { name: "an input event xterm accepts", keyCode: 229, composed: false, isComposing: false, keyup: false },
    { name: "an IME input after keyup", keyCode: 229, composed: true, isComposing: false, keyup: true },
    { name: "a real composition", keyCode: 229, composed: true, isComposing: true, keyup: false },
  ])("does not double-forward insertText for $name", ({ keyCode, composed, isComposing, keyup }) => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    const dispose = setupImeReplacementBridge(host, () => PID, write);
    ta.dispatchEvent(new KeyboardEvent("keydown", { keyCode, isComposing, bubbles: true }));
    if (keyup) ta.dispatchEvent(new KeyboardEvent("keyup", { keyCode, bubbles: true }));
    ta.value = "ㄱ";
    ta.dispatchEvent(new InputEvent("input", {
      inputType: "insertText", data: "ㄱ", composed, isComposing, bubbles: true,
    }));
    expect(write).not.toHaveBeenCalled();
    dispose();
    host.remove();
  });

  it("forwards only the dropped events while typing 안녕, reconstructing it on the PTY", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    setupImeReplacementBridge(host, () => PID, write);

    // The exact WebKit event sequence captured from the live app.
    fireInput(ta, "insertText", "ㅇ", "ㅇ");             // xterm forwards → bridge skips
    fireInput(ta, "insertReplacementText", "아", "아");  // dropped → bridge forwards
    fireInput(ta, "insertReplacementText", "안", "안");
    fireInput(ta, "insertText", "안ㄴ", "ㄴ");           // xterm forwards → bridge skips
    fireInput(ta, "insertReplacementText", "안녀", "녀");
    fireInput(ta, "insertReplacementText", "안녕", "녕");

    // Only the 4 replacement events produce writes.
    expect(write).toHaveBeenCalledTimes(4);
    expect(write.mock.calls.map(c => c[1])).toEqual([
      [DEL, ...enc("아")], // ㅇ -> 아
      [DEL, ...enc("안")], // 아 -> 안
      [DEL, ...enc("녀")], // 안ㄴ -> 안녀
      [DEL, ...enc("녕")], // 안녀 -> 안녕
    ]);

    // Replaying xterm's insertText sends + the bridge's writes onto a model
    // PTY line yields exactly "안녕".
    const xtermSends = ["ㅇ", "ㄴ"]; // what xterm forwards for the insertText events
    let line = [...Array.from(xtermSends[0])];
    // Apply: bridge(아), bridge(안), xterm(ㄴ), bridge(녀), bridge(녕)
    const apply = (bytes: number[]) => {
      const text = new TextDecoder().decode(Uint8Array.from(bytes.filter(b => b !== DEL)));
      const backs = bytes.filter(b => b === DEL).length;
      for (let i = 0; i < backs; i++) line.pop();
      line.push(...Array.from(text));
    };
    apply([DEL, ...enc("아")]);
    apply([DEL, ...enc("안")]);
    line.push(...Array.from("ㄴ")); // xterm insertText
    apply([DEL, ...enc("녀")]);
    apply([DEL, ...enc("녕")]);
    expect(line.join("")).toBe("안녕");

    host.remove();
  });

  it("does NOT forward macOS Dictation (isComposing) — xterm's CompositionHelper owns it (#38)", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    setupImeReplacementBridge(host, () => PID, write);

    // Composition-flagged dictation stays with xterm to avoid duplicates.
    fireComposingInput(ta, "insertCompositionText", "H", "H");
    fireComposingInput(ta, "insertCompositionText", "He", "He");
    fireComposingInput(ta, "insertCompositionText", "Hel", "Hel");
    fireComposingInput(ta, "insertCompositionText", "Hell", "Hell");
    fireComposingInput(ta, "insertCompositionText", "Hello", "Hello");
    fireComposingInput(ta, "insertCompositionText", "Hello", "Hello");
    fireComposingInput(ta, "deleteCompositionText", "", null);
    fireComposingInput(ta, "insertFromComposition", "Hello", "Hello");

    // Bridge stays silent for the whole dictation; xterm forwards "Hello" once.
    expect(write).not.toHaveBeenCalled();

    host.remove();
  });

  it.each(["insertFromComposition", "insertCompositionText", "insertReplacementText"])(
    "leaves a native composition's final %s to xterm even when isComposing is false",
    (inputType) => {
      const { host, ta } = mountTerminal();
      const write = vi.fn();
      const dispose = setupImeReplacementBridge(host, () => PID, write);
      ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      fireComposingInput(ta, "insertCompositionText", "にほん", "にほん");
      fireComposingInput(ta, "deleteCompositionText", "", null);
      ta.dispatchEvent(new CompositionEvent("compositionend", { data: "日本", bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent("keyup", { keyCode: 13, bubbles: true }));
      fireInput(ta, inputType, "日本", "日本");
      expect(write).not.toHaveBeenCalled();

      // Switching back to the WebKit Korean path must re-enable the bridge.
      ta.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 229, bubbles: true }));
      ta.value = "日本ㄱ";
      ta.dispatchEvent(new InputEvent("input", {
        inputType: "insertText", data: "ㄱ", composed: true, bubbles: true,
      }));
      expect(write).toHaveBeenCalledExactlyOnceWith(PID, enc("ㄱ"));
      dispose();
      host.remove();
    },
  );

  it("keeps unflagged input inside a real composition with xterm", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    const dispose = setupImeReplacementBridge(host, () => PID, write);
    ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 229, bubbles: true }));
    fireInput(ta, "insertReplacementText", "中文", "中文");
    expect(write).not.toHaveBeenCalled();
    // Cancellation without a final input must not disable later Korean input.
    ta.value = "";
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "", bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 229, bubbles: true }));
    fireInput(ta, "insertText", "ㄱ", "ㄱ");
    fireInput(ta, "insertReplacementText", "가", "가");
    expect(write).toHaveBeenCalledExactlyOnceWith(PID, [DEL, ...enc("가")]);
    dispose();
    host.remove();
  });

  it("resets its baseline on Enter so the next composition does not backspace the old line", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    setupImeReplacementBridge(host, () => PID, write);

    fireInput(ta, "insertText", "안녕", "녕"); // baseline := "안녕"
    write.mockClear();

    // Enter: xterm sends \r and clears the textarea WITHOUT an input event.
    vi.useFakeTimers();
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    ta.value = "";
    vi.runAllTimers();
    vi.useRealTimers();

    // Next composition starts fresh.
    fireInput(ta, "insertReplacementText", "하", "하");
    // No DEL for the (gone) old line — just the new char.
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][1]).toEqual([...enc("하")]);

    host.remove();
  });

  it("preserves the baseline when an IME confirmation Enter is skipped by xterm", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    const dispose = setupImeReplacementBridge(host, () => PID, write);
    fireInput(ta, "insertText", "가", "가");
    ta.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 229, bubbles: true,
    }));
    fireInput(ta, "insertReplacementText", "각", "각");
    expect(write).toHaveBeenCalledExactlyOnceWith(PID, [DEL, ...enc("각")]);
    dispose();
    host.remove();
  });

  it("does not send a Backspace xterm already sent, when the key also edits the textarea (screen-reader mode)", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    setupImeReplacementBridge(host, () => PID, write);
    fireInput(ta, "insertText", "xyz", "z");
    write.mockClear();
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", keyCode: 8, bubbles: true }));
    fireInput(ta, "deleteContentBackward", "xy", null);
    ta.dispatchEvent(new KeyboardEvent("keyup", { key: "Backspace", keyCode: 8, bubbles: true }));
    expect(write).not.toHaveBeenCalled();
    // An IME's own delete (no plain key behind it) is still forwarded.
    fireInput(ta, "deleteContentBackward", "x", null);
    expect(write.mock.calls.map(c => c[1])).toEqual([[DEL]]);
    host.remove();
  });

  it("stops the browser inserting a paste into the textarea, so xterm sends it once (#507)", () => {
    const { host, ta } = mountTerminal();
    const dispose = setupImeReplacementBridge(host, () => PID, vi.fn());
    const e = new Event("paste", { bubbles: true, cancelable: true });
    ta.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    dispose();
    host.remove();
  });

  it("never retypes a line that a handled key, paste or blur changed without an input event (screen-reader mode)", () => {
    // Screen-reader mode leaves typed keys in the textarea, so it holds the
    // line. Shift+Enter taken by another handler leaves it there; paste and
    // blur empty it. A stale baseline then sent the line again.
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    setupImeReplacementBridge(host, () => PID, write);
    vi.useFakeTimers();
    fireInput(ta, "insertText", "hello", "o");
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    vi.runAllTimers(); // the textarea kept "hello"
    fireInput(ta, "insertReplacementText", "hellp", "p");
    expect(write.mock.calls.map(c => c[1])).toEqual([[DEL, ...enc("p")]]);
    write.mockClear();
    ta.dispatchEvent(new Event("paste"));
    ta.value = ""; // xterm sent the paste and emptied the textarea
    vi.runAllTimers();
    fireInput(ta, "insertReplacementText", "é", "é");
    expect(write.mock.calls.map(c => c[1])).toEqual([[...enc("é")]]);
    write.mockClear();
    fireInput(ta, "insertText", "éab", "b");
    ta.dispatchEvent(new Event("blur"));
    ta.value = "";
    vi.runAllTimers();
    fireInput(ta, "insertReplacementText", "x", "x");
    expect(write.mock.calls.map(c => c[1])).toEqual([[...enc("x")]]);
    vi.useRealTimers();
    host.remove();
  });

  it("keeps keys xterm sends on keypress (capitals, spaces) out of the textarea", () => {
    const host = document.createElement("div");
    const ta = document.createElement("textarea");
    ta.className = "xterm-helper-textarea";
    host.appendChild(ta);
    const off = setupImeReplacementBridge(host, () => "p", vi.fn());
    const press = () => {
      const e = new KeyboardEvent("keypress", { key: "N", cancelable: true });
      ta.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(press()).toBe(true);
    off();
    expect(press()).toBe(false);
  });

  it("leaves a ⌘ keypress alone, or WKWebView never runs the menu's Paste for ⌘V", () => {
    const { host, ta } = mountTerminal();
    const dispose = setupImeReplacementBridge(host, () => PID, vi.fn());
    const press = (init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keypress", { bubbles: true, cancelable: true, ...init });
      ta.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(press({ key: "v", metaKey: true })).toBe(false);
    expect(press({ key: "V", metaKey: true, shiftKey: true })).toBe(false);
    expect(press({ key: "V", shiftKey: true })).toBe(true);
    expect(press({ key: " " })).toBe(true);
    // Elsewhere metaKey is Win / Super, and no menu is waiting for the key.
    platform.mac = false;
    try { expect(press({ key: "v", metaKey: true })).toBe(true); } finally { platform.mac = true; }
    dispose();
    host.remove();
  });

  it("hides a compositionend that had no start from xterm, which would send the whole textarea", () => {
    const host = document.createElement("div");
    const ta = document.createElement("textarea");
    ta.className = "xterm-helper-textarea";
    host.appendChild(ta);
    const xterm = vi.fn();
    ta.addEventListener("compositionend", xterm);
    setupImeReplacementBridge(host, () => "p", vi.fn());
    ta.dispatchEvent(new Event("compositionend"));
    expect(xterm).not.toHaveBeenCalled();
    ta.dispatchEvent(new Event("compositionstart"));
    ta.dispatchEvent(new Event("compositionend"));
    expect(xterm).toHaveBeenCalledTimes(1);
  });

  it("stops forwarding after cleanup", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    const dispose = setupImeReplacementBridge(host, () => PID, write);

    dispose();
    fireInput(ta, "insertReplacementText", "아", "아");
    expect(write).not.toHaveBeenCalled();

    host.remove();
  });

  it("does not write when there is no PTY yet", () => {
    const { host, ta } = mountTerminal();
    const write = vi.fn();
    setupImeReplacementBridge(host, () => null, write);

    fireInput(ta, "insertReplacementText", "아", "아");
    expect(write).not.toHaveBeenCalled();

    host.remove();
  });
});
