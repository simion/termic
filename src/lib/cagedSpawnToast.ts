// A caged agent created a task (spec/caged-task-spawn, T13). Rust emits
// `caged-spawn://created` once the child exists; this says so in a toast and
// nothing else: no focus change, no task switch. Opening the child is an
// explicit click on the toast.

import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { CornerDownRight } from "lucide-react";
import { i18n } from "@/lib/i18n";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";

export const CAGED_SPAWN_CREATED_EVENT = "caged-spawn://created";

export interface CagedSpawnCreated {
  parentTaskId: string;
  childTaskId: string;
  childName: string;
  projectName: string;
}

export function toastCagedSpawn(p: CagedSpawnCreated): void {
  const parent = useApp.getState().tasks.find(t => t.id === p.parentTaskId)?.name ?? p.parentTaskId;
  useUI.getState().pushToast(
    i18n.t("backend:cagedSpawn.created", { parent, child: p.childName, project: p.projectName }),
    "info",
    {
      title: i18n.t("backend:cagedSpawn.title"),
      icon: CornerDownRight,
      action: { label: i18n.t("backend:cagedSpawn.open"), onClick: () => useApp.getState().setActiveTask(p.childTaskId) },
    },
  );
}

/** Started once by App: one subscription for the window's life. Window-scoped,
 *  never the global `listen`: Rust emits to the caller's profile window only,
 *  and the global bus would also deliver it in every other profile's window. */
export function listenCagedSpawn() {
  return getCurrentWebviewWindow().listen<CagedSpawnCreated>(CAGED_SPAWN_CREATED_EVENT, e => toastCagedSpawn(e.payload));
}

export const CAGED_PARTIAL_EVENT = "caged-spawn://partial-worktree";

/** A caged create whose git was refused part way (the config moved). Rust
 *  removed the folder without git; `git worktree prune` is the user's to run,
 *  once they have looked at the config. Termic never runs it for them. */
export interface CagedPartialWorktree { repo: string; path: string; removed: boolean }

export function toastCagedPartial(p: CagedPartialWorktree): void {
  useUI.getState().pushToast(
    i18n.t(p.removed ? "backend:cagedSpawn.partialRemoved" : "backend:cagedSpawn.partialLeft", { path: p.path, repo: p.repo }),
    "error",
    { title: i18n.t("backend:cagedSpawn.partialTitle"), sticky: true },
  );
}

export function listenCagedPartial() {
  return getCurrentWebviewWindow().listen<CagedPartialWorktree>(CAGED_PARTIAL_EVENT, e => toastCagedPartial(e.payload));
}
