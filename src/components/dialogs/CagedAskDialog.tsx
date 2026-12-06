// The Ask prompt: a caged agent wants to create a task (lib/cagedAsk.ts).
//
// Nothing is focused on open, so a stray Enter from typing in a terminal does
// nothing; Escape (or any dismiss) denies. Every string the agent wrote is a
// plain text node, never markdown or HTML.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronRight, Clock, ShieldAlert } from "lucide-react";
import { AppDialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { SandboxIcon, sandboxModeText } from "@/components/SandboxIcon";
import { RoleDot } from "@/components/settings/secretsSettings/parts";
import { ASK_ARM_MS, answerAsk, askArmed, useCagedAsks, visible, type CagedAsk } from "@/lib/cagedAsk";
import type { SandboxMode } from "@/lib/types";
import { useApp } from "@/store/app";
import { cn } from "@/lib/utils";

const RANK: Record<SandboxMode, number> = { off: 0, monitor: 0, "enforce-fs": 1, enforce: 2 };

/** Allow's arming (lib/cagedAsk.ts ASK_ARM_MS). The clock decides: the timer
 *  only repaints the button once it is armed, and the click re-checks. */
function useArmed() {
  const [mountedAt] = useState(Date.now);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setArmed(true), ASK_ARM_MS);
    return () => window.clearTimeout(id);
  }, []);
  return { armed, guard: (fn: () => void) => () => { if (askArmed(mountedAt)) fn(); } };
}

export function CagedAskDialog() {
  const ask = useCagedAsks(s => s.queue[0]);
  const waiting = useCagedAsks(s => s.queue.length);
  // a fresh mount per ask, so nothing from the last one (an open confirm, a
  // ticked box) carries over to the next
  return ask ? <AskPrompt key={ask.requestId} ask={ask} waiting={waiting} /> : null;
}

