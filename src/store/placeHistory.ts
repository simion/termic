// Back and Forward through the tabs and agents you had in front (⇧⌘[ / ⇧⌘]
// and the two arrows in the top bar), across tasks, as a browser does it.
//
// Not the ⌃⇥ ring (recentPlaces.ts): that is most-recently-used, one entry per
// place, reordered by every visit, so stepping it twice from the same spot
// need not retrace anything. This is the trail in the order it was walked,
// with a cursor on it. Both are fed by the same tracker
// (lib/recentPlacesTracker.ts) and are standalone for the same reason.

import { create } from "zustand";
import { samePlace, type Place } from "@/store/recentPlaces";

const LIMIT = 50;

interface PlaceHistoryState {
  /** Oldest first. `index` points at where you are, -1 when empty. */
  stack: Place[];
  index: number;
  /** You are somewhere new: what was ahead is a way not taken, and goes.
   *  Nothing when it is where the cursor already is, which is also how a step
   *  along the trail records nothing. */
  push: (place: Place) => void;
  moveTo: (index: number) => void;
  /** Drop everything for tasks that no longer exist. */
  pruneTo: (liveTaskIds: string[]) => void;
}

export const usePlaceHistory = create<PlaceHistoryState>((set, get) => ({
  stack: [],
  index: -1,

  push: (place) => {
    const { stack, index } = get();
    if (index >= 0 && samePlace(stack[index], place)) return;
    const next = [...stack.slice(0, index + 1), place].slice(-LIMIT);
    set({ stack: next, index: next.length - 1 });
  },

  moveTo: (index) => { if (index !== get().index) set({ index }); },

  pruneTo: (liveTaskIds) => {
    const live = new Set(liveTaskIds);
    const { stack, index } = get();
    const kept = stack.filter(p => live.has(p.taskId));
    if (kept.length === stack.length) return;   // no-op writes re-run selectors
    const before = stack.slice(0, index + 1).filter(p => live.has(p.taskId)).length;
    set({ stack: kept, index: kept.length ? Math.max(0, before - 1) : -1 });
  },
}));
