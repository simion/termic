// Settings > Mobile (docs/remote.md): Termic Remote, the phone app. One
// switch on top decides whether any phone may reach this computer; below it
// each paired phone is a card of its own, with what it is (iPhone or
// Android, its app version, Pro or not), how it is connected, and its own
// settings: the same ones the phone shows and changes. Then the relay that
// reaches this computer away from home, and voice from the phone.
//
// While the switch is off nothing below it can be used: no pairing, no
// relay. The phones stay listed (dimmed), so turning it back on is not a
// mystery about where they went.

import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Bell, Globe, Mic, Plus, Smartphone, Wifi, Zap } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { PhonePushSetting } from "@/components/settings/NotificationsSection";
import { ANDROID_APP_URL, IOS_APP_URL, PhoneVoiceSetting } from "@/components/remote/ConnectPhoneDialog";
import { openExternalUrl, phonesRelayAllowed, phonesSetRelayAllowed } from "@/lib/ipc";
import { IS_MAC } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { phoneRename, phoneUnpair, useRemote, type PhoneView } from "@/lib/remote";
import { useUI } from "@/store/ui";
import { SectionTitle, Toggle, useBackendSettings } from "./Controls";
import { inline } from "./RemoteCard";
import { confirmed, usePhones, useRelative } from "./RemoteSection";

export function MobileSection() {
  const { t } = useTranslation("remote");
  const { t: ts } = useTranslation("settings");
  const [status, refresh] = usePhones();
  const { patch } = useBackendSettings();
  const setDialog = useRemote(s => s.setDialog);
  const phones = status?.phones ?? [];
  // Shown at once on a flip, then confirmed by the status Rust sends back.
  const [want, setWant] = useState<boolean | null>(null);
  const on = want ?? status?.phones_enabled ?? false;
  useEffect(() => { setWant(null); }, [status?.phones_enabled]);

  const flip = async (v: boolean) => {
    setWant(v);
    if (!(await patch({ phones_enabled: v }))) setWant(null);
    refresh();
  };

  return (
    <div className="flex flex-col gap-6" data-testid="mobile-section" data-enabled={on ? "true" : "false"}>
      <div className="flex flex-col gap-1.5">
        <SectionTitle title={t("mobile.title")} badge={ts("shared.experimental")} />
        <p className="text-[13px] text-[var(--color-fg-dim)]">{t("mobile.lead")}</p>
      </div>

      {/* The master switch, with where to get the app beside it. */}
      <section data-testid="mobile-enable" className={cn(
        "rounded-xl border p-5",
        on ? "border-[var(--color-border-soft)] bg-[var(--color-bg-1)]" : "border-[var(--color-accent)]/40 bg-[var(--color-accent)]/[0.06]",
      )}>
        <div className="flex items-start gap-4">
          <span className={cn(
            "flex h-11 w-11 shrink-0 items-center justify-center rounded-xl",
            on ? "bg-[var(--color-accent)]/15 text-[var(--color-accent)]" : "bg-[var(--color-hover)] text-[var(--color-fg-dim)]",
          )}>
            <Smartphone className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <Toggle label={t("mobile.enable")} hint={on ? t("mobile.enableOn") : t("mobile.enableOff")} value={on} onChange={v => void flip(v)} />
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2 pl-[60px]">
          <span className="mr-1 text-[12.5px] text-[var(--color-fg-faint)]">{t("mobile.getApp")}</span>
          <StoreButton id="phone-get-ios" url={IOS_APP_URL} icon={<AppleIcon className="h-4 w-4" />} label={t("mobile.appStore")} />
          <StoreButton id="phone-get-android" url={ANDROID_APP_URL} icon={<AndroidIcon className="h-4 w-4" />} label={t("mobile.googlePlay")} />
        </div>
      </section>

      {/* The phones. */}
      <section data-testid="mobile-phones" className="flex flex-col gap-3">
        <div className="flex items-end justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[14px] font-medium">{t("mobile.phonesTitle")}</div>
            <div className="text-[12.5px] text-[var(--color-fg-dim)]">{t("mobile.phonesLead")}</div>
          </div>
          <Button variant={phones.length === 0 ? "primary" : "secondary"} size="sm" data-testid="remote-connect-phone" className="shrink-0"
            disabled={!on} title={on ? undefined : t("mobile.needsEnable")} onClick={() => setDialog({ phoneDialog: true })}>
            <Plus className="h-3.5 w-3.5" />
            {phones.length === 0 ? t("phones.connect") : t("phones.connectAnother")}
          </Button>
        </div>
        {phones.length > 0 ? (
          <div data-testid="remote-phones" className={cn("flex flex-col gap-3", !on && "opacity-50")}>
            {phones.map(p => <PhoneCard key={p.id} phone={p} enabled={on} onChanged={refresh} />)}
          </div>
        ) : (
          <div data-testid="mobile-phones-empty" className="rounded-xl border border-dashed border-[var(--color-border)] px-5 py-5">
            <div className="text-[13px] font-medium">{t("mobile.emptyTitle")}</div>
            <ol className="mt-3 flex flex-col gap-2.5 text-[12.5px] text-[var(--color-fg-dim)]">
              {[t("mobile.step1"), on ? t("mobile.step2") : t("mobile.step2Off")].map((s, i) => (
                <li key={i} className="flex gap-2.5">
                  <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-3)] text-[11px] font-semibold tabular-nums text-[var(--color-fg-dim)]">{i + 1}</span>
                  <span>{s}</span>
                </li>
              ))}
            </ol>
          </div>
        )}
      </section>

      <RelayCard enabled={on} />

      {/* Shown before any phone is paired too: it is a reason to pair one. */}
      {IS_MAC && (
        <section className="rounded-xl border border-[var(--color-border-soft)] bg-[var(--color-bg-1)] p-5">
          <div className="flex items-start gap-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--color-hover)] text-[var(--color-fg-dim)]">
              <Mic className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1"><PhoneVoiceSetting /></div>
          </div>
        </section>
      )}
    </div>
  );
}

