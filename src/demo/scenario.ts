// Opens every showcase task once at start, the way a returning user's agents
// are already running, then lands on the first one. Each opened task spawns
// its agent tab, and the turns in pty.ts drive the sidebar into every state:
// working spinners, a done dot, a needs-you bell.
import { useApp } from "@/store/app";

const ORDER = ["t5", "t4", "t3", "t2", "t1"];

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
  ORDER.forEach((id, i) => setTimeout(() => { if (!userActed) useApp.getState().setActiveTask(id); }, i * 220));
}

setTimeout(() => void start(), 400);

// Read-only handle for the demo smoke test.
(window as unknown as { __demoApp: typeof useApp }).__demoApp = useApp;
