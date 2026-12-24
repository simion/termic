// Korean IME can edit WKWebView's textarea without composition events.
// Forward replacements and insertText dropped while an IME key is pending.
// Native composition, including its trailing commit, stays with xterm.
// See docs/gotchas.md for the failure sequence.

import { IS_MAC } from "@/lib/platform";

const DEL = 0x7f;

// xterm handles insertText, paste and line breaks separately. These events
// refine or delete modeless composition and need the textarea delta.
const FORWARDED_INPUT_TYPES = new Set([
  "insertReplacementText",
  "insertCompositionText",
  "insertFromComposition",
  "deleteCompositionText",
  "deleteByComposition",
  "deleteContentBackward",
  "deleteContentForward",
]);

/** True for input events xterm drops and whose delta we must forward. */
export function isForwardedInputType(inputType: string): boolean {
  return FORWARDED_INPUT_TYPES.has(inputType);
}

/**
 * Compute the bytes that turn the PTY line from `prevVal` into `newVal`:
 * code-point-aware backspaces (DEL) for the changed suffix, then the new tail.
 * Returns an empty array when the values are identical. Diffing the whole
 * value (not just the trailing char) is what makes Korean final-consonant
 * migration work (안 + ㅏ -> 아나: prev "안" vs new "아나" -> DEL + "아나").
 */
export function computeImeDelta(prevVal: string, newVal: string): number[] {
  const a = Array.from(prevVal); // code-point aware (handles surrogate pairs)
  const b = Array.from(newVal);
  let common = 0;
  while (common < a.length && common < b.length && a[common] === b[common]) common++;
  const back = a.length - common;
  const tail = b.slice(common).join("");
  if (back === 0 && tail.length === 0) return [];
  const bytes: number[] = [];
  for (let i = 0; i < back; i++) bytes.push(DEL);
  if (tail.length > 0) bytes.push(...new TextEncoder().encode(tail));
  return bytes;
}

/**
 * Wire the IME replacement bridge onto a terminal's helper textarea.
 *
 * @param host    The `.xterm` container element (term.open target).
 * @param getPty  Lazy getter for the current PTY id (survives Restart, which
 *                spawns a fresh pty while reusing the same DOM).
 * @param write   Sends bytes to the PTY (e.g. ipc.ptyWrite).
 * @returns       A cleanup function that removes the listeners.
 */
export function setupImeReplacementBridge(
  host: HTMLElement,
  getPty: () => string | null,
  write: (ptyId: string, data: number[]) => void,
): () => void {
  const ta = host.querySelector(".xterm-helper-textarea") as HTMLTextAreaElement | null;
  if (!ta) return () => {};

  let prevVal = "";
  let imeKeyDown = false;
  // A plain Backspace / Delete held down. xterm already sent it; with its
  // screen-reader mode on (terminalA11y) it lets the key edit the textarea
  // too, and forwarding that edit deleted twice.
  let deleteKeyDown = false;
  let nativeComposition: "idle" | "active" | "pending" = "idle";

  const onInput = (ev: Event) => {
    const e = ev as InputEvent;
    const newVal = ta.value;
    // xterm sets _keyDownSeen before our custom IME guard returns false,
    // then drops composed insertText until keyup. `composed` is a DOM flag,
    // not isComposing. Missing that insert makes the next DEL erase old text.
    const droppedInsert = imeKeyDown && e.composed && e.inputType === "insertText";
    const keyDelete = deleteKeyDown && (e.inputType === "deleteContentBackward" || e.inputType === "deleteContentForward");
    if (nativeComposition === "idle" && !e.isComposing && !keyDelete
      && (droppedInsert || isForwardedInputType(e.inputType))) {
      const bytes = computeImeDelta(prevVal, newVal);
      const pid = getPty();
      if (pid && bytes.length > 0) write(pid, bytes);
    }
    // Always resync the baseline, including events forwarded by xterm, so
    // the next diff stays anchored to the textarea's current value.
    prevVal = newVal;
  };

  // Re-read the textarea once a non-IME key, a paste or a blur is done with
  // it. xterm empties it on Enter, Ctrl+C, paste and blur without an input
  // event, and with screen-reader mode on it otherwise holds the whole typed
  // line: a baseline that missed one of those diffed against the wrong text
  // and retyped what was already sent.
  const resyncSoon = () => setTimeout(() => { if (nativeComposition === "idle") prevVal = ta.value; }, 0);

  const onKeydown = (ev: Event) => {
    const e = ev as KeyboardEvent;
    if (nativeComposition !== "active" && !e.isComposing) nativeComposition = "idle";
    imeKeyDown = e.keyCode === 229 && !e.isComposing;
    deleteKeyDown = e.keyCode !== 229 && (e.key === "Backspace" || e.key === "Delete");
    // An IME's own keys (229, e.g. a confirmation Enter) keep the baseline.
    if (!e.isComposing && e.keyCode !== 229) resyncSoon();
  };
  const onKeyup = () => { imeKeyDown = false; deleteKeyDown = false; };
  const onCompositionStart = () => {
    nativeComposition = "active";
    imeKeyDown = false;
  };
  const onCompositionEnd = (e: Event) => {
    // An end with no start: xterm would send the whole box from position 0.
    if (nativeComposition !== "active") { e.stopImmediatePropagation(); return; }
    // Final input may have isComposing=false; xterm still owns it (#38).
    nativeComposition = "pending";
  };

  ta.addEventListener("input", onInput, true);
  ta.addEventListener("keydown", onKeydown, true);
  ta.addEventListener("keyup", onKeyup, true);
  ta.addEventListener("compositionstart", onCompositionStart, true);
  ta.addEventListener("compositionend", onCompositionEnd, true);
  // xterm sends a paste itself but never cancels the browser's insert into
  // this textarea. WebKitGTK reports a middle-click (primary selection) insert
  // as insertText, which xterm then sends a second time (#507).
  const onPaste = (e: Event) => { e.preventDefault(); resyncSoon(); };
  ta.addEventListener("paste", onPaste, true);
  // xterm sends capitals and spaces on keypress but lets the browser insert
  // them here too, and Backspace never removes them. The box then holds the
  // whole line typed in capitals, ready to be sent again by any composition
  // event that reads it. xterm has already sent the key, so keep it out.
  // Not with ⌘ held: WKWebView hands a ⌘ key to the app menu only if the page
  // leaves its keypress alone, and cancelling it killed ⌘V in the terminal.
  // macOS only: elsewhere metaKey is the Win / Super key.
  const onKeypress = (e: Event) => { if (!(IS_MAC && (e as KeyboardEvent).metaKey)) e.preventDefault(); };
  ta.addEventListener("keypress", onKeypress, true);
  ta.addEventListener("blur", resyncSoon, true);
  return () => {
    ta.removeEventListener("input", onInput, true);
    ta.removeEventListener("keydown", onKeydown, true);
    ta.removeEventListener("keyup", onKeyup, true);
    ta.removeEventListener("compositionstart", onCompositionStart, true);
    ta.removeEventListener("compositionend", onCompositionEnd, true);
    ta.removeEventListener("paste", onPaste, true);
    ta.removeEventListener("keypress", onKeypress, true);
    ta.removeEventListener("blur", resyncSoon, true);
  };
}
