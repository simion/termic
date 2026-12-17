import { describe, it, expect } from "vitest";
import { boardSuggestions, cycleBoardClause, parseBoardQuery } from "@/lib/boardFilter";
import { TODOS_GRAMMAR, todoMatches, todoServerSearch } from "@/lib/todosFilter";
import type { TodoItem } from "@/store/todos";
import type { ForgeIssue, ForgePr } from "@/lib/types";

const issue: TodoItem = {
  id: "p1:issue:12", kind: "issue", projectId: "p1", projectName: "syft", action: "assigned",
  issue: { provider: "github", number: 12, title: "Crash on start", url: "", body: "stack trace here", author: "alice",
    comments: 0, labels: ["bug", "good first issue"], updated_at: "" } as ForgeIssue,
};
const pr: TodoItem = {
  id: "p1:pr:5296", kind: "pr", projectId: "p1", projectName: "syft", action: "open",
  pr: { provider: "github", number: 5296, title: "fix: preserve POSIX paths", url: "", body: "", author: "bob",
    head_ref: "x", cross_repository: true, draft: true, updated_at: "" } as ForgePr,
};
const match = (q: string) => [issue, pr].filter((i) => todoMatches(i, parseBoardQuery(q, TODOS_GRAMMAR))).map((i) => i.id);

describe("todos filter", () => {
  it("matches free text on title, number, author, label, project and body", () => {
    expect(match("posix")).toEqual(["p1:pr:5296"]);
    expect(match("#5296")).toEqual(["p1:pr:5296"]);
    expect(match("52")).toEqual(["p1:pr:5296"]);
    expect(match("alice")).toEqual(["p1:issue:12"]);
    expect(match("trace")).toEqual(["p1:issue:12"]);
    expect(match("syft")).toHaveLength(2);
    expect(match("-crash")).toEqual(["p1:pr:5296"]);
  });

  it("matches qualifiers, aliases, ORs and negation", () => {
    expect(match("is:pr")).toEqual(["p1:pr:5296"]);
    expect(match("type:issue")).toEqual(["p1:issue:12"]);
    expect(match("-is:draft")).toEqual(["p1:issue:12"]);
    expect(match("role:none")).toEqual(["p1:pr:5296"]);
    expect(match("role:assigned,none")).toHaveLength(2);
    expect(match('label:"good first issue"')).toEqual(["p1:issue:12"]);
    expect(match("author:BOB")).toEqual(["p1:pr:5296"]);
    expect(match("repo:syft is:issue")).toEqual(["p1:issue:12"]);
    expect(parseBoardQuery("agent:x", TODOS_GRAMMAR).unknownKeys).toEqual(["agent"]);
  });

  it("sends only positive free text to the forge, and nothing for one character", () => {
    const s = (q: string) => todoServerSearch(parseBoardQuery(q, TODOS_GRAMMAR));
    expect(s("#5296 is:pr -draft label:bug")).toBe("5296");
    expect(s("posix dpkg")).toBe("posix dpkg");
    expect(s("x is:pr")).toBe("");
    expect(s("author:bob")).toBe("");
  });

  it("completes and cycles with its own keys", () => {
    expect(boardSuggestions("ro", () => [], 8, TODOS_GRAMMAR).map((s) => s.label)).toEqual(["role:"]);
    expect(boardSuggestions("is:d", () => [], 8, TODOS_GRAMMAR).map((s) => s.label)).toEqual(["draft"]);
    expect(boardSuggestions("author:b", (k) => (k === "author" ? ["bob", "alice"] : []), 8, TODOS_GRAMMAR)[0].label).toBe("bob");
    expect(cycleBoardClause("posix", "is", "pr", TODOS_GRAMMAR)).toBe("posix is:pr");
    expect(cycleBoardClause("posix is:pr", "is", "pr", TODOS_GRAMMAR)).toBe("posix -is:pr");
  });
});
