// Credential sets for one agent (GH #278), at the TOP of that agent's card.
//
// "Who is this signed in as" reads before "how does it run", and there is no
// separate Accounts page to find: adding a second login is a per-agent
// decision, so it lives on the agent.
//
// The list and the default are profile-scoped for free (they sit on the agent
// entry, and `settings.agents` already is). The STORES are global and keyed by
// the account's NAME, so two profiles using "Work" share one login rather than
// each signing in. That is why removing an account here never deletes the
// store: another profile may still be using it.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation, Trans } from "react-i18next";
import { Plus, AlertTriangle, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import * as ipc from "@/lib/ipc";
import type { AccountView, AgentAccountsView } from "@/lib/types";
import { cn } from "@/lib/utils";

export function AgentAccountsRow({ agentId, onEmptied, adding, onDoneAdding, nonce, dormant }: {
  agentId: string;
  /** What to show while no set is named, in place of nothing. */
  dormant?: React.ReactNode;
  /** Bumped by the card when the OTHER accounts component changed something.
   *  A prop, not a `key`: remounting on every add unmounted this row, which
   *  then rendered nothing until its refetch landed, and that gap is the
   *  flicker. Refetching in place keeps the old rows on screen meanwhile. */
  nonce?: number;
  /** Removing the LAST set has to bring the header affordance back, and that
   *  component fetches on mount, so the card is told to re-mount both. */
  onEmptied?: () => void;
  /** The header's "Second account" button was pressed; the form renders here. */
  adding?: boolean;
  onDoneAdding?: () => void;
}) {
  const { t } = useTranslation("settings");
  const [view, setView] = useState<AgentAccountsView | null>(null);
  const [addingLocal, setAddingLocal] = useState(false);
  const isAdding = !!adding || addingLocal;
  const stopAdding = () => { setAddingLocal(false); onDoneAdding?.(); };
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const submitting = useRef(false);
  /** The SECOND name, asked for only the first time (see `submit`). */
  const [second, setSecond] = useState("");
  /** The account whose details are open below its row. */
  const [open, setOpen] = useState<string | null>(null);

  const refresh = useCallback(() => {
    void ipc.agentAccounts(agentId, false).then(setView).catch(() => setView(null));
  }, [agentId]);
  useEffect(refresh, [refresh, nonce]);

  // Nothing until the user has named a credential set: the dormant state is
  // the header's "Second account" (`AgentAccountsAction`).
  if (!view) return null;
  if (view.accounts.length === 0 && !adding) return view.supported ? dormant ?? null : null;

  /** Is this the first time? Then the form asks for TWO names. */
  const first = view.accounts.length === 0;
  const mainName = (() => {
    const m = view.accounts.find(a => a.name === view.adoptedAccount) ?? view.accounts.find(a => !a.share?.length);
    return m ? (m.label ?? m.name) : t("agents.accounts.ordinaryLogin");
  })();

  const submit = async () => {
    // Enter and blur BOTH fire: committing unmounts the input, which blurs it.
    if (submitting.current) return;
    const name = draft.trim();
    if (!name) { stopAdding(); return; }
    // FIRST TIME: two names in one step, because the first name does not
    // create an account, it NAMES THE LOGIN THE AGENT ALREADY HAS.
    if (first && !second.trim()) { setErr(t("agents.accounts.errSecond")); return; }
    submitting.current = true;
    try {
      await ipc.accountAdd(agentId, name);
      if (first) await ipc.accountAdd(agentId, second.trim());
      // Read the new list BEFORE leaving the adding state, or the row
      // vanishes for a frame (the flicker).
      const next = await ipc.agentAccounts(agentId, false).catch(() => null);
      if (next) setView(next);
      setDraft(""); setSecond(""); setErr(null); stopAdding();
    } catch (e) {
      setErr(String(e));
    } finally {
      submitting.current = false;
    }
  };

  const remove = (name: string) => void ipc.accountRemove(agentId, name).then(async () => {
    // onEmptied only on the TRANSITION to empty: the parent re-mounts on it.
    const next = await ipc.agentAccounts(agentId, false).catch(() => null);
    setOpen(null);
    if (next && next.accounts.length === 0) onEmptied?.(); else setView(next);
  });

  const addForm = (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        autoFocus
        value={draft}
        placeholder={first ? t("agents.accounts.placeholderPersonal") : t("agents.accounts.placeholderWork")}
        aria-label={first ? t("agents.accounts.firstLabel") : t("agents.accounts.newName")}
        data-testid={`account-name-${agentId}`}
        onChange={e => setDraft(e.target.value)}
        // No blur-to-submit with two fields: tabbing between them would commit.
        onBlur={first ? undefined : () => void submit()}
        onKeyDown={e => {
          if (e.key === "Enter") void submit();
          if (e.key === "Escape") { setDraft(""); setSecond(""); stopAdding(); setErr(null); }
        }}
        className="h-8 w-44 text-[13px]"
      />
      {first && (
        <>
          <span className="text-[12.5px] text-[var(--color-fg-dim)]">{t("agents.accounts.andAdd")}</span>
          <Input
            value={second}
            placeholder={t("agents.accounts.placeholderWork")}
            aria-label={t("agents.accounts.newName")}
            data-testid={`account-second-${agentId}`}
            onChange={e => setSecond(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter") void submit();
              if (e.key === "Escape") { setDraft(""); setSecond(""); stopAdding(); setErr(null); }
            }}
            className="h-8 w-44 text-[13px]"
          />
          <Button size="sm" variant="ghost" data-testid={`account-add-confirm-${agentId}`}
            disabled={!draft.trim() || !second.trim()} onClick={() => void submit()}>{t("common:add")}</Button>
        </>
      )}
    </div>
  );

  return (
    <div className="mb-4" data-testid={`agent-accounts-${agentId}`}>
      {first && (
        <div className="mb-2 text-[13px] font-medium text-[var(--color-fg)]">{t("agents.accounts.firstLabel")}</div>
      )}

      {view.accounts.length > 0 && (
        <div role="radiogroup" aria-label={t("agents.accounts.defaultGroup")} className="flex flex-wrap items-center gap-2">
          <span className="mr-1 text-[13px] font-medium text-[var(--color-fg)]">{t("agents.accounts.label")}</span>
          {view.accounts.map(a => (
            <AccountRow
              key={a.name}
              agentId={agentId}
              a={a}
              open={open === a.name}
              onToggle={() => setOpen(o => o === a.name ? null : a.name)}
              onChanged={refresh}
            />
          ))}
          {!isAdding && (
            <button
              type="button"
              data-testid={`account-add-${agentId}`}
              onClick={() => { setAddingLocal(true); setErr(null); }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12.5px] text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
            >
              <Plus className="h-3.5 w-3.5" /> {t("agents.accounts.addAccount")}
            </button>
          )}
        </div>
      )}
      {(() => {
        const a = view.accounts.find(x => x.name === open);
        return a && (
          <AccountDetails key={a.name} agentId={agentId} a={a} label={a.label ?? a.name} mainName={mainName}
            onShare={(item, shared) => ipc.accountSetShare(agentId, a.name, item, shared)} onLabel={l => ipc.accountSetLabel(agentId, a.name, l)}
            onClose={() => setOpen(null)} onChanged={refresh} onError={setErr} onRemove={() => remove(a.name)} />
        );
      })()}

      {isAdding && <div className="mt-2">{addForm}</div>}

      {view.accounts.length > 0 && view.reportsUsage && view.accounts.length > 1 && (
        <label className="mt-2 flex cursor-pointer items-start gap-2">
          <Checkbox
            checked={view.autoSwitch}
            data-testid={`account-auto-setting-${agentId}`}
            onChange={on => void ipc.accountSetAutoSwitch(agentId, on).then(refresh).catch(e => setErr(String(e)))}
            className="mt-0.5"
          />
          <span className="text-[12.5px] text-[var(--color-fg-dim)]">{t("agents.accounts.autoSwitch")}</span>
        </label>
      )}

      {/* opencode and muse ride a GENERIC variable other tools in the same
          shell read. Saying so beats pretending it is agent-local. */}
      {view.envIsSharedRoot && view.accounts.length > 0 && (
        <p className="mt-2 flex items-start gap-1.5 text-[12px] text-[var(--color-fg-faint)]">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            <Trans t={t} i18nKey="agents.accounts.sharedEnv" values={{ var: view.envVar }} components={{ 1: <code className="mono" /> }} />
          </span>
        </p>
      )}

      {err && <p className="mt-2 text-[12px] text-[var(--color-err)]">{err}</p>}
    </div>
  );
}

/** One account: the radio makes it the default, the gear opens its
 *  details below the row. */
function AccountRow({ agentId, a, open, onToggle, onChanged }: {
  agentId: string; a: AccountView; open: boolean;
  onToggle: () => void; onChanged: () => void;
}) {
  const { t } = useTranslation("settings");
  const label = a.label ?? a.name;
  return (
    <div
      data-testid={`account-chip-${agentId}-${a.name}`}
      title={a.email ?? undefined}
      className={cn("inline-flex h-8 items-center gap-1 rounded-md border bg-[var(--color-bg-1)] pl-2.5 pr-1",
        a.isDefault ? "border-[var(--color-accent)]" : "border-[var(--color-border-soft)]")}
    >
      <button
        type="button"
        role="radio"
        aria-checked={a.isDefault}
        title={a.isDefault ? t("agents.accounts.defaultTip") : t("agents.accounts.useTip")}
        onClick={() => void ipc.accountSetDefault(agentId, a.name).then(onChanged)}
        className="flex items-center gap-2 rounded text-[13px] text-[var(--color-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)]"
      >
        <span
          data-default={a.isDefault ? "1" : "0"}
          className={cn("flex h-3 w-3 shrink-0 items-center justify-center rounded-full border",
            a.isDefault ? "border-[var(--color-accent)]" : "border-[var(--color-border)]")}
        >
          {a.isDefault && <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />}
        </span>
        {label}
      </button>
      <button
        type="button"
        aria-expanded={open}
        aria-label={t("agents.accounts.settingsAria", { name: label })}
        title={t("agents.accounts.settingsAria", { name: label })}
        data-testid={`account-settings-${agentId}-${a.name}`}
        onClick={onToggle}
        className={cn("rounded p-1 hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]",
          open ? "bg-[var(--color-hover)] text-[var(--color-fg)]" : "text-[var(--color-fg-faint)]")}
      >
        <Settings2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** An account's details, open in place: its name, what it shares with the
 *  main login (extra accounts), and Remove. */
export function AccountDetails({ agentId, a, label, mainName, removeNote, onShare, onLabel, onClose, onChanged, onError, onRemove }: {
  agentId: string; a: AccountView; label: string; mainName: string;
  /** A server's list (ServerCredentials) says where the login stays. */
  removeNote?: string;
  onShare: (item: string, shared: boolean) => Promise<void>;
  onLabel: (label: string) => Promise<void>;
  /** Null: not one that can go (a server's main login). */
  onClose: () => void; onChanged: () => void; onError: (e: string | null) => void; onRemove: (() => void) | null;
}) {
  const { t } = useTranslation("settings");
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState(label);
  const saving = useRef(false);
  const share = a.share ?? [];
  const set = async (key: string, shared: boolean) => {
    setBusy(key);
    try { await onShare(key, shared); onError(null); onChanged(); }
    catch (e) { onError(String(e)); }
    finally { setBusy(null); }
  };
  const saveLabel = async () => {
    if (saving.current || draft.trim() === label) return;
    saving.current = true;
    try { await onLabel(draft); onError(null); onChanged(); }
    catch (e) { onError(String(e)); setDraft(label); }
    finally { saving.current = false; }
  };
  return (
    <div className="mt-2 rounded-lg border border-[var(--color-border-soft)] bg-[var(--color-bg-1)] p-3" data-testid={`account-details-${agentId}-${a.name}`}>
      <label className="block text-[12.5px] text-[var(--color-fg-dim)]" htmlFor={`account-label-${agentId}-${a.name}`}>{t("agents.accounts.nameLabel")}</label>
      <Input
        id={`account-label-${agentId}-${a.name}`}
        value={draft}
        placeholder={a.name}
        data-testid={`account-label-input-${agentId}-${a.name}`}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => void saveLabel()}
        onKeyDown={e => {
          if (e.key === "Enter") void saveLabel();
          if (e.key === "Escape") { void saveLabel(); onClose(); }
        }}
        className="mt-1 h-8 max-w-xs text-[13px]"
      />
      <p className="mt-1 text-[12px] text-[var(--color-fg-faint)]">{t("agents.accounts.renameTip")}</p>

      {share.length > 0 && (
        <>
          <div className="mt-4 text-[12.5px] font-medium text-[var(--color-fg)]">{t("agents.accounts.shareTitle", { name: label, main: mainName })}</div>
          <div className="mt-2 grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
            {share.map(s => (
              <label key={s.key} className={cn("flex items-start gap-2", s.locked ? "opacity-70" : "cursor-pointer")} data-testid={`account-share-${agentId}-${a.name}-${s.key}`}>
                <Checkbox checked={s.shared} disabled={s.locked || busy !== null} onChange={next => void set(s.key, next)} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block text-[13px] text-[var(--color-fg)]">{t(`agents.accounts.share.${s.key}`)}</span>
                  <span className="block text-[12px] text-[var(--color-fg-faint)]">{t(`agents.accounts.shareHint.${s.key}`)}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="mt-2.5 text-[12px] text-[var(--color-fg-faint)]">{t("agents.accounts.shareFoot")}</p>
        </>
      )}

      {onRemove && <div className="mt-4 flex items-center gap-3">
        <button type="button" data-testid={`account-remove-${agentId}-${a.name}`} onClick={onRemove}
          className="rounded text-[13px] text-[var(--color-err)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)]">
          {t("agents.accounts.removeAria", { name: label })}
        </button>
        <span className="text-[12px] text-[var(--color-fg-faint)]">{removeNote ?? t("agents.accounts.removeNote")}</span>
      </div>}
    </div>
  );
}

/** The dormant and unsupported states, in the card HEADER beside Enable.
 *
 *  Split from the row deliberately. Almost every install has one login for
 *  ever, so giving that case a full row costs vertical space above the fields
 *  people actually came to edit. The header has room and is where the card's
 *  other status already lives.
 *
 *  It says what it DOES, not what it is: "Second account" is the outcome, and
 *  the tooltip spells out the whole feature in one sentence. An icon alone
 *  would fail the only test that matters here, which is whether someone who
 *  has never heard of this understands it at a glance. */
export function AgentAccountsAction({ agentId, onStartAdd, nonce }: {
  agentId: string;
  /** See `AgentAccountsRow`'s: a refetch signal, not a remount. */
  nonce?: number;
  /** Open the add form. It renders in the card BODY, not here: the header is
   *  one line holding the id, the badges and the Enable switch, and putting an
   *  input in it pushed "BUILT-IN" onto two lines and made the strip look
   *  broken. The header stays a trigger. */
  onStartAdd?: () => void;
}) {
  const { t } = useTranslation("settings");
  const [view, setView] = useState<AgentAccountsView | null>(null);


  const load = useCallback(() => {
    void ipc.agentAccounts(agentId, false).then(setView).catch(() => setView(null));
  }, [agentId]);
  useEffect(load, [load, nonce]);

  // Once a set exists the ROW below carries everything, so this would be a
  // second way to do the same thing in the same card.
  if (!view || view.accounts.length > 0) return null;

  // An agent that cannot hold a second set gets NOTHING here, not a label
  // saying so. It sat in the card header of six agents forever, stating a
  // limitation almost nobody was looking for, with the actual reason hidden
  // in a tooltip. Absence is the signal, the same way the profile chip does
  // not exist until there is a profile. The reasons live in
  // docs/agent-accounts.md, where someone asking the question will look.
  if (!view.supported) return null;

  return (
    <button
      type="button"
      data-testid={`agent-accounts-${agentId}`}
      onClick={() => onStartAdd?.()}
      title={t("agents.accounts.secondAccountTip")}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-dashed border-[var(--color-border)] px-2 py-0.5 text-[12px] text-[var(--color-fg-dim)] hover:border-[var(--color-fg-faint)] hover:text-[var(--color-fg)]"
    >
      <Plus className="h-3 w-3" /> {t("agents.accounts.secondAccount")}
    </button>
  );
}
