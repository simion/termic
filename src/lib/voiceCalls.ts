// Calls with an agent (its own `/voice` mode), across every open agent tab.
//
// The agent's screen is the only truth: a call can be started, muted and
// ended from its own keys, the footer, or the phone. One timer reads the last
// rows of each agent tab; nothing is kept that the screen does not say, so a
// mute is only ever sent when the screen shows it is needed (the keys toggle).

import { create } from "zustand";
import type { Terminal } from "@xterm/xterm";
import * as ipc from "@/lib/ipc";
import { IS_MAC } from "@/lib/platform";
import { callState, MUTE_KEY, type CallState, type VoiceAgent } from "@/lib/claudeVoice";

export interface VoiceTab {
  taskId: string;
  agent: VoiceAgent;
  term: () => Terminal | null;
  pty: () => string | null;
}
export interface Call { taskId: string; muted: boolean }

const tabs = new Map<string, VoiceTab>();
let timer: ReturnType<typeof setInterval> | undefined;

export const useVoiceCalls = create<{ calls: Record<string, Call> }>(() => ({ calls: {} }));

/** The last `n` rows (Codex draws up to seven from its call row down) at the BOTTOM of the buffer, wherever the
 *  user has scrolled to. */
function lastRows(t: Terminal, n: number): string[] {
  const buf = t.buffer.active;
  const out: string[] = [];
  for (let i = buf.baseY + t.rows - 1; i >= buf.baseY && out.length < n; i--) {
    const row = buf.getLine(i)?.translateToString(true) ?? "";
    if (row.trim() || out.length) out.unshift(row);
  }
  return out;
}

/** What a mute key just sent will make the screen say. Until the agent has
 *  redrawn, its screen still shows the state before, and believing it lost the
 *  second of two quick toggles: a short dictation left the call muted. */
const sent = new Map<string, { state: CallState; until: number }>();
const REDRAW_MS = 2000;

const read = (id: string, v: VoiceTab): CallState => {
  const t = v.term();
  const now = t && v.pty() ? callState(v.agent, lastRows(t, 10)) : null;
  const due = sent.get(id);
  if (!due) return now;
  if (now && now !== due.state && Date.now() < due.until) return due.state;
  sent.delete(id);
  return now;
};

/** Record what the screen says. Writes only a change: this runs every second. */
function note(id: string, v: VoiceTab, state: CallState): void {
  const { calls } = useVoiceCalls.getState();
  const was = calls[id];
  if (!state) {
    if (!was) return;
    const { [id]: _, ...rest } = calls;
    return useVoiceCalls.setState({ calls: rest });
  }
  const muted = state === "muted";
  if (was?.muted === muted && was.taskId === v.taskId) return;
  useVoiceCalls.setState({ calls: { ...calls, [id]: { taskId: v.taskId, muted } } });
}

export function lookForCalls(): void {
  for (const [id, v] of tabs) note(id, v, read(id, v));
}

/** An agent tab whose agent has a voice. Returns the way out. */
export function registerVoiceTab(id: string, v: VoiceTab): () => void {
  if (!IS_MAC) return () => {};
  tabs.set(id, v);
  timer ??= setInterval(lookForCalls, 1000);
  return () => {
    if (tabs.get(id) !== v) return;
    tabs.delete(id);
    sent.delete(id);
    note(id, v, null);
    if (tabs.size === 0) { clearInterval(timer); timer = undefined; }
  };
}

export const voiceTabTerm = (id: string): Terminal | null => tabs.get(id)?.term() ?? null;

/** Mute or unmute the call in one tab. False when there was nothing to do. */
export function setCallMuted(id: string, muted: boolean): boolean {
  const v = tabs.get(id);
  const pty = v?.pty();
  const state = v && read(id, v);
  if (!v || !pty || !state || (state === "muted") === muted) return false;
  void ipc.ptyWrite(pty, Array.from(new TextEncoder().encode(MUTE_KEY[v.agent])));
  const next: CallState = muted ? "muted" : "on";
  sent.set(id, { state: next, until: Date.now() + REDRAW_MS });
  note(id, v, next);
  return true;
}

/** Dictating to `id`: mute every other call, so its agent does not take the
 *  words as its own. Returns what unmutes them, and only those: a call the
 *  user had muted stays muted. */
export function muteOtherCalls(id: string): () => void {
  let mine = [...tabs.keys()].filter(t => t !== id && setCallMuted(t, true));
  return () => {
    for (const t of mine) setCallMuted(t, false);
    mine = [];
  };
}
