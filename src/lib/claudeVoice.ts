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

// Antigravity CLI (`agy`) has its own voice, driven the same way
// (remote_voice.rs `Agent`): `/voice dictate` records into its box and Enter
// inserts the words, `/voice live` is a call and F7 hangs up.

/** The agents whose voice the footer drives, by their built-in id. Codex
 *  has a call only (its `/voice` conversation, toggled by F8), no dictation. */
export type VoiceAgent = "claude" | "agy" | "codex";
export const voiceAgent = (base: string | null | undefined): VoiceAgent | null =>
  base === "claude" ? "claude" : base === "agy" || base === "antigravity" ? "agy" : base === "codex" ? "codex" : null;
export const VOICE_NAME: Record<VoiceAgent, string> = { claude: "Claude Code", agy: "Antigravity", codex: "Codex" };
export const CALL_COMMAND: Record<VoiceAgent, string> = { claude: "/voice call", agy: "/voice live", codex: "/voice" };
export const DICTATES: Record<VoiceAgent, boolean> = { claude: true, agy: true, codex: false };

/** F8: Codex starts and ends its voice conversation. */
export const CODEX_TOGGLE = "\x1b[19~";

/** Codex's status row over its input while a call is up (or connecting):
 *  `voice ● listening    f9 mute    /voice stop`. */
export const codexInCall = (rows: string[]): boolean =>
  rows.some(r => { const t = r.trim(); return t.startsWith("voice ") && t.includes("/voice stop"); });

/** The text in Codex's input row (the last `›` row, dim placeholder dropped). */
export function codexBoxText(rows: string[]): string | null {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i] === "›" || rows[i].startsWith("› ")) return rows[i].slice(1).trim();
  return null;
}

/** F7: Antigravity's hang-up key. */
export const AGY_HANG_UP = "\x1b[18~";

/** Antigravity's status row under the box while a `/voice live` call is up:
 *  `● Live 00:08 · speaking · f6 mute · f7 hang up`. */
export const agyInCall = (rows: string[]): boolean =>
  rows.some(r => { const t = r.trim().replace(/^[●○]\s*/, ""); return t.startsWith("Live ") && t.includes("hang up"); });

/** The text in Antigravity's input box: the last `>` row right under a
 *  rule (dim placeholder cells already dropped). Null when no box is on screen. */
export function agyBoxText(rows: string[]): string | null {
  for (let i = rows.length - 1; i > 0; i--) {
    const above = rows[i - 1].trim();
    if ((rows[i] === ">" || rows[i].startsWith("> ")) && above.startsWith("────")) return rows[i].slice(1).trim();
  }
  return null;
}

/** What an agent's last rows say about a call. */
export type CallState = "on" | "muted" | null;
const IN_CALL: Record<VoiceAgent, (rows: string[]) => boolean> = { claude: inCall, agy: agyInCall, codex: codexInCall };
/** All three offer "unmute" in that same row while muted, and "mute" while not:
 *  `◯ Call muted · ctrl+x m to unmute · ctrl+x h to hang up`,
 *  `● Live 00:02 · muted · f6 unmute · esc hang up`,
 *  `voice ○ muted    f9 unmute    /voice stop`. */
export function callState(agent: VoiceAgent, rows: string[]): CallState {
  const row = rows.find(r => IN_CALL[agent]([r]));
  return row === undefined ? null : row.includes("unmute") ? "muted" : "on";
}
/** Each TOGGLES: Ctrl+X M, F6, F9. Read the screen before sending one. */
export const MUTE_KEY: Record<VoiceAgent, string> = { claude: "\x18m", agy: "\x1b[17~", codex: "\x1b[20~" };
