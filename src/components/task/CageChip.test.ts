// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  settingsLoad: vi.fn(), dockerImageStatus: vi.fn(), sandboxAvailable: vi.fn(),
  brokerRolePreview: vi.fn(), taskSetSandbox: vi.fn(), taskSetRole: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ipc);
const focus = vi.hoisted(() => ({ focusMainTab: vi.fn() }));
vi.mock("@/lib/tabFocus", () => focus);
import { i18n } from "@/lib/i18n";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { useSecrets } from "@/store/secrets";
import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { CageChip, type CageTask } from "./CageChip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const role = { id: "deploy", name: "Deploy", colour: "blue", secrets: ["tok"] };
const secret = { id: "tok", name: "TOKEN" };
// saved: Monitor, no role. Picking Deploy turns the cage on (enforce-fs +
// block), and the failed preview makes the plain Save ask about TOKEN.
const task = { id: "t1", project_id: "p1", name: "t", branch: "b", sandbox_mode: "monitor" } as CageTask;

let root: Root;
let host: HTMLDivElement;
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const settings = () => q('[data-testid="cage-settings"]');
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

beforeEach(async () => {
  vi.clearAllMocks();
  ipc.settingsLoad.mockResolvedValue({ roles: [role], secrets: [secret] });
  ipc.dockerImageStatus.mockResolvedValue(null);
  ipc.sandboxAvailable.mockResolvedValue(true);
  ipc.brokerRolePreview.mockRejectedValue(new Error("no broker"));
  ipc.taskSetSandbox.mockResolvedValue(undefined);
  ipc.taskSetRole.mockResolvedValue(undefined);
  useApp.setState({ loadAll: vi.fn(async () => {}) } as never);
  useSecrets.getState().put({ roles: [role] as never, secrets: [secret] as never });
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Fragment, null,
    createElement(CageChip, { task, sandboxWarning: null, total: 0, kcOpen: null, counts: null, shellCounts: [], role: null, configured: null }),
    createElement(ConfirmDialog),
  )));
  await flush();
});
afterEach(async () => {
  await act(async () => { useUI.getState().resolveConfirm(false); root.unmount(); });
  host.remove();
});

// open the popover, pick Deploy, plain Save: the escalation confirm comes up.
async function askEscalation() {
  await act(async () => q('[data-testid="cage-chip"]')!.click());
  await flush();
  const trigger = q('[data-testid="cage-role"]')!;
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  });
  await act(async () => q('[data-role-option="deploy"]')!.click());
  await flush();
  expect(q('[data-testid="cage-mode-enforce-fs"]')!.getAttribute("aria-checked")).toBe("true");
  await act(async () => q('[data-testid="cage-save"]')!.click());
  await flush();
  await flush();
  expect(q('[data-confirm-key="role-switch-escalation"]')).not.toBeNull();
}

