import { describe, it, expect, beforeEach } from "vitest";
import { mustMoveAfterRelink, offerToBanner, shortDir, setAgentCwd, getAgentCwd, forgetAgentCwd, tabMayOfferRelink, leavesWorktreeBehind } from "@/lib/worktreeRelink";
import { isSubagentWorktree, taskCanRelink } from "@/components/sidebar/LinkWorktreeMenu";
import { useApp } from "@/store/app";
import type { Tab, Task } from "@/lib/types";

describe("offerToBanner", () => {
  const free = { kind: "free", path: "/r/app/.claude/worktrees/su1", branch: "ju_su1", main_checkout: false } as const;

  it("asks about a free worktree, carrying whether a resume brought it", () => {
    expect(offerToBanner(free, {}, false)).toEqual({
      kind: "free", path: free.path, branch: "ju_su1", mainCheckout: false, resume: false,
    });
    expect(offerToBanner(free, {}, true)).toMatchObject({ resume: true });
  });

  it("stays quiet about a worktree the user said Not now to, for this task only", () => {
    expect(offerToBanner(free, { dismissed_worktree_offers: [free.path] }, false)).toBeNull();
    expect(offerToBanner(free, { dismissed_worktree_offers: ["/r/app/.claude/worktrees/other"] }, false)).not.toBeNull();
    const held = { kind: "held", path: free.path, task_id: "t2", task_name: "Feature" } as const;
    expect(offerToBanner(held, { dismissed_worktree_offers: [free.path] }, false)).toBeNull();
  });

  it("points at the task that already holds the worktree", () => {
    expect(offerToBanner({ kind: "held", path: "/w", task_id: "t2", task_name: "Feature" }, {}, false))
      .toEqual({ kind: "held-path", path: "/w", taskId: "t2", taskName: "Feature" });
  });

  it("has nothing to say for the same place or a directory outside the repo", () => {
    expect(offerToBanner({ kind: "none" }, {}, false)).toBeNull();
    expect(offerToBanner({ kind: "foreign" }, {}, true)).toBeNull();
  });
});

describe("after a relink", () => {
  it("keeps an agent that already works in the new place, and moves one that does not", () => {
    const main = "/r/app", su1 = "/r/app/.claude/worktrees/su1";
    // The EnterWorktree case: claude is in the worktree (or below it).
    expect(mustMoveAfterRelink(`${su1}/src`, su1, main)).toBe(false);
    // The /resume case: the process never left the old checkout.
    expect(mustMoveAfterRelink(main, su1, main)).toBe(true);
    // Back to the main checkout from a worktree INSIDE it: the agent is below
    // the new path but still in the old worktree, so it has to move.
    expect(mustMoveAfterRelink(su1, main, su1)).toBe(true);
    // ...whereas one that already went back (ExitWorktree) stays.
    expect(mustMoveAfterRelink(`${main}/src`, main, su1)).toBe(false);
    // A worktree outside the main checkout, moving back: plainly elsewhere.
    expect(mustMoveAfterRelink("/t/tasks/app/feat", main, "/t/tasks/app/feat")).toBe(true);
  });

  it("remembers each tab's cwd until the tab forgets it", () => {
    setAgentCwd("tab-1", "/a");
    expect(getAgentCwd("tab-1")).toBe("/a");
    forgetAgentCwd("tab-1");
    expect(getAgentCwd("tab-1")).toBeUndefined();
  });

  it("names a worktree by its last segment", () => {
    expect(shortDir("/r/app/.claude/worktrees/su1/")).toBe("su1");
  });
});

describe("the task menu's Link to worktree", () => {
  it("leaves claude's subagent worktrees out", () => {
    expect(isSubagentWorktree("/r/app/.claude/worktrees/agent-a80b28c3")).toBe(true);
    expect(isSubagentWorktree("/r/app/.claude/worktrees/su2681")).toBe(false);
    expect(isSubagentWorktree("/t/tasks/app/agent-thing")).toBe(false);
  });

  it("is offered on a git, single-repo claude task only", () => {
    const git = { non_git: false };
    expect(taskCanRelink({ cli: "claude" }, git)).toBe(true);
    expect(taskCanRelink({ cli: "codex", persisted_tabs: [{ id: "x", cli: "claude" }] }, git)).toBe(true);
    expect(taskCanRelink({ cli: "codex" }, git)).toBe(false);
    expect(taskCanRelink({ cli: "claude" }, { non_git: true })).toBe(false);
    // A server project's worktrees are on that box, and so is its task record.
    expect(taskCanRelink({ cli: "claude" }, { non_git: false, server: "box" })).toBe(false);
    expect(taskCanRelink({ cli: "claude", composition: [{} as never] }, git)).toBe(false);
    expect(taskCanRelink({ cli: "claude" }, undefined)).toBe(false);
  });
});

