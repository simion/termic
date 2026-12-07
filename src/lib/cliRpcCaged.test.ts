// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

import { cagedArgs } from "./cliRpc";

describe("a caged agent's create (cli_server.rs caged_new)", () => {
  const base = { name: "kid", projectId: "p1" };

  it("passes the forced role, Keychain block and lineage on to task_create", () => {
    const createdBy = { task_id: "c1", floor: "enforce" as const };
    expect(cagedArgs({ ...base, newTaskId: "n1", role: "gh-push", blockKeychain: true, createdBy })).toEqual({
      role: "gh-push",
      sandbox_block_keychain: true,
      created_by: createdBy,
    });
    // a caller with no role hands on explicit No secrets, never the defaults.
    expect(cagedArgs({ ...base, createdBy })).toEqual({ role: "", sandbox_block_keychain: false, created_by: createdBy });
  });

  it("adds nothing to anyone else's create", () => {
    expect(cagedArgs(base)).toEqual({});
    expect(cagedArgs({ ...base, role: "gh-push", blockKeychain: true })).toEqual({});
  });
});
