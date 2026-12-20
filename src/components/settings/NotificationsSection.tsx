// Notifications and status: how Termic tells you an agent needs you, both
// out of the app (desktop notification, sound) and inside it (the tab and
// sidebar indicators).

import { useEffect, useState } from "react";
import { useTranslation, Trans } from "react-i18next";
import { ensureNotifyPermission, phonesNotifyPrefs, phonesSetNotifyPrefs, previewCompletionSound } from "@/lib/ipc";
import { listen } from "@tauri-apps/api/event";
import { Button } from "@/components/ui/Button";
import { usePrefs } from "@/store/prefs";
import { useApp } from "@/store/app";
import { AGENT_HOOKS_HIGHLIGHT } from "./AgentHooksBlock";
import { Block, SectionTitle, Toggle } from "./Controls";
import { cn } from "@/lib/utils";
import { taskLabel } from "@/lib/taskLabel";
import { COMPLETION_SOUND_OPTIONS, COMPLETION_SOUND_SUPPORTED } from "@/lib/notificationSounds";
import { TaskWorkBadge } from "@/components/TaskWorkBadge";
import type { DelegatedWork } from "@/lib/delegatedWork";
import { Archive, Check, ChevronDown, ExternalLink, GitMerge, GitPullRequest } from "lucide-react";
import { DropdownItem, DropdownMenu, DropdownRoot, DropdownTrigger } from "@/components/ui/Dropdown";
import { ToastFrame } from "@/components/ui/Toaster";
import { NOTICES, type NoticeKey } from "@/lib/notices";
import type { Toast } from "@/store/ui";

/** A stand-in report, so the rows can draw the marks that depend on one. */
const HELD: DelegatedWork = { label: "subagent", count: 2, ids: [] };

