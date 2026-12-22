// An agent's own voice from the task footer: hold to talk, tap to start
// and stop dictating, call and hang up. Termic only works its keys (as the
// phone does, remote_voice.rs); the agent records the Mac's microphone and
// puts the words in its input box, where they can be edited before Enter.
// Claude Code dictates while its push-to-talk key is held; Antigravity
// records from one F5 to the next. Whatever is already in the input box stays:
// the words join it, and a call leaves it alone.

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Terminal } from "@xterm/xterm";
import { Mic, MicOff, MicVocal, Phone, PhoneOff } from "lucide-react";
import * as ipc from "@/lib/ipc";
import { claudeVoiceHoldOn } from "@/lib/remote";
import { useUI } from "@/store/ui";
import { cn } from "@/lib/utils";
import { AGY_CALL, AGY_DICTATE, AGY_HANG_UP, boxText, CALL_COMMAND, CODEX_TOGGLE, DICTATES, HANG_UP, HOLD_EVERY_MS, HOLD_KEY, MODE_SETTLE_MS, STASH, VOICE_NAME, type VoiceAgent } from "@/lib/claudeVoice";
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
  const since = useRef(0);
  const want = useRef<"hold" | "tap" | null>(null);

  useEffect(() => () => { window.clearInterval(holder.current); unmuteOthers.current?.(); }, []);

  const write = (s: string) => { const id = pty(); if (id) void ipc.ptyWrite(id, bytes(s)); };
  /** Type a slash command into Claude Code. It needs the box to itself, so a
   *  draft is stashed (Ctrl+S), which Claude Code puts back by itself after. */
  const command = async (cmd: string) => {
    const tm = term();
    const draft = tm ? boxText(rows(tm, 12)) : null;
    if (draft === null) { useUI.getState().pushToast(t("footer.voiceNoBox", vars), "error"); return false; }
    if (draft) {
      write(STASH);
      await new Promise(r => setTimeout(r, 300));
    }
    write(`${cmd}\r`);
    return true;
  };

  const start = async (kind: "hold" | "tap") => {
    want.current = kind;
    since.current = Date.now();
    unmuteOthers.current ??= muteOtherCalls(tabId);
    const refused = () => { want.current = null; unmuteOthers.current?.(); unmuteOthers.current = null; };
    if (agy) {
      write(AGY_DICTATE);
      setTalking(kind);
      return;
    }
    if (!(await claudeVoiceHoldOn().catch(() => false))) {
      if (!(await command("/voice hold"))) return refused();
      await new Promise(r => setTimeout(r, MODE_SETTLE_MS));
    }
    // Let go while the mode was set.
    if (want.current !== kind) return;
    setTalking(kind);
    write(HOLD_KEY);
    holder.current = window.setInterval(() => write(HOLD_KEY), HOLD_EVERY_MS);
  };
  const stop = () => {
    // The second F5 inserts what it heard. Not if it stopped by itself (its
    // own key, or an error): then F5 would start another recording.
    const tm = term();
    if (agy && want.current && tm && (Date.now() - since.current < 1500 || rows(tm, 6).some(r => r.includes("Recording ")))) write(AGY_DICTATE);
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
        onClick={() => { if (calling) { write(agy ? AGY_HANG_UP : codex ? CODEX_TOGGLE : HANG_UP); } else if (agy) write(AGY_CALL); else if (codex) write(CODEX_TOGGLE); else void command(CALL_COMMAND.claude); window.setTimeout(lookForCalls, 700); }}
        className={cn(BTN, calling && ON, "disabled:opacity-40")}>
        {calling ? <PhoneOff className="h-3.5 w-3.5" /> : <Phone className="h-3.5 w-3.5" />}
      </button>
    </>
  );
}
