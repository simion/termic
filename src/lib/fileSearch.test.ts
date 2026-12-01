import { describe, expect, it } from "vitest";
import { orderForSearch, searchMarks } from "./fileSearch";
import type { FileEntry } from "./types";

const files = [
  "README.md",
  "src/components/task/FileTree.tsx",
  "src/components/task/RightPanel.tsx",
  "src/lib/fileSearch.ts",
  "docs/ui.md",
];

describe("searchMarks", () => {
  it("is null for an empty or blank query", () => {
    expect(searchMarks(files, "")).toBeNull();
    expect(searchMarks(files, "   ")).toBeNull();
  });

  it("marks a file hit directly and every folder above it as holding one", () => {
    const m = searchMarks(files, "filetree")!;
    expect([...m.hits.keys()]).toEqual(["src/components/task/FileTree.tsx"]);
    expect([...m.within].sort()).toEqual(["src", "src/components", "src/components/task"]);
    expect(m.best).toBe("src/components/task/FileTree.tsx");
  });

  it("gives a match that ends in a folder name to the folder, not to the files below", () => {
    const m = searchMarks(files, "docs")!;
    expect(m.hits.has("docs")).toBe(true);
    expect(m.hits.has("docs/ui.md")).toBe(false);
    expect(m.within.has("docs")).toBe(false);
  });

  it("matches across folders with space-separated terms, like ⌘P", () => {
    const m = searchMarks(files, "task right")!;
    expect([...m.hits.keys()]).toEqual(["src/components/task/RightPanel.tsx"]);
  });

  it("carries the matched indexes into the entry's own name", () => {
    const m = searchMarks(["docs/ui.md"], "ui")!;
    expect(m.hits.get("docs/ui.md")).toEqual([0, 1]);
  });

  it("finds nothing and marks nothing for a query no path matches", () => {
    const m = searchMarks(files, "zzzq")!;
    expect(m.hits.size).toBe(0);
    expect(m.within.size).toBe(0);
    expect(m.best).toBeNull();
  });
});

describe("orderForSearch", () => {
  const level: FileEntry[] = [
    { name: "a", is_dir: true },
    { name: "b.ts", is_dir: false },
    { name: "c", is_dir: true },
    { name: "d.ts", is_dir: false },
  ] as FileEntry[];

  it("returns the same array without marks", () => {
    expect(orderForSearch(level, "", null)).toBe(level);
  });

  it("moves hits and folders holding hits up, keeping both groups in order", () => {
    const m = searchMarks(["a/x.ts", "c/y.ts", "d.ts", "b.ts"], "d.ts")!;
    expect(orderForSearch(level, "", m).map(e => e.name)).toEqual(["d.ts", "a", "b.ts", "c"]);
    const m2 = searchMarks(["a/x.ts", "c/y.ts", "d.ts", "b.ts"], "y.ts")!;
    expect(orderForSearch(level, "", m2).map(e => e.name)).toEqual(["c", "a", "b.ts", "d.ts"]);
  });

  it("returns the listing unchanged when nothing on the level is marked", () => {
    const m = searchMarks(["z/q.ts"], "q.ts")!;
    expect(orderForSearch(level, "", m)).toBe(level);
  });
});

describe("searchMarks, strict matching", () => {
  it("does not mark a file whose letters only scatter over the query", () => {
    const m = searchMarks(["perf/README.md", "src/store/usageUnknownDismissed.ts", "src/lib/x.ts"], "readme")!;
    expect([...m.hits.keys()]).toEqual(["perf/README.md"]);
    expect([...m.within]).toEqual(["perf"]);
  });

  it("marks a camelCase abbreviation", () => {
    const m = searchMarks(["src/store/usageUnknownDismissed.ts"], "uud")!;
    expect(m.hits.get("src/store/usageUnknownDismissed.ts")).toEqual([0, 5, 12]);
  });
});
