import { describe, expect, it, vi } from "vitest";
import { keepPaletteFocus } from "./paletteFocus";

const leave = (inside: string | null) => ({
  target: { closest: (sel: string) => (inside && sel.includes(inside) ? {} : null) } as unknown as EventTarget,
  preventDefault: vi.fn(),
});

describe("keepPaletteFocus", () => {
  it("stays open and takes focus back when an editor behind it focuses itself", () => {
    const e = leave(null), input = { focus: vi.fn() };
    keepPaletteFocus(e, true, input as unknown as HTMLElement);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(input.focus).toHaveBeenCalled();
  });

  it("leaves focus to a dialog opened over it, and to anything once it is closing", () => {
    for (const [inside, open] of [["alertdialog", true], ['"dialog"', true], [null, false]] as const) {
      const e = leave(inside), input = { focus: vi.fn() };
      keepPaletteFocus(e, open, input as unknown as HTMLElement);
      expect(e.preventDefault).not.toHaveBeenCalled();
      expect(input.focus).not.toHaveBeenCalled();
    }
  });
});
