import { describe, expect, it } from "vitest";
import { cageChipState } from "./cageChip";
import type { BrokerCounts, Role } from "./types";

const reviewer: Role = { id: "reviewer", name: "Reviewer", colour: "purple", description: "", secrets: ["gh-review", "openai"], rule_sets: [] };
const maintainer: Role = { ...reviewer, id: "maintainer", name: "Maintainer", secrets: ["gh-maintain"] };
const counts = (c: Partial<BrokerCounts> = {}): BrokerCounts =>
  ({ blocked: 0, suspicious: 0, foreign_token: 0, no_secret: 0, used: 0, paused: false, live: 1, pending: [], serving: [], role: "reviewer", ...c });

const enforce = { sandbox_mode: "enforce" as const, sandbox_block_keychain: true };
const enforceFs = { sandbox_mode: "enforce-fs" as const, sandbox_block_keychain: true };
const off = { sandbox_mode: "off" as const };
const monitor = { sandbox_mode: "monitor" as const, sandbox_block_keychain: true };
const docker = { sandbox_mode: "off" as const, docker_sandbox_enabled: true };

// one row per state on the "one cage chip, every state" board.
describe("cageChipState", () => {
  it.each([
    ["caged, role applied, nothing needs you", enforce, counts(), 0, reviewer, reviewer, 0,
      { mode: "enforce", role: "Reviewer", applied: true, tail: null, pending: false }],
    ["one blocked count: cage denies plus role blocks", enforce, counts({ blocked: 2 }), 3, reviewer, reviewer, 0,
      { mode: "enforce", role: "Reviewer", applied: true, tail: { kind: "blocked", count: 5 }, pending: false }],
    ["no role, no role part", enforceFs, null, 0, null, null, 0,
      { mode: "enforce-fs", role: null, applied: null, tail: null, pending: false }],
    ["a live block saved without a restart", enforce, null, 0, null, null, 1,
      { mode: "enforce", role: null, applied: null, tail: null, pending: true }],
    ["role set but uncaged: struck through", off, null, 0, null, reviewer, null,
      { mode: "off", role: "Reviewer", applied: false, tail: null, pending: false }],
    ["paused", enforce, counts({ paused: true, blocked: 4 }), 1, reviewer, reviewer, 0,
      { mode: "enforce", role: "Reviewer", applied: true, tail: { kind: "paused" }, pending: false }],
    ["suspicious outranks every other tail", enforce, counts({ suspicious: 1, paused: true, blocked: 3 }), 2, reviewer, reviewer, 0,
      { mode: "enforce", role: "Reviewer", applied: true, tail: { kind: "suspicious", count: 1 }, pending: false }],
    ["monitor counts accesses and never applies a role", monitor, null, 42, null, reviewer, null,
      { mode: "monitor", role: "Reviewer", applied: false, tail: { kind: "accesses", count: 42 }, pending: false }],
    ["docker: role set shows struck through", docker, null, 0, null, reviewer, null,
      { mode: "docker", role: "Reviewer", applied: false, tail: null, pending: false }],
    ["docker with no role", docker, null, 0, null, null, null,
      { mode: "docker", role: null, applied: null, tail: null, pending: false }],
    ["off with no role and no counts", off, null, 0, null, null, null,
      { mode: "off", role: null, applied: null, tail: null, pending: false }],
  ])("%s", (_name, task, c, deny, role, configured, kcOpen, want) => {
    const s = cageChipState(task, c, deny, role, configured, { kcOpen });
    expect({
      mode: s.mode, role: s.role?.role.name ?? null, applied: s.role ? s.role.applied : null, tail: s.tail, pending: s.pending,
    }).toEqual(want);
  });

  // one case per row of the plan's D7 table (spec/secret-hot-switch-role).
  describe("a role switch while an agent runs", () => {
    const chip = (c: BrokerCounts | null, role: Role | null, kcOpen = 0) =>
      cageChipState(enforce, c, 0, role, role, { kcOpen });
    it("no agent running: the saved role, nothing pending", () => {
      const s = chip(counts({ live: 0 }), maintainer);
      expect([s.role?.role.id, s.pending]).toEqual(["maintainer", false]);
    });
    it("role fully served, as right after a live switch: the saved role, nothing pending", () => {
      const s = chip(counts({ live: 2 }), maintainer);
      expect([s.role?.role.id, s.role?.applied, s.pending, s.pendingWhy]).toEqual(["maintainer", true, false, null]);
    });
    it("secrets some agent has no slot for: restart to apply, naming them", () => {
      const s = chip(counts({ pending: ["openai"], serving: ["gh-review"] }), reviewer);
      expect([s.role?.role.id, s.pending, s.pendingWhy, s.pendingSecrets]).toEqual(["reviewer", true, "secrets", ["openai"]]);
      expect(s.pendingNote).toEqual({ kind: "restart", live: 1, secrets: ["openai"], some: [], partial: true });
    });
    it("a secret one agent uses and another waits for: live in part, never read as no secrets", () => {
      const s = chip(counts({ live: 2, pending: ["gh-review", "openai"], serving: ["gh-review", "openai"] }), reviewer);
      expect(s.pendingWhy).toBe("secrets");
      expect(s.pendingNote).toEqual({ kind: "restart", live: 2, secrets: [], some: ["gh-review", "openai"], partial: false });
    });
    it("just saved, counts still from the old role: its ids never read as pending", () => {
      const s = chip(counts({ pending: ["openai"], serving: ["gh-review"] }), maintainer);
      expect([s.pending, s.pendingWhy, s.pendingSecrets]).toEqual([false, null, []]);
    });
    it("just saved onto a role sharing an id with the old one: no no-secrets banner for a poll", () => {
      // old role {gh-review, openai}, new {gh-review}: the old reply's
      // gh-review is pending and openai serving, which would read as the new
      // role having nothing live.
      const narrow: Role = { ...reviewer, id: "narrow", secrets: ["gh-review"] };
      const s = chip(counts({ pending: ["gh-review"], serving: ["openai"] }), narrow);
      expect([s.pending, s.pendingWhy]).toEqual([false, null]);
      // the re-poll for the new role draws it.
      expect(chip(counts({ role: "narrow", pending: ["gh-review"] }), narrow).pendingWhy).toBe("role");
    });
    it("a role secret the broker cannot deliver does not stop the role banner", () => {
      const s = chip(counts({ pending: ["gh-review"] }), reviewer);
      expect(s.pendingWhy).toBe("role");
    });
    it("an agent with no broker, role now has secrets: the whole role waits", () => {
      const s = chip(counts({ pending: ["gh-review", "openai"] }), reviewer);
      expect([s.role?.role.id, s.pending, s.pendingWhy, s.pendingNote]).toEqual(["reviewer", true, "role", null]);
    });
    it("switched to No secrets with a brokered agent running: no role part, its counts stay in the tail", () => {
      const s = chip(counts({ blocked: 2, suspicious: 1 }), null);
      expect([s.role, s.pending, s.tail]).toEqual([null, false, { kind: "suspicious", count: 1 }]);
      expect(chip(counts({ blocked: 2 }), null).tail).toEqual({ kind: "blocked", count: 2 });
    });
    it("a Keychain block the agent predates: unchanged, still pending", () => {
      const s = chip(counts(), reviewer, 1);
      expect([s.role?.role.id, s.pendingWhy]).toEqual(["reviewer", "keychain"]);
    });
    it("role set but cannot apply: struck through, never pending", () => {
      const s = cageChipState(off, counts({ pending: ["gh-review"], blocked: 3 }), 0, null, reviewer, { kcOpen: null });
      expect([s.role?.role.id, s.role?.applied, s.pending, s.tail]).toEqual(["reviewer", false, false, null]);
    });
  });

  it("an unknown Keychain answer is never pending", () => {
    expect(cageChipState(enforce, null, 0, null, null, { kcOpen: null }).pending).toBe(false);
  });

  it("broker counts left over from before the poll stopped do not count", () => {
    const s = cageChipState(off, counts({ blocked: 3, suspicious: 2 }), 0, null, null, { kcOpen: 0 });
    expect(s.tail).toBeNull();
  });

  it("an off cage ignores a stale deny total", () => {
    expect(cageChipState(off, null, 7, null, null, { kcOpen: null }).tail).toBeNull();
  });

  describe("role shells", () => {
    const opts = (shells: (BrokerCounts | null)[]) => ({ kcOpen: null, shells });
    it("a background shell's suspicious row reaches an uncaged task's tail", () => {
      expect(cageChipState(off, null, 0, null, null, opts([null, counts({ suspicious: 2 })])).tail)
        .toEqual({ kind: "suspicious", count: 2 });
    });
    it("shell blocks add to the cage's and the agent's", () => {
      expect(cageChipState(enforce, counts({ blocked: 1 }), 2, reviewer, reviewer, opts([counts({ blocked: 4 })])).tail)
        .toEqual({ kind: "blocked", count: 7 });
    });
    it("agent and shell suspicious rows sum, and outrank a pause", () => {
      expect(cageChipState(enforce, counts({ suspicious: 1, paused: true }), 0, reviewer, reviewer, opts([counts({ suspicious: 1 })])).tail)
        .toEqual({ kind: "suspicious", count: 2 });
    });
    it("Monitor's accesses still win over shell blocks, which show once it is quiet", () => {
      expect(cageChipState(monitor, null, 5, null, null, opts([counts({ blocked: 2 })])).tail).toEqual({ kind: "accesses", count: 5 });
      expect(cageChipState(monitor, null, 0, null, null, opts([counts({ blocked: 2 })])).tail).toEqual({ kind: "blocked", count: 2 });
    });
  });
});
