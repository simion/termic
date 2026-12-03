// Sidebar task multi-selection: ⌘-click toggles a row, ⇧-click takes
// a range, and the selection drags as one and has its own right-click menu.
//
// A store of its own, not useApp: a row subscribes to "am I selected", so a
// ⌘-click re-renders the one or two rows that changed instead of copying the
// app state every row selector runs against.
//
// One project at a time. A task never leaves its project, so a selection
// across two would have no single place to drop to; a ⌘-click in another
// project starts over there.

import { create } from "zustand";

interface Store {
  projectId: string | null;
  /** Selected task ids, in the order they were added. */
  ids: string[];
  /** Where a ⇧-click range starts: the last row clicked without ⇧. */
  anchorId: string | null;
  /** ⌘-click. `seedId` (the active task) joins first when this starts a
   *  selection, the way the Finder keeps the item you were on. */
  toggle: (projectId: string, id: string, seedId?: string | null) => void;
  /** ⇧-click. `ordered` is the project's rows in display order. */
  range: (projectId: string, id: string, ordered: string[], seedId?: string | null) => void;
  clear: () => void;
  /** Drops ids that are no longer live tasks (archived or deleted).
   *  Fewer than two left ends the selection, as a ⌘-click out does. */
  prune: (liveIds: ReadonlySet<string>) => void;
}

const EMPTY = { projectId: null, ids: [], anchorId: null };

export const useTaskSelection = create<Store>((set, get) => ({
  ...EMPTY,
  toggle: (projectId, id, seedId) => {
    const s = get();
    const base = s.projectId === projectId ? s.ids : [];
    if (base.includes(id)) {
      // One row left is no selection: it would act on nothing a plain click
      // does not, and keep a ⇧-click anchored on a row no longer marked.
      const ids = base.filter(x => x !== id);
      set(ids.length < 2 ? EMPTY : { projectId, ids, anchorId: id });
      return;
    }
    const seed = base.length === 0 && seedId && seedId !== id ? [seedId] : [];
    set({ projectId, ids: [...base, ...seed, id], anchorId: id });
  },
  range: (projectId, id, ordered, seedId) => {
    const s = get();
    const sameProject = s.projectId === projectId;
    const anchor = (sameProject && s.anchorId) || seedId || id;
    let a = ordered.indexOf(anchor);
    const b = ordered.indexOf(id);
    if (b === -1) return;
    if (a === -1) a = b;
    const span = ordered.slice(Math.min(a, b), Math.max(a, b) + 1);
    // The anchor stays put, so a second ⇧-click re-spans from the same row.
    set({ projectId, ids: span, anchorId: anchor });
  },
  clear: () => { if (get().ids.length > 0) set(EMPTY); },
  prune: (liveIds) => {
    const s = get();
    if (s.ids.every(id => liveIds.has(id))) return;
    const ids = s.ids.filter(id => liveIds.has(id));
    if (ids.length < 2) { set(EMPTY); return; }
    set({ ids, anchorId: s.anchorId && liveIds.has(s.anchorId) ? s.anchorId : null });
  },
}));

/** The selection when `id` is part of one of two or more tasks, else null:
 *  what decides whether a right-click or a drag acts on the selection. */
export function selectionWith(id: string): string[] | null {
  const { ids } = useTaskSelection.getState();
  return ids.length >= 2 && ids.includes(id) ? ids : null;
}
