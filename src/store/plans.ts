// Each task's plan: the steps its agent keeps with `termic plan`
// (src-tauri/src/plans.rs). Loaded once, then kept by "plans://changed",
// which carries the whole list. Not the Todos view (store/todos.ts), which
// is the user's issues and pull requests.

import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { plansAll, type PlanItem } from "@/lib/ipc";

interface PlansState {
  byTask: Record<string, PlanItem[]>;
}

export const usePlans = create<PlansState>(() => ({ byTask: {} }));

const EMPTY: PlanItem[] = [];
export const usePlan = (taskId: string) => usePlans((s) => s.byTask[taskId] ?? EMPTY);

export function planProgress(items: PlanItem[]): { done: number; total: number } {
  return { done: items.filter((i) => i.status === "completed").length, total: items.length };
}

export function initPlans(): () => void {
  void plansAll().then((all) => usePlans.setState((s) => ({ byTask: { ...all, ...s.byTask } })), () => {});
  const un = listen<{ task: string; items: PlanItem[] }>("plans://changed", (e) => {
    usePlans.setState((s) => ({ byTask: { ...s.byTask, [e.payload.task]: e.payload.items } }));
  });
  return () => { void un.then((f) => f()); };
}
