// The Ask prompt for a caged agent's `termic new` (spec/caged-task-spawn, T8).
//
// Rust blocks the agent's CLI call and emits `caged-spawn://ask` to the caller
// profile's window. Asks queue here and CagedAskDialog shows the first one.
// The answer goes back through `caged_spawn_answer`; Rust ends an unanswered
// ask itself and says so on `caged-spawn://ask-closed` (the countdown here is
// only a display). Every string the agent wrote rides the payload as data and
// is drawn as plain text, never markdown or HTML.

import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Clock } from "lucide-react";
import { create } from "zustand";
import { cagedSpawnAnswer } from "@/lib/ipc";
import { i18n } from "@/lib/i18n";
import type { SandboxMode } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";

export const CAGED_ASK_EVENT = "caged-spawn://ask";
export const CAGED_ASK_CLOSED_EVENT = "caged-spawn://ask-closed";

export interface CagedAsk {
  requestId: string;
  timeoutMs: number;
  approval: "ask" | "allow";
  caller: { taskId: string; name: string; project: string };
  child: {
    name: string; project: string; projectId: string; group: string | null; agent: string;
    base: string | null; checkout: string | null; pr: number | null; members: string[];
    /** A session id the new agent resumes. */
    resume: string | null;
    /** The agent's `termic new` call waits for the new agent's turn to end. */
    wait: boolean;
    waitTimeoutMs: number | null;
  };
  cage: { mode: SandboxMode; callerMode: SandboxMode; targetDefault: SandboxMode; keychainBlocked: boolean };
  role: { id: string; name: string; colour: string } | null;
  /** Every script the create will run (one per mounted member in a
   *  multi-repo project), and whether they run in the new task's cage
   *  (the target project's "Setup scripts in the cage"). `choose`: they would
   *  run uncaged, so the user picks between that and skipping setup. */
  setup: { scripts: { label: string; script: string }[]; caged: boolean; choose: boolean };
  budget: { live: number; maxChildren: number; depth: number; maxDepth: number; limits?: boolean };
  prompt: string | null;
  /** The git config tripwire: every repo whose exec-capable config is not
   *  the baseline. Non-empty forces the prompt even under Allow. */
  tripwire: TripwireRepo[];
  /** When this window got it, for the countdown. */
  receivedAt: number;
}

/** One key that differs: `before` empty = added, `after` empty = removed. */
export interface TripwireChange { key: string; before: string[]; after: string[] }

export interface TripwireRepo {
  repo: string;
  /** null: nobody has created a task there by hand yet. */
  baselineAtMs: number | null;
  baselineTask: string | null;
  baselineApproved: boolean;
  changes: TripwireChange[];
  unchanged: number;
}

export interface CagedAskClosed {
  requestId: string;
  reason: "timeout" | "gone";
  callerTaskId: string;
  callerName: string;
  projectName: string;
  waitedMs: number;
}

/** Allow stays disabled this long after each ask (or the tripwire confirm)
 *  mounts: when the next queued ask replaces the one just answered, a click
 *  aimed at the old dialog's Deny must not land on the new one's Allow. */
export const ASK_ARM_MS = 700;

/** Whether a dialog that mounted at `mountedAt` takes an Allow click yet. */
export function askArmed(mountedAt: number, now = Date.now()): boolean {
  return now - mountedAt >= ASK_ARM_MS;
}

/** One dialog at a time: the head of the queue is on screen. */
export const useCagedAsks = create<{ queue: CagedAsk[] }>(() => ({ queue: [] }));

/** The tasks whose caged agent waits on an Ask prompt. */
export function askingTaskIds(s: { queue: CagedAsk[] }): Set<string> {
  return new Set(s.queue.map(a => a.caller.taskId));
}

export function enqueueAsk(a: Omit<CagedAsk, "receivedAt">): void {
  useCagedAsks.setState(s => ({ queue: [...s.queue, { ...a, receivedAt: Date.now() }] }));
}

export function dropAsk(requestId: string): void {
  // bail when it is not there: an unchanged write still notifies every row's selector
  if (!useCagedAsks.getState().queue.some(a => a.requestId === requestId)) return;
  useCagedAsks.setState(s => ({ queue: s.queue.filter(a => a.requestId !== requestId) }));
}

/** Answer and close. An expired id fails in Rust and changes nothing there;
 *  the dialog is gone either way, and the user is told it no longer counted. */
export async function answerAsk(requestId: string, allow: boolean, rebaseline = false, setupUncaged = false): Promise<void> {
  dropAsk(requestId);
  try {
    await cagedSpawnAnswer(requestId, allow, rebaseline, setupUncaged);
  } catch {
    useUI.getState().pushToast(i18n.t("backend:cagedSpawn.answerExpired"), "warning");
  }
}

/** Agent-written text with the bidi controls that could reorder what the
 *  user reads made visible. */
export function visible(s: string): string {
  return s.replace(/[‪-‮⁦-⁩]/g, "�");
}

export function toastAskTimedOut(c: CagedAskClosed): void {
  useUI.getState().pushToast(
    i18n.t("backend:cagedSpawn.timedOut", {
      caller: c.callerName, project: c.projectName, minutes: Math.round(c.waitedMs / 60_000),
    }),
    "warning",
    {
      title: i18n.t("backend:cagedSpawn.timedOutTitle"),
      icon: Clock,
      action: { label: i18n.t("backend:cagedSpawn.goToTask"), onClick: () => useApp.getState().setActiveTask(c.callerTaskId) },
    },
  );
}

/** Started once by App. Window-scoped like the created toast: Rust sends an
 *  ask to the caller profile's window only. */
export function listenCagedAsk(): Promise<() => void> {
  const w = getCurrentWebviewWindow();
  const ask = w.listen<Omit<CagedAsk, "receivedAt">>(CAGED_ASK_EVENT, e => enqueueAsk(e.payload));
  const closed = w.listen<CagedAskClosed>(CAGED_ASK_CLOSED_EVENT, e => {
    dropAsk(e.payload.requestId);
    if (e.payload.reason === "timeout") toastAskTimedOut(e.payload);
  });
  return Promise.all([ask, closed]).then(([a, b]) => () => { a(); b(); });
}
