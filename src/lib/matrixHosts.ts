// The Matrix view (src/components/views/MatrixView.tsx) shows many terminals
// at once, and each of them already exists: a TerminalPane owns its xterm and
// its PTY, mounted inside its task's (display:none) TaskView. A second xterm
// on the same PTY would need its own replay, its own size and its own input
// path, and the two would fight over the PTY's dimensions. So the matrix does
// not render terminals, it BORROWS them: a tile moves the pane's host element
// (the div xterm opened into) into itself, and puts it back when it unmounts.
//
// Moving a React-managed node is safe here because the host is the only
// child of a wrapper that stays put: React never inserts a sibling next to
// the host, it inserts the pane's banners (exited, sudo, shell rc) before the
// WRAPPER, which never leaves the pane. When the host itself was that
// anchor, the insert threw NotFoundError as a borrowed agent exited, and
// took down MainArea. React only ever removes the host's ancestors. React's
// synthetic events find their handlers through the fiber stored ON the node,
// so the terminal's context menu, paste, drop and link handlers keep working
// from inside a tile. TerminalPane's own ResizeObserver watches the host, so
// the move refits the terminal (and resizes the PTY) to the tile without any
// help, and refits it back on return.
//
// The registry is keyed by tab id (a uuid, unique across tasks). A tile can
// mount before its pane has registered (the task was just woken), so it
// subscribes and borrows the host the moment one appears.

type Listener = () => void;

const hosts = new Map<string, HTMLElement>();
const listeners = new Set<Listener>();

function emit() {
  for (const l of listeners) l();
}

/** Called by TerminalPane once its xterm has opened into `host`. Returns the
 *  unregister function for the effect's cleanup. */
export function registerTerminalHost(tabId: string, host: HTMLElement): () => void {
  hosts.set(tabId, host);
  emit();
  return () => {
    if (hosts.get(tabId) !== host) return;
    hosts.delete(tabId);
    emit();
  };
}

export function terminalHost(tabId: string): HTMLElement | undefined {
  return hosts.get(tabId);
}

export function subscribeTerminalHosts(l: Listener): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** Move `host` into `slot` and return the function that puts it back where it
 *  came from. If its home has left the document by then (the task was stopped
 *  or the tab closed while borrowed), the host is dead with it and is simply
 *  dropped from the tile. */
export function borrowHost(host: HTMLElement, slot: HTMLElement): () => void {
  const home = host.parentElement;
  const next = host.nextSibling;
  slot.appendChild(host);
  return () => {
    if (host.parentElement !== slot) return;
    if (home && home.isConnected) {
      home.insertBefore(host, next && next.parentNode === home ? next : null);
    } else {
      host.remove();
    }
  };
}

// ── Focus ──────────────────────────────────────────────────────────────────
// Which matrix tile holds the keyboard, so `isTabOnScreenIn` (store/app.ts)
// can treat that one tab like the active tab of the active task: a turn that
// finishes in front of the user is not news. Only the focused tile counts;
// the rest of the grid is peripheral vision, and keeps its done badges.

let focused: { taskId: string; tabId: string } | null = null;

export function setMatrixFocus(f: { taskId: string; tabId: string } | null) {
  focused = f;
}

export function matrixFocus(): { taskId: string; tabId: string } | null {
  return focused;
}