function AskPrompt({ ask, waiting }: { ask: CagedAsk; waiting: number }) {
  const { t } = useTranslation("dialogs");
  const { t: tc } = useTranslation("chrome");
  const body = useRef<HTMLDivElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const { armed, guard } = useArmed();
  const tripped = ask.tripwire.length > 0;
  // a Never project: the user picks how setup runs. Skip is preselected.
  const [setupUncaged, setSetupUncaged] = useState(false);
  const deny = () => void answerAsk(ask.requestId, false);
  return (
    <AppDialog
      open
      onOpenChange={v => { if (!v) deny(); }}
      title={t("cagedAsk.title")}
      className="max-w-[680px]"
      onOpenAutoFocus={e => { e.preventDefault(); body.current?.focus(); }}
      stickyFooter={
        <div className="flex w-full items-center justify-between gap-3">
          <span className="text-[12px] text-[var(--color-fg-faint)]">
            {tripped ? t("cagedAsk.cannotSkip") : ask.approval === "ask" ? t("cagedAsk.approvalAsk") : t("cagedAsk.approvalAllow")}
            {" · "}
            <button type="button" className="hover:text-[var(--color-accent)]" onClick={() => useApp.getState().openSettings("sandbox")}>
              {t("cagedAsk.settingsLink")}
            </button>
            {waiting > 1 && <span data-testid="caged-ask-more">{" · "}{t("cagedAsk.more", { count: waiting - 1 })}</span>}
          </span>
          <div className="flex gap-2">
            <Button data-testid="caged-ask-deny" onClick={deny}>{t("cagedAsk.deny")}</Button>
            {tripped ? (
              <Button
                data-testid="caged-ask-allow-anyway"
                disabled={!armed}
                className="border-[var(--color-warn)]/50 bg-[var(--color-warn)]/12 text-[var(--color-warn)]"
                onClick={guard(() => setConfirming(true))}
              >{t("cagedAsk.allowAnyway")}</Button>
            ) : (
              <Button data-testid="caged-ask-allow" variant="primary" disabled={!armed} onClick={guard(() => void answerAsk(ask.requestId, true, false, setupUncaged))}>
                {t("cagedAsk.allow")}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div ref={body} tabIndex={-1} data-testid="caged-ask" data-request-id={ask.requestId} className="flex flex-col gap-4 outline-none">
        <div className="-mt-2 flex flex-col gap-3">
          <div className="text-[12px] text-[var(--color-fg-dim)]">
            {tripped && ask.approval === "allow"
              ? t("cagedAsk.allowButAsk")
              : t("cagedAsk.waiting", { caller: ask.caller.name, project: ask.caller.project })}
          </div>
          <Countdown ask={ask} />
        </div>
        {tripped ? (
          <>
            {/* the warning leads; the request folds to one line, still expandable */}
            <button
              type="button"
              data-testid="caged-ask-summary"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen(o => !o)}
              className="flex w-full items-center gap-2 rounded-lg border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3 py-2 text-left text-[13px]"
            >
              <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 transition-transform", detailsOpen && "rotate-90")} />
              <span className="font-mono font-bold break-all">{visible(ask.child.name)}</span>
              <span className="text-[var(--color-fg-dim)]">{t("cagedAsk.summary", { project: ask.child.project, caller: ask.caller.name })}</span>
              <span className="ml-auto shrink-0 text-[12px] text-[var(--color-fg-faint)]">
                {sandboxModeText(ask.cage.mode, tc).shortLabel}{ask.role && <> · {ask.role.name}</>}
              </span>
            </button>
            {detailsOpen && <Details ask={ask} setupUncaged={setupUncaged} onSetupUncaged={setSetupUncaged} />}
            <Tripwire ask={ask} />
          </>
        ) : <Details ask={ask} setupUncaged={setupUncaged} onSetupUncaged={setSetupUncaged} />}
      </div>
      {confirming && <TripwireConfirm ask={ask} setupUncaged={setupUncaged} onCancel={() => setConfirming(false)} />}
    </AppDialog>
  );
}

/** Every repo whose exec-capable git config is not the baseline. Keys and
 *  values come from a file the agent can write: plain text only. */
function Tripwire({ ask }: { ask: CagedAsk }) {
  const { t } = useTranslation("dialogs");
  const project = ask.child.project;
  const fresh = ask.tripwire.every(r => r.baselineAtMs == null);
  const line = "whitespace-pre-wrap break-all px-3.5";
  return (
    <div data-testid="caged-ask-tripwire" className="overflow-hidden rounded-lg border border-[var(--color-warn)]/45 bg-[var(--color-warn)]/8">
      <div className="flex gap-2.5 px-3.5 pt-3 pb-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-warn)]" />
        <div className="flex flex-col gap-1">
          <div className="text-[13.5px] font-semibold text-[var(--color-warn)]">
            {fresh ? t("cagedAsk.tripTitleNew", { project }) : t("cagedAsk.tripTitle", { project })}
          </div>
          <div className="text-[12.5px] leading-relaxed text-[var(--color-fg-dim)]">
            {fresh ? t("cagedAsk.tripBodyNew") : t("cagedAsk.tripBody", { project })}
          </div>
        </div>
      </div>
      {ask.tripwire.map(r => (
        <div key={r.repo} className="border-t border-[var(--color-warn)]/25 bg-[var(--color-bg)] py-2 font-mono text-[12px] leading-[1.75]">
          <div className={cn(line, "pb-1 text-[var(--color-fg-faint)]")}>
            {r.repo}{" · "}
            {r.baselineAtMs == null ? t("cagedAsk.tripNoBaseline")
              : t(r.baselineApproved ? "cagedAsk.tripSinceApproved" : "cagedAsk.tripSince", {
                when: new Date(r.baselineAtMs).toLocaleString(), task: r.baselineTask ?? "",
              })}
          </div>
          {r.changes.map(c => (
            <div key={c.key} data-testid="caged-ask-trip-change" data-key={c.key}>
              {c.before.map((v, i) => (
                <div key={`b${i}`} className={cn(line, "bg-[var(--color-err)]/13 text-[var(--color-err)]")}>{`- ${visible(c.key)} = ${visible(v)}`}</div>
              ))}
              {c.after.map((v, i) => (
                <div key={`a${i}`} className={cn(line, "bg-[var(--color-ok)]/13 text-[var(--color-ok)]")}>{`+ ${visible(c.key)} = ${visible(v)}`}</div>
              ))}
            </div>
          ))}
          {r.changes.length === 0 && <div className={cn(line, "text-[var(--color-fg-dim)]")}>{t("cagedAsk.tripNoKeys")}</div>}
          {r.unchanged > 0 && <div className={cn(line, "pt-1 text-[var(--color-fg-faint)]")}>{t("cagedAsk.tripUnchanged", { count: r.unchanged })}</div>}
        </div>
      ))}
    </div>
  );
}

/** The second, stacked confirm "Allow anyway" opens. Nothing in it is
 *  focused, so two deliberate clicks are the only way through, and the
 *  baseline moves only on the explicit tick. */
function TripwireConfirm({ ask, setupUncaged, onCancel }: { ask: CagedAsk; setupUncaged: boolean; onCancel: () => void }) {
  const { t } = useTranslation("dialogs");
  const [rebaseline, setRebaseline] = useState(false);
  const { armed, guard } = useArmed();
  const body = useRef<HTMLDivElement>(null);
  const keys = [...new Set(ask.tripwire.flatMap(r => r.changes.map(c => visible(c.key))))];
  return (
    <AppDialog
      open
      onOpenChange={v => { if (!v) onCancel(); }}
      title={t("cagedAsk.confirmTitle")}
      className="max-w-xl ring-2 ring-[var(--color-warn)]/70 shadow-[0_0_0_8px_rgba(245,197,66,0.12),0_25px_50px_-12px_rgba(0,0,0,0.75)]"
      overlayClassName="bg-[var(--color-warn)]/12"
      onOpenAutoFocus={e => { e.preventDefault(); body.current?.focus(); }}
    >
      <div ref={body} tabIndex={-1} data-testid="caged-ask-confirm" className="flex flex-col gap-3.5 pt-1 outline-none">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[var(--color-err)]" />
          <p className="flex-1 text-[14px] leading-relaxed text-[var(--color-fg-dim)]">
            {keys.length
              ? t("cagedAsk.confirmBody", { project: ask.child.project, keys: keys.join(", ") })
              : t("cagedAsk.confirmBodyNoKeys", { project: ask.child.project })}
          </p>
        </div>
        <label className="ml-8 flex cursor-pointer items-start gap-2.5 text-[13px] text-[var(--color-fg-dim)]">
          <input
            type="checkbox"
            data-testid="caged-ask-rebaseline"
            checked={rebaseline}
            onChange={e => setRebaseline(e.target.checked)}
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
          />
          <span className="flex flex-col gap-0.5">
            <span>{t("cagedAsk.rebaseline")}</span>
            <span className="text-[12px] text-[var(--color-fg-faint)]">{t("cagedAsk.rebaselineHint")}</span>
          </span>
        </label>
        <div className="mt-1 flex justify-end gap-2">
          <Button variant="ghost" data-testid="caged-ask-confirm-cancel" onClick={onCancel}>{t("cagedAsk.cancel")}</Button>
          <Button
            data-testid="caged-ask-confirm-allow"
            disabled={!armed}
            className="border-[var(--color-err)] bg-[var(--color-err)] text-white hover:brightness-110"
            onClick={guard(() => void answerAsk(ask.requestId, true, rebaseline, setupUncaged))}
          >{t("cagedAsk.confirmAllow")}</Button>
        </div>
      </div>
    </AppDialog>
  );
}

/** Its own component, so the once-a-second tick re-renders only this. */
function Countdown({ ask }: { ask: CagedAsk }) {
  const { t } = useTranslation("dialogs");
  const deadline = ask.receivedAt + ask.timeoutMs;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const left = Math.max(0, deadline - now);
  const secs = Math.ceil(left / 1000);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  return (
    <div className="flex items-center gap-3">
      <div className="h-[2px] flex-1 rounded bg-[var(--color-border-soft)]">
        <div className="h-[2px] rounded bg-[var(--color-fg-dim)]" style={{ width: `${(left / ask.timeoutMs) * 100}%` }} />
      </div>
      <span data-testid="caged-ask-countdown" className="inline-flex items-center gap-1.5 text-[12.5px] tabular-nums text-[var(--color-fg-dim)]">
        <Clock className="h-3.5 w-3.5" />{t("cagedAsk.refusedIn", { clock })}
      </span>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <span className="pt-0.5 text-[var(--color-fg-faint)]">{label}</span>
      <div className="flex min-w-0 flex-col gap-1">{children}</div>
    </>
  );
}

function Details({ ask, setupUncaged, onSetupUncaged }: { ask: CagedAsk; setupUncaged: boolean; onSetupUncaged: (v: boolean) => void }) {
  const { t } = useTranslation("dialogs");
  const { t: tc } = useTranslation("chrome");
  const { child, cage, caller, budget } = ask;
  const where = child.pr != null ? t("cagedAsk.fromPr", { pr: child.pr })
    : child.checkout ? t("cagedAsk.fromCheckout", { branch: visible(child.checkout) })
    : child.base ? t("cagedAsk.fromBase", { branch: visible(child.base) })
    : t("cagedAsk.fromDefault");
  return (
    <div className="grid grid-cols-[110px_1fr] items-start gap-x-4 gap-y-3.5 text-[13px]">
      <Row label={t("cagedAsk.newTask")}>
        <div className="flex flex-wrap items-center gap-1.5">
          <span data-testid="caged-ask-name" className="font-mono font-bold break-all">{visible(child.name)}</span>
          <span className="text-[var(--color-fg-dim)]">{t("cagedAsk.in")}</span>
          <span className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-2)] px-2 text-[12.5px]">{child.project}</span>
          {child.group && <span className="text-[12px] text-[var(--color-fg-faint)]">{t("cagedAsk.group", { group: child.group })}</span>}
        </div>
        <div className="text-[12px] text-[var(--color-fg-faint)]">
          {t("cagedAsk.agentLine", { agent: child.agent })} · {where}
          {child.members.length > 0 && <> · {t("cagedAsk.members", { members: child.members.join(", ") })}</>}
        </div>
        {child.resume && (
          <div data-testid="caged-ask-resume" className="text-[12px] text-[var(--color-fg-faint)]">
            {t("cagedAsk.resume", { session: visible(child.resume) })}
          </div>
        )}
        {child.wait && (
          <div data-testid="caged-ask-wait" className="text-[12px] text-[var(--color-fg-faint)]">
            {child.waitTimeoutMs != null
              ? t("cagedAsk.waitFor", { seconds: Math.round(child.waitTimeoutMs / 1000) })
              : t("cagedAsk.wait")}
          </div>
        )}
      </Row>

      <Row label={t("cagedAsk.cage")}>
        <div className="flex items-center gap-1.5 font-medium">
          <SandboxIcon mode={cage.mode} className="h-[15px] w-[15px]" />
          <span data-testid="caged-ask-cage">{sandboxModeText(cage.mode, tc).label}</span>
        </div>
        <div className="text-[12px] leading-relaxed text-[var(--color-fg-faint)]">
          {cage.mode === cage.callerMode ? t("cagedAsk.cageSame", { caller: caller.name }) : t("cagedAsk.cageTighter", { caller: caller.name })}
          {RANK[cage.targetDefault] < RANK[cage.mode] && <> {t("cagedAsk.cageFloorWins", { project: child.project, mode: sandboxModeText(cage.targetDefault, tc).label })}</>}
          {cage.keychainBlocked && <> {t("cagedAsk.keychain")}</>}
          {" "}{t("cagedAsk.listsFrom", { project: child.project })}
        </div>
      </Row>

      <Row label={t("cagedAsk.role")}>
        <div className="flex flex-wrap items-center gap-2" data-testid="caged-ask-role">
          {ask.role ? (
            <span className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-2)] px-2 py-0.5 text-[12.5px]">
              <RoleDot colour={ask.role.colour || null} />{ask.role.name}
            </span>
          ) : <span className="inline-flex items-center gap-1.5"><RoleDot colour={null} />{t("cagedAsk.noRole")}</span>}
          <span className="text-[12px] text-[var(--color-fg-faint)]">{t("cagedAsk.roleInherited", { caller: caller.name, project: child.project })}</span>
        </div>
      </Row>

      <Row label={t("cagedAsk.setup")}>
        {ask.setup.scripts.length === 0 ? (
          <span className="text-[var(--color-fg-dim)]">{t("cagedAsk.noSetup")}</span>
        ) : ask.setup.scripts.map(sc => (
          <div key={sc.label} className="flex flex-col gap-1" data-testid="caged-ask-setup">
            <div className="flex items-center gap-1.5">
              {ask.setup.caged
                ? <><SandboxIcon mode={cage.mode} className="h-3.5 w-3.5" />{t("cagedAsk.setupCaged", { label: sc.label })}</>
                : <><ShieldAlert className="h-3.5 w-3.5 text-[var(--color-warn)]" /><span className="text-[var(--color-warn)]">{t("cagedAsk.setupUncaged", { label: sc.label })}</span></>}
            </div>
            <pre className="max-h-[110px] overflow-auto whitespace-pre-wrap rounded-md border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-2.5 py-1.5 font-mono text-[12px] leading-relaxed text-[var(--color-fg-dim)]">{visible(sc.script)}</pre>
          </div>
        ))}
        {ask.setup.choose && ask.setup.scripts.length > 0 && (
          <div role="radiogroup" data-testid="caged-ask-setup-choice" className="flex flex-col gap-1.5 pt-1">
            <div className="text-[12px] text-[var(--color-fg-dim)]">{t("cagedAsk.setupChoose", { project: ask.child.project })}</div>
            <div className="flex gap-4 text-[13px]">
              {([[false, "caged-ask-setup-skip", "cagedAsk.setupSkip"], [true, "caged-ask-setup-run", "cagedAsk.setupRun"]] as const).map(([v, id, k]) => (
                <label key={id} className="flex cursor-pointer items-center gap-1.5">
                  <input type="radio" name="caged-ask-setup" data-testid={id} checked={setupUncaged === v} onChange={() => onSetupUncaged(v)} />
                  {t(k)}
                </label>
              ))}
            </div>
            <div className="text-[12px] text-[var(--color-fg-faint)]">{t("cagedAsk.setupSkipHint")}</div>
          </div>
        )}
      </Row>

      <Row label={t("cagedAsk.budget")}>
        <span className="text-[12.5px] text-[var(--color-fg-dim)]" data-testid="caged-ask-budget">
          {budget.limits === false
            ? t("cagedAsk.budgetLineUnlimited", { n: budget.live + 1, caller: caller.name, depth: budget.depth })
            : t("cagedAsk.budgetLine", { n: budget.live + 1, max: budget.maxChildren, caller: caller.name, depth: budget.depth, maxDepth: budget.maxDepth })}
        </span>
      </Row>

      <Row label={t("cagedAsk.prompt")}>
        {ask.prompt ? (
          <>
            {/* fixed height: a long prompt cannot push the buttons off screen */}
            <div
              data-testid="caged-ask-prompt"
              className="max-h-[150px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-[12.5px] leading-relaxed"
            >{visible(ask.prompt)}</div>
            <span className="text-[12px] text-[var(--color-fg-faint)]">{t("cagedAsk.promptNote", { agent: child.agent })}</span>
          </>
        ) : <span className="text-[var(--color-fg-dim)]">{t("cagedAsk.noPrompt")}</span>}
      </Row>
    </div>
  );
}
