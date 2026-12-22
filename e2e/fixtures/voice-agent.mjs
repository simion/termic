#!/usr/bin/env node
// Stands in for Claude Code's voice in e2e: draws its input box and call row,
// and obeys the same keys. With `agy` as its argument, Antigravity's: F5
// dictates, F6 calls and mutes, F7 hangs up. A draft in the box stays, as in
// the real ones; "dictating" adds the word DICTATED. No microphone, no network.
const agy = process.argv[2] === "agy";
let box = "", stash = null, call = false, muted = false, rec = false, prefix = false;
/** The row as the real ones shorten it: Antigravity cuts it, Claude Code drops
 *  the mute hint, then the hang-up hint. */
const fit = (row, w) => {
  if (agy) return row.length > w ? `${row.slice(0, w - 1)}…` : row;
  for (const hint of [/ · ctrl\+x m to (un)?mute/, / · ctrl\+x h to hang up/]) if (row.length > w) row = row.replace(hint, "");
  return row;
};
const draw = () => {
  const w = process.stdout.columns || 80;
  const rule = "─".repeat(w);
  const row = agy
    ? rec ? "● Recording 00:01  enter or f5 to insert · esc to discard"
      : call ? `  ● Live 00:02 · ${muted ? "muted · f6 unmute" : "listening · f6 mute"} · f7 hang up` : ""
    : call ? muted ? "  ◯ Call muted · ctrl+x m to unmute · ctrl+x h to hang up" : "  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up"
      : "  ? for shortcuts";
  // Antigravity's mode hint is bright black, not dim.
  const text = box || !agy ? box : "\x1b[90mAuto mode: edits auto-approved\x1b[39m";
  process.stdout.write(`\x1b[2J\x1b[H${rule}\r\n${agy ? ">" : "❯"} ${text}\r\n${rule}\r\n${fit(row, w)}`);
};
const KEYS = {
  "\x1b[15~": () => { if (rec) box += " DICTATED"; rec = !rec; },
  "\x1b[17~": () => { if (call) muted = !muted; else call = true; },
  "\x1b[18~": () => { call = muted = false; },
};
process.stdin.setRawMode?.(true);
process.stdin.on("data", d => {
  for (const k of d.toString().match(/\x1b\[\d+~|[\s\S]/g) ?? []) {
    if (prefix) {
      prefix = false;
      if (k === "m" && call) muted = !muted;
      if (k === "h") call = muted = false;
    } else if (agy && KEYS[k]) KEYS[k]();
    else if (k === "\x03") process.exit(0);
    else if (!agy && k === "\x18") prefix = true;
    else if (!agy && k === "\x13") { stash = box; box = ""; }
    else if (k === "\r") { if (!agy && box === "/voice call") call = true; box = stash ?? ""; stash = null; }
    else if (k === " " && !box) continue; // push-to-talk held on an empty box
    else if (k >= " " && k <= "~") box += k;
  }
  draw();
});
process.on("SIGWINCH", draw);
draw();
