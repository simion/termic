import { describe, expect, it } from "vitest";
import { toResume } from "./resumeAfterUpdate";

describe("toResume (GH #510)", () => {
  const live = new Set(["a", "b"]);
  it("reopens the running tasks after an update, minus gone ones", () => {
    expect(toResume({ version: "2.5.30", ids: ["a", "gone", "b"], active: "b" }, "2.5.31", live))
      .toEqual({ ids: ["a", "b"], active: "b" });
  });
  it("does nothing on a relaunch of the same version", () => {
    expect(toResume({ version: "2.5.31", ids: ["a"], active: "a" }, "2.5.31", live)).toBeNull();
  });
  it("does nothing with no record or nothing left", () => {
    expect(toResume(null, "2.5.31", live)).toBeNull();
    expect(toResume({ version: "2.5.30", ids: ["gone"], active: "gone" }, "2.5.31", live)).toBeNull();
  });
});
