import { describe, expect, it } from "vitest";
import { matchAllTerms, matchName, matchPath, wordStarts } from "./nameMatch";

describe("wordStarts", () => {
  it("splits camelCase, PascalCase, separators and digit runs", () => {
    expect(wordStarts("usageUnknownDismissed.ts")).toEqual([0, 5, 12, 22]);
    expect(wordStarts("HTMLParser")).toEqual([0, 4]);
    expect(wordStarts("al_api_2026_11")).toEqual([0, 3, 7, 12]);
    expect(wordStarts("v2beta")).toEqual([0, 1, 2]);
  });
});

describe("matchName", () => {
  it("matches a substring, case-insensitive", () => {
    expect(matchName("README.md", "readme")?.matches).toEqual([0, 1, 2, 3, 4, 5]);
    expect(matchName("usageUnknownDismissed.ts", "known")).not.toBeNull();
  });

  it("does not scatter a term's letters over the name", () => {
    // ⌘P's fallback found r-e-a-D-m-e here; the tree marked the file for it.
    expect(matchName("usageUnknownDismissed.ts", "readme")).toBeNull();
    expect(matchName("usageUnknownDismissed.ts", "usd")).not.toBeNull(); // u, D… is an abbreviation
    expect(matchName("usageUnknownDismissed.ts", "uks")).toBeNull();
  });

  it("matches an abbreviation over word starts, skipping words", () => {
    const n = "usageUnknownDismissed.ts";
    expect(matchName(n, "uud")?.matches).toEqual([0, 5, 12]);
    expect(matchName(n, "usUnDis")?.matches).toEqual([0, 1, 5, 6, 12, 13, 14]);
    expect(matchName(n, "uDis")?.matches).toEqual([0, 12, 13, 14]);
    expect(matchName("alice_login_desktop_browser", "logbro")).not.toBeNull();
  });

  it("ranks a substring above an abbreviation and a word-aligned one above a mid-word one", () => {
    expect(matchName("ud.ts", "ud")!.score).toBeGreaterThan(matchName("usageDismissed.ts", "ud")!.score);
    expect(matchName("a_dms", "dms")!.score).toBeGreaterThan(matchName("adms", "dms")!.score);
  });
});

describe("matchPath", () => {
  it("needs one term in the entry's own name", () => {
    expect(matchPath("docs/ui.md", "docs")).toBeNull();
    expect(matchPath("docs", "docs")?.matches).toEqual([0, 1, 2, 3]);
  });

  it("lets the other terms match a folder above, in any order", () => {
    expect(matchPath("src/components/task/RightPanel.tsx", "task right")?.matches).toEqual([0, 1, 2, 3, 4]);
    expect(matchPath("src/components/task/RightPanel.tsx", "right task")).not.toBeNull();
    expect(matchPath("src/components/task/RightPanel.tsx", "zzz right")).toBeNull();
  });
});

describe("matchAllTerms", () => {
  it("needs every term to match the whole ref", () => {
    const b = "backup/alice_fix1234_empty_stays_empty_2026_11_30";
    expect(matchAllTerms(b, "backup empty")).not.toBeNull();
    expect(matchAllTerms(b, "fix1234")).not.toBeNull();
    expect(matchAllTerms(b, "backup login")).toBeNull();
    expect(matchAllTerms(b, "  ")).toBeNull();
  });
});
