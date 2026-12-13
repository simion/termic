// A task's plan: the steps its agent keeps with `termic plan`
// (store/plans.ts). The footer button shows how far it got; hovering or
// clicking it opens the list, with Collapse done and Clear done. With no list yet it explains
// how to get one and copies the prompt to paste to the agent.

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as P from "@radix-ui/react-popover";
import { Check, Circle, CircleDot, ListChecks, Copy, ChevronsDownUp, ChevronsUpDown, ListX } from "lucide-react";
import { Tip } from "@/components/ui/Tooltip";
import { usePrefs } from "@/store/prefs";
import { usePlan, planProgress } from "@/store/plans";
import { planClear, planClearDone, type PlanItem } from "@/lib/ipc";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

/** A ring filled to done/total, for the footer and the sidebar row. */
export function PlanRing({ done, total, className }: { done: number; total: number; className?: string }) {
  const r = 5.5, c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 14 14" className={cn("h-3.5 w-3.5 shrink-0 -rotate-90", className)} aria-hidden>
      <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth="2" />
      <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray={`${(total ? done / total : 0) * c} ${c}`} />
    </svg>
  );
}

/** "3/7" on a task's sidebar row; nothing without a plan. */
export function PlanBadge({ taskId, ringOnly }: { taskId: string; ringOnly?: boolean }) {
  const { t } = useTranslation("task");
  const { done, total } = planProgress(usePlan(taskId));
  if (!total) return null;
  return (
    <span data-testid="plan-badge" title={t("plan.sidebarTip", { done, total })} className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-[var(--color-fg-faint)]">
      <PlanRing done={done} total={total} className="h-3 w-3" />
      {/* Ring only: the count shows while the sidebar row is hovered. */}
      <span className={ringOnly ? "hidden group-hover/wsrow:inline" : undefined}>{done}/{total}</span>
    </span>
  );
}

function ItemRow({ item, n }: { item: PlanItem; n: number }) {
  const Icon = item.status === "completed" ? Check : item.status === "in_progress" ? CircleDot : Circle;
  return (
    <li
      data-testid="plan-item"
      data-status={item.status}
      className={cn(
        "flex items-start gap-2 rounded-md px-1.5 py-1 text-[13px]",
        item.status === "in_progress" && "bg-[var(--color-accent)]/10 text-[var(--color-fg)]",
        item.status === "completed" && "text-[var(--color-fg-faint)]",
        item.status === "pending" && "text-[var(--color-fg-dim)]",
      )}
    >
      <span className="w-4 shrink-0 pt-px text-right text-[11px] tabular-nums text-[var(--color-fg-faint)]">{n}</span>
      <Icon className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", item.status === "in_progress" && "text-[var(--color-accent)]", item.status === "completed" && "text-[var(--color-ok)]")} />
      <span className={cn("min-w-0 break-words", item.status === "completed" && "line-through")}>{item.text}</span>
    </li>
  );
}

