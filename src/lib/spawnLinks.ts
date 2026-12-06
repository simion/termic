// Which task spawned which: the pure half of the sidebar's spawn links. A task
// an agent creates through the CLI or MCP carries `spawned_by` (its parent's
// id) whether or not the two share a group, which is what links a child in
// ANOTHER project, where a group cannot (see Rust `apply_spawn_link`).

import type { Project, Task } from "@/lib/types";

/** The parent a row's "started by" mark points at, or null when it draws
 *  none: no live parent, or — when `suppressInGroup` (the sidebar's rule,
 *  the default) — the two sit in one drawn group, whose rail already says
 *  it. A surface that draws NO rail (the dashboard's flat project cards)
 *  passes `{ suppressInGroup: false }`: there nothing else explains the
 *  pair, so suppressing the mark would hide the link on the one surface
 *  that shows neither rail nor line. A legacy group spanning projects
 *  (drawn as plain rows, `crossProjectStrays`) needs no special case
 *  under either rule: its parent is in another project, which already
 *  means a mark. */
export function spawnMarkParent(
  task: Task,
  tasks: Task[],
  { suppressInGroup = true }: { suppressInGroup?: boolean } = {},
): Task | null {
  if (!task.spawned_by) return null;
  const parent = tasks.find(t => t.id === task.spawned_by && !t.archived);
  if (!parent) return null;
  return suppressInGroup && inOneBlock(parent, task) ? null : parent;
}

/** Hops of `created_by` from a caged child back to a task a person created:
 *  1 for a child, 2 for a grandchild, 0 when no caged agent created it. The
 *  same lineage cli_policy.rs walks for the depth budget. A link to a task
 *  that is gone ends the walk. */
export function cagedDepth(task: Task, tasks: Task[]): number {
  const seen = new Set<string>();
  let depth = 0;
  for (let cur: Task | undefined = task; cur?.created_by && !seen.has(cur.id); depth++) {
    seen.add(cur.id);
    const up: string = cur.created_by.task_id;
    cur = tasks.find(t => t.id === up);
  }
  return depth;
}

/** What a row's "started by" mark draws. */
export interface SpawnMark {
  parentId: string;
  /** "" when a caged child's parent is gone from the list. */
  name: string;
  /** The parent's project, only when it is not the child's. */
  project: string;
  /** A caged agent created it (`created_by`), not just any agent. */
  caged: boolean;
  depth: number;
  /** The cage floor the child's agent starts at; "" once a person lowered it. */
  floor: string;
  /** The parent is a live row a click can go to. */
  live: boolean;
}

/** `SpawnMark` packed into ONE string, "" for no mark, so a row's store
 *  selector re-renders only when something it draws changes, never on an
 *  unrelated write (docs/performance.md, selector fanout).
 *
 *  A caged child is marked even inside its parent's group and after the
 *  parent is archived: the mark is then the cue that an agent in a cage
 *  wrote this task's branch, which matters before a person runs its run or
 *  archive script (spec/caged-task-spawn, "Out of scope, recorded"). */
export function spawnMarkKey(
  task: Task,
  tasks: Task[],
  projects: Project[],
  opts: { suppressInGroup?: boolean } = {},
): string {
  const projectOf = (p: Task) =>
    p.project_id === task.project_id ? "" : projects.find(x => x.id === p.project_id)?.name ?? "";
  if (task.created_by) {
    const parent = tasks.find(t => t.id === task.created_by!.task_id);
    return [
      task.created_by.task_id, parent?.name ?? "", parent ? projectOf(parent) : "", "1",
      cagedDepth(task, tasks), task.created_by.floor ?? "", parent && !parent.archived ? "1" : "",
    ].join("\u0000");
  }
  const p = spawnMarkParent(task, tasks, opts);
  return p ? [p.id, p.name, projectOf(p), "", 0, "", "1"].join("\u0000") : "";
}

export function readSpawnMark(key: string): SpawnMark | null {
  if (!key) return null;
  const [parentId, name, project, caged, depth, floor, live] = key.split("\u0000");
  return { parentId, name, project, caged: !!caged, depth: Number(depth), floor, live: !!live };
}

/** Both rows sit in one drawn group block, whose rail already links them. */
const inOneBlock = (a: Task, b: Task) =>
  a.project_id === b.project_id && !!a.group && a.group.id === b.group?.id;

/** The links to draw while `hoveredId`'s row is hovered, as [parent, child]
 *  ids: up to its own parent, and down to every task it spawned. One level
 *  each way, so hovering an orchestrator shows exactly its workers and never
 *  a whole tree across the sidebar. Archived tasks have no row to point at,
 *  and a pair in one group block gets no line: the rail already says it. */
export function spawnLinkPairs(hoveredId: string, tasks: Task[]): [string, string][] {
  const live = tasks.filter(t => !t.archived);
  const me = live.find(t => t.id === hoveredId);
  if (!me) return [];
  const out: [string, string][] = [];
  const parent = me.spawned_by ? live.find(t => t.id === me.spawned_by) : undefined;
  if (parent && !inOneBlock(parent, me)) out.push([parent.id, me.id]);
  for (const t of live) if (t.spawned_by === me.id && !inOneBlock(me, t)) out.push([me.id, t.id]);
  return out;
}
