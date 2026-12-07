// Fake PTYs for the demo: agent tabs play one turn per showcase task (done,
// waiting on a y/n permission, or still working) and answer any later prompt
// with a canned reply; shell tabs understand a handful of commands;
// run tabs print a dev-server banner. Output goes out on `pty://<id>`, the
// same event the real Rust side emits, so TerminalPane is untouched.
import { emit } from "@tauri-apps/api/event";
import type { SpawnArgs } from "@/lib/ipc";
import { AGENT_INTROS, changedFiles, projects, prompts, repoFor, tasks } from "./data";
import { lookFor, SPIN_MS } from "./cli";

const TOOLING: Record<string, { test: string; pass: string; run: string[] }> = {
  "agent-router": { test: "pnpm test", pass: "38 passed", run: ["$ pnpm dev\r\n", "router on :4101  (filesystem, github, postgres)\r\n"] },
  "vector-store": { test: "cargo test", pass: "test result: ok. 61 passed", run: ["$ cargo run --release\r\n", "   Compiling vector-store v0.7.0\r\n", "    Finished release in 8.42s\r\n", "index loaded: 1.2M vectors, 1536d, p99 query 3.1ms\r\n"] },
  "eval-harness": { test: "uv run pytest", pass: "24 passed", run: ["$ uv run evals --watch\r\n", "suite tool-use: 182 cases, 5 seeds\r\n", "watching evals/ for changes\r\n"] },
};
const toolingFor = (taskId?: string) => TOOLING[projects.find(p => p.id === tasks.find(t => t.id === taskId)?.project_id)?.name ?? ""] ?? TOOLING["agent-router"];

const enc = new TextEncoder();
const ESC = "\x1b[";
const rgb = (hex: string) => `${ESC}38;2;${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}m`;
const DIM = `${ESC}2m`, RST = `${ESC}0m`, GRN = `${ESC}32m`, RED = `${ESC}31m`, BOLD = `${ESC}1m`;

type Kind = "agent" | "shell" | "run";
interface Pty {
  id: string; kind: Kind; agent: string; taskId?: string; line: string; busy: boolean; pending: number[][];
  /** Set while the agent waits on a y/n permission answer. */
  ask?: (yes: boolean) => void;
  timers: number[];
  cols: number;
  /** Live area: lines above the cursor it starts at; spinner line likewise. */
  liveUp?: number; spinUp?: number;
  working: boolean; tick: number; tokens: number; secs: () => number;
  /** Everything printed above the live area, replayed on resize. */
  log: string; askLines?: string[];
}
const ptys = new Map<string, Pty>();
let n = 0;

const write = (id: string, s: string) => { if (ptys.has(id)) void emit(`pty://${id}`, { data: [...enc.encode(s)] }); };
const later = (p: Pty, ms: number, fn: () => void) => { p.timers.push(window.setTimeout(fn, ms)); };
function stream(p: Pty, chunks: string[], gap = 450, after?: () => void) {
  p.busy = true;
  chunks.forEach((c, i) => later(p, 250 + i * gap, () => write(p.id, c)));
  later(p, 250 + chunks.length * gap, () => {
    p.busy = false; after?.();
    // Keys typed while the agent was printing, replayed like a real PTY's
    // input buffer (an early "y" answers the question once it appears).
    if (!p.busy) for (const d of p.pending.splice(0)) input(p.id, d);
  });
}

// The same OSC 777 signals the real agent hooks emit (src/lib/agentHooks.ts),
// so the sidebar spinner, blue done dot and needs-you bell come from the app's
// own state machine, not from anything demo-specific.
const hook = (body: string) => `\x1b]777;notify;termic;${body}\x07`;
const WORKING = hook("agent working"), DONE = hook("agent done"), READY = hook("agent ready for input");

const AGENTS: Record<string, { name: string; color: string; mark: string }> = {
  claude: { name: "Claude Code", color: "#d97757", mark: "✻" },
  codex: { name: "Codex", color: "#10a37f", mark: "◆" },
  agy: { name: "Antigravity", color: "#8b5cf6", mark: "✦" },
  opencode: { name: "OpenCode", color: "#a1a1aa", mark: "▲" },
};
const agentOf = (p: Pty) => AGENTS[p.agent] ?? AGENTS.claude;

/** The CLI's welcome screen (AGENT_INTROS in data.ts), drawn like the real
 *  one: logo in the agent's colour beside its lines, or a dim box. */