export function PlanButton({ taskId }: { taskId: string }) {
  const { t } = useTranslation("task");
  const items = usePlan(taskId);
  const { done, total } = planProgress(items);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  // Delete asks once more on the same button; closing the panel forgets it.
  const [arming, setArming] = useState(false);
  const collapseDone = usePrefs((s) => s.planCollapseDone);
  const setCollapseDone = usePrefs((s) => s.setPlanCollapseDone);
  useEffect(() => { if (!open) setArming(false); }, [open]);
  // Hover opens it for a look, and it goes when the pointer leaves. A click
  // keeps it (one opened by hover stays), and a click on an open one that
  // was kept closes it.
  const byHover = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const later = (f: () => void, ms: number) => { clearTimeout(timer.current); timer.current = setTimeout(f, ms); };
  const enter = () => later(() => { if (!open) { byHover.current = true; setOpen(true); } }, open ? 0 : 150);
  const leave = () => { if (byHover.current) later(() => { byHover.current = false; setOpen(false); }, 200); };
  const button = useRef<HTMLButtonElement>(null);
  const click = () => {
    clearTimeout(timer.current);
    const kept = open && !byHover.current;
    byHover.current = false;
    setOpen(!kept);
  };
  // Radix only ever closes it (a click elsewhere, Escape).
  const onOpenChange = (o: boolean) => {
    clearTimeout(timer.current);
    byHover.current = false;
    setOpen(o);
  };
  const copy = () => {
    void writeClipboardText(t("plan.prompt")).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <P.Root open={open} onOpenChange={onOpenChange}>
      <P.Anchor asChild>
        <button
          type="button"
          data-testid="plan-button"
          data-done={done}
          data-total={total}
          title={total ? undefined : t("plan.tip")}
          ref={button}
          onClick={click}
          onMouseEnter={enter}
          onMouseLeave={leave}
          className={cn(
            "flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[12.5px] whitespace-nowrap hover:bg-[var(--color-bg-2)] hover:text-[var(--color-fg)]",
            total ? "text-[var(--color-fg-dim)]" : "text-[var(--color-fg-faint)]",
          )}
        >
          {total ? <PlanRing done={done} total={total} className={done === total ? "text-[var(--color-ok)]" : "text-[var(--color-accent)]"} /> : <ListChecks className="h-3.5 w-3.5" />}
          <span className="@max-[680px]:hidden">{t("plan.button")}</span>
          {total > 0 && <span className="tabular-nums">{done}/{total}</span>}
        </button>
      </P.Anchor>
      <P.Portal>
        <P.Content
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          onMouseEnter={() => clearTimeout(timer.current)}
          onMouseLeave={leave}
          // A look on hover must not take focus from the terminal.
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          // The button is outside the panel: its own click decides.
          onInteractOutside={(e) => { if (button.current?.contains(e.target as Node)) e.preventDefault(); }}
          data-testid="plan-panel"
          className="z-50 flex w-[380px] flex-col gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-1)] p-3 shadow-2xl outline-none"
        >
          {total ? (
            <>
              <div className="flex items-center gap-2 text-[12.5px] text-[var(--color-fg-dim)]">
                <span className="font-medium text-[var(--color-fg)]">{t("plan.button")}</span>
                <span className="tabular-nums">{t("plan.progress", { done, total })}</span>
                {done > 0 && (
                  <>
                    <Tip content={collapseDone ? t("plan.showDone") : t("plan.collapseDone")} side="top">
                      <button
                        type="button"
                        data-testid="plan-collapse-done"
                        aria-label={collapseDone ? t("plan.showDone") : t("plan.collapseDone")}
                        aria-pressed={collapseDone}
                        onClick={() => setCollapseDone(!collapseDone)}
                        className="ml-auto rounded p-1 text-[var(--color-fg-dim)] hover:bg-[var(--color-bg-2)] hover:text-[var(--color-fg)]"
                      >
                        {collapseDone ? <ChevronsUpDown className="h-3.5 w-3.5" /> : <ChevronsDownUp className="h-3.5 w-3.5" />}
                      </button>
                    </Tip>
                    <Tip content={t("plan.clearDone")} side="top">
                      <button
                        type="button"
                        data-testid="plan-clear-done"
                        aria-label={t("plan.clearDone")}
                        onClick={() => { void planClearDone(taskId); }}
                        className="rounded p-1 text-[var(--color-fg-dim)] hover:bg-[var(--color-bg-2)] hover:text-[var(--color-fg)]"
                      >
                        <ListX className="h-3.5 w-3.5" />
                      </button>
                    </Tip>
                  </>
                )}
                <button
                  type="button"
                  data-testid="plan-delete"
                  onClick={() => { if (arming) void planClear(taskId); else setArming(true); }}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[12px] hover:bg-[var(--color-bg-2)]",
                    done > 0 ? "" : "ml-auto",
                    arming ? "text-[var(--color-err)]" : "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                  )}
                >
                  {arming ? t("plan.deleteConfirm") : t("plan.deleteList")}
                </button>
              </div>
              <ol className="flex max-h-[50vh] flex-col gap-0.5 overflow-y-auto">
                {collapseDone && done > 0 && (
                  <li>
                    <button
                      type="button"
                      data-testid="plan-done-folded"
                      onClick={() => setCollapseDone(false)}
                      className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[12.5px] text-[var(--color-fg-faint)] hover:bg-[var(--color-bg-2)]"
                    >
                      <Check className="ml-6 h-3.5 w-3.5 shrink-0 text-[var(--color-ok)]" />
                      {t("plan.doneFolded", { count: done })}
                    </button>
                  </li>
                )}
                {items.map((it, i) => (collapseDone && it.status === "completed") ? null : <ItemRow key={i} item={it} n={i + 1} />)}
              </ol>
            </>
          ) : (
            <>
              <div className="text-[13px] font-medium text-[var(--color-fg)]">{t("plan.emptyTitle")}</div>
              <p className="text-[12.5px] leading-relaxed text-[var(--color-fg-dim)]">{t("plan.emptyBody")}</p>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--color-bg-2)] p-2 text-[11.5px] leading-snug text-[var(--color-fg-dim)]">{t("plan.prompt")}</pre>
            </>
          )}
          <button
            type="button"
            data-testid="plan-copy-prompt"
            onClick={copy}
            className="flex items-center gap-1.5 self-start rounded-md bg-[var(--color-bg-2)] px-2 py-1 text-[12.5px] text-[var(--color-fg)] hover:bg-[var(--color-bg-3)]"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? t("plan.copied") : t("plan.copyPrompt")}
          </button>
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}
