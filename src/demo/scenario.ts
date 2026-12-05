// Opens every showcase task once at start, the way a returning user's agents
// are already running, while the website still shows its poster; then shows
// the start screen, tells the website it may fade the demo in, and opens the
// first task a moment later. Each opened task spawns
// its agent tab, and the turns in pty.ts drive the sidebar into every state:
// working spinners, a done dot, a needs-you bell.
import { useApp } from "@/store/app";

const WARM = ["t5", "t4", "t3", "t2"];
const FIRST = "t1";
/** How long the start screen stays before the first task opens (ms). */
const HOME_FOR = 1600;
const ready = () => { try { parent.postMessage({ type: "termic-demo:ready" }, location.origin); } catch { /* not framed */ } };

// The visitor takes over the moment they click or type: the remaining steps
// would otherwise yank them back to the first task.
let userActed = false;
const takeOver = (e: Event) => { if (e.isTrusted) userActed = true; };
addEventListener("pointerdown", takeOver, true);
addEventListener("keydown", takeOver, true);

async function start() {
  const s = useApp.getState();
  if (!s.tasks.length || !s.agents.length) { setTimeout(start, 150); return; }
  // App.tsx reads the hook status once at mount, before the agent list has
  // loaded, so it records nothing; read it again now that the agents exist.
  await s.refreshAgentHooks();
  const app = () => useApp.getState();
  WARM.forEach((id, i) => setTimeout(() => { if (!userActed) app().setActiveTask(id); }, i * 120));
  setTimeout(() => {
    if (!userActed) app().setActiveTask(null);
    ready();
    setTimeout(() => { if (!userActed) app().setActiveTask(FIRST); }, HOME_FOR);
  }, WARM.length * 120 + 150);
}

setTimeout(() => void start(), 200);

// Read-only handle for the demo smoke test.
(window as unknown as { __demoApp: typeof useApp }).__demoApp = useApp;
