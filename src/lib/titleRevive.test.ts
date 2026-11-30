import { describe, expect, it } from "vitest";
import { TITLE_REVIVE_MS, TitleRevive } from "./titleRevive";

describe("TitleRevive", () => {
  it("revives once when the title spins past the done", () => {
    const r = new TitleRevive();
    r.done();
    expect(r.busy(1000)).toBe(false);
    expect(r.busy(1000 + TITLE_REVIVE_MS - 1)).toBe(false);
    expect(r.busy(1000 + TITLE_REVIVE_MS)).toBe(true);
    expect(r.busy(1000 + TITLE_REVIVE_MS * 2)).toBe(false);
  });
  it("ignores a flicker: an idle title starts the count over", () => {
    const r = new TitleRevive();
    r.done();
    r.busy(1000);
    expect(r.idle()).toBe(false);
    expect(r.busy(1000 + TITLE_REVIVE_MS)).toBe(false);
  });
  it("does nothing before a hook done, or once a hook reports work", () => {
    const r = new TitleRevive();
    r.busy(1);
    expect(r.busy(1 + TITLE_REVIVE_MS)).toBe(false);
    r.done(); r.busy(10_000); r.reset();
    expect(r.busy(10_000 + TITLE_REVIVE_MS)).toBe(false);
  });
  it("ends only a turn the title opened", () => {
    const r = new TitleRevive();
    r.done(); r.busy(1); r.busy(1 + TITLE_REVIVE_MS);
    expect(r.idle()).toBe(true);
    expect(r.idle()).toBe(false);
  });
});
