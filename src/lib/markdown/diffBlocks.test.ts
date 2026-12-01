// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { changedRanges, lineChunks, mapLine, tintBlocks } from "./diffBlocks";

const before = ["# Title", "", "kept one", "", "old para", "", "kept two", ""].join("\n");
const after = ["# Title", "", "kept one", "", "new para", "", "kept two", "", "added", ""].join("\n");

describe("lineChunks", () => {
  it("finds a changed line and an appended one, on the right lines of each side", () => {
    const chunks = lineChunks(before, after);
    expect(changedRanges(chunks, "a")).toEqual([{ startLine: 5, endLine: 5 }]);
    // the appended paragraph brings its blank separator with it: lines 8-9
    expect(changedRanges(chunks, "b")).toEqual([{ startLine: 5, endLine: 5 }, { startLine: 8, endLine: 9 }]);
  });

  it("is empty for identical texts", () => {
    expect(lineChunks(before, before)).toEqual([]);
  });

  it("gives a pure deletion no lines on the right", () => {
    const chunks = lineChunks("a\nb\nc\n", "a\nc\n");
    expect(changedRanges(chunks, "a")).toEqual([{ startLine: 2, endLine: 2 }]);
    expect(changedRanges(chunks, "b")).toEqual([]);
  });
});

describe("mapLine", () => {
  it("carries the offset of an insertion above, and lands inside a changed region", () => {
    const chunks = lineChunks("a\nb\nc\n", "x\ny\na\nb\nc\n");
    expect(mapLine(chunks, 1, "a")).toBe(3);
    expect(mapLine(chunks, 3, "a")).toBe(5);
    expect(mapLine(chunks, 5, "b")).toBe(3);
    // a line of the inserted region maps to where it would sit on the left
    expect(mapLine(chunks, 2, "b")).toBe(1);
  });

  it("is the identity with nothing changed", () => {
    expect(mapLine([], 7, "a")).toBe(7);
  });
});

describe("tintBlocks", () => {
  const dom = () => {
    const host = document.createElement("div");
    host.innerHTML = [
      '<h1 data-src-line="1">Title</h1>',
      '<p data-src-line="3">kept</p>',
      '<ul data-src-line="5" data-src-end="7"><li data-src-line="5">one</li><li data-src-line="6">two</li><li data-src-line="7">three</li></ul>',
    ].join("");
    return host;
  };

  it("tints the innermost changed block only, not the list around it", () => {
    const host = dom();
    tintBlocks(host, [{ startLine: 6, endLine: 6 }], "md-diff-ins");
    const tinted = Array.from(host.querySelectorAll(".md-diff-ins")).map(e => e.textContent);
    expect(tinted).toEqual(["two"]);
  });

  it("takes the tint off a block that no longer changed", () => {
    const host = dom();
    tintBlocks(host, [{ startLine: 3, endLine: 3 }], "md-diff-ins");
    expect(host.querySelector("p")!.classList.contains("md-diff-ins")).toBe(true);
    tintBlocks(host, [{ startLine: 1, endLine: 1 }], "md-diff-ins");
    expect(host.querySelector("p")!.classList.contains("md-diff-ins")).toBe(false);
    expect(host.querySelector("h1")!.classList.contains("md-diff-ins")).toBe(true);
  });
});
