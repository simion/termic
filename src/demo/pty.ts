// Fake PTYs for the demo: agent tabs play one turn per showcase task (done,
// waiting on a y/n permission, or still working) and answer any later prompt
// with a canned reply; shell tabs understand a handful of commands;
// run tabs print a dev-server banner. Output goes out on `pty://<id>`, the
// same event the real Rust side emits, so TerminalPane is untouched.
import { emit } from "@tauri-apps/api/event";
import type { SpawnArgs } from "@/lib/ipc";
import { AGENT_INTROS, changedFiles, projects, prompts, repoFor, tasks } from "./data";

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
  gemini: { name: "Gemini CLI", color: "#4285f4", mark: "✦" },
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
const ENDING: Record<string, { ends: "done" | "ask" | "long"; gap: number }> = {
  t1: { ends: "done", gap: 420 },
  t2: { ends: "long", gap: 2600 },
  t3: { ends: "ask", gap: 700 },
  t4: { ends: "done", gap: 500 },
  t5: { ends: "long", gap: 3400 },
};

function agentTurn(p: Pty) {
  const a = agentOf(p), c = rgb(a.color);
  const task = tasks.find(t => t.id === p.taskId);
  const files = p.taskId ? changedFiles(p.taskId) : [];
  const ask = (p.taskId && prompts[p.taskId]) || (task ? task.name.replace(/-/g, " ") : "look around the repo");
  const tool = toolingFor(p.taskId);
  const plan = ENDING[p.taskId ?? ""] ?? { ends: "done", gap: 450 };
  const steps = [`${intro(p)}${READY}`,
    `${DIM}>${RST} ${ask}\r\n\r\n${WORKING}`];
  for (const f of files) {
    steps.push(`${c}●${RST} Read(${f.path})\r\n`);
    steps.push(`${c}●${RST} ${f.status === "A" ? "Write" : "Update"}(${f.path})  ${GRN}+${f.added}${RST}${f.removed ? ` ${RED}-${f.removed}${RST}` : ""}\r\n${WORKING}`);
  }
  const finish = () => stream(p, [
    `${c}●${RST} Bash(${tool.test})  ${GRN}${tool.pass}${RST}\r\n\r\n`,
    `Done: ${files.length} file${files.length === 1 ? "" : "s"} changed. Review them in the Git panel on the right.\r\n\r\n${DONE}${prompt(p)}`,
  ], 600);

  if (plan.ends === "long") {
    // A real CLI redraws its spinner many times a second while it thinks, and
    // Termic reads a silent "working" screen as an agent waiting on you. So
    // the long turns animate a status line between their steps, like the
    // real thing, and print each step above it.
    const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽"];
    const verbs = ["Thinking", "Reading the codebase", "Planning the change", "Writing tests", "Running the suite"];
    // Welcome screen and prompt first, untouched; the spinner only ever
    // rewrites the line below them.
    stream(p, steps.slice(0, 2), 300, () => {
      const t0 = Date.now();
      let f = 0;
      const spin = window.setInterval(() => {
        if (!ptys.has(p.id)) { clearInterval(spin); return; }
        const secs = Math.round((Date.now() - t0) / 1000);
        const verb = verbs[Math.min(verbs.length - 1, Math.floor(secs / 9))];
        write(p.id, `\r${ESC}2K${c}${FRAMES[f++ % FRAMES.length]}${RST} ${verb}… ${DIM}(${secs}s · esc to interrupt)${RST}`);
        if (f % 24 === 0) write(p.id, WORKING);
      }, 220);
      p.timers.push(spin);
      const above = steps.slice(2).map(s => `\r${ESC}2K${s}`);
      for (let i = 0; i < 3; i++) above.push(`\r${ESC}2K${c}●${RST} ${["Grep(\"retry|backoff\")", "Read(package.json)", "Bash(git diff --stat)"][i]}\r\n`);
      stream(p, above, plan.gap, () => { clearInterval(spin); write(p.id, `\r${ESC}2K`); finish(); });
    });
  } else if (plan.ends === "ask") {
    stream(p, steps, plan.gap, () => {
      write(p.id, `\r\n${c}?${RST} Allow ${BOLD}Bash(cargo bench --bench distance)${RST}?  ${DIM}[y/n]${RST} ${hook("agent needs your permission: Bash")}`);
      p.ask = (yes) => {
        p.ask = undefined;
        write(p.id, yes ? "y\r\n" : "n\r\n");
        if (yes) stream(p, [`${WORKING}${c}●${RST} Bash(cargo bench)  ${GRN}cosine 1536d: 412 ns -> 96 ns${RST}\r\n`], 900, finish);
        else stream(p, [`${WORKING}Skipped the benchmark.\r\n`], 600, finish);
      };
    });
  } else stream(p, steps, plan.gap, finish);
}

const prompt = (p: Pty) => (p.kind === "agent" ? `${DIM}>${RST} ` : `${GRN}alice${RST}:${BOLD}${tasks.find(t => t.id === p.taskId)?.name ?? "~"}${RST} $ `);

function agentReply(p: Pty, input: string) {
  const a = agentOf(p), c = rgb(a.color);
  stream(p, [
    `\r\n${WORKING}${c}●${RST} Thinking about "${input.slice(0, 60)}"\r\n`,
    `${c}●${RST} Read(src/)\r\n`,
    `\r\nIn the real app this tab is the actual ${a.name} CLI, running in its own git worktree.\r\n`,
    `${DIM}Get Termic at termic.dev to try it on your code.${RST}\r\n\r\n${DONE}${prompt(p)}`,
  ], 700);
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
  const p: Pty = { id, kind, agent: a.agent_id ?? a.cmd, taskId: a.task_id ?? a.role?.task_id ?? a.owner?.task_id, line: "", busy: false, pending: [], timers: [] };
  ptys.set(id, p);
  if (kind === "agent") agentTurn(p);
  else if (kind === "run") stream(p, toolingFor(p.taskId).run.map((l, i) => (i === 0 ? DIM + l + RST : l)), 400);
  else stream(p, [prompt(p)], 0);
  return { id, sandbox: { active: false, proxy_active: false, warning: "" }, account: null };
}

export function input(ptyId: string, data: number[]) {
  const p = ptys.get(ptyId);
  if (!p || p.kind === "run") return;
  const s = String.fromCharCode(...data);
  if (p.ask) { if (/^[yY]/.test(s)) p.ask(true); else if (/^[nN]/.test(s)) p.ask(false); return; }
  if (p.busy) { p.pending.push(data); return; }
  for (const ch of s) {
    if (ch === "\r") {
      const line = p.line; p.line = "";
      if (p.kind === "agent") { if (line.trim()) agentReply(p, line.trim()); else write(p.id, `\r\n${prompt(p)}`); }
      else shell(p, line);
    } else if (ch === "\x7f") {
      if (p.line) { p.line = p.line.slice(0, -1); write(p.id, "\b \b"); }
    } else if (ch >= " ") { p.line += ch; write(p.id, ch); }
  }
}

export const kill = (ptyId: string) => { ptys.get(ptyId)?.timers.forEach(id => { clearTimeout(id); clearInterval(id); }); ptys.delete(ptyId); };
export const alive = (ptyId: string) => ptys.has(ptyId);
