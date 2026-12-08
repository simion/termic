// Broadcast: type one message, fire it into several already-open agents
// at once. Same injection path as the prompt library (agentSend): write the
// text + a carriage return straight to each PTY.
//
// Three modes, driven by the UI store:
//   - task     (broadcastForTaskId)    → every live agent/shell tab of ONE
//                                        task.
//   - project  (broadcastForProjectId) → the MAIN agent (the default,
//                                        main-pane tab) of every task in
//                                        the project.
//   - tasks    (broadcastForTaskIds)   → the MAIN agent of each listed task:
//                                        a task group, or the sidebar's
//                                        multi-selection.
// Project and tasks mode share one target rule (lib/broadcastTargets.ts);
// project mode just picks its task list live from the project.

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUI } from "@/store/ui";
import { useApp } from "@/store/app";
import { AppDialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { CliIcon, CLI_BRAND_COLOR, resolveIconId } from "@/icons/cli";
import { sendMessageToPty } from "@/lib/agentSend";
import { isTerminalCli } from "@/lib/agents";
import { cn } from "@/lib/utils";
import { usePrefs } from "@/store/prefs";
import { taskLabel } from "@/lib/taskLabel";
import { Check, Megaphone } from "lucide-react";
import { liveMainAgent, taskBroadcastTabs } from "@/lib/broadcastTargets";
import type { Tab, TerminalTab } from "@/lib/types";

// Stable empty map so a CLOSED dialog's tabs selector keeps returning the same
// reference — otherwise it would re-render on every app-wide patchTab.
const EMPTY_TABS: Record<string, Tab[]> = {};

/** One broadcast destination: a live-PTY tab plus the task it belongs to
 *  (project mode spans tasks, so the taskId can't be a single dialog-level
 *  value) and the label to show for it. */
interface BTarget { tab: TerminalTab; taskId: string; label: string }

function tabLabel(t: TerminalTab): string {
  return t.customTitle ? t.title : (t.liveTitle || t.title);
}

export function BroadcastDialog() {
  const { t } = useTranslation("dialogs");
  const taskId = useUI(s => s.broadcastForTaskId);
  const projectId = useUI(s => s.broadcastForProjectId);
  const taskIds = useUI(s => s.broadcastForTaskIds);
  const close = useUI(s => s.closeBroadcast);
  const pushToast = useUI(s => s.pushToast);
  const agents = useApp(s => s.agents);
  // Only subscribe to the live tab map while OPEN; closed → stable empty ref,
  // so unrelated tab churn never re-renders this dialog.
  const allTabs = useApp(s => (taskId || projectId || taskIds) ? s.tabs : EMPTY_TABS);
  const tasks = useApp(s => s.tasks);
  const useBranchAsTaskName = usePrefs(s => s.useBranchAsTaskName);
  const patchTab = useApp(s => s.patchTab);

  const open = !!taskId || !!projectId || !!taskIds;
  // Project and tasks mode: one main agent per task, all checked by default.
  const mainMode = !!projectId || !!taskIds;

  // Targets. Task mode = every live terminal tab (agents + shells, but
  // never Run/Setup — text typed into a dev server's stdin is never what a
  // broadcast means). Project and tasks mode = the main agent of each task
  // (lib/broadcastTargets.ts), in sidebar order.
  const targets = useMemo<BTarget[]>(() => {
    if (taskId) {
      return taskBroadcastTabs(allTabs[taskId])
        .map(t => ({ tab: t, taskId, label: tabLabel(t) }));
    }
    if (projectId || taskIds) {
      const wanted = taskIds ? new Set(taskIds) : null;
      const out: BTarget[] = [];
      for (const w of tasks) {
        if (w.archived) continue;
        if (wanted ? !wanted.has(w.id) : w.project_id !== projectId) continue;
        const main = liveMainAgent(allTabs[w.id]);
        if (main) out.push({ tab: main, taskId: w.id, label: taskLabel(w, useBranchAsTaskName) });
      }
      return out;
    }
    return [];
  }, [taskId, projectId, taskIds, allTabs, tasks, useBranchAsTaskName]);

  const [msg, setMsg] = useState("");
  // Per-tab checkbox OVERRIDES of the default. A tab with no override falls
  // back to its default, so a tab whose PTY spawns *after* the dialog opened
  // still comes up at its default, and only explicit toggles deviate.
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});

  // Default checked: project/tasks mode targets are all main agents, so all
  // on. Task mode keeps the old rule (agents on, raw shells / custom off).
  function defaultOn(t: TerminalTab): boolean {
    return mainMode ? true : !isTerminalCli(t.cli, agents);
  }
  function isSelected(t: TerminalTab): boolean {
    return overrides[t.id] ?? defaultOn(t);
  }

  // (Re-)open: clear the message and any prior overrides.
  useEffect(() => {
    if (!open) return;
    setMsg("");
    setOverrides({});
  }, [taskId, projectId, taskIds, open]);

  // Auto-grow the textarea: reset to its `rows`-based height (the 5-row
  // minimum), then expand to fit the content. max-height CSS caps it and
  // overflow-y takes over past that.
  function grow(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }

  function toggle(t: TerminalTab) {
    setOverrides(o => ({ ...o, [t.id]: !(o[t.id] ?? defaultOn(t)) }));
  }

  function send() {
    const picked = targets.filter(x => isSelected(x.tab) && x.tab.ptyId);
    if (!picked.length || !msg.trim()) return;
    // sendMessageToPty writes the text then the Enter (CR) on its own a beat
    // later — agent TUIs (claude especially) treat a `\r` in the same burst
    // as the text as a literal newline, not a submit.
    const now = Date.now();
    for (const x of picked) sendMessageToPty(x.tab.ptyId!, msg);
    // Stamp lastInputAt so TerminalPane's submittedSinceSpawn ref is armed.
    // Broadcast bypasses term.onData (it writes directly to the PTY), so
    // without this the title-based working detector stays suppressed and
    // agents like Gemini never get a working→done transition for broadcast work.
    for (const x of picked) patchTab(x.taskId, x.tab.id, { lastInputAt: now });
    close();
    pushToast(t(picked.length === 1 ? "broadcast.toastOne" : "broadcast.toastMany", { count: picked.length }));
  }

  const selectedCount = targets.filter(x => isSelected(x.tab)).length;
  const canSend = selectedCount > 0 && msg.trim().length > 0;

  return (
    <AppDialog
      open={open}
      onOpenChange={(v) => (v ? null : close())}
      title={t("broadcast.title")}
      description={projectId
        ? t("broadcast.descProject")
        : taskIds ? t("broadcast.descTasks") : t("broadcast.descTask")}
      className="max-w-2xl"
    >
      {targets.length === 0 ? (
        <p className="mt-2 text-[13.5px] text-[var(--color-fg-dim)]">
          {projectId
            ? t("broadcast.emptyProject")
            : taskIds ? t("broadcast.emptyTasks") : t("broadcast.emptyTask")}
        </p>
      ) : (
        <>
          <div className="mt-2 flex flex-col gap-0.5">
            {targets.map(({ tab: t, taskId: targetTaskId, label }) => {
              const on = isSelected(t);
              return (
                <button
                  key={t.id}
                  data-testid="broadcast-target"
                  data-task-id={targetTaskId}
                  data-selected={on ? "" : undefined}
                  onClick={() => toggle(t)}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors",
                    on ? "bg-[var(--color-bg-2)]" : "hover:bg-[var(--color-hover)]",
                  )}
                >
                  <span className={cn(
                    "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                    on
                      ? "border-[var(--color-accent)] bg-[var(--color-accent-deep)] text-white"
                      : "border-[var(--color-border)]",
                  )}>
                    {on && <Check className="h-3 w-3" strokeWidth={3} />}
                  </span>
                  <span className={cn("shrink-0", CLI_BRAND_COLOR[resolveIconId(t.cli, agents)])}>
                    <CliIcon cli={resolveIconId(t.cli, agents)} className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[var(--color-fg)]">
                    {label}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Plain textarea — Enter inserts a newline like any textarea.
              Sending is the explicit Send button only (no key shortcut),
              so a multi-line broadcast can't fire mid-thought. Height
              auto-grows with the content up to a cap, then scrolls. */}
          <textarea
            autoFocus
            // No native autocorrect / autocapitalize / spellcheck — this
            // is a command channel to agents, not prose; macOS text
            // substitution mangling a path or flag is never wanted.
            autoCorrect="off"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            value={msg}
            onChange={e => { setMsg(e.target.value); grow(e.currentTarget); }}
            rows={5}
            placeholder={t("broadcast.placeholder")}
            className="mt-3 max-h-[40vh] w-full resize-none overflow-y-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-2 text-[13px] text-[var(--color-fg)] outline-none focus:border-[var(--color-accent-soft)]"
          />

          <div className="mt-3 flex items-center justify-between">
            <span className="text-[12px] text-[var(--color-fg-faint)]">
              {t("broadcast.selectedCount", { selected: selectedCount, total: targets.length })}
            </span>
            <Button variant="primary" size="sm" disabled={!canSend} onClick={send}>
              <Megaphone className="h-3.5 w-3.5" />
              {t("broadcast.send")}
            </Button>
          </div>
        </>
      )}
    </AppDialog>
  );
}
