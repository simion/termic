/**
 * GH #510: after an update restart, bring back the tasks whose agents were
 * running. The set of running tasks (`mountedTasks`: opened this session and
 * not stopped) and the task on screen are kept in localStorage with the app
 * version, per profile. A launch on a different version than the one that
 * wrote them is an update, so those tasks mount again (their agents resume
 * their conversations, GH #23) and the one on screen comes back.
 */
import { getVersion } from "@tauri-apps/api/app";
import { useApp } from "@/store/app";
import { scoped } from "@/lib/profileScope";

const LS_RESUME = scoped("resumeAfterUpdate");

export type Running = { version: string; ids: string[]; active: string | null };

/** What to reopen: `saved` came from another version, minus tasks that are
 *  archived or gone. Null on a launch of the same version (a plain relaunch). */
export function toResume(saved: Running | null, version: string, live: Set<string>): { ids: string[]; active: string | null } | null {
  if (!saved || !version || !saved.version || saved.version === version) return null;
  const ids = saved.ids.filter(id => live.has(id));
  const active = saved.active && live.has(saved.active) ? saved.active : null;
  return ids.length || active ? { ids, active } : null;
}

/** Call once the tasks are loaded: resume after an update, then keep the
 *  record current for the next one. */
export async function initResumeAfterUpdate(): Promise<void> {
  const version = await getVersion().catch(() => "");
  if (!version) return;
  let saved: Running | null = null;
  try { saved = JSON.parse(localStorage.getItem(LS_RESUME) ?? "null"); } catch {}
  const s = useApp.getState();
  const resume = toResume(saved, version, new Set(s.tasks.filter(t => !t.archived).map(t => t.id)));
  if (resume) {
    s.mountTasks(resume.ids);
    if (resume.active && !useApp.getState().activeTaskId) s.setActiveTask(resume.active);
  }
  const write = () => {
    const { mountedTasks, activeTaskId } = useApp.getState();
    const rec: Running = { version, ids: [...mountedTasks], active: activeTaskId };
    try { localStorage.setItem(LS_RESUME, JSON.stringify(rec)); } catch {}
  };
  // A load that failed leaves no tasks: keep the record for the next launch.
  if (s.tasks.length) write();
  useApp.subscribe((st, prev) => {
    if (st.mountedTasks !== prev.mountedTasks || st.activeTaskId !== prev.activeTaskId) write();
  });
}
