// Claude Code's own voice from the task footer: hold to talk, tap to start
// and stop dictating, call and hang up. Termic only works its keys (as the
// phone does, remote_voice.rs); Claude Code records the Mac's microphone and
// puts the words in its input box, where they can be edited before Enter.

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Terminal } from "@xterm/xterm";
import { Mic, MicVocal, Phone, PhoneOff } from "lucide-react";
import * as ipc from "@/lib/ipc";
import { claudeVoiceHoldOn } from "@/lib/remote";
import { useUI } from "@/store/ui";
import { cn } from "@/lib/utils";
import { HANG_UP, HOLD_EVERY_MS, HOLD_KEY, MODE_SETTLE_MS, boxText, inCall } from "@/lib/claudeVoice";

/** Each mounted Claude tab's terminal, by tab id (TerminalPane registers). */
export const voiceTerms = new Map<string, () => Terminal | null>();

const bytes = (s: string) => Array.from(new TextEncoder().encode(s));

/** The screen's last rows with content, each without its dim cells (the
 *  input box's placeholder is drawn dim). */
function rows(t: Terminal, n: number): string[] {
  const buf = t.buffer.active;
  const top = buf.viewportY;
  let last = top + t.rows - 1;
  while (last >= top && !buf.getLine(last)?.translateToString(true).trim()) last--;
  const out: string[] = [];
  for (let i = Math.max(top, last - n + 1); i <= last; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    let s = "";
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x);
      if (c && c.getWidth() > 0) s += c.isDim() ? " " : c.getChars() || " ";
    }
    out.push(s.trimEnd());
  }
  return out;
}

const BTN = "flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[12.5px] text-[var(--color-fg-faint)] hover:bg-[var(--color-bg-2)] hover:text-[var(--color-fg)]";
const ON = "bg-[var(--color-err)]/15 text-[var(--color-err)] hover:bg-[var(--color-err)]/25 hover:text-[var(--color-err)]";

export function VoiceButtons({ pty, term }: { pty: () => string | null; term: () => Terminal | null }) {
  const { t } = useTranslation("task");
  const [talking, setTalking] = useState<"hold" | "tap" | null>(null);
  const [calling, setCalling] = useState(false);
  const holder = useRef<number | undefined>(undefined);
  const want = useRef<"hold" | "tap" | null>(null);

  // A call shows in Claude Code's footer, whoever started or ended it.
  useEffect(() => {
    const look = () => { const tm = term(); if (tm) setCalling(inCall(rows(tm, 4))); };
    look();
    const id = window.setInterval(look, 1000);
    return () => window.clearInterval(id);
  }, [term]);
  useEffect(() => () => window.clearInterval(holder.current), []);

  const write = (s: string) => { const id = pty(); if (id) void ipc.ptyWrite(id, bytes(s)); };
  const box = () => { const tm = term(); return tm ? boxText(rows(tm, 12)) : null; };
  const refuse = (key: string) => { useUI.getState().pushToast(t(key), "error"); return false; };
  /** Claude Code's box must be empty to take a slash command. */
  const command = (cmd: string) => {
    const b = box();
    if (b === null) return refuse("footer.voiceNoBox");
    if (b) return refuse("footer.voiceBoxBusy");
    write(`${cmd}\r`);
    return true;
  };

  const start = async (kind: "hold" | "tap") => {
    want.current = kind;
    if (!(await claudeVoiceHoldOn().catch(() => false))) {
      if (!command("/voice hold")) return void (want.current = null);
      await new Promise(r => setTimeout(r, MODE_SETTLE_MS));
    }
    // Let go while the mode was set.
    if (want.current !== kind) return;
    setTalking(kind);
    write(HOLD_KEY);
    holder.current = window.setInterval(() => write(HOLD_KEY), HOLD_EVERY_MS);
  };
  const stop = () => {
    want.current = null;
    window.clearInterval(holder.current);
    holder.current = undefined;
    setTalking(null);
  };

  // A hold ends wherever the button is let go.
  useEffect(() => {
    if (talking !== "hold") return;
    window.addEventListener("pointerup", stop);
    return () => window.removeEventListener("pointerup", stop);
  }, [talking]);

  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  return (
    <>
      <button type="button" title={t("footer.voiceHoldTip")} aria-label={talking === "hold" ? t("footer.voiceListening") : t("footer.voiceHold")} onMouseDown={keepFocus} disabled={calling || talking === "tap"}
        onPointerDown={e => { if (e.button === 0) void start("hold"); }}
        onPointerUp={() => { if (want.current === "hold") stop(); }}
        className={cn(BTN, talking === "hold" && ON, "disabled:opacity-40")}>
        <Mic className="h-3.5 w-3.5" />
      </button>
      <button type="button" title={t("footer.voiceTapTip")} aria-label={talking === "tap" ? t("footer.voiceStop") : t("footer.voiceTap")} onMouseDown={keepFocus} disabled={calling || talking === "hold"}
        onClick={() => (talking === "tap" ? stop() : void start("tap"))}
        className={cn(BTN, talking === "tap" && ON, "disabled:opacity-40")}>
        <MicVocal className="h-3.5 w-3.5" />
      </button>
      <button type="button" title={calling ? t("footer.voiceHangUpTip") : t("footer.voiceCallTip")} aria-label={calling ? t("footer.voiceHangUp") : t("footer.voiceCall")} onMouseDown={keepFocus} disabled={!!talking}
        onClick={() => { if (calling) { write(HANG_UP); setCalling(false); } else if (command("/voice call")) setCalling(true); }}
        className={cn(BTN, calling && ON, "disabled:opacity-40")}>
        {calling ? <PhoneOff className="h-3.5 w-3.5" /> : <Phone className="h-3.5 w-3.5" />}
      </button>
    </>
  );
}
