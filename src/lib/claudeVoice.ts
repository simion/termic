// The desktop's voice buttons drive Claude Code's own voice (docs/remote.md,
// "Voice"): dictation holds its push-to-talk key, a call is `/voice call`.
// These read what its screen says; the keys are below.

/** Claude Code's footer while a `/voice call` is up offers to hang up. */
export const inCall = (rows: string[]): boolean => rows.some(r => r.includes("ctrl+x h to hang up"));

/** A held key repeats about every 30 ms; Claude Code takes a gap well over
 *  that as a release (remote_voice.rs HOLD_EVERY). */
export const HOLD_EVERY_MS = 40;
/** Claude Code's push-to-talk key in hold mode. */
export const HOLD_KEY = " ";
/** Ctrl+X H: hang up. */
export const HANG_UP = "\x18h";
/** Time for `/voice hold` to take before the key is held. */
export const MODE_SETTLE_MS = 1200;

/** The text in Claude Code's input box: the last `❯` row right under a rule.
 *  `rows` carry only what is not drawn dim, so the placeholder reads empty.
 *  Null when no box is on screen. */
export function boxText(rows: string[]): string | null {
  for (let i = rows.length - 1; i > 0; i--) {
    const above = rows[i - 1].trimStart();
    if (rows[i].startsWith("❯") && above.startsWith("────")) return rows[i].slice(1).trim();
  }
  return null;
}
