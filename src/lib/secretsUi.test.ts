import { describe, it, expect, vi } from "vitest";
vi.mock("@/lib/ipc", () => ({ settingsLoad: vi.fn().mockResolvedValue({ agents: [] }) }));
import { allowRuleFor, configuredRole, restartWaits, roleDefault, ruleSummary, brokerEnvPreview, sameCounts, saveWaitsForRestart, switchPlan } from "@/lib/secretsUi";
import { tasksByRole } from "@/components/settings/secretsSettings/model";
import { useSecrets } from "@/store/secrets";
import type { BrokerCounts, Role, Task } from "@/lib/types";

const reviewer: Role = {
  id: "rev", name: "Reviewer", colour: "purple", description: "", secrets: ["gh"],
  rule_sets: [{ secret: "gh", host: "api.github.com", fallback: "deny", rules: [
    { effect: "allow", methods: ["GET", "HEAD"], pattern: "/**", note: "" },
    { effect: "deny", methods: ["MUTATION"], pattern: "mergePullRequest", note: "no merge" },
  ] }],
};
const t = (k: string) => k.split(".").pop()!;

describe("secretsUi", () => {
  it("sameCounts: an unchanged reply is the same, a changed pending list is not", () => {
    const c = (pending: string[]): BrokerCounts =>
      ({ blocked: 0, suspicious: 0, foreign_token: 0, no_secret: 0, used: 0, paused: false, live: 1, pending, serving: [], role: "r" });
    expect(sameCounts(null, c([]))).toBe(false);
    expect(sameCounts(c(["a", "b"]), c(["a", "b"]))).toBe(true);
    expect(sameCounts(c(["a"]), c(["a", "b"]))).toBe(false);
    expect(sameCounts(c(["a", "b"]), c(["a", "c"]))).toBe(false);
    expect(sameCounts(c([]), { ...c([]), live: 2 })).toBe(false);
    expect(sameCounts(c(["a"]), { ...c(["a"]), serving: ["a"] })).toBe(false);
    expect(sameCounts(c(["a"]), { ...c(["a"]), role: "other" })).toBe(false);
  });

  it("saveWaitsForRestart: Save & restart is offered only when something waits for one", () => {
    const restart = { kind: "restart" as const, secrets: ["ant"], some: [], partial: true, live: 1 };
    expect(saveWaitsForRestart(false, { kind: "now", live: 1 }), "live switch").toBe(false);
    expect(saveWaitsForRestart(false, null), "no agent running, or no reply yet").toBe(false);
    expect(saveWaitsForRestart(false, restart), "switch that waits").toBe(true);
    expect(saveWaitsForRestart(true, { kind: "now", live: 1 }), "cage or YOLO change").toBe(true);
  });

  it("switchPlan: line and confirm for a draft role switch", () => {
    const p = (live: number, now: string[], restart: string[], some: string[] = []) => ({ live, now, some, restart });
    const rows: [string, string[], ReturnType<typeof p> | null, ReturnType<typeof switchPlan>][] = [
      ["escalation: a new secret applies now", ["gh-review"], p(1, ["gh-maintain"], []),
        { note: { kind: "now", live: 1 }, confirm: ["gh-maintain"] }],
      ["subset: same secret, other rules", ["gh"], p(2, ["gh"], []),
        { note: { kind: "now", live: 2 }, confirm: null }],
      ["narrowing: fewer secrets", ["gh", "oai"], p(1, ["gh"], []),
        { note: { kind: "now", live: 1 }, confirm: null }],
      ["No secrets: revoked now, no confirm", ["gh"], p(1, [], []),
        { note: { kind: "now", live: 1 }, confirm: null }],
      ["nothing live: no line", ["gh"], p(0, [], []), { note: null, confirm: null }],
      ["no reply yet: no line", ["gh"], null, { note: null, confirm: null }],
      ["partial restart: confirm names only what applies now", [], p(1, ["gh"], ["ant"]),
        { note: { kind: "restart", secrets: ["ant"], some: [], partial: true, live: 1 }, confirm: ["gh"] }],
      ["no broker: all of it waits, no confirm", [], p(1, [], ["gh"]),
        { note: { kind: "restart", secrets: ["gh"], some: [], partial: false, live: 1 }, confirm: null }],
      ["live for some agents or hosts: still confirms, the line says it is live in part", ["gh"], p(2, [], ["gh", "oa"], ["oa"]),
        { note: { kind: "restart", secrets: ["gh"], some: ["oa"], partial: false, live: 2 }, confirm: ["oa"] }],
      ["a hold next to a brokered agent: the brokered one gets it now", [], p(2, [], ["gh"], ["gh"]),
        { note: { kind: "restart", secrets: [], some: ["gh"], partial: false, live: 2 }, confirm: ["gh"] }],
    ];
    for (const [name, saved, preview, want] of rows) expect(switchPlan(saved, preview), name).toEqual(want);
  });

  it("restartWaits: what the save toast says still waits on a restart", () => {
    expect(restartWaits(null)).toEqual([]);
    expect(restartWaits({ kind: "now", live: 1 })).toEqual([]);
    expect(restartWaits({ kind: "restart", secrets: ["ant"], some: [], partial: true, live: 1 })).toEqual(["ant"]);
    // a hold next to a brokered agent: the hold still needs the restart.
    expect(restartWaits({ kind: "restart", secrets: [], some: ["gh"], partial: false, live: 2 })).toEqual(["gh"]);
  });

  it("default: project wins, explicit project No secrets stops the chain", () => {
    expect(roleDefault({ default_role: "rev" }, { default_role: "x" })).toEqual({ id: "rev", source: "project" });
    expect(roleDefault({ default_role: null }, { default_role: "x" })).toEqual({ id: "x", source: "agent" });
    expect(roleDefault({ default_role: "" }, { default_role: "x" })).toBeNull();
  });

  it("a task with no role or No secrets resolves to none: defaults only seed", () => {
    expect(configuredRole({ role: null }, [reviewer])).toBeNull();
    expect(configuredRole({ role: "" }, [reviewer])).toBeNull();
    expect(configuredRole({ role: "gone" }, [reviewer])).toBeNull();
  });

  it("configured role ignores the sandbox; the real one needs the block", () => {
    const task = { role: "rev", cli: "claude", sandbox_mode: "off" as const };
    expect(configuredRole(task, [reviewer])?.id).toBe("rev");
    expect(tasksByRole([
      { ...task, id: "a", project_id: "p", archived: false } as Task,
      { ...task, id: "b", project_id: "p", archived: false, sandbox_mode: "enforce", sandbox_block_keychain: true } as Task,
    ], [reviewer]).get("rev")?.length).toBe(1);
  });

  it("summarises rules, notes first", () => {
    expect(ruleSummary(reviewer.rule_sets, t)).toEqual(["api.github.com: ruleAllow GET, HEAD /**; no merge; ruleElseDeny"]);
  });

  it("leaves a disabled rule out of the summary", () => {
    const sets = reviewer.rule_sets.map(rs => ({ ...rs, rules: rs.rules.map((r, i) => i === 0 ? { ...r, disabled: true } : r) }));
    expect(ruleSummary(sets, t)).toEqual(["api.github.com: no merge; ruleElseDeny"]);
  });

  it("allow rule mirrors the blocked request, GraphQL included", () => {
    expect(allowRuleFor({ method: "MUTATION", path: "mergePullRequest" }))
      .toEqual({ effect: "allow", methods: ["MUTATION"], pattern: "mergePullRequest", note: "" });
  });

  it("allow drops the query string", () => {
    expect(allowRuleFor({ method: "PUT", path: "/repos/acme/widget/pulls/412/merge?x=1" })?.pattern)
      .toBe("/repos/acme/widget/pulls/412/merge");
  });

  it("never offers Allow for an agent-sent wildcard or odd method", () => {
    expect(allowRuleFor({ method: "GET", path: "/repos/acme/**" })).toBeNull();
    expect(allowRuleFor({ method: "GET", path: "/repos/*/widget" })).toBeNull();
    expect(allowRuleFor({ method: "*", path: "/user" })).toBeNull();
    expect(allowRuleFor({ method: "GET POST", path: "/user" })).toBeNull();
    expect(allowRuleFor({ method: "GET", path: "?q=1" })).toBeNull();
  });

  it("env preview only for a github secret", () => {
    expect(brokerEnvPreview([])).toEqual([]);
    expect(brokerEnvPreview([{ id: "gh", name: "gh", kind: "generic", service: "gh:github.com", account: "alice", recipe: "github", hosts: ["github.com"] }])[0].line)
      .toBe("GH_TOKEN=termic_ph_…");
  });

  it("setSuspicious bails on an unchanged value", () => {
    const before = useSecrets.getState().suspicious;
    useSecrets.getState().setSuspicious("t1", false);
    expect(useSecrets.getState().suspicious).toBe(before);
    useSecrets.getState().setSuspicious("t1", true);
    const on = useSecrets.getState().suspicious;
    useSecrets.getState().setSuspicious("t1", true);
    expect(useSecrets.getState().suspicious).toBe(on);
  });
});
