// When to tell someone about the phone app: the two moments a phone would
// have been the answer (docs/guide.md, "The phone app"). An agent sat waiting
// for them while they were away, or they are keeping the computer awake to
// leave it running. Whichever comes first is the only one they ever see
// (`instead` in lib/guide/tips.ts), and never someone with a phone paired.

import { create } from "zustand";
import { useApp, type AppState } from "@/store/app";
import { useGuide } from "@/store/guide";
import { anyPhonePaired } from "@/lib/remote";
import { onReturnFromAway } from "@/lib/userPresence";
import type { TerminalTab } from "@/lib/types";

/** Away, and the agent blocked, for at least this long. */
export const WAITED_MS = 5 * 60_000;
/** A moment is only a moment: not drawn by then, it waits for the next one. */
const MOMENT_MS = 60_000;

/** The task whose agent waited, and whether the computer was just kept awake. */
export const usePhoneTip = create<{ waited: string | null; awake: boolean }>(() => ({ waited: null, awake: false }));

/** The agent blocked on the user the longest, in ms. A turn that merely
 *  finished was not waiting for anybody. */
export function longestWait(s: Pick<AppState, "tabs" | "tasks">, now: number): { taskId: string; ms: number } | null {
  let best: { taskId: string; ms: number } | null = null;
  for (const t of s.tasks) {
    if (t.archived) continue;
    for (const tab of s.tabs[t.id] ?? []) {
      const u = tab.type === "terminal" ? (tab as TerminalTab).unread : null;
      if (u?.reason !== "attention" || !u.since) continue;
      const ms = now - u.since;
      if (!best || ms > best.ms) best = { taskId: t.id, ms };
    }
  }
  return best;
}

/** "14 minutes", "2 hours", in the UI's language. */
export function spokenWait(ms: number, lang: string): string {
  const minutes = Math.round(ms / 60_000);
  const [n, unit] = minutes < 90 ? [minutes, "minute"] : [Math.round(minutes / 60), "hour"];
  return new Intl.NumberFormat(lang, { style: "unit", unit, unitDisplay: "long" }).format(n);
}

let timer: ReturnType<typeof setTimeout> | undefined;
async function offer(id: "phoneWaited" | "phoneAwake", moment: { waited: string | null; awake: boolean }, waitedMs?: number): Promise<void> {
  const g = useGuide.getState();
  if (!g.tipsEnabled || g.seen.includes("phoneWaited") || g.seen.includes("phoneAwake")) return;
  if (await anyPhonePaired() !== false) return;
  if (waitedMs !== undefined) g.setTipVars(id, { waitedMs });
  usePhoneTip.setState(moment);
  clearTimeout(timer);
  timer = setTimeout(() => usePhoneTip.setState({ waited: null, awake: false }), MOMENT_MS);
}

/** The user just asked for the computer to be kept awake. */
export const noteKeptAwake = (): void => void offer("phoneAwake", { waited: null, awake: true });

/** The user is back. */
export function noteReturn(): void {
  const wait = longestWait(useApp.getState(), Date.now());
  if (wait && wait.ms >= WAITED_MS) void offer("phoneWaited", { waited: wait.taskId, awake: false }, wait.ms);
}

export const initPhoneTip = (): (() => void) => onReturnFromAway(noteReturn, WAITED_MS);
