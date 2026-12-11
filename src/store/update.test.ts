import { describe, it, expect, beforeEach, afterEach } from "vitest";

// Mock Tauri/store imports before importing the module.
import { vi } from "vitest";
vi.mock("@/lib/updater", () => ({
  check: vi.fn(),
  channelGet: vi.fn(() => Promise.resolve("stable")),
  betaBadgeGet: vi.fn(() => Promise.resolve(true)),
  isBetaVersion: (v: string) => /-beta\b/.test(v),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@/store/app", () => ({ useApp: { getState: vi.fn(() => ({})), setState: vi.fn(), subscribe: vi.fn() } }));

import { invoke } from "@tauri-apps/api/core";
import { channelGet, check } from "@/lib/updater";
import { cmpVersion, entryFor, useUpdate } from "@/store/update";
import type { ChangelogEntry } from "@/store/update";

// ── cmpVersion ────────────────────────────────────────────────────────

describe("cmpVersion", () => {
  it("returns 0 for equal versions", () => {
    expect(cmpVersion("1.2.3", "1.2.3")).toBe(0);
  });

  it("puts a beta between the Stable below it and its own Stable", () => {
    expect(cmpVersion("2.6.5-beta", "2.6.4")).toBeGreaterThan(0);
    expect(cmpVersion("2.6.5-beta", "2.6.5")).toBeLessThan(0);
    expect(cmpVersion("2.6.5", "2.6.5-beta")).toBeGreaterThan(0);
    expect(cmpVersion("2.6.5-beta", "2.6.5-beta")).toBe(0);
  });

  it("returns positive when a has a newer patch", () => {
    expect(cmpVersion("1.2.4", "1.2.3")).toBeGreaterThan(0);
  });

  it("returns negative when a has an older patch", () => {
    expect(cmpVersion("1.2.2", "1.2.3")).toBeLessThan(0);
  });

  it("returns positive when a has a newer minor", () => {
    expect(cmpVersion("1.3.0", "1.2.9")).toBeGreaterThan(0);
  });

  it("returns positive when a has a newer major", () => {
    expect(cmpVersion("2.0.0", "1.9.9")).toBeGreaterThan(0);
  });

  it("treats missing segments as 0", () => {
    expect(cmpVersion("1.2", "1.2.0")).toBe(0);
  });

  it("handles rc/suffix by truncating at parseInt boundary", () => {
    // parseInt("3rc1", 10) → 3; so "1.0.3rc1" == "1.0.3"
    expect(cmpVersion("1.0.3rc1", "1.0.3")).toBe(0);
  });

  it("handles zero versions", () => {
    expect(cmpVersion("0.0.0", "0.0.0")).toBe(0);
  });

  it("handles large version numbers", () => {
    expect(cmpVersion("10.20.30", "9.99.99")).toBeGreaterThan(0);
  });
});

// ── entryFor ─────────────────────────────────────────────────────────

describe("entryFor", () => {
  const log: ChangelogEntry[] = [
    { version: "1.0.0", date: "2026-01-01", summary: "Initial release", notes: ["Initial release"] },
    { version: "1.1.0", date: "2026-02-01", summary: "New features", notes: ["New features"] },
    { version: "2.0.0", date: "2026-03-01", summary: "Breaking changes", notes: ["Breaking changes"] },
  ];

  it("finds an existing entry by version", () => {
    const entry = entryFor(log, "1.1.0");
    expect(entry).not.toBeNull();
    expect(entry!.summary).toBe("New features");
    expect(entry!.notes).toEqual(["New features"]);
  });

  it("returns null for a version not in the changelog", () => {
    expect(entryFor(log, "9.9.9")).toBeNull();
  });

  it("returns null when changelog is null", () => {
    expect(entryFor(null, "1.0.0")).toBeNull();
  });

  it("matches exactly — no partial version matches", () => {
    // "1.0" should not match "1.0.0"
    expect(entryFor(log, "1.0")).toBeNull();
  });
});

// ── checkNow undismisses ──────────────────────────────────────────────

describe("checkNow", () => {
  // Reported: dismiss the update card, then "Check for updates" finds the
  // same version, toasts "Update available", and shows nothing. Both surfaces
  // hide on `update.version === dismissedVersion`, so the toast faded and left
  // no card, no pill and no way to install.
  //
  // Dismissing means "not now". Asking for a check is changing your mind.
  // This file runs in the node environment, which has no localStorage, and
  // the store's own accessors swallow that in a try/catch. A shim rather than
  // dropping the assertion: whether the cleared dismissal is PERSISTED is the
  // difference between the fix holding and the card hiding again on relaunch.
  const store = new Map<string, string>();
  beforeEach(() => {
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    });
    vi.stubEnv("DEV", false);            // checkNow returns early in dev
    vi.stubEnv("VITE_BETA", "");         // ...and in a beta bundle
    localStorage.clear();
    useUpdate.setState({ update: null, dismissedVersion: "" });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("clears the dismissal when a check finds an update", async () => {
    useUpdate.setState({ dismissedVersion: "1.11.0" });
    vi.mocked(check).mockResolvedValue({ version: "1.11.0" } as never);

    const r = await useUpdate.getState().checkNow();

    expect(r).toBe("available");
    expect(useUpdate.getState().dismissedVersion).toBe("");
    // The thing the user actually wanted: the card's own condition passes.
    const s = useUpdate.getState();
    expect(s.update && s.update.version !== s.dismissedVersion).toBe(true);
  });

  it("keeps the dismissal when the check finds nothing", async () => {
    // A briefly unreachable manifest must not throw away a deliberate
    // dismissal, or the next background check re-shows the dismissed card.
    useUpdate.setState({ dismissedVersion: "1.11.0" });
    vi.mocked(check).mockResolvedValue(null as never);

    expect(await useUpdate.getState().checkNow()).toBe("uptodate");
    expect(useUpdate.getState().dismissedVersion).toBe("1.11.0");
  });

  it("bounds the manual check, so a hung network still reports", async () => {
    vi.mocked(check).mockResolvedValue(null as never);
    await useUpdate.getState().checkNow();
    expect(vi.mocked(check)).toHaveBeenLastCalledWith({ timeout: 10_000 });
  });

  it("keeps the dismissal when the check throws", async () => {
    useUpdate.setState({ dismissedVersion: "1.11.0" });
    vi.mocked(check).mockRejectedValue(new Error("offline"));

    expect(await useUpdate.getState().checkNow()).toBe("error");
    expect(useUpdate.getState().dismissedVersion).toBe("1.11.0");
  });

  it("does not store a dismissal, so a restart suggests the version again", () => {
    useUpdate.setState({ update: { version: "1.11.0" } as never, dismissedVersion: "" });
    useUpdate.getState().dismissUpdate();
    expect(useUpdate.getState().dismissedVersion).toBe("1.11.0");
    expect(localStorage.getItem("updateDismissedVersion")).toBeNull();
  });

  it("a NEWER version was never hidden by an older dismissal", async () => {
    // Why nobody who dismissed a card is stuck forever: the dismissal records
    // a VERSION, not a boolean, so the next release shows up on its own.
    useUpdate.setState({ dismissedVersion: "1.11.0" });
    vi.mocked(check).mockResolvedValue({ version: "1.11.1" } as never);

    await useUpdate.getState().checkNow();
    const s = useUpdate.getState();
    expect(s.update && s.update.version !== s.dismissedVersion).toBe(true);
  });
});

// ── background download and restart ──────────────────────────────────

describe("install", () => {
  const calls: string[] = [];
  let answers: Record<string, unknown>;
  const plugin = vi.fn();
  beforeEach(() => {
    calls.length = 0;
    plugin.mockReset();
    answers = { update_restart: true };
    vi.mocked(check).mockResolvedValue(null as never);
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      calls.push(cmd === "update_prepare" ? `prepare force=${(args as { force: boolean }).force}` : cmd);
      const a = answers[cmd];
      if (a instanceof Error) throw a;
      return a as never;
    });
    useUpdate.setState({ update: { version: "2.0.0", downloadAndInstall: plugin } as never, ready: null, installing: null });
  });

  it("restarts at once when the update is already downloaded", async () => {
    useUpdate.setState({ ready: { version: "2.0.0", on_quit: true } });
    await useUpdate.getState().install();
    expect(calls).toEqual(["update_restart"]);
    expect(plugin).not.toHaveBeenCalled();
  });

  it("downloads first when what is ready is an older release", async () => {
    useUpdate.setState({ ready: { version: "1.9.0", on_quit: true } });
    answers.update_prepare = { version: "2.0.0", on_quit: true };
    await useUpdate.getState().install();
    expect(calls).toEqual(["prepare force=true", "update_restart"]);
  });

  it("stays usable when the person is asked about working agents", async () => {
    useUpdate.setState({ ready: { version: "2.0.0", on_quit: true } });
    answers.update_restart = false;
    await useUpdate.getState().install();
    expect(useUpdate.getState().installing).toBeNull();
    expect(useUpdate.getState().ready?.version).toBe("2.0.0");
  });

  it("uses the plugin where nothing can be held ready", async () => {
    answers.update_prepare = null;
    await useUpdate.getState().install();
    expect(plugin).toHaveBeenCalledOnce();
    expect(calls).toEqual(["prepare force=true", "relaunch_after_update"]);
  });

  it("a failed download or restart can be tried again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    answers.update_prepare = new Error("offline");
    await useUpdate.getState().install();
    expect(useUpdate.getState().installing).toBeNull();
    useUpdate.setState({ ready: { version: "2.0.0", on_quit: true } });
    answers.update_restart = new Error("changed on disk");
    await useUpdate.getState().install();
    expect(useUpdate.getState().installing).toBeNull();
  });

  it("the background download honours the setting, and a failure keeps what is ready", async () => {
    useUpdate.setState({ ready: { version: "2.0.0", on_quit: true } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    answers.update_prepare = new Error("offline");
    await useUpdate.getState().prepare();
    expect(calls).toEqual(["prepare force=false"]);
    expect(useUpdate.getState().ready?.version).toBe("2.0.0");
    // A pulled release is no longer ready.
    answers.update_prepare = null;
    await useUpdate.getState().prepare();
    expect(useUpdate.getState().ready).toBeNull();
  });
});

describe("the changelog each channel reads", () => {
  it("is changelog-beta on Beta and the Stable one otherwise", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((u: string) => { urls.push(u); return Promise.resolve({ ok: true, json: () => Promise.resolve({ versions: [] }), text: () => Promise.resolve("") }); }));
    useUpdate.setState({ changelogStatus: "idle" });
    await useUpdate.getState().fetchChangelog();
    expect(urls).toEqual(["https://termic.dev/updates/changelog.json", "https://termic.dev/updates/changelog.md"]);
    urls.length = 0;
    vi.mocked(channelGet).mockResolvedValueOnce("beta");
    useUpdate.setState({ changelogStatus: "idle" });
    await useUpdate.getState().fetchChangelog();
    expect(urls).toEqual(["https://termic.dev/updates/changelog-beta.json", "https://termic.dev/updates/changelog-beta.md"]);
    vi.unstubAllGlobals();
  });
});
