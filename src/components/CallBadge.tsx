// A call with an agent, on its sidebar row: red while it can hear you, a
// struck-out microphone while muted. A click mutes, so the call can be
// silenced from another task without going to it.

import { useTranslation } from "react-i18next";
import { MicOff, Phone } from "lucide-react";
import { cn } from "@/lib/utils";
import { setCallMuted, useVoiceCalls } from "@/lib/voiceCalls";

/** By tab, or for a whole task (its collapsed row): the first call in it. */
export function CallBadge({ taskId, tabId }: { taskId: string; tabId?: string }) {
  const { t } = useTranslation("chrome");
  const id = useVoiceCalls(s => tabId ? (s.calls[tabId] ? tabId : undefined) : Object.keys(s.calls).find(k => s.calls[k].taskId === taskId));
  const muted = useVoiceCalls(s => !!id && !!s.calls[id]?.muted);
  if (!id) return null;
  const label = muted ? t("callBadge.muted") : t("callBadge.live");
  const Icon = muted ? MicOff : Phone;
  return (
    <button
      type="button"
      data-testid="call-badge"
      data-muted={muted}
      title={label}
      aria-label={label}
      onPointerDown={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); setCallMuted(id, !muted); }}
      className={cn("flex h-4 w-4 shrink-0 items-center justify-center rounded",
        muted ? "bg-[var(--color-err)]/15 text-[var(--color-err)] hover:bg-[var(--color-err)]/30"
          : "bg-[var(--color-err)] text-[var(--color-bg)] hover:opacity-80")}
    >
      <Icon className="h-3 w-3" />
    </button>
  );
}
