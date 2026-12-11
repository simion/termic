import { describe, expect, it } from "vitest";
import { pendingBetaSections, slimEntries, stripBetas } from "../../scripts/changelog.mjs";

const MD = `# Changelog

## [2.5.19-beta] - 2026-12-14

Second beta.

### Bug fixes
- fix two

## [2.5.18-beta] - 2026-12-12

First beta.

### Features
- feature one
  wrapped line
### Bug fixes
- fix one

## [2.5.17] - 2026-12-11

Stable.

### Features
- old feature

## [2.5.16-beta] - 2026-12-01

An old, promoted beta.

### Features
- long promoted
`;

describe("beta changelog entries", () => {
  it("never reach Stable: the website and Stable apps read without them", () => {
    const stable = stripBetas(MD);
    expect(stable).not.toMatch(/-beta/);
    expect(stable).toContain("## [2.5.17]");
    expect(stable).toContain("- old feature");
    expect(slimEntries(MD).map(e => e.version)).toEqual(["2.5.17"]);
    expect(slimEntries(MD, { betas: true }).map(e => e.version)).toEqual(["2.5.19-beta", "2.5.18-beta", "2.5.17", "2.5.16-beta"]);
  });

  it("draft the Stable entry: the unpromoted betas' bullets, oldest first, by section", () => {
    expect(Object.fromEntries(pendingBetaSections(MD))).toEqual({
      Features: ["- feature one", "  wrapped line"],
      "Bug fixes": ["- fix one", "- fix two"],
    });
    // Already promoted: nothing pending above the Stable entry.
    expect(pendingBetaSections(stripBetas(MD)).size).toBe(0);
  });
});
