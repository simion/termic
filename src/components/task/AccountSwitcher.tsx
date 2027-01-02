// The credentials half of the footer's agent panel (GH #278).
//
// A SECTION, not a popover. It used to be its own chip beside the usage chip,
// with its own trigger and its own panel, and that split was wrong in a way
// the code kept admitting: the pill's own header said it "forms one unit" with
// the usage chip, because the numbers there are THIS account's numbers. Two
// controls that form one unit are one control.
//
// The duplication was not free either. The auto-switch checkbox lived in both
// panels, and toggling it in one left the other stale until something
// remounted it, which took a shared hook and a Rust broadcast to paper over.
// There is one copy now.

import { useTranslation, Trans } from "react-i18next";
import { ArrowRightLeft, KeyRound, Plus, Star } from "lucide-react";
import { cn } from "@/lib/utils";
import { Tip } from "@/components/ui/Tooltip";
import { Checkbox } from "@/components/ui/Checkbox";
import { useApp } from "@/store/app";
import { useMachine } from "@/lib/remote";
import { accountLabel, pillOrder } from "@/lib/accountPill";
import { SWITCH_AT_PERCENT } from "@/lib/autoSwitch";
import type { AgentAccountsView } from "@/lib/types";
import type { AccountSwitching } from "@/hooks/useAccountSwitching";

