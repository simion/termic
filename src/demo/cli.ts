// How each agent CLI draws a turn, so a demo tab looks like the real tool:
// the submitted prompt, text, tool calls with their result line, the
// "working" spinner, the input area under the transcript and the permission
// question. pty.ts decides WHAT happens in a turn; this file only says how
// each CLI prints it. Tuned against screenshots of the real CLIs; when one
// changes its look, change it here.

const ESC = "\x1b[";
export const RST = `${ESC}0m`, BOLD = `${ESC}1m`, DIM = `${ESC}2m`;
const hex = (h: string) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)).join(";");
export const fg = (h: string) => `${ESC}38;2;${hex(h)}m`;
const bg = (h: string) => `${ESC}48;2;${hex(h)}m`;
/** Erase to end of line in the current background: a full-width band. */
const EOL = `${ESC}K`;
const NL = "\r\n";

const GREEN = fg("#4eba65"), RED = fg("#ff6b80"), WHITE = fg("#e6e6e6");

export interface InputArea {
  lines: string[];
  /** Row of `lines` the cursor parks on, and its column. */
  row: number;
  col: number;
  /** SGR left active at the cursor, so typed text matches the field. */
  pen?: string;
}

export interface Look {
  user(text: string): string;
  say(text: string): string;
  read(paths: string[]): string;
  edit(path: string, added: number, removed: number, isNew: boolean): string;
  bash(cmd: string, out: string): string;
  spinner(tick: number, secs: number, tokens: number): string;
  input(cols: number): InputArea;
  ask(cmd: string, why: string, cols: number): string[];
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const clock = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`);
const kTok = (t: number) => (t < 1000 ? `${t}` : `${(t / 1000).toFixed(1)}k`);

// ── Claude Code ──────────────────────────────────────────────────────────
const CLAUDE = "#d97757", CLAUDE_BAND = "#373737", PERM = "#b1b9f9", EDITS = "#af87ff";
const CLAUDE_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const CLAUDE_VERBS = ["Gallivanting", "Pondering", "Noodling", "Percolating", "Cogitating", "Spelunking"];

const claude: Look = {
  user: (t) => `${bg(CLAUDE_BAND)}${DIM}❯${RST}${bg(CLAUDE_BAND)} ${WHITE}${t}${EOL}${RST}${NL}${NL}`,
  say: (t) => `${WHITE}●${RST} ${t}${NL}${NL}`,
  read: (ps) => `  ${DIM}Read ${RST}${BOLD}${ps.length}${RST}${DIM} ${ps.length === 1 ? "file" : "files"}${RST}${NL}${NL}`,
  edit: (p, a, r, isNew) => isNew
    ? `${GREEN}●${RST} ${BOLD}Write${RST}(${p})${NL}  ${DIM}⎿  Wrote ${RST}${BOLD}${a}${RST}${DIM} lines to ${RST}${BOLD}${p}${RST}${NL}${NL}`
    : `${GREEN}●${RST} ${BOLD}Update${RST}(${p})${NL}  ${DIM}⎿  Updated ${RST}${BOLD}${p}${RST}${DIM} with ${RST}${BOLD}${a}${RST}${DIM} ${a === 1 ? "addition" : "additions"}${r ? ` and ${RST}${BOLD}${r}${RST}${DIM} ${r === 1 ? "removal" : "removals"}` : ""}${RST}${NL}${NL}`,
  bash: (c, o) => `${GREEN}●${RST} ${BOLD}Bash${RST}(${c})${NL}  ${DIM}⎿${RST}  ${o}${NL}${NL}`,
  spinner: (i, s, tok) => `${fg(CLAUDE)}${CLAUDE_FRAMES[i % CLAUDE_FRAMES.length]} ${CLAUDE_VERBS[Math.floor(s / 7) % CLAUDE_VERBS.length]}…${RST} ${DIM}(${clock(s)} · ↓ ${kTok(tok)} tokens · esc to interrupt)${RST}`,
  input: (cols) => ({
    lines: [`${DIM}${"─".repeat(cols - 1)}${RST}`, `${DIM}❯${RST} `, `${DIM}${"─".repeat(cols - 1)}${RST}`,
      `  ${fg(EDITS)}⏵⏵ accept edits on${RST} ${DIM}(shift+tab to cycle)${RST}`],
    row: 1, col: 2,
  }),
  ask: (c, why, cols) => [
    `${fg(PERM)}${"─".repeat(cols - 1)}${RST}`,
    ` ${BOLD}${fg(PERM)}Bash command${RST}`,
    "",
    `   ${c}`,
    `   ${DIM}${why}${RST}`,
    "",
    ` Do you want to proceed?`,
    ` ${fg(PERM)}❯ 1. Yes${RST}`,
    `   2. Yes, and don't ask again for ${BOLD}${c.split(" ").slice(0, 2).join(" ")}${RST} commands in this project`,
    `   3. No, and tell Claude what to do differently ${DIM}(esc)${RST}`,
  ],
};

// ── Codex ────────────────────────────────────────────────────────────────
const CODEX_BAND = "#2e2e2e", CYAN = fg("#56c8d8");

