// A Stop sent from a phone or another computer (docs/remote.md) reaches the
// agent's PTY without passing through this window's keyboard, so TerminalPane
// never sees the Escape that licenses ending an interrupted turn, and the tab
// read "working" until the next prompt. The host announces each one here,
// keyed by PTY. It counts as a watched Escape: the watching gate guards
// against a stale, unrelated keypress, and a remote Stop is a deliberate
// interrupt of that agent, right now.
import { listen } from "@tauri-apps/api/event";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { ptyKill } from "@/lib/ipc";

export const REMOTE_INTERRUPT_EVENT = "remote://interrupt";

const at = new Map<string, number>();

export function noteRemoteInterrupt(pty: string, now = Date.now()) {
  at.set(pty, now);
}

/** When this PTY was last interrupted remotely, or 0. */
export function remoteInterruptAt(pty: string | null | undefined): number {
  return pty ? at.get(pty) ?? 0 : 0;
}

/** Spend the licence, like clearing `escAtRef`. */
export function clearRemoteInterrupt(pty: string | null | undefined) {
  if (pty) at.delete(pty);
}

/** Started once by App. */
export function listenRemoteInterrupts() {
  return listen<{ pty: string }>(REMOTE_INTERRUPT_EVENT, (e) => noteRemoteInterrupt(e.payload.pty));
}

// A phone asking for claude's classic renderer (remote_server.rs `classic`):
// its fullscreen one does not scroll on a phone. The tab is flagged in memory
// only, so the next spawn after this restart, and every one after a relaunch
// of the app, is back to the user's own setting; then the agent is restarted
// the way "Restart agents" does it, resuming its session.
export const REMOTE_CLASSIC_EVENT = "remote://classic";

export function restartClassic(pty: string): boolean {
  const app = useApp.getState();
  for (const [taskId, tabs] of Object.entries(app.tabs)) {
    const tab = tabs?.find(t => t.type === "terminal" && t.ptyId === pty);
    if (!tab) continue;
    app.patchTab(taskId, tab.id, { classicRenderer: true });
    useUI.getState().markPendingPtyRestart(taskId);
    void ptyKill(pty).catch(() => {});
    return true;
  }
  return false;
}

/** Started once by App. */
export function listenRemoteClassic() {
  return listen<{ pty: string }>(REMOTE_CLASSIC_EVENT, (e) => { restartClassic(e.payload.pty); });
}
