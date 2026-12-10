/** A leading run of spinner frames. A frame is ONE symbol that is not a
 *  letter, a number or ASCII punctuation, followed by whitespace: that is
 *  the shape claude writes, and the alphabet is not stable (Braille
 *  U+2800..U+28FF, the circle family ◐◑◒◓ and the star family ✢✶✻✽, ·
 *  have all shipped). Requiring the space is what keeps a title's own
 *  leading `「`, `¿`, `“` or `…`, which sit against the word they open.
 *  Letters in any script survive, and so does ASCII punctuation (`#12 fix`,
 *  `[wip]`). ponytail: an emoji followed by a space reads as a frame;
 *  exclude `\p{Extended_Pictographic}` if claude titles start carrying them. */
const SPINNER_RUN = /^\s*(?:[^\p{L}\p{N}\s\x21-\x7e]\s+)+/u;

/**
 * Remove Claude Code's leading glyphs from a live terminal title, so each
 * thing the row says, it says once (docs/ui.md "One glyph per meaning").
 *
 * Claude prefixes an idle title with ✳ and a working one with a spinner
 * frame (see SPINNER_RUN). The ✳ only says "this is claude", which the brand icon
 * beside every title already says, so it always goes. The spinner says
 * "working", so it goes only while Termic draws its own working badge
 * (`termicShowsWork`, the workingIndicator pref): with that off it is the
 * user's only working signal. Its removal does not depend on the tab's
 * current state, so a tab needing attention whose title still spins does not
 * show both.
 *
 * `iconId` is the RESOLVED icon (`resolveIconId`), so a cloned agent such
 * as `claude-dpf` is treated as the claude it draws as.
 */
export function formatTerminalTitle(
  title: string,
  iconId: string,
  termicShowsWork: boolean,
): string {
  if (iconId === "pi") return piTitle(title);
  if (iconId !== "claude") return title;
  const noBrand = title.replace(/^\s*✳\s*/, "");
  const out = termicShowsWork ? noBrand.replace(SPINNER_RUN, "") : noBrand;
  // a title that was nothing but glyphs keeps them rather than going blank
  return out || title;
}

/** Pi titles itself "π - <session name> - <folder>" (pi 0.85,
 *  interactive-mode.js). The π is the brand icon beside it, and Termic names
 *  the session after the task, whose folder has the same name: a task
 *  "pi-1" read "π - pi-1 - pi-1" (GH #505). Drop the π, and say the name
 *  once when both halves match. */
function piTitle(title: string): string {
  const m = /^\s*π\s+-\s+(.*)$/u.exec(title);
  if (!m) return title;
  const rest = m[1].trim();
  const i = rest.lastIndexOf(" - ");
  if (i > 0 && rest.slice(0, i).trim() === rest.slice(i + 3).trim()) return rest.slice(0, i).trim();
  return rest || title;
}

/** The name Lock freezes a title to, and Rename starts from: never a spinner
 *  frame or claude's ✳, whatever the working-indicator pref says, since a
 *  frozen frame would read "working" forever. codex and grok spin with the
 *  same Braille frames, so those go for every agent. */
export function lockableTitle(title: string, iconId: string): string {
  return formatTerminalTitle(title, iconId, true).replace(/^\s*(?:[\u2800-\u28FF]\s+)+/u, "") || title;
}

/**
 * True for the title Windows' console host announces on its own: ConPTY
 * sets the window title to the spawned program's path
 * (`\e]0;C:\Program Files\nodejs\node.exe\a`, measured on the Windows CI
 * runner by `src-tauri/examples/conpty_osc_probe.rs`) before the program has
 * run a line. It is not the program's title, so it must not become a tab's
 * live label or count as the agent having started. No title a unix program
 * sets looks like this.
 */
export function isConsoleHostTitle(title: string): boolean {
  // An elevated console prefixes it with "Administrator: " (measured on the
  // Windows CI runner, which runs elevated).
  return /^(Administrator: )?[A-Za-z]:\\[^\n]*\.(exe|com|cmd|bat)$/i.test(title.trim());
}
