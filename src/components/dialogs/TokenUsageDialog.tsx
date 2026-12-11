// Which task ate the quota: tokens per task, agent and model over a window,
// read from the agents' own session logs (src-tauri/src/token_usage.rs).
//
// The footer chip says how much of a plan is gone; this says where it went.
// Tokens rather than dollars, so the model is shown beside every count: a
// million Opus tokens and a million Haiku tokens are not the same spend.

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { useUI } from "@/store/ui";
import { useApp } from "@/store/app";
import { AppDialog } from "@/components/ui/Dialog";
import { tokenUsageReport, type TokenUsageRow } from "@/lib/ipc";
import { agentDisplayName } from "@/lib/agents";
import { cn } from "@/lib/utils";

const WINDOWS = [5, 24, 24 * 7, 24 * 30] as const;

/** What counts toward the ranking. Cache reads are listed but left out: they
 *  are billed at a tenth of input, and counting them whole would put every
 *  long session on top whatever it actually spent. */
export function spent(r: Pick<TokenUsageRow, "input" | "output" | "cacheWrite">): number {
  return r.input + r.output + r.cacheWrite;
}

export function formatTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

interface Group {
  key: string;
  taskId: string | null;
  label: string;
  sub: string;
  /** A session no task owns, by the agent's own name for it. */
  title: string | null;
  archived: boolean;
  total: number;
  cacheRead: number;
  rows: TokenUsageRow[];
}

/** Rows to one group per task (or per folder no task owns), biggest first. */
export function groupUsage(rows: TokenUsageRow[]): Group[] {
  const by = new Map<string, Group>();
  for (const r of rows) {
    const key = r.taskId ?? `folder:${r.folder}\u0000${r.sessionTitle ?? ""}`;
    let g = by.get(key);
    if (!g) {
      g = {
        key, taskId: r.taskId, archived: r.archived,
        label: r.taskName ?? r.folder,
        sub: r.projectName ?? "",
        title: r.taskId ? null : r.sessionTitle,
        total: 0, cacheRead: 0, rows: [],
      };
      by.set(key, g);
    }
    g.total += spent(r);
    g.cacheRead += r.cacheRead;
    g.rows.push(r);
  }
  const out = [...by.values()];
  for (const g of out) g.rows.sort((a, b) => spent(b) - spent(a));
  return out.sort((a, b) => b.total - a.total);
}

