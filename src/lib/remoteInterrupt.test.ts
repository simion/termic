import { describe, expect, it, vi } from "vitest";
import { clearRemoteInterrupt, noteRemoteInterrupt, remoteInterruptAt, restartClassic } from "./remoteInterrupt";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import type { Tab, TerminalTab } from "@/lib/types";

const ptyKill = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/lib/ipc", () => ({ ptyKill }));

describe("remote interrupts", () => {
  it("are kept per PTY until spent", () => {
    expect(remoteInterruptAt("pty-a")).toBe(0);
    noteRemoteInterrupt("pty-a", 1000);
    expect(remoteInterruptAt("pty-a")).toBe(1000);
    // Another agent's PTY is not licensed by it.
    expect(remoteInterruptAt("pty-b")).toBe(0);
    clearRemoteInterrupt("pty-a");
    expect(remoteInterruptAt("pty-a")).toBe(0);
  });

  it("ignore a tab with no PTY yet", () => {
    expect(remoteInterruptAt(null)).toBe(0);
    expect(remoteInterruptAt(undefined)).toBe(0);
    expect(() => clearRemoteInterrupt(null)).not.toThrow();
  });
});

describe("a phone's classic renderer", () => {
  it("flags the PTY's tab and restarts only that agent", () => {
    useApp.setState({ tabs: { t1: [
      { id: "a", type: "terminal", title: "claude", cli: "claude", ptyId: "pty-a" },
      { id: "b", type: "terminal", title: "claude", cli: "claude", ptyId: "pty-b" },
    ] as Tab[] } });
    const before = Date.now();
    expect(restartClassic("pty-b")).toBe(true);
    const tabs = useApp.getState().tabs.t1 as TerminalTab[];
    expect(tabs.map(t => !!t.classicRenderer)).toEqual([false, true]);
    expect(ptyKill).toHaveBeenCalledWith("pty-b");
    expect(useUI.getState().ptyRestartPending("t1", before)).toBe(true);
  });

  it("does nothing for a PTY no tab owns", () => {
    ptyKill.mockClear();
    expect(restartClassic("gone")).toBe(false);
    expect(ptyKill).not.toHaveBeenCalled();
  });
});