function intro(p: Pty): string {
  const a = agentOf(p), c = rgb(a.color);
  const i = AGENT_INTROS[p.agent];
  if (!i) return `${c}${a.mark}${RST} ${BOLD}${a.name}${RST}\r\n\r\n`;
  const cwd = (tasks.find(t => t.id === p.taskId)?.path ?? "/Users/alice").replace(/^\/Users\/alice/, "~");
  const raw = i.lines.map(l => l.replace("{cwd}", cwd));
  const head = (title: string) => `${BOLD}${title}${RST} ${DIM}${i.version}${RST}`;
  if (i.box) {
    const w = Math.max(i.title.length + 1 + i.version.length, ...raw.map(l => l.length)) + 2;
    const row = (vis: number, s: string) => `${DIM}\u2502${RST} ${s}${" ".repeat(w - 2 - vis)} ${DIM}\u2502${RST}`;
    return [`${DIM}\u256d${"\u2500".repeat(w)}\u256e${RST}`,
      row(i.title.length + 1 + i.version.length, `${BOLD}${c}${i.title.slice(0, 2)}${RST}${BOLD}${i.title.slice(2)}${RST} ${DIM}${i.version}${RST}`),
      ...raw.map(l => row(l.length, l.replace(/^(\w+:)/, `${DIM}$1${RST}`))),
      `${DIM}\u2570${"\u2500".repeat(w)}\u256f${RST}`].join("\r\n") + "\r\n\r\n";
  }
  const logo = i.logo ?? [];
  const lw = Math.max(...logo.map(l => [...l].length));
  const text = [head(i.title), ...raw.map(l => `${DIM}${l}${RST}`)];
  const rows = Math.max(logo.length, text.length);
  const out: string[] = [];
  for (let r = 0; r < rows; r++) {
    const l = logo[r] ?? "";
    out.push(`${c}${l}${RST}${" ".repeat(lw - [...l].length)}   ${text[r] ?? ""}`.trimEnd());
  }
  return out.join("\r\n") + "\r\n\r\n";
}

/** How each showcase task's turn plays out, so the sidebar shows every state
 *  at once: one done, one waiting on you, two still working. */

/** How each showcase task's turn plays out, so the sidebar shows every state
 *  at once: one done, one waiting on you, two still working. */
const ENDING: Record<string, { ends: "done" | "ask" | "long"; gap: number }> = {
  t1: { ends: "done", gap: 520 },
  t2: { ends: "long", gap: 2600 },
  t3: { ends: "ask", gap: 750 },
  t4: { ends: "done", gap: 600 },
  t5: { ends: "long", gap: 3400 },
};

// ── the live area ───────────────────────────────────────────────────────
// Like the real CLIs, an agent tab keeps a live area under the transcript:
// the input field when idle, the spinner above it while working, the
// permission question when asking. New transcript output erases the live
// area, prints, and draws it again; the cursor parks in the input field.

