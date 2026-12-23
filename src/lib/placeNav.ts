// Moving along the trail in store/placeHistory.ts.

import { useApp } from "@/store/app";
import { usePlaceHistory } from "@/store/placeHistory";
import { samePlace, type Place } from "@/store/recentPlaces";
import { isLivePlace, placeOf } from "@/lib/recentPlacesTracker";
import { focusMainTab } from "@/lib/tabFocus";

export type PlaceDir = -1 | 1;
type AppState = ReturnType<typeof useApp.getState>;

/** Where Back (-1) or Forward (1) lands on the trail, or -1 for nowhere.
 *  Closed tabs and stopped tasks are stepped over: navigating never starts an
 *  agent. From a page with no task (the dashboard), Back is the place the
 *  cursor is on, since that is what was left. */
export function placeTarget(s: AppState, stack: Place[], index: number, dir: PlaceDir): number {
  const here = placeOf(s);
  const onIt = !!here && index >= 0 && samePlace(stack[index], here);
  for (let i = onIt || dir === 1 ? index + dir : index; i >= 0 && i < stack.length; i += dir) {
    if (!(here && samePlace(stack[i], here)) && isLivePlace(s, stack[i])) return i;
  }
  return -1;
}

/** Go there. False when there is nowhere to go. */
export function goPlace(dir: PlaceDir): boolean {
  const { stack, index, moveTo } = usePlaceHistory.getState();
  const app = useApp.getState();
  const i = placeTarget(app, stack, index, dir);
  if (i < 0) return false;
  const { taskId, tabId } = stack[i];
  // The cursor first: the tracker then finds this place already under it.
  moveTo(i);
  app.setActiveTask(taskId);
  app.setActiveTabId(taskId, tabId);
  focusMainTab(tabId);
  return true;
}