const codex: Look = {
  user: (t) => `${bg(CODEX_BAND)}${BOLD}›${RST}${bg(CODEX_BAND)} ${t}${EOL}${RST}${NL}${NL}`,
  say: (t) => `${DIM}•${RST} ${t}${NL}${NL}`,
  read: (ps) => `${DIM}•${RST} ${BOLD}Explored${RST}${NL}  ${DIM}└${RST} ${CYAN}Read${RST} ${ps.join(", ")}${NL}${NL}`,
  edit: (p, a, r) => `${DIM}•${RST} ${BOLD}Edited${RST} ${p} ${DIM}(${RST}${GREEN}+${a}${RST}${r ? ` ${RED}-${r}${RST}` : ""}${DIM})${RST}${NL}${NL}`,
  bash: (c, o) => `${DIM}•${RST} ${BOLD}Ran${RST} ${c}${NL}  ${DIM}└${RST} ${DIM}${o}${RST}${NL}${NL}`,
  spinner: (i, s) => `${i % 2 ? DIM + "◦" : "•"}${RST} ${BOLD}Working${RST} ${DIM}(${clock(s)} • esc to interrupt)${RST}`,
  input: () => ({
    lines: [`${bg(CODEX_BAND)}${EOL}${RST}`, `${bg(CODEX_BAND)}${BOLD}›${RST}${bg(CODEX_BAND)} ${EOL}${RST}`, `${bg(CODEX_BAND)}${EOL}${RST}`,
      `  ${DIM}100% context left · ? for shortcuts${RST}`],
    row: 1, col: 2, pen: bg(CODEX_BAND),
  }),
  ask: (c, why) => [
    `${BOLD}Would you like to run the following command?${RST}`,
    "",
    `  ${DIM}Reason: ${why}${RST}`,
    "",
    `  ${DIM}$${RST} ${c}`,
    "",
    `${CYAN}› 1. Yes, proceed (y)${RST}`,
    `  2. Yes, and don't ask again for this command (a)`,
    `  3. No, and tell Codex what to do differently (esc)`,
  ],
};

// ── Antigravity CLI (agy, built on Gemini CLI) ───────────────────────────────────────────────────────────
const GEM = "#8ab4f8", GEM_ACCENT = "#c58af9";
const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const GEM_VERBS = ["Thinking", "Reading the eval history", "Comparing seeded runs", "Checking the threshold"];

/** A full-width rounded box around already-styled rows (visible lengths given). */
function box(cols: number, rows: [string, number][], color = DIM): string[] {
  const w = Math.max(10, cols - 3);
  return [`${color}╭${"─".repeat(w)}╮${RST}`,
    ...rows.map(([s, len]) => `${color}│${RST} ${s}${" ".repeat(Math.max(0, w - 1 - len))}${color}│${RST}`),
    `${color}╰${"─".repeat(w)}╯${RST}`];
}
let gemCols = 100;
/** Antigravity's footer: path left, sandbox and model right, never wider than the terminal. */
function status(cols: number): string {
  const left = "~/termic", right = "no sandbox   gemini-3-pro (98% context left)";
  const free = cols - 1 - left.length - right.length;
  return `${DIM}${free >= 2 ? left + " ".repeat(free) + right : right.slice(0, cols - 1)}${RST}`;
}
const gemTool = (name: string, arg: string, out?: string) => box(gemCols, [
  [`${GREEN}✓${RST}  ${BOLD}${name}${RST} ${DIM}${arg}${RST}`, 4 + name.length + arg.length],
  ...(out ? [[`   ${DIM}${out}${RST}`, 3 + out.length] as [string, number]] : []),
]).join(NL) + NL + NL;

const agy: Look = {
  user: (t) => `${bg("#2a2a35")}${fg(GEM_ACCENT)}>${RST}${bg("#2a2a35")} ${t}${EOL}${RST}${NL}${NL}`,
  say: (t) => `${fg(GEM_ACCENT)}✦${RST} ${t}${NL}${NL}`,
  read: (ps) => gemTool("ReadManyFiles", ps.join(", ")),
  edit: (p, a, r, isNew) => gemTool(isNew ? "WriteFile" : "Edit", p, `+${a}${r ? ` -${r}` : ""} lines`),
  bash: (c, o) => gemTool("Shell", c, o),
  spinner: (i, s) => `${fg(GEM)}${BRAILLE[i % BRAILLE.length]}${RST} ${GEM_VERBS[Math.floor(s / 8) % GEM_VERBS.length]}… ${DIM}(esc to cancel, ${clock(s)})${RST}`,
  input: (cols) => {
    gemCols = cols;
    return {
      lines: [...box(cols, [[`${fg(GEM_ACCENT)}>${RST}   `, 4]], fg(GEM)),
        status(cols)],
      row: 1, col: 6,
    };
  },
  ask: (c, why, cols) => box(cols, [
    [`${fg("#f9c74f")}?${RST}  ${BOLD}Shell${RST} ${c}`, 10 + c.length],
    ["", 0],
    [`   ${DIM}${why}${RST}`, 3 + why.length],
    ["", 0],
    [`   Allow execution?`, 19],
    [`   ${fg(GEM)}● 1. Yes, allow once${RST}`, 23],
    [`     2. Yes, allow always`, 24],
    [`     3. No (esc)`, 15],
  ], fg("#f9c74f")),
};

export const LOOKS: Record<string, Look> = { claude, codex, agy };
export const lookFor = (agent: string) => LOOKS[agent] ?? claude;
export const SPIN_MS: Record<string, number> = { claude: 120, codex: 500, agy: 80 };
export { plural };
