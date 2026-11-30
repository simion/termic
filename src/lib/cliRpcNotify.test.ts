// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const notify = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/ipc", async (orig) => ({ ...(await orig<object>()), notify }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));
const watching = vi.hoisted(() => ({ on: false }));
vi.mock("@/store/app", async (orig) => ({ ...(await orig<object>()), isUserWatching: () => watching.on }));

import { notifyUserHandler } from "./cliRpc";
import { useApp } from "@/store/app";
import { usePrefs } from "@/store/prefs";
import { useUI } from "@/store/ui";

describe("notify_user (termic notify)", () => {
  const toast = vi.fn();
  beforeEach(() => {
    notify.mockClear(); toast.mockClear(); watching.on = false;
    useUI.setState({ pushToast: toast } as never);
    usePrefs.setState({ desktopNotifications: true });
    useApp.setState({ projects: [{ id: "p", name: "web" }], tasks: [{ id: "t", project_id: "p", name: "fix", branch: "b" }] } as never);
  });

  it("shows a banner titled like the automatic ones", async () => {
    const r = await notifyUserHandler({ taskId: "t", message: "the build is green" });
    expect(r).toMatchObject({ title: "web · fix", desktop: "shown" });
    expect(notify).toHaveBeenCalledWith("web · fix", "the build is green", expect.objectContaining({ taskId: "t" }), { attention: true });
  });
  it("is a toast over a task being looked at", async () => {
    watching.on = true;
    expect((await notifyUserHandler({ taskId: "t", message: "hi" })).desktop).toBe("watching");
    expect(notify).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("web · fix: hi", "info");
  });
  it("never gets past the desktop setting", async () => {
    usePrefs.setState({ desktopNotifications: false });
    expect((await notifyUserHandler({ taskId: "t", message: "hi" })).desktop).toBe("off");
    expect(notify).not.toHaveBeenCalled();
  });
  it("only reports without a message, and works outside any task", async () => {
    expect(await notifyUserHandler({ taskId: null })).toMatchObject({ title: "Termic", desktop: "on" });
    usePrefs.setState({ desktopNotifications: false });
    expect((await notifyUserHandler({})).desktop).toBe("off");
    expect(notify).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });
});
