// The status bar's one cage chip: `[cage] <mode> · [role] <role> · <tail>`.
// Pure, so every state on the "one cage chip" board is a table row in
// cageChip.test.ts instead of a screenshot.

import { effectiveSandboxMode, keychainBlocked, type BrokerCounts, type Role, type SandboxMode } from "./types";
import type { SwitchNote } from "./secretsUi";

export type CageMode = SandboxMode | "docker";

export type CageTail =
  | { kind: "suspicious"; count: number }
  | { kind: "paused" }
  | { kind: "blocked"; count: number }
  | { kind: "accesses"; count: number };

export interface CageChipState {
  mode: CageMode;
  /** the role part, absent when the task has none. `applied` false = set but
   *  cannot apply (no Keychain block, Monitor, Docker): drawn struck through.
   *  Always the task's saved role: a switch is live from the next request. */
  role: { role: Role; applied: boolean } | null;
  tail: CageTail | null;
  /** a change saved while the agent runs: "restart to apply". */
  pending: boolean;
  /** what the pending restart is for, so the popover can say which.
   *  `secrets`: some of the role's secrets have no slot in a running agent
   *  (`pendingSecrets`), the rest applies now (`pendingNote`). `role`: no
   *  running agent uses any of it (`broker_counts.serving` is empty), as
   *  for an agent started with no broker. */
  pendingWhy: "secrets" | "role" | "keychain" | null;
  /** secret ids waiting for a restart (`broker_counts.pending`). */
  pendingSecrets: string[];
  /** the `secrets` banner, worded as the picker's line: what waits, and
   *  what some agent or host already uses. */
  pendingNote: SwitchNote | null;
}

type ChipTask = Parameters<typeof keychainBlocked>[0];

/** `role` is the applied role (`resolveRole`), `configured` the one the task
 *  would run with if caged (`configuredRole`). `denyTotal` is the cage's own
 *  count: denies, or accesses in Monitor. `kcOpen` is how many live agents
 *  can still reach the Keychain (null until a poll answers). `shells` are the
 *  task's role shells' counts: their suspicious and blocked rows add to the
 *  tail whatever the task's own mode or role, since a shell is never caged. */
export function cageChipState(
  task: ChipTask,
  counts: BrokerCounts | null,
  denyTotal: number,
  role: Role | null,
  configured: Role | null,
  opts: { kcOpen: number | null; shells?: (BrokerCounts | null)[] },
): CageChipState {
  const mode: CageMode = task?.docker_sandbox_enabled ? "docker" : effectiveSandboxMode(task ?? {});
  const blocked = keychainBlocked(task);
  let shown: CageChipState["role"] = null;
  let pendingWhy: CageChipState["pendingWhy"] = null;
  // only counts that describe the shown role: right after a save they still
  // describe the old one until the immediate re-poll answers, and an id both
  // roles hold would read as the new role's. The id filter covers a role
  // whose secrets were edited between the poll and now.
  const ofRole = (ids: string[] | undefined) =>
    counts?.role === role?.id ? (ids ?? []).filter(id => role?.secrets.includes(id)) : [];
  const pendingSecrets = ofRole(counts?.pending);
  const serving = ofRole(counts?.serving);
  let pendingNote: SwitchNote | null = null;
  if (role) {
    shown = { role, applied: true };
    if (pendingSecrets.length) pendingWhy = serving.length ? "secrets" : "role";
    if (pendingWhy === "secrets") pendingNote = {
      kind: "restart", live: counts?.live ?? 0,
      secrets: pendingSecrets.filter(id => !serving.includes(id)),
      some: pendingSecrets.filter(id => serving.includes(id)),
      partial: serving.some(id => !pendingSecrets.includes(id)),
    };
  } else if (configured) {
    shown = { role: configured, applied: false };
  }
  if (!pendingWhy && blocked && (opts.kcOpen ?? 0) > 0) pendingWhy = "keychain";

  let tail: CageTail | null = null;
  // the footer polls while the task has a role or blocks the Keychain, so an
  // agent switched to No secrets keeps its counts. Outside that they are a
  // leftover from before the poll stopped.
  const brokered = role || blocked ? counts : null;
  const shells = opts.shells ?? [];
  const shellSum = (f: (c: BrokerCounts) => number) => shells.reduce((n, c) => n + (c ? f(c) : 0), 0);
  const suspicious = (brokered?.suspicious ?? 0) + shellSum(c => c.suspicious);
  const shellBlocked = shellSum(c => c.blocked);
  if (suspicious > 0) tail = { kind: "suspicious", count: suspicious };
  else if (brokered?.paused) tail = { kind: "paused" };
  else if (mode === "monitor" && denyTotal > 0) tail = { kind: "accesses", count: denyTotal };
  else {
    const cage = mode === "off" || mode === "docker" || mode === "monitor" ? 0 : denyTotal;
    const n = cage + (brokered?.blocked ?? 0) + shellBlocked;
    tail = n > 0 ? { kind: "blocked", count: n } : null;
  }
  return { mode, role: shown, tail, pending: pendingWhy !== null, pendingWhy, pendingSecrets, pendingNote };
}
