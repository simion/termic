import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

// A native smooth scroll whose scroller goes away mid-animation (jump to a
// setting, then open another page) leaves WebKit believing it still scrolls,
// and the app's main thread then waits on the scrolling thread at every
// display refresh. See docs/gotchas.md "No native smooth scrolling".
const src = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = (readdirSync(src, { recursive: true }) as string[])
  .filter(f => /\.(tsx?|css)$/.test(f) && !/\.test\.tsx?$/.test(f));

describe("native smooth scrolling", () => {
  it("is used nowhere in the app", () => {
    const hits = files.filter(f =>
      /behavior:[^,}\n]*["']smooth["']|scroll-behavior:\s*smooth|\bscroll-smooth\b/.test(readFileSync(join(src, f), "utf8")));
    expect(files.length).toBeGreaterThan(300);
    expect(hits).toEqual([]);
  });
});