export function AccountSwitcher({ agentId, view, sw, onNavigate }: {
  agentId: string;
  view: AgentAccountsView;
  sw: AccountSwitching;
  /** Close the panel: a row that navigates away must not leave it hanging
   *  over the page it just opened. */
  onNavigate: () => void;
}) {
  const { t } = useTranslation("task");
  // Which computer's credentials these are: a server's are its own.
  const server = useMachine(view.server)?.name;
  const { candidate, offering, auto, notice, label, running, pick, makeDefault, toggleAuto } = sw;
  return (
    <div className="border-t border-[var(--color-border-soft)] p-1.5">
      {/* What just happened, when it happened without being asked. Shown
          here rather than as a toast: a switch that only applies on the next
          start is not urgent, and a toast for it would interrupt the turn
          the user is watching. */}
      {notice && (
        <p
          data-testid="account-auto-notice"
          className="mb-1 rounded-md bg-[var(--color-bg-2)] px-2 py-1.5 text-[12px] leading-snug text-[var(--color-warn)]"
        >
          {notice}
        </p>
      )}
      {/* The offer. One click, at the moment of need, naming the account it
          would move to so nobody has to open the list to find out. */}
      {offering && (
        <button
          type="button"
          data-testid="account-switch-offer"
          onClick={() => void pick(candidate!).then(onNavigate)}
          className="mb-1 flex w-full items-center gap-2 rounded-md bg-[var(--color-bg-2)] px-2 py-1.5 text-left text-[12.5px] hover:brightness-110"
        >
          <ArrowRightLeft className="h-3.5 w-3.5 shrink-0 text-[var(--color-warn)]" />
          <span className="min-w-0 flex-1">
            <Trans
              t={t}
              i18nKey="accounts.switchOffer"
              values={{ percent: SWITCH_AT_PERCENT, candidate: candidate && accountLabel(view, candidate) }}
              components={{ b: <span className="font-medium" /> }}
            />
          </span>
        </button>
      )}
      <div data-testid="account-heading" className="px-2 pb-1.5 pt-1 text-[11px] uppercase tracking-wide opacity-50">
        {server ? t("accounts.credentialsOn", { server }) : t("accounts.credentials")}
      </div>
      {pillOrder(view!).map(a => (
        // A row, not a button: it holds two actions, and a button cannot
        // contain another. The name switches THIS task; the star moves the
        // agent's default, so a pick that turns out to be the one you want
        // everywhere is one more click, without a trip to Settings.
        <div
          key={a.name}
          data-selected={a.name === label ? "1" : "0"}
          className={cn("flex items-center rounded-md hover:bg-[var(--color-bg-2)]",
            a.name === label && "bg-[var(--color-bg-2)]")}
        >
          <button
            type="button"
            data-testid={`account-pick-${a.name}`}
            onClick={() => { onNavigate(); void pick(a.name); }}
            title={a.signedIn ? undefined
              : server ? t("accounts.noLoginTitleOn", { name: a.label ?? a.name, server }) : t("accounts.noLoginTitle", { name: a.label ?? a.name })}
            className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-[13px]"
          >
            {/* A radio, on the left where the eye starts: which account THIS
                task uses. A trailing tick beside the default's star read as
                one more decoration. */}
            <Tip side="left" content={a.name === label
              ? t("accounts.inUseTip", { name: a.label ?? a.name }) : undefined}>
              <span
                data-testid={`account-in-use-${a.name}`}
                data-on={a.name === label ? "1" : "0"}
                className={cn("grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border",
                  a.name === label ? "border-[var(--color-accent)]" : "border-[var(--color-border)]")}
              >
                {a.name === label && <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />}
              </span>
            </Tip>
            <span className={cn("min-w-0 flex-1 truncate", a.name === label && "font-medium")}>{a.label ?? a.name}</span>
            {/* Picked but not yet live: the pill still names the running
                account, so say why the two disagree. */}
            {a.name === label && running && running !== label && (
              <span data-testid="account-after-restart" className="shrink-0 text-[10.5px] opacity-55">{t("accounts.afterRestart")}</span>
            )}
            {/* The ACTION, not the state. "not signed in" described a condition
                and left the row looking inert, which is exactly how someone
                concludes the account is broken. Clicking it now opens the tab
                where the login can actually happen, so the label says so. */}
            {!a.signedIn && <span className="shrink-0 text-[10.5px] opacity-55">{t("accounts.signIn")}</span>}
          </button>
          {/* Always drawn: filled on the default, faint elsewhere. Hover-only
              hid the one control this row exists to make quick to find.
              aria-disabled rather than disabled on the default: a disabled
              button gets no pointer events, so its tooltip would never open. */}
          <Tip side="left" content={a.isDefault
            ? t("accounts.isDefault", { name: a.label ?? a.name })
            : t("accounts.makeDefault", { name: a.label ?? a.name })}>
            <button
              type="button"
              data-testid={`account-default-${a.name}`}
              data-default={a.isDefault ? "1" : "0"}
              aria-disabled={a.isDefault}
              onClick={() => { if (!a.isDefault) void makeDefault(a.name); }}
              aria-label={a.isDefault
                ? t("accounts.isDefault", { name: a.label ?? a.name })
                : t("accounts.makeDefault", { name: a.label ?? a.name })}
              className={cn(
                "mr-1 shrink-0 rounded p-1",
                a.isDefault
                  ? "cursor-default text-[var(--color-fg)]"
                  : "opacity-30 hover:bg-[var(--color-bg-3)] hover:opacity-100",
              )}
            >
              <Star className="h-3.5 w-3.5" fill={a.isDefault ? "currentColor" : "none"} />
            </button>
          </Tip>
        </div>
      ))}
      {/* One account is not yet a choice, so the menu's job there is to get
          you to the second one. Same destination as the usage popover's
          row, and it names the AGENT so Settings lands on the right card
          with the control focused. */}
      {view.accounts.length < 2 && (
        <button
          type="button"
          data-testid="account-add-another"
          onClick={() => {
            onNavigate();
            useApp.getState().openSettings("agents", undefined, `${agentId}:accounts`);
          }}
          className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-[var(--color-border-soft)] px-2 pb-1 pt-2 text-left text-[12.5px] text-[var(--color-fg-dim)] hover:bg-[var(--color-bg-2)] hover:text-[var(--color-fg)]"
        >
          <Plus className="h-3.5 w-3.5 shrink-0 opacity-70" />
          {t("accounts.addAnother")}
        </button>
      )}
      {/* With two or more there is no "add another" row: this is the way to
          the card where they are named, signed in again or removed. */}
      {view.accounts.length >= 2 && (
        <button
          type="button"
          data-testid="account-manage"
          onClick={() => {
            onNavigate();
            useApp.getState().openSettings("agents", undefined, `${agentId}:credentials`);
          }}
          className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-[var(--color-border-soft)] px-2 pb-1 pt-2 text-left text-[12.5px] text-[var(--color-fg-dim)] hover:bg-[var(--color-bg-2)] hover:text-[var(--color-fg)]"
        >
          <KeyRound className="h-3.5 w-3.5 shrink-0 opacity-70" />
          {server ? t("accounts.manageOn", { server }) : t("accounts.manage")}
        </button>
      )}
      {/* The opt-in, in the menu the user is already in when they switch by
          hand. Offered ONLY where the agent reports usage: an automatic
          switch needs a number to act on, and a toggle that could never fire
          is worse than an absent one because it reads as covered. */}
      {view.reportsUsage && (
        <label
          data-testid="account-auto-toggle"
          data-on={auto ? "1" : "0"}
          className="mt-1 flex cursor-pointer items-start gap-2 rounded-md border-t border-[var(--color-border-soft)] px-2 pb-1 pt-2 text-[12.5px] hover:bg-[var(--color-bg-2)]"
        >
          <Checkbox checked={auto} onChange={next => void toggleAuto(next)} className="mt-0.5" />
          <span className="min-w-0 flex-1 leading-snug">
            {t("accounts.autoSwitch")}
            {/* One line, and it is about the CONSEQUENCE: "switch" does not
                sound like "restarts your agent", and that is the thing worth
                knowing before ticking the box rather than after. */}
            <span className="block text-[11px] text-[var(--color-fg-faint)]">
              {t("accounts.autoSwitchHint")}
            </span>
          </span>
        </label>
      )}
    </div>
  );
}
