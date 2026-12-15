// #512: a task still under its placeholder name (`claude-1`) is named from
// its agent's own session title, else its first prompt (src-tauri auto_name.rs).
// The backend reads the agent's files; this asks it when any turn ends, and once
// while a long first turn is still running, since an agent titles the session
// soon after the first prompt.
import { taskAutoName } from "@/lib/ipc";
import { rememberSessionName, sessionNameFor } from "@/lib/agents";
import { useApp } from "@/store/app";
import { usePrefs } from "@/store/prefs";
import { isPlaceholderName } from "@/lib/taskLabel";
import type { Task } from "@/lib/types";

const WHILE_WORKING_MS = 20_000;
/** A task still on its placeholder takes its first prompt's words this soon
 *  after a turn starts: the prompt is in the transcript by then (#512). */
const FIRST_PROMPT_MS = 3_000;

/** Tasks that took a name in the last few seconds: their row shows it arriving. */
const landed = new Map<string, number>();
export const justNamed = (id: string) => (landed.get(id) ?? 0) > Date.now() - 2_000;

async function ask(id: string): Promise<void> {
  let t: Task | null;
  try { t = await taskAutoName(id, usePrefs.getState().autoNameFollow === "always"); } catch { return; }
  if (!t) return;
  if (t.name !== useApp.getState().tasks.find(x => x.id === id)?.name) landed.set(id, Date.now());
  if (!t.auto_name) {
    // The session already carries this title (the agent's own): record it as
    // the session's name, so only a LATER rename reaches the agent, on its
    // next start (nameBlock), and the agent's title is not overwritten.
    for (const tab of useApp.getState().tabs[id] ?? []) {
      if (tab.type === "terminal" && tab.sessionId) rememberSessionName(tab.sessionId, sessionNameFor(tab.cli, t));
    }
  }
  useApp.setState(s => ({ tasks: s.tasks.map(x => (x.id === id ? { ...x, name: t!.name, auto_name: t!.auto_name } : x)) }));
}

/** Starts watching; returns the stop. */
export function startAutoName(): () => void {
  const timers = new Map<string, number>();
  // Turns that ended while Termic was closed, once the tasks have loaded.
  let caughtUp = false;
  const catchUp = (tasks: Task[]) => {
    if (caughtUp || !tasks.length) return;
    caughtUp = true;
    for (const t of tasks) if (t.auto_name && !t.archived) void ask(t.id);
  };
  catchUp(useApp.getState().tasks);
  const unsub = useApp.subscribe((s, prev) => {
    catchUp(s.tasks);
    if (s.tabs === prev.tabs) return;
    for (const t of s.tasks) {
      if (!t.auto_name || s.tabs[t.id] === prev.tabs[t.id]) continue;
      for (const tab of s.tabs[t.id] ?? []) {
        if (tab.type !== "terminal") continue;
        const old = prev.tabs[t.id]?.find(x => x.id === tab.id);
        const was = old?.type === "terminal" ? old.workState : undefined;
        if (tab.workState === was) continue;
        // A turn you watched ends in `idle`, not `done` ("done-while-watching").
        if (tab.workState === "done" || (was === "working" && tab.workState === "idle")) void ask(t.id);
        else if (tab.workState === "working" && !timers.has(t.id)) {
          timers.set(t.id, window.setTimeout(() => { timers.delete(t.id); void ask(t.id); }, WHILE_WORKING_MS));
          if (isPlaceholderName(t.name, t.cli)) window.setTimeout(() => void ask(t.id), FIRST_PROMPT_MS);
        }
      }
    }
  });
  return () => { unsub(); timers.forEach(clearTimeout); };
}
