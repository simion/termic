// @vitest-environment happy-dom
//
// The All files search field matches the whole file list, which on a large
// repo is a 100 ms+ pass. It must run once when typing pauses, never once per
// keystroke, while the field itself and clearing stay instant, and Enter
// typed before the pause opens the hit for what is in the field NOW.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const FILES = [
  "src/store/usageUnknownDismissed.ts",
  "src/components/task/RightPanel.tsx",
  "docs/README.md",
];
vi.mock("@/lib/ipc", () => ({ taskListFilesForFinder: vi.fn(() => Promise.resolve(FILES)) }));

const openPreviewTab = vi.fn();
vi.mock("@/store/app", () => ({
  useApp: { getState: () => ({ tabs: {}, openPreviewTab, persistTab: vi.fn(), setActiveTabId: vi.fn() }) },
}));

// Count the matching passes, keep the real matcher.
const passes: string[] = [];
vi.mock("@/lib/fileSearch", async (importActual) => {
  const real = await importActual<typeof import("@/lib/fileSearch")>();
  return {
    ...real,
    searchMarks: (...args: Parameters<typeof real.searchMarks>) => {
      passes.push(args[1]);
      return real.searchMarks(...args);
    },
  };
});

import { act, createElement, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FileSearchContext, SEARCH_SETTLE_MS } from "@/lib/fileSearch";
import { FileSearch } from "./FileSearch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Stands in for the tree: shows which paths the marks call direct hits. */
function Probe() {
  const marks = useContext(FileSearchContext);
  return createElement("div", { "data-testid": "probe" }, marks ? [...marks.hits.keys()].sort().join(",") : "none");
}

let root: Root;
let host: HTMLElement;
const input = () => host.querySelector<HTMLInputElement>('[data-testid="file-search-input"]')!;
const hits = () => host.querySelector('[data-testid="probe"]')!.textContent;

/** Types like a user: React's onChange listens for `input` with the value set
 *  through the native setter. */
function type(value: string) {
  act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  passes.length = 0;
  openPreviewTab.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(createElement(FileSearch, { taskId: "t1", reloadToken: 0, children: createElement(Probe) })); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("FileSearch: matching waits for a pause in typing", () => {
  it("matches once for a burst of keystrokes, with the final query", async () => {
    type("u");
    await wait(0); // the file list arrives
    for (const q of ["uu", "uud", "uudi", "uud"]) {
      type(q);
      await wait(SEARCH_SETTLE_MS / 3);
    }
    expect(input().value).toBe("uud"); // the field kept up with every key
    expect(passes).toEqual([]);
    expect(hits()).toBe("none");

    await wait(SEARCH_SETTLE_MS);
    expect(passes).toEqual(["uud"]);
    expect(hits()).toBe("src/store/usageUnknownDismissed.ts");
  });

  it("clears the marks at once, without waiting out the pause", async () => {
    type("right");
    await wait(SEARCH_SETTLE_MS);
    expect(hits()).toBe("src/components/task/RightPanel.tsx");

    type("");
    expect(hits()).toBe("none");

    // A new first letter does not bring the old query's marks back.
    type("r");
    expect(hits()).toBe("none");
    await wait(SEARCH_SETTLE_MS);
    expect(passes.at(-1)).toBe("r");
  });

  it("Enter before the pause opens the best hit for what is typed now", async () => {
    type("right");
    await wait(SEARCH_SETTLE_MS);
    type("readme");
    act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(openPreviewTab).toHaveBeenCalledWith("t1", expect.objectContaining({ path: "docs/README.md" }));
  });
});
