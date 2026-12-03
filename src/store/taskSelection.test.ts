import { beforeEach, describe, expect, it } from "vitest";
import { selectionWith, useTaskSelection } from "./taskSelection";

const s = () => useTaskSelection.getState();

describe("task selection", () => {
  beforeEach(() => s().clear());

  it("⌘-click starts with the active task and toggles rows in and out", () => {
    s().toggle("p", "b", "a");
    expect(s().ids).toEqual(["a", "b"]);
    s().toggle("p", "c", "a");
    expect(s().ids).toEqual(["a", "b", "c"]);
    s().toggle("p", "b", "a");
    expect(s().ids).toEqual(["a", "c"]);
  });

  it("does not seed when the active task is the row clicked", () => {
    s().toggle("p", "a", "a");
    expect(s().ids).toEqual(["a"]);
  });

  it("empties completely once fewer than two rows would be left", () => {
    s().toggle("p", "b", "a");
    s().toggle("p", "b", "a");
    expect(s()).toMatchObject({ projectId: null, ids: [], anchorId: null });
  });

  it("starts over in another project", () => {
    s().toggle("p", "a");
    s().toggle("p", "b");
    s().toggle("q", "x", "y");
    expect(s()).toMatchObject({ projectId: "q", ids: ["y", "x"] });
  });

  it("⇧-click spans from the anchor in display order, either direction", () => {
    const order = ["a", "b", "c", "d", "e"];
    s().toggle("p", "b");
    s().range("p", "d", order);
    expect(s().ids).toEqual(["b", "c", "d"]);
    // Same anchor, other side.
    s().range("p", "a", order);
    expect(s().ids).toEqual(["a", "b"]);
  });

  it("⇧-click with nothing selected spans from the active task", () => {
    s().range("p", "c", ["a", "b", "c"], "a");
    expect(s().ids).toEqual(["a", "b", "c"]);
  });

  it("selectionWith only answers for a row inside a selection of two or more", () => {
    s().toggle("p", "a");
    expect(selectionWith("a")).toBeNull();
    s().toggle("p", "b");
    expect(selectionWith("a")).toEqual(["a", "b"]);
    expect(selectionWith("z")).toBeNull();
  });

  it("prunes tasks that are gone, and ends at fewer than two", () => {
    s().toggle("p", "b", "a");
    s().toggle("p", "c", "a");
    s().prune(new Set(["a", "c"]));
    expect(s()).toMatchObject({ projectId: "p", ids: ["a", "c"], anchorId: "c" });
    expect(selectionWith("c")).toEqual(["a", "c"]);
    s().prune(new Set(["c"]));
    expect(s()).toMatchObject({ projectId: null, ids: [], anchorId: null });
    expect(selectionWith("c")).toBeNull();
  });

  it("prune keeps the same state when every id is still live", () => {
    s().toggle("p", "b", "a");
    const before = s();
    s().prune(new Set(["a", "b", "x"]));
    expect(s()).toBe(before);
  });
});