/** One paired phone: what it is, how it is connected, and its own settings. */
function PhoneCard({ phone, enabled, onChanged }: { phone: PhoneView; enabled: boolean; onChanged: () => void }) {
  const { t } = useTranslation("remote");
  const relative = useRelative();
  const [draft, setDraft] = useState(phone.name);
  useEffect(() => { setDraft(phone.name); }, [phone.name]);

  async function rename() {
    const next = draft.trim();
    if (!next || next === phone.name) { setDraft(phone.name); return; }
    await phoneRename(phone.id, next).catch(e => useUI.getState().pushToast(String(e), "error"));
    onChanged();
  }
  async function unpair() {
    if (!(await confirmed(t("phones.unpairTitle", { name: phone.name }), t("phones.unpairMessage"), t("phones.unpair")))) return;
    await phoneUnpair(phone.id).catch(e => useUI.getState().pushToast(String(e), "error"));
    onChanged();
  }

  const status = phone.connected
    ? (phone.via_direct ? t("mobile.onDirect") : phone.via_relay ? t("mobile.onRelay") : t("mobile.onLan"))
    : phone.last_seen_ms ? t("phones.lastSeen", { when: relative(phone.last_seen_ms) }) : t("phones.neverSeen");
  const platform = phone.os === "ios" ? "iPhone" : phone.os === "android" ? "Android" : "";
  const notifyWarn = phone.notify_state === "denied" ? t("mobile.notifyDenied") : phone.notify_state === "off" ? t("mobile.notifyOff") : "";

  return (
    <section data-testid={`phone-row-${phone.id}`} data-connected={phone.connected ? "true" : "false"} data-os={phone.os}
      className="overflow-hidden rounded-xl border border-[var(--color-border-soft)] bg-[var(--color-bg-1)]">
      <header className="flex items-center gap-3 px-4 py-3.5">
        <span className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--color-border-soft)] bg-[var(--color-bg)] text-[var(--color-fg)]">
          {phone.os === "ios" ? <AppleIcon className="h-[18px] w-[18px]" /> : phone.os === "android" ? <AndroidIcon className="h-[18px] w-[18px]" /> : <Smartphone className="h-[18px] w-[18px]" />}
          <span aria-hidden className={cn("absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full ring-2 ring-[var(--color-bg-1)]",
            phone.connected ? "bg-[var(--color-ok)]" : "bg-[var(--color-fg-faint)]")} />
        </span>
        <div className="min-w-0 flex-1">
          <input
            aria-label={t("phones.renameLabel")}
            value={draft}
            maxLength={60}
            disabled={!enabled}
            onChange={e => setDraft(e.target.value)}
            onBlur={() => void rename()}
            onKeyDown={e => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") { e.stopPropagation(); setDraft(phone.name); }
            }}
            className={cn(inline, "w-full text-[14px] font-medium text-[var(--color-fg)]")}
          />
          <div className="flex flex-wrap items-center gap-1.5 px-1.5">
            <span data-testid={`phone-status-${phone.id}`} className="flex items-center gap-1 text-[12px] text-[var(--color-fg-dim)]">
              {phone.connected && (phone.via_direct ? <Zap className="h-3 w-3" /> : phone.via_relay ? <Globe className="h-3 w-3" /> : <Wifi className="h-3 w-3" />)}
              {status}
              {phone.connected && phone.rtt_ms != null && (
                <span data-testid={`phone-rtt-${phone.id}`} title={t("mobile.rttTitle")} className="tabular-nums text-[var(--color-fg-faint)]">
                  · {t("mobile.rtt", { ms: phone.rtt_ms })}
                </span>
              )}
            </span>
            <Chip testId={`phone-plan-${phone.id}`} accent={phone.pro}>{phone.pro ? t("mobile.pro") : t("mobile.free")}</Chip>
            {(platform || phone.app_version) && (
              <Chip>{[platform, phone.app_version && t("mobile.version", { version: phone.app_version })].filter(Boolean).join(", ")}</Chip>
            )}
          </div>
        </div>
        <Button variant="ghost" size="sm" data-testid={`phone-unpair-${phone.id}`} className="shrink-0 text-[var(--color-fg-dim)] hover:text-[var(--color-err)]" onClick={() => void unpair()}>
          {t("phones.unpair")}
        </Button>
      </header>
      <div className={cn("border-t border-[var(--color-border-soft)] px-4 py-4", !enabled && "pointer-events-none")}>
        <div className="mb-3 flex items-center gap-2 text-[13px] font-medium">
          <Bell className="h-3.5 w-3.5 text-[var(--color-fg-dim)]" />
          {t("mobile.notifyTitle")}
        </div>
        {notifyWarn && <div data-testid={`phone-notify-warn-${phone.id}`} className="mb-3 text-[12.5px] text-[var(--color-warn)]">{notifyWarn}</div>}
        <div className="mb-4 text-[12.5px] text-[var(--color-fg-dim)]">
          {phone.pro ? t("mobile.notifyHint") : t("mobile.notifyHintFree")}
        </div>
        <PhonePushSetting testId={`phone-push-${phone.id}`} phone={phone.id} bare />
      </div>
    </section>
  );
}

