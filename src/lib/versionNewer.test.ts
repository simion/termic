import { describe, it, expect } from "vitest";
import { newer } from "../../scripts/version-newer.mjs";

describe("which version the Beta channel should offer", () => {
  it("orders a beta between the Stable before it and its own Stable", () => {
    expect(newer("2.6.5-beta", "2.6.4")).toBe(true);
    expect(newer("2.6.5", "2.6.5-beta")).toBe(true);
    expect(newer("2.6.4", "2.6.5-beta")).toBe(false);
    expect(newer("2.6.5-beta", "2.6.5-beta")).toBe(false);
    expect(newer("2.10.0", "2.9.9")).toBe(true);
  });
  it("is newer than nothing", () => expect(newer("2.6.4", "")).toBe(true));
});
