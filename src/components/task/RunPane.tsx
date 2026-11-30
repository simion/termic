// Special Run tab (GH #54): a real PTY terminal running the project/member
// run (or setup) script. The controls (restart / stop) live IN the tab pill
// (see TabPill's runTab slot) — no extra chrome over the terminal.
//
// Restored tabs (runTab.idle) come back in their pane WITHOUT auto-firing
// the script: a placeholder with a play button waits for the user. Restart
// works by remounting TerminalPane (key={gen}): the unmount cleanup kills
// the old PTY, the fresh mount respawns the command. Scrollback loss on an
// explicit restart is expected. The pill's play/restart button and the
// UnifiedBar Run button both trigger it via `termic-run-tab-restart`.
// (Spotlight cwd is decided at spawn time inside TerminalPane, so each
// restart automatically picks worktree vs repo root.)

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Task, TerminalTab } from "@/lib/types";
import { useApp } from "@/store/app";
import { runTabPreviewUrl } from "@/lib/runTabs";
import { TerminalPane } from "./TerminalPane";
import { Play } from "lucide-react";

export function RunPane({ task, tab, active }: {
  task: Task;
  tab: TerminalTab;
  active?: boolean;
}) {
  const [gen, setGen] = useState(0);
  const [started, setStarted] = useState(!tab.runTab?.idle);
  const patchTab = useApp(s => s.patchTab);
  const { t } = useTranslation("panels");

  // A fresh run clears any prior failed flag — it's about the LAST run, not
  // this one, and should disappear the moment the user acts on it.
  const clearFailed = () => {
    const live = useApp.getState().tabs[task.id]?.find(t => t.id === tab.id) as TerminalTab | undefined;
    if (live?.runTab?.failed) patchTab(task.id, tab.id, { runTab: { ...live.runTab, failed: false } });
  };

  useEffect(() => {
    const onRestart = (e: Event) => {
      if ((e as CustomEvent<{ tabId?: string }>).detail?.tabId !== tab.id) return;
      clearFailed();
      setStarted(prev => {
        // Idle → first start: just mounting TerminalPane spawns the script;
        // bumping gen too would double-spawn.
        if (!prev) return true;
        setGen(g => g + 1);
        return prev;
      });
    };
    window.addEventListener("termic-run-tab-restart", onRestart);
    return () => window.removeEventListener("termic-run-tab-restart", onRestart);
  }, [tab.id]);

  // Read when it starts, and when the config or the ports change: the pill
  // shows the port (#479), and a restored tab comes back with no URL.
  const project = useApp(s => s.projects.find(p => p.id === task.project_id));
  const member = tab.runTab?.kind === "setup" ? undefined : tab.runTab?.member;
  useEffect(() => {
    if (member === undefined) return;
    let cancelled = false;
    void runTabPreviewUrl(task, member).catch(() => null).then(previewUrl => {
      const live = useApp.getState().tabs[task.id]?.find(x => x.id === tab.id) as TerminalTab | undefined;
      if (cancelled || !live?.runTab || (live.runTab.previewUrl ?? null) === previewUrl) return;
      patchTab(task.id, tab.id, { runTab: { ...live.runTab, previewUrl } });
    });
    return () => { cancelled = true; };
  }, [member, gen, started, tab.id, task.id, task.port, task.name, task.extra_named_ports, project?.preview_url, project?.run_scripts]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!started) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--color-bg)]">
        <button
          onClick={() => { clearFailed(); setStarted(true); }}
          title={t("runPane.runTitle", { title: tab.title })}
          className="flex h-12 w-12 items-center justify-center rounded-full border border-[var(--color-border)] text-[var(--color-fg-dim)] transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-fg)]"
        >
          <Play className="ml-0.5 h-5 w-5" />
        </button>
        <span className="text-[13px] text-[var(--color-fg-dim)]">
          {t("runPane.notRunning", { title: tab.title })}
        </span>
      </div>
    );
  }

  // key={gen}: restart = teardown (kills PTY) + fresh spawn.
  return <TerminalPane key={gen} task={task} tab={tab} active={!!active} />;
}
