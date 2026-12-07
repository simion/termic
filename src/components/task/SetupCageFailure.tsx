// A setup that failed in its task's cage, or that Rust would not let run
// (spec/caged-task-spawn, T11, mocks 3a/3b). The banner names the cage, the
// list below it is what the cage denied during this run (the setup bundle is
// keyed `{task}:setup`, so these are the setup's own denies, not the agent's),
// and "Rerun setup uncaged…" is the one way out. It lives only here: a Tauri
// command behind a confirm, never a CLI verb, so no agent can reach it.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldOff } from "lucide-react";
import * as ipc from "@/lib/ipc";
import { i18n } from "@/lib/i18n";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { effectiveSandboxMode, type Task, type TerminalTab } from "@/lib/types";
import { TerminalExitedBanner } from "@/components/task/TerminalExitedBanner";

/** How Rust's `decide_setup` refusal starts (`SETUP_REFUSED` in lib.rs).
 *  Only that refusal gets the "agent created this task" handling; any other
 *  failed setup spawn is a plain failure. */
export const SETUP_REFUSED = "Setup did not run: an agent created this task";

/** The deny-tracker key of a task's setup cage (`sandbox::setup_key`). */
export const setupKey = (taskId: string) => `${taskId}:setup`;

interface Denies { hosts: ipc.DenyHost[]; paths: ipc.DenyPath[] }

/** Ask, then grant one uncaged run. True when the user confirmed and the
 *  grant landed. */
export async function confirmRerunUncaged(task: Task, script: string): Promise<boolean> {
  const t = (k: string, o?: Record<string, unknown>) => i18n.t(`task:${k}`, o);
  const parent = task.created_by ? useApp.getState().tasks.find(x => x.id === task.created_by!.task_id)?.name : undefined;
  const ok = await useUI.getState().askConfirm({
    title: t("setupCage.confirmTitle", { task: task.name }),
    message: [
      parent ? t("setupCage.confirmWho", { parent }) : t("setupCage.confirmWhoUnknown"),
      t("setupCage.confirmAsYou"),
      t("setupCage.confirmOnce"),
    ].join(" "),
    preview: script,
    confirmLabel: t("setupCage.confirmRun"),
    destructive: true,
    focusCancel: true,
  });
  if (!ok) return false;
  try {
    await ipc.setupRerunUncaged(task.id, script);
    return true;
  } catch (e) {
    useUI.getState().pushToast(String(e), "error");
    return false;
  }
}

export function SetupCageFailure({ task, tab, onRestart }: {
  task: Task;
  tab: TerminalTab;
  /** Start the setup tab again (clears its failed flag). */
  onRestart: () => void;
}) {
  const { t } = useTranslation("task");
  const refused = tab.runTab?.cage === "refused";
  const [denies, setDenies] = useState<Denies | null>(null);
  useEffect(() => {
    if (refused) return;
    let live = true;
    const key = setupKey(task.id);
    Promise.all([
      ipc.sandboxRecentDeniedHosts(key).catch(() => []),
      ipc.sandboxRecentDeniedPaths(key).catch(() => []),
    ]).then(([hosts, paths]) => { if (live) setDenies({ hosts, paths }); });
    return () => { live = false; };
  }, [task.id, refused]);

  const mode = t(effectiveSandboxMode(task) === "enforce-fs" ? "setupCage.modeFs" : "setupCage.mode");
  const blocked = denies ? denies.hosts.length + denies.paths.length : 0;
  const label = refused
    ? t("setupCage.refused")
    : blocked > 0 ? t("setupCage.failedBlocked", { mode, count: blocked }) : t("setupCage.failed", { mode });

  return (
    <div data-testid="setup-cage-failure" className="flex shrink-0 flex-col">
      <TerminalExitedBanner
        label={label}
        actionLabel={t("terminal.runSetupAgain")}
        tone="warning"
        onAction={onRestart}
        secondary={{
          label: t("setupCage.rerunUncaged"),
          icon: ShieldOff,
          title: t("setupCage.rerunUncagedTip"),
          onAction: () => { void confirmRerunUncaged(task, tab.command ?? "").then(ok => { if (ok) onRestart(); }); },
        }}
      />
      {denies && blocked > 0 && (
        <div data-testid="setup-cage-denies" className="max-h-40 overflow-auto border-b border-[var(--color-border-soft)] bg-[var(--color-bg-1)] px-3 py-1.5 text-[12px]">
          <div className="mb-1 text-[var(--color-fg-dim)]">{t("setupCage.deniesTitle")}</div>
          {denies.hosts.map(h => (
            <div key={`h:${h.host}`} className="flex gap-2 font-mono">
              <span className="w-14 shrink-0 text-[var(--color-fg-dim)]">{t("setupCage.network")}</span>
              <span className="truncate text-[var(--color-fg)]">{h.host}</span>
              <span className="text-[var(--color-fg-dim)]">×{h.count}</span>
            </div>
          ))}
          {denies.paths.map(p => (
            <div key={`p:${p.path}`} className="flex gap-2 font-mono">
              <span className="w-14 shrink-0 text-[var(--color-fg-dim)]">{t("setupCage.file")}</span>
              <span className="truncate text-[var(--color-fg)]">{p.path}</span>
              <span className="shrink-0 text-[var(--color-fg-dim)]">{p.last_proc ? `${p.last_proc} ` : ""}×{p.count}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
