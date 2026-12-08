// Where a task created from a task row's or a group caption's menu lands.
// Quick create appends at the bottom of the project like every
// other create; this works out the `task_reorder` list and the group to join
// that put it beside the row it was asked for from, or at the top of a group.

import { crossProjectStrays, flattenSegments, layoutTaskList } from "./taskGroups";
import type { Task } from "./types";

export type TaskPlacement =
  | { kind: "beside"; anchorId: string; side: "above" | "below" }
  | { kind: "groupTop"; groupId: string };

/** `ids`: the project's rows in display order with `newId` (one id, or
 *  several kept in their order) in its slot, for
 *  `task_reorder`. `joinVia`: a task whose group the new one joins (null =
 *  stays ungrouped). Null when the anchor or group is gone by the time the
 *  create lands; the task then simply stays at the bottom. */
export function placementPlan(
  tasks: Task[],
  projectId: string,
  newId: string | string[],
  placement: TaskPlacement,
): { ids: string[]; joinVia: string | null } | null {
  // Several new tasks (an Agent Race's racers) go into the slot together,
  // in the order given.
  const newIds = typeof newId === "string" ? [newId] : newId;
  const fresh = new Set(newIds);
  const rows = tasks.filter(t => t.project_id === projectId && !t.archived && !fresh.has(t.id));
  // A pre-link stray (crossProjectStrays) is drawn as a plain row, so it is
  // one here too: a task placed beside it joins no group, least of all one
  // whose other members live in another project.
  const strays = crossProjectStrays(tasks.filter(t => !fresh.has(t.id)));
  const groupOf = (t: Task) => (strays.has(t.id) ? null : t.group ?? null);
  const display = flattenSegments(layoutTaskList(rows, groupOf));
  let at: number;
  let joinVia: string | null;
  if (placement.kind === "beside") {
    at = display.findIndex(t => t.id === placement.anchorId);
    if (at === -1) return null;
    joinVia = groupOf(display[at]) ? display[at].id : null;
    if (placement.side === "below") at += 1;
  } else {
    at = display.findIndex(t => groupOf(t)?.id === placement.groupId);
    if (at === -1) return null;
    joinVia = display[at].id;
  }
  const ids = display.map(t => t.id);
  ids.splice(at, 0, ...newIds);
  return { ids, joinVia };
}

/** The group a placement's prompt draws inside, which has to be unfolded
 *  before the prompt can show: the group itself for `groupTop`, the anchor's
 *  group for `beside`. Undefined for an ungrouped anchor, and for a
 *  pre-link stray (crossProjectStrays), which the sidebar draws as a plain
 *  row: its raw group id is a caption in ANOTHER project. */
export function placementGroupId(tasks: Task[], placement: TaskPlacement): string | undefined {
  if (placement.kind === "groupTop") return placement.groupId;
  const anchor = tasks.find(t => t.id === placement.anchorId);
  if (!anchor?.group || crossProjectStrays(tasks).has(anchor.id)) return undefined;
  return anchor.group.id;
}
