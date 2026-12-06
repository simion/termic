// Settings > Sandbox, "Agents creating tasks" (spec/caged-task-spawn): pure
// helpers over `Settings.caged_spawn`. Groups are stored as project id ->
// group name (cli_policy.rs), so a project is in at most one group by
// construction. Every edit here keeps that partition: adding a project to a
// group moves it out of whatever group held it.

import type { CagedSpawn } from "@/lib/types";

export type Groups = CagedSpawn["groups"];
export type Boundary = CagedSpawn["boundary"];

/** Mirrors `CagedSpawn::default()` in cli_policy.rs. */
export const CAGED_SPAWN_DEFAULTS: CagedSpawn = Object.freeze({
  boundary: "isolated",
  groups: {},
  approval: "ask",
  max_children: 5,
  max_depth: 2,
  per_minute: 5,
  limits: true,
  archive: false,
}) as CagedSpawn;

/** The stored value with the defaults under it: Rust fills a partial object
 *  the same way (`#[serde(default)]`). */
export function withDefaults(c: Partial<CagedSpawn> | undefined): CagedSpawn {
  return { ...CAGED_SPAWN_DEFAULTS, ...c, groups: c?.groups ?? {} };
}

/** Groups in display order (by name) with their projects, keeping only ids in
 *  `known`: a removed project's stale entry is harmless to the policy and has
 *  no row to draw. `pending` names (a group created but still empty, which the
 *  map cannot hold) follow, minus any that have since gained a project. */
export function groupList(groups: Groups, known: string[], pending: string[] = []): { name: string; projectIds: string[] }[] {
  const by = new Map<string, string[]>();
  for (const id of known) {
    const g = groups[id];
    if (g) by.set(g, [...(by.get(g) ?? []), id]);
  }
  const named = [...by.keys()].sort((a, b) => a.localeCompare(b));
  const empty = pending.filter(p => !by.has(p));
  return [...named, ...empty].map(name => ({ name, projectIds: by.get(name) ?? [] }));
}

/** Put `projectId` in `group`, out of any other. */
export function assignProject(groups: Groups, projectId: string, group: string): Groups {
  return { ...groups, [projectId]: group };
}

export function unassignProject(groups: Groups, projectId: string): Groups {
  const next = { ...groups };
  delete next[projectId];
  return next;
}

/** Rename every member's entry. Null when `to` is blank or already another
 *  group's name: merging two groups by typing a name is not what a rename
 *  should do, so the field reverts instead. */
export function renameGroup(groups: Groups, from: string, to: string, pending: string[] = []): Groups | null {
  const name = to.trim();
  if (!name) return null;
  if (name === from) return groups;
  if (Object.values(groups).includes(name) || pending.includes(name)) return null;
  return Object.fromEntries(Object.entries(groups).map(([id, g]) => [id, g === from ? name : g]));
}

export function deleteGroup(groups: Groups, name: string): Groups {
  return Object.fromEntries(Object.entries(groups).filter(([, g]) => g !== name));
}

/** "Group N" for the first N not already taken. `label(n)` is the caller's
 *  translated pattern. */
export function nextGroupName(taken: string[], label: (n: number) => string): string {
  for (let n = 1; ; n++) {
    const name = label(n);
    if (!taken.includes(name)) return name;
  }
}

/** Who reaches whom under `boundary`: each row is a set of projects whose
 *  agents may create tasks in any project of the same row. Symmetric because
 *  groups are a partition. Empty for Isolated, where no one reaches anyone. */
export function reachRows(boundary: Boundary, groups: Groups, known: string[]): string[][] {
  switch (boundary) {
    case "isolated": return [];
    case "whole_profile": return known.length ? [known] : [];
    case "own_project": return known.map(id => [id]);
    case "groups": {
      const rows = groupList(groups, known).map(g => g.projectIds);
      // a project in no group acts as Own project
      return [...rows, ...known.filter(id => !groups[id]).map(id => [id])];
    }
  }
}

/** The projects an agent caged in `projectId` may create tasks in, its own
 *  first; null under Isolated (no socket at all). */
export function reachOf(cfg: CagedSpawn, projectId: string, known: string[]): string[] | null {
  if (cfg.boundary === "isolated") return null;
  const row = reachRows(cfg.boundary, cfg.groups, known).find(r => r.includes(projectId)) ?? [projectId];
  return [projectId, ...row.filter(id => id !== projectId)];
}

/** A budget field's typed text as a stored count, or null when it is not a
 *  whole number of at least 1 (the field then reverts). */
export function parseBudget(text: string): number | null {
  const n = Number(text.trim());
  return Number.isInteger(n) && n >= 1 ? n : null;
}
