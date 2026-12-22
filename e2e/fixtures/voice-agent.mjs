#!/usr/bin/env node
// Stands in for Claude Code's voice in e2e: draws its input box and call row,
// and obeys the same keys. No microphone, no network. Keys it got land in
// $TERMIC_DATA_DIR/voice-agent-<cwd's folder>.log, one per line.
import { appendFileSync } from "node:fs";
import path from "node:path";
const log = path.join(process.env.TERMIC_DATA_DIR ?? "/tmp", `voice-agent-${path.basename(process.cwd())}.log`);
let box = "", call = false, muted = false, prefix = false, spaces = 0;
const rule = "─".repeat(60);
const draw = () => {
  const row = !call ? "  ? for shortcuts"
    : muted ? "  ◯ Call muted · ctrl+x m to unmute · ctrl+x h to hang up"
    : "  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up";
  process.stdout.write(`\x1b[2J\x1b[H${rule}\r\n❯ ${box}\r\n${rule}\r\n${row}`);
};
process.stdin.setRawMode?.(true);
process.stdin.on("data", d => {
  for (const c of d.toString()) {
    if (prefix) {
      prefix = false;
      if (c === "m" && call) { muted = !muted; appendFileSync(log, muted ? "mute\n" : "unmute\n"); }
      if (c === "h") { call = muted = false; appendFileSync(log, "hangup\n"); }
    } else if (c === "\x18") prefix = true;
    else if (c === "\r") { if (box === "/voice call") call = true; box = ""; }
    else if (c === "\x03") process.exit(0);
    else if (c === " " && !box) { if (++spaces === 1) appendFileSync(log, "dictate\n"); }
    else if (c >= " " && c <= "~") box += c;
  }
  draw();
});
process.on("SIGWINCH", draw);
draw();