/** Whether this computer can be reached away from home, through the relay. */
function RelayCard({ enabled }: { enabled: boolean }) {
  const { t } = useTranslation("remote");
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void phonesRelayAllowed().then(v => { if (live) setOn(v); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (on === null) return null;
  return (
    <section data-testid="relay-card" className="rounded-xl border border-[var(--color-border-soft)] bg-[var(--color-bg-1)] p-5">
      <div className="flex items-start gap-4">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--color-hover)] text-[var(--color-fg-dim)]">
          <Globe className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1" data-testid="relay-toggle">
          <Toggle label={t("mobile.relay")} value={on && enabled} disabled={!enabled}
            hint={<Trans t={t} i18nKey="mobile.relayHint" components={{ b: <span className="text-[var(--color-fg)]" /> }} />}
            onChange={v => { setOn(v); void phonesSetRelayAllowed(v).catch(() => setOn(!v)); }} />
          <div className="mt-2 text-[12px] text-[var(--color-fg-faint)]">
            {enabled ? (on ? t("mobile.relayOn") : t("mobile.relayOff")) : t("mobile.needsEnable")}
          </div>
        </div>
      </div>
    </section>
  );
}

function Chip({ children, accent, testId }: { children: React.ReactNode; accent?: boolean; testId?: string }) {
  return (
    <span data-testid={testId} className={cn(
      "rounded-full px-1.5 py-px text-[11px] font-medium",
      accent ? "bg-[var(--color-accent)]/15 text-[var(--color-accent)]" : "bg-[var(--color-bg-3)] text-[var(--color-fg-dim)]",
    )}>{children}</span>
  );
}

function StoreButton({ id, url, icon, label }: { id: string; url: string; icon: React.ReactNode; label: string }) {
  return (
    <button
      type="button"
      data-testid={id}
      data-url={url}
      onClick={() => void openExternalUrl(url, "").catch(e => useUI.getState().pushToast(String(e), "error"))}
      className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 text-[12.5px] font-medium text-[var(--color-fg)] hover:bg-[var(--color-hover)]"
    >
      {icon}
      {label}
    </button>
  );
}

function AppleIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className} fill="currentColor">
      <path d="M16.37 12.6c-.02-2.13 1.74-3.16 1.82-3.21-1-1.45-2.54-1.65-3.08-1.67-1.31-.13-2.56.77-3.23.77-.67 0-1.69-.75-2.78-.73-1.43.02-2.75.83-3.49 2.11-1.49 2.58-.38 6.4 1.07 8.5.71 1.02 1.55 2.17 2.66 2.13 1.07-.04 1.47-.69 2.76-.69 1.29 0 1.65.69 2.78.67 1.15-.02 1.88-1.04 2.58-2.07.81-1.18 1.15-2.33 1.17-2.39-.03-.01-2.24-.86-2.26-3.42zM14.25 6.34c.59-.71.99-1.7.88-2.69-.85.03-1.88.57-2.49 1.28-.55.63-1.03 1.64-.9 2.61.95.07 1.92-.48 2.51-1.2z" />
    </svg>
  );
}

function AndroidIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className} fill="currentColor">
      <path d="M17.6 9.48 19.44 6.3a.38.38 0 0 0-.66-.38l-1.86 3.22a11.4 11.4 0 0 0-9.84 0L5.22 5.92a.38.38 0 0 0-.66.38L6.4 9.48A10.8 10.8 0 0 0 1 18h22a10.8 10.8 0 0 0-5.4-8.52zM7 15.25a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5zm10 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5z" />
    </svg>
  );
}
