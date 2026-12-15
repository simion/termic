// @vitest-environment happy-dom
import { describe, expect, it, beforeEach } from "vitest";
import { taskLabel, taskLabelIsBranch, taskLabelParts, isPlaceholderName } from "./taskLabel";
import { usePrefs } from "@/store/prefs";

const worktree  = { name: "fix the login bug", branch: "feature/login-bug" };
const untouched = { name: "feature/login-bug", branch: "feature/login-bug" };
const repoRoot  = { name: "run in repo", branch: "main", is_main_checkout: true };
const noBranch  = { name: "notes" };

describe("taskLabel", () => {
  it("keeps the typed name while the pref is off", () => {
    expect(taskLabel(worktree, false)).toBe("fix the login bug");
    expect(taskLabelIsBranch(worktree, false)).toBe(false);
  });

  it("swaps in the branch once the pref is on", () => {
    expect(taskLabel(worktree, true)).toBe("feature/login-bug");
    expect(taskLabelIsBranch(worktree, true)).toBe(true);
  });

  it("falls back to the name on a detached HEAD", () => {
    // task_open_repo records the literal "HEAD" for a detached main checkout,
    // and a row reading "HEAD" names nothing.
    expect(taskLabel({ name: "spike", branch: "HEAD" }, true)).toBe("spike");
    expect(taskLabelIsBranch({ name: "spike", branch: "HEAD" }, true)).toBe(false);
  });

  it("falls back to the name for a task with no branch", () => {
    // "Before the branch exists, nothing changes" (GH #260): a plain-folder
    // task stores "" and must never render as an empty row.
    expect(taskLabel(noBranch, true)).toBe("notes");
    expect(taskLabel({ name: "notes", branch: "" }, true)).toBe("notes");
  });

  it("leaves a main checkout alone even though it has one", () => {
    // "Run in repo" tasks carry the shared checkout's HEAD, which is "main" in
    // every project and moves under the task on any `git checkout`. Relabelling
    // them would turn every project's repo-root row into the same word.
    expect(taskLabel(repoRoot, true)).toBe("run in repo");
    expect(taskLabelIsBranch(repoRoot, true)).toBe(false);
  });

  it("reports no swap when the name already IS the branch", () => {
    // The breadcrumb and the sidebar both collapse "<branch> on <branch>" off
    // this, so it has to stay false rather than "technically the branch".
    expect(taskLabel(untouched, true)).toBe("feature/login-bug");
    expect(taskLabelIsBranch(untouched, true)).toBe(false);
  });
});

describe("taskLabelParts", () => {
  it("splits a branch label at its last slash", () => {
    expect(taskLabelParts(worktree, true)).toEqual({ prefix: "feature/", leaf: "login-bug" });
    expect(taskLabelParts({ name: "x", branch: "alice/feature/login" }, true))
      .toEqual({ prefix: "alice/feature/", leaf: "login" });
  });

  it("splits a typed name that already IS the branch, pref on or off", () => {
    expect(taskLabelParts(untouched, false)).toEqual({ prefix: "feature/", leaf: "login-bug" });
    expect(taskLabelParts(untouched, true)).toEqual({ prefix: "feature/", leaf: "login-bug" });
  });

  it("leaves a typed name alone, slash or not", () => {
    expect(taskLabelParts(worktree, false)).toEqual({ prefix: "", leaf: "fix the login bug" });
    expect(taskLabelParts({ name: "fix a/b test", branch: "fix-ab" }, false))
      .toEqual({ prefix: "", leaf: "fix a/b test" });
  });

  it("never splits a main checkout, even one named like a branch", () => {
    const named = { name: "feature/x", branch: "feature/x", is_main_checkout: true };
    expect(taskLabelParts(named, true)).toEqual({ prefix: "", leaf: "feature/x" });
  });

  it("keeps a branch with no slash, or nothing after one, whole", () => {
    expect(taskLabelParts({ name: "develop", branch: "develop" }, true)).toEqual({ prefix: "", leaf: "develop" });
    expect(taskLabelParts({ name: "x", branch: "odd/" }, true)).toEqual({ prefix: "", leaf: "odd/" });
    expect(taskLabelParts({ name: "x", branch: "/odd" }, true)).toEqual({ prefix: "", leaf: "/odd" });
  });
});

describe("the useBranchAsTaskName pref", () => {
  beforeEach(() => {
    localStorage.clear();
    usePrefs.setState({ useBranchAsTaskName: false });
  });

  it("is off by default", () => {
    expect(usePrefs.getState().useBranchAsTaskName).toBe(false);
  });

  it("persists so it survives a relaunch", () => {
    usePrefs.getState().setUseBranchAsTaskName(true);
    expect(usePrefs.getState().useBranchAsTaskName).toBe(true);
    expect(localStorage.getItem("useBranchAsTaskName")).toBe("1");
    usePrefs.getState().setUseBranchAsTaskName(false);
    expect(localStorage.getItem("useBranchAsTaskName")).toBe("0");
  });
});

describe("a task nobody named yet (#512)", () => {
  const unnamed = { name: "claude-2", branch: "claude-2", cli: "claude", auto_name: true };
  it("reads New task until it has a name", () => {
    expect(taskLabel(unnamed, false)).toBe("New task");
    expect(taskLabel({ ...unnamed, name: "Fix login redirect" }, false)).toBe("Fix login redirect");
    // Typed by the user, even when it looks like a placeholder.
    expect(taskLabel({ ...unnamed, auto_name: false }, false)).toBe("claude-2");
  });
  it("still shows the branch when the branch pref is on, and is not called relabelled for it", () => {
    expect(taskLabel(unnamed, true)).toBe("claude-2");
    expect(taskLabelIsBranch(unnamed, false)).toBe(false);
  });
  it("matches only the agent's own placeholder shapes", () => {
    for (const n of ["claude", "claude-1", "claude-12"]) expect(isPlaceholderName(n, "claude")).toBe(true);
    for (const n of ["claude-01", "claude-", "claude-x", "codex-1", "login"]) expect(isPlaceholderName(n, "claude")).toBe(false);
    expect(isPlaceholderName("terminal-1", "shell")).toBe(false);
  });
});
