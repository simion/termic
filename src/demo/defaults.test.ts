// The browser demo answers every IPC command it has no showcase handler for
// from generated/defaults.json. This keeps that file in step with src/: a new
// `invoke<T>("cmd")`, or a changed T, fails here until the file is rebuilt
// with `node scripts/demo/gen-defaults.mjs`, so the demo on termic.dev never
// silently falls behind the app.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs build script, no types
import { generate } from "../../scripts/demo/gen-defaults.mjs";

describe("demo IPC defaults", () => {
  it("cover every invoke in src/ with its current type", () => {
    const committed = readFileSync(path.resolve(__dirname, "generated/defaults.json"), "utf8");
    expect(generate()).toBe(committed);
  }, 120_000);
});
