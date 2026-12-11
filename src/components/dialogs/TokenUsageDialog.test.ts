import { describe, expect, it } from "vitest";
import { formatTokens, groupUsage } from "./TokenUsageDialog";
import type { TokenUsageRow } from "@/lib/ipc";

const row = (p: Partial<TokenUsageRow>): TokenUsageRow => ({
  taskId: null, taskName: null, projectName: null, archived: false, folder: "/w",
  agent: "claude", account: null, model: "m", input: 0, output: 0, cacheWrite: 0, cacheRead: 0,
  sessions: 1, lastAt: "", sessionTitle: null, ...p,
});

describe("groupUsage", () => {
  it("groups by task, then folder, biggest first, cache reads left out of the rank", () => {
    const g = groupUsage([
      row({ taskId: "a", taskName: "A", model: "opus", output: 100 }),
      row({ taskId: "a", taskName: "A", model: "haiku", output: 300 }),
      row({ folder: "/tmp/x", input: 50, cacheRead: 1_000_000 }),
      row({ taskId: "b", taskName: "B", cacheWrite: 1000 }),
    ]);
    expect(g.map(x => [x.label, x.total])).toEqual([["B", 1000], ["A", 400], ["/tmp/x", 50]]);
    expect(g[1].rows.map(r => r.model)).toEqual(["haiku", "opus"]);
    expect(g[2].cacheRead).toBe(1_000_000);
  });

  it("splits a folder no task owns by session name", () => {
    const g = groupUsage([
      row({ sessionTitle: "Fix footer", output: 5 }),
      row({ sessionTitle: "Fix footer", output: 5, model: "other" }),
      row({ sessionTitle: "Write docs", output: 1 }),
    ]);
    expect(g.map(x => [x.title, x.total])).toEqual([["Fix footer", 10], ["Write docs", 1]]);
  });
});

describe("formatTokens", () => {
  it("shortens", () => {
    expect([999, 10_400, 2_500_000, 3_100_000_000].map(formatTokens)).toEqual(["999", "10k", "2.5M", "3.1B"]);
  });
});