export function NotificationsSection() {
  const { t } = useTranslation("settings");
  const desktopNotifications = usePrefs(s => s.desktopNotifications);
  const setDesktopNotifications = usePrefs(s => s.setDesktopNotifications);
  const attentionPanel = usePrefs(s => s.attentionPanel);
  const setAttentionPanel = usePrefs(s => s.setAttentionPanel);
  const completionSound = usePrefs(s => s.completionSound);
  const setCompletionSound = usePrefs(s => s.setCompletionSound);
  const completionSoundId = usePrefs(s => s.completionSoundId);
  const setCompletionSoundId = usePrefs(s => s.setCompletionSoundId);
  const settledHighlight = usePrefs(s => s.settledHighlight);
  const setSettledHighlight = usePrefs(s => s.setSettledHighlight);
  const workingIndicator = usePrefs(s => s.workingIndicator);
  const partialDoneIndicator = usePrefs(s => s.partialDoneIndicator);
  const setPartialDoneIndicator = usePrefs(s => s.setPartialDoneIndicator);
  const attentionIndicator = usePrefs(s => s.attentionIndicator);
  const setAttentionIndicator = usePrefs(s => s.setAttentionIndicator);
  const setWorkingIndicator = usePrefs(s => s.setWorkingIndicator);

  return (
    <div className="flex flex-col gap-7">
      <SectionTitle title={t("rail.notifications")} />

      <NoticesBlock />

      <Block>
        {/* GH #468: answer a waiting agent without switching to Termic. */}
        <Toggle
          label={t("notifications.attentionPanel.label")}
          hint={t("notifications.attentionPanel.hint")}
          value={attentionPanel}
          onChange={setAttentionPanel}
        />
      </Block>

      <Block>
        <Toggle
          label={t("notifications.desktop.label")}
          hint={t("notifications.desktop.hint")}
          value={desktopNotifications}
          onChange={(v) => {
            setDesktopNotifications(v);
            // Trigger the macOS permission prompt the moment the user opts
            // in, so the dialog appears in context instead of mid-task.
            if (v) ensureNotifyPermission();
          }}
        />
      </Block>

      <Block>
        {/* Per phone now: each phone's card in Settings > Mobile. */}
        <div data-testid="phone-push-moved" className="flex items-start justify-between gap-6">
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-medium">{t("notifications.phones.label")}</div>
            <div className="mt-0.5 text-[12.5px] text-[var(--color-fg-dim)]">{t("notifications.phones.perPhone")}</div>
          </div>
          <Button variant="secondary" size="sm" data-testid="phone-push-open-mobile" onClick={() => useApp.getState().openSettings("mobile")}>
            {t("notifications.phones.openMobile")}
          </Button>
        </div>
      </Block>

      {/* macOS-only: the sound catalog is macOS system-sound names (plus a
          .caf installed into ~/Library/Sounds) — none resolve elsewhere. */}
      {COMPLETION_SOUND_SUPPORTED && (
      <Block>
        {/* The sound plays INSIDE the desktop notification — with
            notifications off it can never fire, so lock the controls
            instead of letting Preview suggest otherwise. */}
        <div className={cn(!desktopNotifications && "pointer-events-none opacity-50 select-none")}>
        <Toggle
          label={t("notifications.sound.label")}
          hint={t("notifications.sound.hint")}
          value={completionSound}
          onChange={setCompletionSound}
        />
        <div className="mt-3 max-w-sm">
          <div className="flex items-center gap-2">
            <select
              value={completionSoundId}
              onChange={(e) => setCompletionSoundId(e.target.value as typeof completionSoundId)}
              className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] pl-3 pr-8 text-[13px] text-[var(--color-fg)] outline-none transition-colors focus:border-[var(--color-accent)] focus:ring-[3px] focus:ring-[var(--color-accent-soft)]"
            >
              {COMPLETION_SOUND_OPTIONS.map(option => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
            <Button
              variant="secondary"
              size="md"
              className="h-9 shrink-0"
              onClick={() => {
                // Preview with a real project · task title so the
                // banner looks exactly like an agent-finished notification.
                const st = useApp.getState();
                const task =
                  st.tasks.find(w => w.id === st.activeTaskId && !w.archived) ??
                  st.tasks.find(w => !w.archived);
                const proj = task && st.projects.find(p => p.id === task.project_id);
                const label = task
                  ? taskLabel(task, usePrefs.getState().useBranchAsTaskName)
                  : "";
                const title = task && proj?.name
                  ? `${proj.name} · ${label || t("notifications.sound.taskFallback")}`
                  : (label || t("notifications.sound.titleFallback"));
                previewCompletionSound(completionSoundId, { title, body: t("notifications.sound.body") });
              }}
              title={t("notifications.sound.previewTip")}
            >
              {t("notifications.sound.preview")}
            </Button>
          </div>
        </div>
        </div>
        {!desktopNotifications && (
          <p className="mt-2 text-[12px] text-[var(--color-fg-faint)]">
            {t("notifications.sound.lockedNote")}
          </p>
        )}
      </Block>
      )}

      {/* One block, one row per mark, each row showing the mark it governs.
          They were four separate blocks of prose describing small circles,
          which is the hardest possible way to answer "which dot is that".

          The order and the indent are the model: everything mid-turn hangs
          off Working, because "do not show me busy agents" is one question,
          and a user who answers no does not want a quieter ring instead. */}
      <Block>
        <div className="text-[13px] font-medium text-[var(--color-fg)]">
          {t("notifications.marksTitle")}
        </div>
        <div className="mt-3 flex flex-col gap-3.5">
          <Toggle
            mark={<TaskWorkBadge reason="working" preview />}
            label={t("notifications.markWorking.label")}
            hint={t("notifications.markWorking.hint")}
            value={workingIndicator}
            onChange={setWorkingIndicator}
          />
          {/* Both children go dim when Working is off, because neither can
              draw: one has no switch of its own and the other's is moot.
              Showing them live under a dead parent is a switch that does
              nothing, which reads as a bug. */}
          <div className={cn("ml-6 flex items-start gap-2", !workingIndicator && "opacity-40")}>
            <span className="mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center">
              <TaskWorkBadge reason="delegated" delegated={HELD} preview />
            </span>
            <div className="text-[12.5px] leading-snug text-[var(--color-fg-dim)]">
              {t("notifications.markDelegated")}
            </div>
          </div>
          <div className="ml-6">
            <Toggle
              mark={<TaskWorkBadge reason="working" delegated={{ ...HELD, partial: true }} preview />}
              label={t("notifications.markPartial.label")}
              hint={t("notifications.markPartial.hint")}
              value={partialDoneIndicator}
              onChange={setPartialDoneIndicator}
              disabled={!workingIndicator}
            />
          </div>
          <Toggle
            mark={<TaskWorkBadge reason="done" preview />}
            label={t("notifications.markDone.label")}
            hint={t("notifications.markDone.hint")}
            value={settledHighlight}
            onChange={setSettledHighlight}
          />
          <Toggle
            mark={<TaskWorkBadge reason="attention" preview />}
            label={t("notifications.markAttention.label")}
            hint={t("notifications.markAttention.hint")}
            value={attentionIndicator}
            onChange={setAttentionIndicator}
          />
        </div>
      </Block>

      {/* The marks above are all downstream of work-state detection,
          and agent hooks is where that detection comes from. It lives on the
          Agents page because it writes into an agent's own config, so this is
          a pointer rather than the thing itself. */}
      <p className="text-[12.5px] text-[var(--color-fg-dim)]">
        <Trans
          t={t}
          i18nKey="notifications.hooksNote"
          components={{ 1: (
            <button
              type="button"
              className="text-[var(--color-accent)] hover:underline"
              onClick={() => useApp.getState().openSettings("agents", undefined, AGENT_HOOKS_HIGHLIGHT)}
            />
          ) }}
        />
      </p>
    </div>
  );
}

/** Every notice that can be muted, each drawn as the real card it is, beside
 *  its on/off switch: "which one is that" answers itself. */
function NoticesBlock() {
  const { t } = useTranslation("settings");
  const muted = usePrefs(s => s.mutedNotices);
  const setMuted = usePrefs(s => s.setNoticeMuted);
  const label = "PR #42";
  const name = t("notifications.notices.sampleTask");
  const at = Date.now();
  const samples: Record<NoticeKey, Omit<Toast, "id" | "ttlMs" | "sticky">> = {
    prMergedAsk: {
      kind: "info", icon: GitMerge, tone: "pr-merged", notice: "prMergedAsk", createdAt: at,
      title: t("backend:pr.mergedTitle", { label }),
      msg: t("backend:pr.mergedAskBody", { name }),
      actions: [{ label: t("backend:pr.archiveAction"), icon: Archive, onClick: () => {} }],
    },
    prMergedAuto: {
      kind: "success", icon: GitMerge, tone: "pr-merged", notice: "prMergedAuto", createdAt: at,
      title: t("backend:pr.mergedTitle", { label }),
      msg: t("backend:pr.mergedAutoBody", { name }),
      actions: [],
    },
    prOpened: {
      kind: "info", icon: GitPullRequest, tone: "pr-open", notice: "prOpened", createdAt: at,
      title: `${label} opened`,
      msg: name,
      actions: [{ label: t("notifications.notices.sampleOpen"), icon: ExternalLink, onClick: () => {} }],
    },
  };
  return (
    <Block first id="notices">
      <div className="text-[13px] font-medium text-[var(--color-fg)]">{t("notifications.notices.title")}</div>
      <div className="mt-1 text-[12px] text-[var(--color-fg-dim)]">{t("notifications.notices.hint")}</div>
      {/* A grid, not a column: this list only grows. */}
      <div className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-x-6 gap-y-5">
        {NOTICES.map(key => {
          const on = !muted.includes(key);
          return (
            <div key={key} className="flex min-w-0 flex-col gap-2" data-testid={`notice-${key}`}>
              <Toggle label={t(`notifications.notices.${key}`)} value={on} onChange={v => setMuted(key, !v)} />
              <div className={cn("transition-opacity", !on && "opacity-40")}>
                <ToastFrame t={samples[key]} preview />
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-4 text-[12px] text-[var(--color-fg-dim)]">
        <Trans t={t} i18nKey="notifications.notices.mergeHint" components={{ b: <b className="font-medium text-[var(--color-fg)]" /> }} />
      </div>
    </Block>
  );
}

/** The delays a kind can wait for, in seconds; off is its own switch. */
const PHONE_DELAYS = [0, 30, 60, 120, 300, 900] as const;
/** What a switch turned back on starts at: Rust's NOTIFY_DEFAULTS (peers.rs). */
const PHONE_DEFAULTS: [number, number] = [30, 120];

/** "Notify paired phones": per kind (needs-you, finished turn) a switch and,
 *  while on, how long this computer must go unused first. Stored as one delay
 *  per kind by the Rust side (peers.json, -1 = off) so a paired phone reads
 *  and changes the same values; the phone draws the same two rows
 *  (termic-mobile NotifyControls). Shown here, under the phones in Settings >
 *  Remote control, and right after pairing; each placement passes its own
 *  test id prefix. */
export function PhonePushSetting({ testId, phone, bare }: { testId: string; phone: string; bare?: boolean }) {
  const { t } = useTranslation("settings");
  const [prefs, setPrefs] = useState<[number, number] | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => void phonesNotifyPrefs(phone).then(p => { if (live) setPrefs(p); }).catch(() => {});
    load();
    // A phone can change them: Rust says so with the peers change event.
    const off = listen("peer://changed", load);
    return () => { live = false; void off.then(f => f()); };
  }, [phone]);
  const label = (s: number) => s === 0 ? t("notifications.phones.now") : s < 60 ? t("notifications.phones.seconds", { count: s }) : t("notifications.phones.minutes", { count: s / 60 });
  const pick = (which: 0 | 1, v: number) => {
    if (!prefs) return;
    const next: [number, number] = which === 0 ? [v, prefs[1]] : [prefs[0], v];
    setPrefs(next);
    void phonesSetNotifyPrefs(phone, next[0], next[1]).catch(() => {});
  };
  const row = (which: 0 | 1, kind: "attention" | "done") => {
    const v = prefs?.[which] ?? -1;
    const on = v >= 0;
    return (
      <div data-testid={`${testId}-${kind}`} data-value={prefs ? v : ""} className="flex flex-col gap-2.5">
        <div data-testid={`${testId}-${kind}-switch`}>
          <Toggle label={t(`notifications.phones.${kind}`)} hint={t(`notifications.phones.${kind}Hint`)} value={on} disabled={!prefs}
            onChange={o => pick(which, o ? PHONE_DEFAULTS[which] : -1)} />
        </div>
        {on && (
          // A selector, as on the phone: the choice reads at a glance.
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] text-[var(--color-fg-dim)]">{t("notifications.phones.when")}</span>
            <DropdownRoot>
              <DropdownTrigger asChild>
                <button type="button" data-testid={`${testId}-${kind}-when`} data-value={v}
                  className="flex h-7 items-center gap-1 rounded-md border border-[var(--color-border)] px-2 text-[12.5px] text-[var(--color-fg)] hover:bg-[var(--color-hover)] data-[state=open]:bg-[var(--color-hover)]">
                  {label(v)}
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--color-fg-faint)]" />
                </button>
              </DropdownTrigger>
              <DropdownMenu align="start" className="w-[180px]">
                {PHONE_DELAYS.map(s => (
                  <DropdownItem key={s} data-testid={`${testId}-${kind}-${s}`} data-value={s} onSelect={() => pick(which, s)}>
                    <Check className={cn("h-4 w-4 shrink-0 text-[var(--color-accent)]", s === v ? "opacity-100" : "opacity-0")} />
                    <span>{label(s)}</span>
                  </DropdownItem>
                ))}
              </DropdownMenu>
            </DropdownRoot>
          </div>
        )}
      </div>
    );
  };
  return (
    <div>
      {!bare && <>
        <div className="text-[14px] font-medium">{t("notifications.phones.label")}</div>
        <div className="mt-0.5 text-[12.5px] text-[var(--color-fg-dim)]">{t("notifications.phones.hint")}</div>
      </>}
      <div className={cn("flex flex-col gap-5", !bare && "mt-4")}>
        {row(0, "attention")}
        {row(1, "done")}
      </div>
    </div>
  );
}