describe("cage chip escalation confirm", () => {
  it("keeps the popover and its draft open under the confirm", async () => {
    await askEscalation();
    // the confirm took focus outside the popover; that must not dismiss it.
    expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
    expect(settings()).not.toBeNull();
  });

  it("Cancel puts back the role and the cage it turned on, focus on the picker", async () => {
    await askEscalation();
    await act(async () => q('[data-testid="confirm-cancel"]')!.click());
    await flush();
    expect(settings()).not.toBeNull();
    expect(q('[data-testid="cage-role"]')!.textContent).toContain("No secrets");
    expect(q('[data-testid="cage-mode-monitor"]')!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(q('[data-testid="cage-role"]'));
    expect(ipc.taskSetRole).not.toHaveBeenCalled();
  });

  it("OK saves, closes the popover and hands focus to the terminal", async () => {
    useApp.setState({ activeTab: { t1: "tab1" } } as never);
    await askEscalation();
    await act(async () => q('[data-testid="confirm-ok"]')!.click());
    await flush();
    await flush();
    expect(ipc.taskSetSandbox).toHaveBeenCalled();
    expect(ipc.taskSetRole).toHaveBeenCalledWith("t1", "deploy");
    expect(settings()).toBeNull();
    expect(focus.focusMainTab).toHaveBeenCalledWith("tab1");
  });
});

describe("cage chip Save buttons", () => {
  // saved: Enforcing (FS) with the block and Deploy's sibling role, so a
  // pick of Deploy is a role-only switch the preview decides.
  const other = { id: "review", name: "Review", colour: "orange", secrets: ["tok"] };
  const caged = { ...task, sandbox_mode: "enforce-fs", sandbox_block_keychain: true, role: "review" } as CageTask;
  async function pickDeploy(t: CageTask) {
    useSecrets.getState().put({ roles: [role, other] as never, secrets: [secret] as never });
    ipc.settingsLoad.mockResolvedValue({ roles: [role, other], secrets: [secret] });
    await act(async () => root.render(createElement(Fragment, null,
      createElement(CageChip, { task: t, sandboxWarning: null, total: 0, kcOpen: null, counts: null, shellCounts: [], role: null, configured: null }),
      createElement(ConfirmDialog),
    )));
    await act(async () => q('[data-testid="cage-chip"]')!.click());
    await flush();
    await act(async () => {
      q('[data-testid="cage-role"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    });
    await act(async () => q('[data-role-option="deploy"]')!.click());
    await flush();
    await flush();
  }
  const primary = () => q('[data-primary="true"]')?.getAttribute("data-testid");

  it("a switch that applies now offers Save alone", async () => {
    ipc.brokerRolePreview.mockResolvedValue({ live: 1, now: ["tok"], some: [], restart: [] });
    await pickDeploy(caged);
    expect(q('[data-testid="cage-role-switch-note"]')!.getAttribute("data-kind")).toBe("now");
    expect(primary()).toBe("cage-save");
    expect(q('[data-testid="cage-save-restart"]')).toBeNull();
  });

  it("a switch with no agent running offers Save alone", async () => {
    ipc.brokerRolePreview.mockResolvedValue({ live: 0, now: [], some: [], restart: [] });
    await pickDeploy(caged);
    expect(q('[data-testid="cage-save-restart"]')).toBeNull();
  });

  it("a switch that waits for a restart keeps Save & restart primary", async () => {
    ipc.brokerRolePreview.mockResolvedValue({ live: 1, now: [], some: [], restart: ["tok"] });
    await pickDeploy(caged);
    expect(primary()).toBe("cage-save-restart");
  });

  it("a role pick that turns the cage on keeps Save & restart primary", async () => {
    ipc.brokerRolePreview.mockResolvedValue({ live: 1, now: ["tok"], some: [], restart: [] });
    await pickDeploy(task);
    expect(primary()).toBe("cage-save-restart");
  });
});

describe("cage chip Docker confirm", () => {
  // Docker is offered once Settings has it on and an image is built.
  async function openWithDocker(t: CageTask) {
    ipc.settingsLoad.mockResolvedValue({ roles: [role], secrets: [secret], docker_sandbox_enabled: true });
    ipc.dockerImageStatus.mockResolvedValue({ available: true });
    await act(async () => root.render(createElement(Fragment, null,
      createElement(CageChip, { task: t, sandboxWarning: null, total: 0, kcOpen: null, counts: null, shellCounts: [], role: null, configured: null }),
      createElement(ConfirmDialog),
    )));
    await act(async () => q('[data-testid="cage-chip"]')!.click());
    await flush();
  }
  async function cancel() {
    expect(q('[data-testid="confirm-cancel"]')).not.toBeNull();
    await act(async () => q('[data-testid="confirm-cancel"]')!.click());
    await flush();
    await flush();
  }

  it("Cancel on turning Docker on keeps the popover, focus on the Docker glyph", async () => {
    await openWithDocker(task);
    await act(async () => q('[data-testid="cage-mode-docker"]')!.click());
    await flush();
    await cancel();
    expect(settings()).not.toBeNull();
    expect(document.activeElement).toBe(q('[data-testid="cage-mode-docker"]'));
  });

  it("Cancel on leaving Docker keeps the popover, focus on the picked mode", async () => {
    await openWithDocker({ ...task, docker_sandbox_enabled: true } as CageTask);
    await act(async () => q('[data-testid="cage-mode-enforce"]')!.click());
    await flush();
    await cancel();
    expect(settings()).not.toBeNull();
    expect(document.activeElement).toBe(q('[data-testid="cage-mode-enforce"]'));
  });
});
