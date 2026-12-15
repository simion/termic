// Pure helpers behind the task-side Secrets surfaces (New Task role section,
// footer chip + popover, sidebar key). No React, no store: the components
// pass `t` in so a language switch re-renders them (docs/i18n.md).

import { roleColourVar } from "@/components/settings/secretsSettings/model";
import {
  resolveRole,
  type Agent, type BrokerBlocked, type BrokerCounts, type Project, type Role, type RolePreview, type Rule,
  type RuleSet, type SecretDef,
} from "./types";

/** The CSS colour for a role. Shares the literal var map with Settings:
 *  Tailwind only keeps @theme vars it sees spelled out, so a built-up
 *  `var(--color-role-${c})` string painted nothing. */
export const roleColour = (c: string | undefined | null) => roleColourVar(c ?? undefined);

/** The role a create dialog starts picked, and where it came from: the
 *  project's default, then the agent's. Only ever SEEDS a new task (Rust's
 *  `seed_role` does the same for a create that picks nothing). */
export function roleDefault(
  project: Pick<Project, "default_role"> | null | undefined,
  agent: Pick<Agent, "default_role"> | null | undefined,
): { id: string; source: "project" | "agent" } | null {
  // "" on the project is an explicit No secrets and stops the chain.
  if (project?.default_role != null) return project.default_role ? { id: project.default_role, source: "project" } : null;
  if (agent?.default_role) return { id: agent.default_role, source: "agent" };
  return null;
}

/** The role this task WOULD run with if its Keychain were blocked: what the
 *  uncaged notice talks about. */
export function configuredRole(
  task: { role?: string | null } | null | undefined,
  roles: Role[] | undefined,
): Role | null {
  if (!task) return null;
  return resolveRole(
    { ...task, sandbox_mode: "enforce-fs", sandbox_block_keychain: true, docker_sandbox_enabled: false },
    roles,
  );
}

/** One line per (secret, host) rule set: the rules' notes when they have
 *  them, else `allow GET, HEAD /**`, then the fallback. */
export function ruleSummary(sets: RuleSet[], t: (k: string) => string): string[] {
  return sets.map(rs => {
    const parts = rs.rules.filter(r => !r.disabled).map(r =>
      r.note.trim() || `${t(r.effect === "allow" ? "secrets:task.ruleAllow" : "secrets:task.ruleDeny")} ${r.methods.join(", ")} ${r.pattern}`.trim());
    parts.push(t(rs.fallback === "allow" ? "secrets:task.ruleElseAllow" : "secrets:task.ruleElseDeny"));
    return `${rs.host}: ${parts.join("; ")}`;
  });
}

/** What the agent's environment will carry for a role: names and shapes
 *  only, never a value. Mirrors what broker::start puts in `env` for the
 *  GitHub recipe (the only one in v1). */
export function brokerEnvPreview(secrets: SecretDef[]): { line: string; note: "placeholder" | "socket" | null }[] {
  if (!secrets.some(s => s.recipe === "github")) return [];
  const gitHost = secrets.flatMap(s => s.hosts).find(h => h === "github.com") ?? "github.com";
  return [
    { line: "GH_TOKEN=termic_ph_…", note: "placeholder" },
    { line: "GH_CONFIG_DIR=<task>/gh", note: "socket" },
    { line: `git: http.https://${gitHost}/.sslCAInfo=<task CA>`, note: null },
  ];
}

/** The allow rule the popover's Allow button saves for a blocked request,
 *  or null when the row must not offer one. GraphQL blocks arrive as method
 *  `MUTATION` with the mutation name as the path, so the same
 *  shape covers both.
 *
 *  The method and path are what the AGENT sent, and the pattern is a glob:
 *  a request to `/repos/acme/**` saved verbatim would turn one click into a
 *  wildcard grant. So the query string is dropped, and anything carrying a
 *  `*`, or a method that is not one plain token, gets no Allow at all. */
export function allowRuleFor(b: Pick<BrokerBlocked, "method" | "path">): Rule | null {
  const path = b.path.split("?")[0];
  if (!path || path.includes("*") || !/^[A-Za-z]+$/.test(b.method)) return null;
  return { effect: "allow", methods: [b.method], pattern: path, note: "" };
}

/** The `secrets` namespace key naming a Suspicious event's kind, shared by
 *  the footer popover and the Activity tab so neither shows the raw enum. */
export function suspiciousKey(kind: string): string {
  return kind === "placeholder_unbound_host" ? "task.suspPlaceholder"
    : kind === "keychain_denied" ? "task.suspKeychain"
    : kind === "wrong_peer" ? "task.suspPeer"
    : kind === "foreign_token" ? "task.suspForeignToken" : "task.suspOther";
}

export const sameCounts = (a: BrokerCounts | null, b: BrokerCounts) =>
  !!a && a.blocked === b.blocked && a.suspicious === b.suspicious && a.foreign_token === b.foreign_token && a.no_secret === b.no_secret
  && a.used === b.used && a.paused === b.paused && a.live === b.live && a.role === b.role
  && sameIds(a.pending, b.pending) && sameIds(a.serving, b.serving);
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((r, i) => r === b[i]);

/** The line under a picker for a draft role switch, from `broker_role_preview`. */
export type SwitchNote =
  | { kind: "now"; live: number }
  /** `secrets` wait for a restart everywhere; `some` apply now for some
   *  agents or hosts and fully after a restart. `partial`: the rest of the
   *  role applies now. With neither `partial` nor `some`, the running
   *  agents have no secrets until they restart. */
  | { kind: "restart"; secrets: string[]; some: string[]; partial: boolean; live: number };

/** Whether the chip offers Save & restart (as its primary, rightmost
 *  button) next to Save: only when a plain Save would leave something
 *  waiting for a restart (a cage or YOLO change, or a role switch the
 *  running agents cannot fully carry). A role switch that applies now, or
 *  one with no agent running, gets Save alone. */
export function saveWaitsForRestart(otherRestart: boolean, note: SwitchNote | null): boolean {
  return otherRestart || note?.kind === "restart";
}

/** The secrets a saved switch still owes a restart, for the save toast and
 *  its Restart agents action. A secret live for only some agents or hosts
 *  (`some`) still waits on a restart for the rest, so it counts too. */
export function restartWaits(note: SwitchNote | null): string[] {
  return note?.kind === "restart" ? [...note.some, ...note.secrets] : [];
}

/** What a role switch does to the running agents, before the click (plan
 *  D5, D6). `saved` is the saved role's secret ids, `preview` the reply for
 *  the draft role. A cage change in the same save needs no special case:
 *  the preview only counts agents that already block the Keychain, and the
 *  role reaches exactly those from their next request, whatever else the
 *  save restarts. `confirm` is the secrets a plain Save would hand a running
 *  agent that the saved role did not hold. */
export function switchPlan(
  saved: string[], preview: RolePreview | null,
): { note: SwitchNote | null; confirm: string[] | null } {
  if (!preview || preview.live === 0) return { note: null, confirm: null };
  const note: SwitchNote = preview.restart.length
    ? { kind: "restart", secrets: preview.restart.filter(id => !preview.some.includes(id)), some: preview.some,
      partial: preview.now.length > 0, live: preview.live }
    : { kind: "now", live: preview.live };
  // the broker decides per agent and per host, so a secret only some of
  // them can carry still reaches a running agent now.
  const added = [...preview.now, ...preview.some].filter(id => !saved.includes(id));
  return { note, confirm: added.length ? added : null };
}
