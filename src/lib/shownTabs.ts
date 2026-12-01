// The task's Shown tab: opened unfocused when an agent shows a file, and
// brought back on the next launch unless it was closed (shown.rs keeps that).

import { useEffect } from "react";
import { create } from "zustand";
import { i18n } from "@/lib/i18n";
import * as ipc from "@/lib/ipc";
import { isUserWatchingIn, useApp } from "@/store/app";
import type { ShownTab } from "@/lib/types";

const useItems = create<{ by: Record<string, ipc.ShownItem[]> }>(() => ({ by: {} }));

async function refresh(taskId: string): Promise<ipc.ShownListing | null> {
  try {
    const l = await ipc.shownList(taskId);
    useItems.setState(s => ({ by: { ...s.by, [taskId]: l.items } }));
    return l;
  } catch (e) {
    console.warn("[shown] could not list:", e);
    return null;
  }
}

/** A task's shown files, oldest first; undefined until they are read. */
export function useShown(taskId: string): ipc.ShownItem[] | undefined {
  const items = useItems(s => s.by[taskId]);
  useEffect(() => { void refresh(taskId); }, [taskId]);
  return items;
}
useShown.refresh = refresh;

const tabOf = (taskId: string) =>
  (useApp.getState().tabs[taskId] ?? []).find((t): t is ShownTab => t.type === "shown");

export function openShownTab(taskId: string, opts: { focus: boolean }): string {
  const have = tabOf(taskId);
  if (have) {
    if (opts.focus) useApp.getState().setActiveTabId(taskId, have.id);
    return have.id;
  }
  const tab: ShownTab = { id: crypto.randomUUID(), type: "shown", title: i18n.t("task:shown.title") };
  useApp.getState().addTab(taskId, tab, { focus: opts.focus });
  return tab.id;
}

/** An agent showed something. A task not open in this window (another
 *  profile's, or not visited since launch) gets its tab when it opens. */
export async function onShownChanged(taskId: string): Promise<void> {
  await refresh(taskId);
  if (useApp.getState().tabs[taskId] === undefined) return;
  const id = openShownTab(taskId, { focus: false });
  const s = useApp.getState();
  const tab = tabOf(taskId);
  if (tab && !tab.unseen && !isUserWatchingIn(s, taskId, id)) s.patchTab(taskId, id, { unseen: true });
}

export async function restoreShownTab(taskId: string): Promise<void> {
  const l = await refresh(taskId);
  if (l && l.items.length && !l.hidden && useApp.getState().tabs[taskId] !== undefined) openShownTab(taskId, { focus: false });
}

export function fmtBytes(n: number): string {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}
