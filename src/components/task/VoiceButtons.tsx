// An agent's own voice from the task footer: hold to talk, tap to start
// and stop dictating, call and hang up. Termic only works its keys (as the
// phone does, remote_voice.rs); the agent records the Mac's microphone and
// puts the words in its input box, where they can be edited before Enter.
// Claude Code dictates while its push-to-talk key is held; Antigravity
// records from `/voice dictate` until Enter inserts the words.

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Terminal } from "@xterm/xterm";
import { Mic, MicOff, MicVocal, Phone, PhoneOff } from "lucide-react";
import * as ipc from "@/lib/ipc";
import { claudeVoiceHoldOn } from "@/lib/remote";
import { useUI } from "@/store/ui";
import { cn } from "@/lib/utils";
import { AGY_HANG_UP, CALL_COMMAND, CODEX_TOGGLE, DICTATES, codexBoxText, HANG_UP, HOLD_EVERY_MS, HOLD_KEY, MODE_SETTLE_MS, VOICE_NAME, agyBoxText, boxText, type VoiceAgent } from "@/lib/claudeVoice";
import { lookForCalls, muteOtherCalls, setCallMuted, useVoiceCalls } from "@/lib/voiceCalls";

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

export function VoiceButtons({ tabId, pty, term, agent = "claude" }: { tabId: string; pty: () => string | null; term: () => Terminal | null; agent?: VoiceAgent }) {
  const { t } = useTranslation("task");
  const agy = agent === "agy";
  const codex = agent === "codex";
  const vars = { agent: VOICE_NAME[agent], cmd: CALL_COMMAND[agent] };
  const [talking, setTalking] = useState<"hold" | "tap" | null>(null);
  // Whoever started or ended it: read from the agent's screen (voiceCalls.ts).
  const call = useVoiceCalls(s => s.calls[tabId]);
  const calling = !!call;
  /** Unmutes the calls elsewhere that this dictation muted. */
  const unmuteOthers = useRef<(() => void) | null>(null);
  const holder = useRef<number | undefined>(undefined);
  /** Antigravity's `/voice dictate` was entered (recording), and whether a
   *  stop came before it was: then the typed command is cleared instead. */
  const agyRec = useRef(false);
  const agyAbort = useRef(false);
  const want = useRef<"hold" | "tap" | null>(null);

  useEffect(() => () => { window.clearInterval(holder.current); unmuteOthers.current?.(); }, []);

  const write = (s: string) => { const id = pty(); if (id) void ipc.ptyWrite(id, bytes(s)); };
  const box = () => { const tm = term(); return tm ? (agy ? agyBoxText : codex ? codexBoxText : boxText)(rows(tm, 12)) : null; };
  const refuse = (key: string) => { useUI.getState().pushToast(t(key, vars), "error"); return false; };
  /** The agent's box must be empty to take a slash command. Antigravity's
   *  command menu takes an Enter sent with the text as its first match
   *  (`/voice dictate` ran `/voice`), so Enter waits for the box to show it. */
  const command = (cmd: string) => {
    const b = box();
    if (b === null) return refuse("footer.voiceNoBox");
    if (b) return refuse("footer.voiceBoxBusy");
    // Codex: F8 starts its conversation (the menu would only ask which /voice).
    if (codex) {
      write(CODEX_TOGGLE);
      return true;
    }
    if (!agy) {
      write(`${cmd}\r`);
      return true;
    }
    write(cmd);
    agyAbort.current = false;
    let tries = 0;
    const enter = () => {
      if (box() !== cmd && ++tries <= 30) return void window.setTimeout(enter, 50);
      window.setTimeout(() => {
        // Let go before it started: clear the line (ctrl+e, ctrl+u), no Enter.
        if (agyAbort.current) return write("\x05\x15");
        write("\r");
        if (cmd === "/voice dictate") agyRec.current = true;
      }, 300);
    };
    enter();
    return true;
  };

  const start = async (kind: "hold" | "tap") => {
    want.current = kind;
    unmuteOthers.current ??= muteOtherCalls(tabId);
    const refused = () => { want.current = null; unmuteOthers.current?.(); unmuteOthers.current = null; };
    if (agy) {
      if (!command("/voice dictate")) return refused();
      setTalking(kind);
      return;
    }
    if (!(await claudeVoiceHoldOn().catch(() => false))) {
      if (!command("/voice hold")) return refused();
      await new Promise(r => setTimeout(r, MODE_SETTLE_MS));
    }
    // Let go while the mode was set.
    if (want.current !== kind) return;
    setTalking(kind);
    write(HOLD_KEY);
    holder.current = window.setInterval(() => write(HOLD_KEY), HOLD_EVERY_MS);
  };
  const stop = () => {
    // Antigravity: Enter inserts what it heard (Esc would discard it).
    if (agy && want.current) {
      if (agyRec.current) write("\r");
      else agyAbort.current = true;
      agyRec.current = false;
    }
    want.current = null;
    window.clearInterval(holder.current);
    holder.current = undefined;
    unmuteOthers.current?.();
    unmuteOthers.current = null;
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
      {DICTATES[agent] && <>
      <button type="button" data-testid="voice-hold" title={t("footer.voiceHoldTip", vars)} aria-label={talking === "hold" ? t("footer.voiceListening") : t("footer.voiceHold")} onMouseDown={keepFocus} disabled={calling || talking === "tap"}
        onPointerDown={e => { if (e.button === 0) void start("hold"); }}
        onPointerUp={() => { if (want.current === "hold") stop(); }}
        className={cn(BTN, talking === "hold" && ON, "disabled:opacity-40")}>
        <Mic className="h-3.5 w-3.5" />
      </button>
      <button type="button" data-testid="voice-tap" title={t("footer.voiceTapTip", vars)} aria-label={talking === "tap" ? t("footer.voiceStop") : t("footer.voiceTap")} onMouseDown={keepFocus} disabled={calling || talking === "hold"}
        onClick={() => (talking === "tap" ? stop() : void start("tap"))}
        className={cn(BTN, talking === "tap" && ON, "disabled:opacity-40")}>
        <MicVocal className="h-3.5 w-3.5" />
      </button>
      </>}
      {call && (
        <button type="button" data-testid="voice-mute" title={call.muted ? t("footer.voiceUnmute") : t("footer.voiceMute")} aria-label={call.muted ? t("footer.voiceUnmute") : t("footer.voiceMute")} aria-pressed={call.muted} onMouseDown={keepFocus}
          onClick={() => setCallMuted(tabId, !call.muted)}
          className={cn(BTN, call.muted && ON)}>
          {call.muted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
        </button>
      )}
      <button type="button" data-testid="voice-call" title={calling ? t("footer.voiceHangUpTip") : t("footer.voiceCallTip", vars)} aria-label={calling ? t("footer.voiceHangUp") : t("footer.voiceCall")} onMouseDown={keepFocus} disabled={!!talking}
        onClick={() => { if (calling) { write(agy ? AGY_HANG_UP : codex ? CODEX_TOGGLE : HANG_UP); } else if (!command(CALL_COMMAND[agent])) return; window.setTimeout(lookForCalls, 300); }}
        className={cn(BTN, calling && ON, "disabled:opacity-40")}>
        {calling ? <PhoneOff className="h-3.5 w-3.5" /> : <Phone className="h-3.5 w-3.5" />}
      </button>
    </>
  );
}
