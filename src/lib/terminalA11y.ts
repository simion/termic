/** Terminals readable by other apps, once one asks (src-tauri/src/accessibility.rs).
 *
 *  xterm draws text as pixels; its screen-reader mode mirrors the rows, and
 *  what is being typed, as text an assistive app can read. That costs DOM
 *  work on every redraw, so it stays off until VoiceOver or another app
 *  asks this app for its accessibility tree, then turns on in every
 *  terminal, open or opened later, for the rest of the run. */
import type { ITerminalAddon, Terminal } from "@xterm/xterm";
import { listen } from "@tauri-apps/api/event";
import * as ipc from "@/lib/ipc";

let on = false;
const terms = new Set<Terminal>();

function enable() {
  if (on) return;
  on = true;
  for (const t of terms) t.options.screenReaderMode = true;
}

let started = false;
function start() {
  if (started) return;
  started = true;
  void listen("termic://accessibility", enable).catch(() => {});
  void ipc.accessibilityRequested().then(r => { if (r) enable(); }, () => {});
}

/** Loaded on every terminal (loadTerminalAddons): tracks it while it lives. */
export function accessibilityAddon(): ITerminalAddon {
  let term: Terminal | null = null;
  return {
    activate(t) {
      start();
      term = t;
      terms.add(t);
      if (on) t.options.screenReaderMode = true;
    },
    dispose() {
      if (term) terms.delete(term);
    },
  };
}