const NL = "\r\n";
const SAVE = "\x1b7", RESTORE = "\x1b8";
const up = (n: number) => (n > 0 ? `${ESC}${n}A` : "");
/** Screen rows a block takes once the terminal wraps it. */
const rowsOf = (lines: string[], cols: number) =>
  lines.reduce((n, l) => n + Math.max(1, Math.ceil([...l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")].length / Math.max(1, cols))), 0);

function clearLive(p: Pty): string {
  if (p.liveUp === undefined) return "";
  const s = `${RST}\r${up(p.liveUp)}${ESC}J`;
  p.liveUp = undefined; p.spinUp = undefined;
  return s;
}

function drawLive(p: Pty): string {
  const L = lookFor(p.agent);
  const area = L.input(p.cols);
  const lines = p.working ? [L.spinner(p.tick, p.secs(), p.tokens), "", ...area.lines] : area.lines;
  const row = (p.working ? 2 : 0) + area.row;
  p.liveUp = row;
  p.spinUp = p.working ? row : undefined;
  return lines.join(NL) + up(lines.length - 1 - row) + "\r" + (area.col ? `${ESC}${area.col}C` : "") + (area.pen ?? "");
}

/** Transcript output: erase the live area, print, redraw it. */
const out = (p: Pty, text: string, hooks = "") => { p.log += text; write(p.id, clearLive(p) + text + hooks + drawLive(p)); };

function startWorking(p: Pty) {
  p.working = true;
  const t0 = Date.now();
  p.secs = () => Math.round((Date.now() - t0) / 1000);
  let lastHook = Date.now();
  const spin = window.setInterval(() => {
    if (!ptys.has(p.id)) { clearInterval(spin); return; }
    if (!p.working) return;
    p.tick++;
    p.tokens += 7 + Math.floor(Math.random() * 30);
    // A real CLI redraws its spinner many times a second; Termic reads a
    // silent "working" screen as an agent waiting on you.
    let s = "";
    if (p.spinUp !== undefined) s = `${SAVE}${up(p.spinUp)}\r${ESC}2K${lookFor(p.agent).spinner(p.tick, p.secs(), p.tokens)}${RESTORE}`;
    if (Date.now() - lastHook > 5000) { s += WORKING; lastHook = Date.now(); }
    if (s) write(p.id, s);
  }, SPIN_MS[p.agent] ?? 120);
  p.timers.push(spin);
}

function stopWorking(p: Pty) { p.working = false; }

/** Run actions one after another, `gap` ms apart, input buffered meanwhile. */
function script(p: Pty, actions: (() => void)[], gap: number, after?: () => void) {
  p.busy = true;
  actions.forEach((fn, i) => later(p, 250 + i * gap, fn));
  later(p, 250 + actions.length * gap, () => {
    p.busy = false; after?.();
    // Keys typed while the agent was printing, replayed like a real PTY's
    // input buffer (an early "y" answers the question once it appears).
    if (!p.busy) for (const d of p.pending.splice(0)) input(p.id, d);
  });
}

function agentTurn(p: Pty) {
  const L = lookFor(p.agent);
  const task = tasks.find(t => t.id === p.taskId);
  const files = p.taskId ? changedFiles(p.taskId) : [];
  const ask = (p.taskId && prompts[p.taskId]) || (task ? task.name.replace(/-/g, " ") : "look around the repo");
  // A task made in the demo was given no prompt: the CLI starts and waits,
  // as the real one does. Typing to it gets agentReply's canned answer.
  if (!files.length && !(p.taskId && prompts[p.taskId])) {
    // Delayed like every first write: the tab listens only once spawn returns.
    later(p, 250, () => { p.log = intro(p); write(p.id, p.log + READY + drawLive(p)); });
    return;
  }
  const tool = toolingFor(p.taskId);
  const plan = ENDING[p.taskId ?? ""] ?? { ends: "done", gap: 500 };
  const finish = () => script(p, [
    () => out(p, L.bash(tool.test, tool.pass)),
    () => { stopWorking(p); out(p, L.say(`Done: ${files.length === 1 ? "1 file" : `${files.length} files`} changed and the tests pass. Review them in the Git panel on the right.`), DONE); },
  ], 700);

  const steps: (() => void)[] = [
    () => { p.log = intro(p); write(p.id, p.log + READY + drawLive(p)); },
    () => { p.log += L.user(ask); write(p.id, clearLive(p) + L.user(ask) + WORKING); startWorking(p); write(p.id, drawLive(p)); },
    () => out(p, L.say(files.length ? `I'll start with ${files[0].path} and work outward from there.` : "Let me look around the repo first.")),
    () => out(p, L.read(files.map(f => f.path))),
    ...files.map(f => () => out(p, L.edit(f.path, f.added, f.removed, f.status === "A"))),
  ];

  if (plan.ends === "long") {
    const more = ["Grep for every caller", "Re-reading the tests", "Checking the edge cases"];
    script(p, [...steps, ...more.map(m => () => out(p, L.say(`${m}.`)))], plan.gap, finish);
  } else if (plan.ends === "ask") {
    const cmd = "cargo bench --bench distance", why = "Measure the SIMD distance kernels before and after the change";
    script(p, steps, plan.gap, () => {
      stopWorking(p);
      p.askLines = L.ask(cmd, why, p.cols);
      write(p.id, clearLive(p) + p.askLines.join(NL) + hook("agent needs your permission: Bash"));
      p.liveUp = rowsOf(p.askLines, p.cols) - 1;
      p.ask = (yes) => {
        p.ask = undefined; p.askLines = undefined;
        write(p.id, clearLive(p) + WORKING);
        startWorking(p);
        write(p.id, drawLive(p));
        if (yes) script(p, [() => out(p, L.bash(cmd, "cosine 1536d: 412 ns -> 96 ns (-76.7%)"))], 1100, finish);
        else script(p, [() => out(p, L.say("Skipping the benchmark. The change compiles and the unit tests cover it."))], 800, finish);
      };
    });
  } else script(p, steps, plan.gap, finish);
}

const prompt = (p: Pty) => `${GRN}alice${RST}:${BOLD}${tasks.find(t => t.id === p.taskId)?.name ?? "~"}${RST} $ `;

function agentReply(p: Pty, text: string) {
  const L = lookFor(p.agent);
  p.log += L.user(text);
  write(p.id, clearLive(p) + L.user(text) + WORKING);
  startWorking(p);
  write(p.id, drawLive(p));
  script(p, [
    () => out(p, L.read(["README.md"])),
    () => out(p, L.say(`This tab is part of the demo, so nothing runs here. In Termic it is the actual ${agentOf(p).name} CLI, working in its own git worktree.`)),
    () => { stopWorking(p); out(p, L.say(`${DIM}Get Termic at termic.dev to try it on your code.${RST}`), DONE); },
  ], 900);
}

function shell(p: Pty, cmd: string) {
  const files = p.taskId ? Object.keys(repoFor(p.taskId)) : [];
  const changed = p.taskId ? changedFiles(p.taskId) : [];
  let out = "";
  const c = cmd.trim();
  if (c === "") out = "";
  else if (c === "ls") out = [...new Set(files.map(f => f.split("/")[0]))].sort().join("  ") + "\r\n";
  else if (c === "pwd") out = (tasks.find(t => t.id === p.taskId)?.path ?? "/Users/alice") + "\r\n";
  else if (c === "git status") out = `On branch ${tasks.find(t => t.id === p.taskId)?.branch ?? "main"}\r\n` +
    (changed.length ? "Changes not staged for commit:\r\n" + changed.map(f => `\t${RED}${f.status === "A" ? "new file" : "modified"}:   ${f.path}${RST}`).join("\r\n") + "\r\n" : "nothing to commit, working tree clean\r\n");
  else if (c === "clear") out = `${ESC}2J${ESC}H`;
  else out = `${DIM}demo shell: try ls, pwd, git status, clear${RST}\r\n`;
  write(p.id, `\r\n${out}${prompt(p)}`);
}

export function spawn(a: SpawnArgs) {
  const id = `demo-pty-${++n}`;
  const kind: Kind = a.role?.kind === "run" || a.owner?.kind === "run" ? "run"
    : a.agent_id || a.owner?.kind === "agent" || a.role?.kind === "agent" ? "agent" : "shell";
  const p: Pty = { id, kind, agent: a.agent_id ?? a.cmd, taskId: a.task_id ?? a.role?.task_id ?? a.owner?.task_id, line: "", busy: false, pending: [], timers: [], cols: a.cols || 100, log: "", working: false, tick: 0, tokens: 0, secs: () => 0 };
  ptys.set(id, p);
  const setup = a.role?.kind === "setup" || a.owner?.kind === "setup";
  if (setup) {
    // A new worktree's setup script: print it, then exit 0 like the real one.
    const cmd = projects.find(x => x.id === tasks.find(t => t.id === p.taskId)?.project_id)?.setup_script || "true";
    stream(p, [`${DIM}$ ${cmd}${RST}\r\n`, "done in 1.2s\r\n"], 500, () => {
      void emit(`pty-exit://${id}`, { code: 0 }); ptys.delete(id);
    });
  } else if (kind === "agent") agentTurn(p);
  else if (kind === "run") stream(p, toolingFor(p.taskId).run.map((l, i) => (i === 0 ? DIM + l + RST : l)), 400);
  else stream(p, [prompt(p)], 0);
  return { id, sandbox: { active: false, proxy_active: false, warning: "" }, account: null };
}

export function input(ptyId: string, data: number[]) {
  const p = ptys.get(ptyId);
  if (!p || p.kind === "run") return;
  const s = String.fromCharCode(...data);
  if (p.ask) {
    // y / 1 / 2 / Enter approve (1 is preselected), n / 3 / Esc decline.
    if (/^[yY12\r]/.test(s) || s === "a") p.ask(true);
    else if (/^[nN3]/.test(s) || s === "\x1b") p.ask(false);
    return;
  }
  if (p.busy || p.working) { p.pending.push(data); return; }
  for (const ch of s) {
    if (ch === "\r") {
      const line = p.line; p.line = "";
      if (p.kind === "agent") { if (line.trim()) agentReply(p, line.trim()); }
      else shell(p, line);
    } else if (ch === "\x7f") {
      if (p.line) { p.line = p.line.slice(0, -1); write(p.id, "\b \b"); }
    } else if (ch >= " ") { p.line += ch; write(p.id, ch); }
  }
}

export function resize(ptyId: string, cols: number) {
  const p = ptys.get(ptyId);
  if (!p || !cols || cols === p.cols) return;
  p.cols = cols;
  if (p.kind !== "agent" || !p.log) return;
  // The terminal reflowed every wide line, so the live area's position is
  // no longer known. Redraw the whole screen, as the real CLIs do.
  p.liveUp = undefined; p.spinUp = undefined;
  if (p.askLines) p.askLines = lookFor(p.agent).ask("cargo bench --bench distance", "Measure the SIMD distance kernels before and after the change", cols);
  const live = p.askLines ? (p.liveUp = rowsOf(p.askLines, cols) - 1, p.askLines.join(NL)) : drawLive(p);
  write(p.id, `${RST}${ESC}2J${ESC}3J${ESC}H` + p.log + live);
}

export const kill = (ptyId: string) => { ptys.get(ptyId)?.timers.forEach(id => { clearTimeout(id); clearInterval(id); }); ptys.delete(ptyId); };
export const alive = (ptyId: string) => ptys.has(ptyId);
