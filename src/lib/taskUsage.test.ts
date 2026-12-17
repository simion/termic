import { beforeEach, describe, expect, it } from "vitest";
import { taskUsage } from "./cliAgentState";
import { useAgentUsage, usageKey } from "@/store/agentUsage";
import { useAgentContext } from "@/store/agentContext";
import type { Task } from "./types";

const task = { id: "t1", cli: "claude" } as unknown as Task;

describe("taskUsage", () => {
  beforeEach(() => {
    useAgentUsage.setState({ byAgent: { [usageKey("claude", null)]: { session: { usedPercent: 40, resetsAt: null }, weekly: null, updatedAt: 5 } as never } });
    useAgentContext.setState({ byTaskAgent: {} });
  });

  it("carries the conversation's context with the plan usage, for the phone's sheet", () => {
    expect(taskUsage(task, [], [])?.context).toBeUndefined();
    useAgentContext.getState().report("t1", "claude", "tab1", { usedTokens: 84_000, windowTokens: 200_000, usedPercent: 42 });
    expect(taskUsage(task, [], [])?.context).toEqual({ used: 42, tokens: 84_000, window: 200_000 });
  });

  it("does not take another task's context", () => {
    useAgentContext.getState().report("t2", "claude", "tab1", { usedTokens: 1, windowTokens: 2, usedPercent: 50 });
    expect(taskUsage(task, [], [])?.context).toBeUndefined();
  });
});
