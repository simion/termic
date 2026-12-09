import { describe, it, expect } from "vitest";
import { sameJson, shareArray } from "./structuralShare";

const key = (t: { id: string }) => t.id;

describe("sameJson", () => {
  it("compares plain JSON by value", () => {
    expect(sameJson({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameJson({ a: 1, c: 2 }, { a: 1, b: 2 })).toBe(false);
    expect(sameJson([1], { 0: 1 })).toBe(false);
    expect(sameJson({ a: "1" }, { a: 1 })).toBe(false);
  });
});

describe("shareArray", () => {
  it("returns the previous array when a refetch changed nothing", () => {
    const prev = [{ id: "a", n: 1 }, { id: "b", n: [2] }];
    const next = JSON.parse(JSON.stringify(prev));
    expect(shareArray(prev, next, key)).toBe(prev);
  });

  it("keeps unchanged items and takes changed, new and reordered ones", () => {
    const a = { id: "a", n: 1 }, b = { id: "b", n: 2 };
    const out = shareArray([a, b], [{ id: "b", n: 3 }, { id: "a", n: 1 }, { id: "c", n: 0 }], key);
    expect(out[0]).toEqual({ id: "b", n: 3 });
    expect(out[1]).toBe(a);
    expect(out[2]).toEqual({ id: "c", n: 0 });

    const swapped = shareArray([a, b], [{ ...b }, { ...a }], key);
    expect(swapped).not.toBe([a, b]);
    expect(swapped[0]).toBe(b);
    expect(swapped[1]).toBe(a);
  });

  it("notices a removal", () => {
    const prev = [{ id: "a" }, { id: "b" }];
    const out = shareArray(prev, [{ id: "a" }], key);
    expect(out).not.toBe(prev);
    expect(out).toEqual([{ id: "a" }]);
  });
});
