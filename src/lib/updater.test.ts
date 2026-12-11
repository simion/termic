import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async (orig) => ({ ...(await orig<object>()), invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { check, isBetaVersion } from "./updater";

describe("the channel's update check", () => {
  it("asks updates.rs, and wraps what it finds as the plugin's Update", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ rid: 7, currentVersion: "2.6.4", version: "2.6.5-beta", body: null, rawJson: {} });
    const u = await check({ timeout: 10_000 });
    expect(invoke).toHaveBeenLastCalledWith("update_check", { timeoutMs: 10_000 });
    expect(u?.version).toBe("2.6.5-beta");
    expect(typeof u?.downloadAndInstall).toBe("function");
  });

  it("is null when the channel has nothing newer", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    expect(await check()).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith("update_check", { timeoutMs: null });
  });

  it("tells a published beta by its version", () => {
    expect(isBetaVersion("2.6.5-beta")).toBe(true);
    expect(isBetaVersion("2.6.5")).toBe(false);
  });
});
