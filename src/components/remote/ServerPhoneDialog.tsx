// Connect a phone straight to a server (docs/remote.md, "A phone straight to
// a server"): the server's own pairing link as a QR code, and the phones it
// already has. Once paired, the phone reaches the server with this computer
// closed. Closing the dialog withdraws a code nobody used.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, RefreshCw, ShieldAlert, Smartphone } from "lucide-react";
import { AppDialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { PhoneAppLinks } from "@/components/remote/ConnectPhoneDialog";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { useUI } from "@/store/ui";
import { countdown, serverPhoneOffer, serverPhones, useRemote, type MachineView, type PhonePairingView, type ServerPhone } from "@/lib/remote";

export function ServerPhoneDialog() {
  const id = useRemote(s => s.serverPhone);
  const m = useRemote(s => (s.serverPhone ? s.machines.find(x => x.id === s.serverPhone) : undefined));
  const setDialog = useRemote(s => s.setDialog);
  return id && m ? <Body key={id} m={m} onClose={() => setDialog({ serverPhone: null })} /> : null;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Body({ m, onClose }: { m: MachineView; onClose: () => void }) {
  const { t } = useTranslation("remote");
  const server = m.id;
  const [view, setView] = useState<PhonePairingView | null>(null);
  const [phones, setPhones] = useState<ServerPhone[] | null>(null);
  const [paired, setPaired] = useState<ServerPhone | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  /** Connected when this code was made: one that connects after is who used it. */
  const before = useRef<string[]>([]);
  const offered = useRef(false);

  const start = useCallback(async () => {
    setError(null);
    setView(null);
    setPaired(null);
    try {
      const have = await serverPhones(server, { do: "list" });
      before.current = have.filter(p => p.connected).map(p => p.id);
      setPhones(have);
      offered.current = true;
      setView(await serverPhoneOffer(server));
    } catch (e) {
      setError(message(e));
    }
  }, [server]);
  useEffect(() => { void start(); }, [start]);

  // The server says nothing by itself: look once a second while a code shows.
  useEffect(() => {
    if (!view || paired) return;
    const id = setInterval(() => {
      setNow(Date.now());
      void serverPhones(server, { do: "list" }).then(have => {
        setPhones(have);
        const p = have.find(x => x.connected && !before.current.includes(x.id));
        if (!p) return;
        offered.current = false;
        setPaired(p);
      }).catch(() => {});
    }, 1000);
    return () => clearInterval(id);
  }, [server, view, paired]);

  useEffect(() => () => {
    if (offered.current) void serverPhones(server, { do: "cancel" }).catch(() => {});
  }, [server]);

  const unpair = async (p: ServerPhone) => {
    const ok = await useUI.getState().askConfirm({ title: t("serverPhone.unpairTitle", { name: p.name }), message: t("serverPhone.unpairMessage", { name: p.name, server: m.name }), confirmLabel: t("serverPhone.unpair"), destructive: true });
    if (!(typeof ok === "boolean" ? ok : ok.confirmed)) return;
    await serverPhones(server, { do: "unpair", phone: p.id }).then(setPhones).catch(e => useUI.getState().pushToast(message(e), "error"));
  };

  const left = view ? view.expires_at_ms - now : 0;
  const expired = !!view && left <= 0;
  return (
    <AppDialog open onOpenChange={v => { if (!v) onClose(); }} title={t("serverPhone.title", { name: m.name })} className="max-w-[560px]">
      <div className="flex flex-col gap-4">
        {paired ? (
          <div data-testid="server-phone-paired" className="flex items-center gap-3 py-2">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--color-ok)]/15 text-[var(--color-ok)]"><Check className="h-5 w-5" strokeWidth={2.5} /></span>
            <div>
              <div className="text-[15px] font-medium">{t("serverPhone.connected", { phone: paired.name, name: m.name })}</div>
              <div className="text-[12.5px] text-[var(--color-fg-dim)]">{t("serverPhone.connectedNote")}</div>
            </div>
          </div>
        ) : (
          <>
            <p className="text-[13px] text-[var(--color-fg-dim)]">{t("serverPhone.lead", { name: m.name })}</p>
            {error ? <p data-testid="server-phone-error" className="text-[12.5px] text-[var(--color-err)]">{error}</p> : (
              <div className="flex gap-5">
                <div className="relative flex h-[232px] w-[232px] shrink-0 items-center justify-center rounded-lg bg-white">
                  {view ? (
                    <div
                      data-testid="server-phone-qr"
                      data-link={import.meta.env.VITE_E2E ? view.link : undefined}
                      className={cn("h-[220px] w-[220px] [&>svg]:h-full [&>svg]:w-full", expired && "opacity-15 blur-[2px]")}
                      // Our own SVG, built by the qrcode crate in peers.rs.
                      dangerouslySetInnerHTML={{ __html: view.svg.replace(/<\?xml[^>]*\?>/, "") }}
                    />
                  ) : <span className="text-[12px] text-neutral-500">{t("qr.starting")}</span>}
                  {expired && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
                      <span className="text-[12.5px] font-medium text-neutral-700">{t("qr.expired")}</span>
                      <Button variant="primary" size="sm" onClick={() => void start()}>{t("qr.newCode")}</Button>
                    </div>
                  )}
                </div>
                <ol className="flex min-w-0 flex-col gap-3 pt-1 text-[13.5px] text-[var(--color-fg)]">
                  {[t("qr.step1"), t("qr.step2"), t("serverPhone.step3", { name: m.name })].map((s, i) => (
                    <li key={i} className="flex gap-2.5">
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-3)] text-[11.5px] font-semibold tabular-nums text-[var(--color-fg-dim)]">{i + 1}</span>
                      <span>{s}{i === 0 && <PhoneAppLinks className="mt-1.5" />}</span>
                    </li>
                  ))}
                  {view && !expired && <li className="mt-auto text-[12.5px] tabular-nums text-[var(--color-fg-faint)]">{t("qr.expiresIn", { time: countdown(left) })}</li>}
                </ol>
              </div>
            )}
            <p className="text-[12.5px] text-[var(--color-fg-dim)]">{t("serverPhone.reach", { name: m.name })}</p>
            <p className="flex gap-2 rounded-md bg-[var(--color-bg-2)] px-3 py-2 text-[12.5px] text-[var(--color-fg-dim)]">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-warn)]" />
              <span>{t("serverPhone.warning", { name: m.name })}</span>
            </p>
          </>
        )}

        {!!phones?.length && (
          <div className="flex flex-col gap-1">
            <div className="text-[12.5px] text-[var(--color-fg-dim)]">{t("serverPhone.phones")}</div>
            {phones.map(p => (
              <div key={p.id} data-testid={`server-phone-row-${p.id}`} className="flex items-center gap-2.5 text-[13px]">
                <Smartphone className="h-3.5 w-3.5 text-[var(--color-fg-dim)]" />
                <span className="min-w-0 truncate">{p.name}</span>
                <span className="text-[12px] text-[var(--color-fg-faint)]">{p.connected ? t("serverPhone.on") : t("serverPhone.away")}</span>
                <button type="button" data-testid="server-phone-unpair" onClick={() => void unpair(p)} className="ml-auto text-[12px] text-[var(--color-fg-faint)] hover:text-[var(--color-err)]">{t("serverPhone.unpair")}</button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between gap-3">
          {view && !paired ? (
            <button
              type="button"
              data-testid="server-phone-copy"
              disabled={expired}
              onClick={() => void writeClipboardText(view.link).then(() => useUI.getState().pushToast(t("qr.copied"), "success")).catch(() => {})}
              className="text-[12px] text-[var(--color-fg-faint)] underline decoration-dotted underline-offset-2 hover:text-[var(--color-fg-dim)] disabled:opacity-40"
            >{t("qr.copyLink")}</button>
          ) : <span />}
          {paired || error
            ? <Button variant={paired ? "primary" : "secondary"} data-testid="server-phone-done" onClick={error ? () => void start() : onClose}>{error ? t("serverPhone.retry") : t("qr.done")}</Button>
            : <Button variant="secondary" size="sm" onClick={() => void start()}><RefreshCw className="h-3.5 w-3.5" />{t("qr.newCode")}</Button>}
        </div>
      </div>
    </AppDialog>
  );
}