describe("applyTaskRecord", () => {
  const base = {
    id: "t1", project_id: "p1", name: "SU-1", branch: "develop", base_branch: "develop",
    path: "/r/app", cli: "claude", port: 0, created: "", archived: false, is_main_checkout: true,
    has_resumable_history: true, pr_number: 7, persisted_tabs: [{ id: "tab", cli: "claude", session_id: "s-new" }],
  } as unknown as Task;
  beforeEach(() => useApp.setState({ tasks: [base] }));

  it("takes where the task points and drops the old PR, keeping fields it did not rewrite", () => {
    // The returned record carries an OLDER session id: an optimistic write
    // still in flight must not be reverted by it.
    const fromRust = {
      ...base, path: "/r/app/.claude/worktrees/su1", branch: "ju_su1", is_main_checkout: false,
      has_resumable_history: false, pr_number: null,
      persisted_tabs: [{ id: "tab", cli: "claude", session_id: "s-old" }],
    } as unknown as Task;
    useApp.getState().applyTaskRecord(fromRust);
    const t = useApp.getState().tasks[0];
    expect(t.path).toBe("/r/app/.claude/worktrees/su1");
    expect(t.branch).toBe("ju_su1");
    expect(t.is_main_checkout).toBe(false);
    expect(t.pr_number).toBeNull();
    expect(t.persisted_tabs?.[0].session_id).toBe("s-new");
  });

  it("writes nothing for an unchanged record (bear trap 8)", () => {
    const before = useApp.getState().tasks;
    useApp.getState().applyTaskRecord({ ...base });
    expect(useApp.getState().tasks).toBe(before);
  });
});

describe("tabMayOfferRelink", () => {
  const agent = (id: string, is_default = false, cli = "claude") =>
    ({ id, type: "terminal", cli, is_default }) as unknown as Tab;
  const shell = (id: string) => ({ id, type: "terminal", cli: "shell" }) as unknown as Tab;
  const diff = (id: string) => ({ id, type: "diff" }) as unknown as Tab;

  it("lets the default tab ask, however many agent tabs the task runs", () => {
    const tabs = [agent("d", true), ...Array.from({ length: 7 }, (_, i) => agent(`a${i}`))];
    expect(tabMayOfferRelink("d", tabs)).toBe(true);
  });

  it("keeps every other agent tab of a several-agent task quiet", () => {
    const tabs = [agent("d", true), agent("a1"), agent("a2", false, "codex")];
    expect(tabMayOfferRelink("a1", tabs)).toBe(false);
    expect(tabMayOfferRelink("a2", tabs)).toBe(false);
    // No default tab at all (it was closed): still only a lone agent asks.
    expect(tabMayOfferRelink("a1", [agent("a1"), agent("a2")])).toBe(false);
  });

  it("lets the only agent tab ask, with shells and other tabs beside it", () => {
    expect(tabMayOfferRelink("a1", [agent("a1"), shell("s"), diff("x")])).toBe(true);
  });

  it("does not let a tab that is no agent tab, or not in the task, ask", () => {
    expect(tabMayOfferRelink("s", [agent("a1"), shell("s")])).toBe(false);
    expect(tabMayOfferRelink("gone", [agent("a1", true)])).toBe(false);
  });
});

describe("leavesWorktreeBehind", () => {
  it("names only a worktree Termic cut, which nothing removes after a relink away", () => {
    expect(leavesWorktreeBehind({ is_main_checkout: false, checkout_existing: false })).toBe(true);
    expect(leavesWorktreeBehind({ is_main_checkout: false })).toBe(true);
    // claude's own worktree the task was linked into, and the main checkout.
    expect(leavesWorktreeBehind({ is_main_checkout: false, checkout_existing: true })).toBe(false);
    expect(leavesWorktreeBehind({ is_main_checkout: true })).toBe(false);
  });
});
