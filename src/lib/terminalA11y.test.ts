import { describe, it, expect, vi } from "vitest";

let fire: (() => void) | null = null;
vi.mock("@tauri-apps/api/event", () => ({ listen: (_: string, cb: () => void) => { fire = cb; return Promise.resolve(() => {}); } }));
vi.mock("@/lib/ipc", () => ({ accessibilityRequested: () => Promise.resolve(false) }));

import { accessibilityAddon } from "./terminalA11y";

const fakeTerm = () => ({ options: { screenReaderMode: false } }) as any;

describe("terminals exposed to other apps", () => {
  it("stay off until an app asks, then turn on in every terminal, open or opened later", () => {
    const open = fakeTerm();
    const closed = fakeTerm();
    const closedAddon = accessibilityAddon();
    accessibilityAddon().activate(open);
    closedAddon.activate(closed);
    closedAddon.dispose();
    expect(open.options.screenReaderMode).toBe(false);
    fire!();
    expect(open.options.screenReaderMode).toBe(true);
    expect(closed.options.screenReaderMode).toBe(false);
    const later = fakeTerm();
    accessibilityAddon().activate(later);
    expect(later.options.screenReaderMode).toBe(true);
  });
});
