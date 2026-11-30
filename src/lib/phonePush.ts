// A paired phone hears about a task the same way whether or not the task is
// "watched" on this computer: watching is a desktop idea (the selected task
// in a focused window), and a window left frontmost while you walk away
// would otherwise keep the phone silent forever. Whether you are actually
// here is Rust's call (push.rs, the idle delay), not this file's.
import { useApp } from "@/store/app";
import { usePrefs } from "@/store/prefs";
import { pushPhones } from "@/lib/ipc";
import { taskLabel } from "@/lib/taskLabel";
import { unreadPhrase } from "@/lib/attentionNotify";
import { i18n } from "@/lib/i18n";
import { logWorkState } from "@/lib/workStateLog";
import { isRunInFlight } from "@/lib/schedules/runner";
import type { TerminalTab } from "@/lib/types";

/** The line a desktop banner would carry ("project · task" over the agent's
 *  words or a generic phrase), sent to phones that are away. */
export function pushPhonesForTask(taskId: string, attention: boolean, message?: string): void {
  const s = useApp.getState();
  const w = s.tasks.find(t => t.id === taskId);
  const proj = w ? s.projects.find(p => p.id === w.project_id) : undefined;
  const label = w ? taskLabel(w, usePrefs.getState().useBranchAsTaskName) : "";
  const fallback = i18n.t("backend:attentionNotify.taskFallback");
  const title = proj?.name ? `${proj.name} · ${label || fallback}` : (label || fallback);
  const body = message?.trim() || i18n.t("backend:attentionNotify.agentBody", { phrase: unreadPhrase(attention ? "attention" : "done") });
  pushPhones(title, body, taskId, attention);
}

/** How long a reported done waits before it goes to phones. A push cannot be
 *  taken back, and a done that was wrong (a hook overruled, an agent that
 *  carries on) shows itself within seconds. */
export const DONE_HOLD_MS = 10_000;

const held = new Map<string, ReturnType<typeof setTimeout>>();
/** The turn (its lastInputAt) each tab last pushed a done for: once a turn. */
const pushed = new Map<string, number>();

/** An agent reported its turn over. Pushed only if that is still true when the
 *  hold ends: working again, asking something, a new prompt or a closed tab
 *  clears it, and the turn's real done is then held and pushed in its place. */
export function holdDonePush(taskId: string, tabId: string): void {
  const tab = () => (useApp.getState().tabs[taskId] ?? []).find(t => t.id === tabId) as TerminalTab | undefined;
  const turn = tab()?.lastInputAt ?? 0;
  const log = (event: string, why: string) => logWorkState(event, `task=${taskId} tab=${tabId} turn=${turn} ${why}`);
  clearTimeout(held.get(tabId));
  held.delete(tabId);
  if (pushed.get(tabId) === turn) return log("push-skip", "already pushed this turn");
  log("push-held", `for ${DONE_HOLD_MS}ms`);
  held.set(tabId, setTimeout(() => {
    held.delete(tabId);
    const t = tab();
    const why = !t ? "tab closed"
      : t.workState === "working" ? "working again"
      : t.unread?.reason === "attention" || t.unread?.reason === "bell" ? "it needs you now"
      : (t.lastInputAt ?? 0) !== turn ? "a new prompt"
      // It rings once, with what it produced (lib/schedules/watcher.ts).
      : isRunInFlight(taskId) ? "a scheduled run" : "";
    if (why) return log("push-cleared", why);
    pushed.set(tabId, turn);
    log("push-done", "handed to the phones' rules");
    pushPhonesForTask(taskId, false);
  }, DONE_HOLD_MS));
}