export function TokenUsageDialog() {
  const { t } = useTranslation("dialogs");
  const open = useUI(s => s.tokenUsageOpen);
  const close = useUI(s => s.closeTokenUsage);
  const [hours, setHours] = useState<number>(5);
  const [rows, setRows] = useState<TokenUsageRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setRows(null);
    setError(null);
    tokenUsageReport(hours)
      .then(r => { if (live) setRows(r); })
      .catch(e => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [open, hours]);

  const groups = useMemo(() => groupUsage(rows ?? []), [rows]);
  const total = groups.reduce((a, g) => a + g.total, 0);

  const openTask = (id: string) => {
    useApp.getState().setActiveTask(id);
    close();
  };

  return (
    <AppDialog
      open={open}
      onOpenChange={v => { if (!v) close(); }}
      title={t("tokenUsage.title")}
      description={t("tokenUsage.description")}
      className="max-w-5xl"
    >
      <div className="flex items-center gap-1" role="radiogroup" aria-label={t("tokenUsage.window")}>
        {WINDOWS.map(h => (
          <button
            key={h}
            type="button"
            role="radio"
            aria-checked={hours === h}
            data-testid={`token-usage-window-${h}`}
            onClick={() => setHours(h)}
            className={cn(
              "rounded-md px-2.5 py-1 text-[12px]",
              hours === h
                ? "bg-[var(--color-bg-3)] font-semibold text-[var(--color-fg)]"
                : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)]",
            )}
          >
            {t(`tokenUsage.windows.${h}`)}
          </button>
        ))}
        {rows && total > 0 && (
          <span className="ml-auto text-[12px] text-[var(--color-fg-dim)]" data-testid="token-usage-total">
            {t("tokenUsage.total", { tokens: formatTokens(total) })}
          </span>
        )}
      </div>

      <div className="mt-3 max-h-[60vh] overflow-y-auto overflow-x-hidden" data-testid="token-usage-list">
        {!rows && !error && (
          <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-[var(--color-fg-dim)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" />
            {t("tokenUsage.loading")}
          </div>
        )}
        {error && <p className="py-10 text-center text-[13px] text-[var(--color-fg-dim)]">{t("tokenUsage.error", { error })}</p>}
        {rows && groups.length === 0 && (
          <p className="py-10 text-center text-[13px] text-[var(--color-fg-dim)]" data-testid="token-usage-empty">
            {t("tokenUsage.empty")}
          </p>
        )}
        {groups.map(g => (
          <section key={g.key} data-testid="token-usage-group" className="border-t border-[var(--color-border-soft)] py-2 first:border-0">
            <div className="flex items-baseline gap-2">
              {g.taskId && !g.archived ? (
                <button
                  type="button"
                  onClick={() => openTask(g.taskId!)}
                  className="truncate text-left text-[13px] font-semibold text-[var(--color-fg)] hover:underline"
                >
                  {g.label}
                </button>
              ) : (
                <span className="max-w-[60%] shrink-0 truncate font-mono text-[12px] text-[var(--color-fg)]" title={g.label}>
                  {g.taskId ? g.label : g.title ?? (g.sub ? t("tokenUsage.mainCheckout", { project: g.sub }) : t("tokenUsage.outside", { folder: g.label }))}
                </span>
              )}
              {g.title && (
                <span className="min-w-0 truncate text-[11.5px] text-[var(--color-fg-faint)]" title={g.label}>
                  {g.sub ? t("tokenUsage.mainCheckout", { project: g.sub }) : t("tokenUsage.outside", { folder: g.label })}
                </span>
              )}
              {g.sub && g.taskId && <span className="shrink-0 text-[11.5px] text-[var(--color-fg-faint)]">{g.sub}</span>}
              {g.archived && <span className="shrink-0 text-[11.5px] text-[var(--color-fg-faint)]">{t("tokenUsage.archived")}</span>}
              <span className="ml-auto shrink-0 font-mono text-[12.5px] text-[var(--color-fg)]" data-testid="token-usage-group-total">
                {formatTokens(g.total)}
              </span>
              <span className="w-12 shrink-0 text-right text-[11.5px] text-[var(--color-fg-dim)]">
                {total > 0 ? `${Math.round((g.total / total) * 100)}%` : ""}
              </span>
            </div>
            <div className="mt-1 h-1 overflow-hidden rounded bg-[var(--color-bg-3)]">
              <div className="h-full bg-[var(--color-accent)]" style={{ width: `${total > 0 ? (g.total / total) * 100 : 0}%` }} />
            </div>
            <table className="mt-1.5 w-full table-fixed text-[11.5px] text-[var(--color-fg-dim)]">
              <tbody>
                {g.rows.map(r => (
                  <tr key={`${r.agent}|${r.account ?? ""}|${r.model}`} data-testid="token-usage-row">
                    <td className="w-[34%] truncate py-0.5 pr-2">
                      {agentDisplayName(r.agent)}
                      {r.account && <span className="text-[var(--color-fg-faint)]"> · {r.account}</span>}
                    </td>
                    <td className="w-[30%] truncate py-0.5 pr-2 font-mono">{r.model}</td>
                    <td className="w-[14%] py-0.5 pr-2 text-right font-mono" title={t("tokenUsage.breakdown", {
                      input: formatTokens(r.input), cacheWrite: formatTokens(r.cacheWrite), output: formatTokens(r.output),
                    })}>
                      {formatTokens(spent(r))}
                    </td>
                    <td className="py-0.5 text-right font-mono text-[var(--color-fg-faint)]">
                      {t("tokenUsage.cached", { tokens: formatTokens(r.cacheRead) })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
      <p className="mt-2 text-[11.5px] text-[var(--color-fg-faint)]">{t("tokenUsage.footnote")}</p>
    </AppDialog>
  );
}
