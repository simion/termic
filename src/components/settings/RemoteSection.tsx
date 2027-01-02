// Settings > Pair computers (docs/remote.md): other Termic computers
// (PeersSection, docs/peers.md), behind "Share on this network". Phones have
// a page and a switch of their own (MobileSection.tsx); both come in on one
// listener, which runs while either switch is on.
//
// Settings > Servers (ServersSection below) is the other half of what used
// to be one page: a server is where a project's tasks RUN (an SSH box), not
// something that controls this computer, so it sits with its own section.
//
// Phones come from `peer_status` (re-read on `peer://changed`, never
// polled); servers from the remote store, which the backend keeps current.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { Input } from "@/components/ui/Input";
import { Plus, RefreshCw, Server } from "lucide-react";
import { PEER_CHANGED_EVENT, peerStatus } from "@/lib/ipc";
import type { PeerStatus } from "@/lib/types";
import { useUI } from "@/store/ui";
import { Button } from "@/components/ui/Button";
import { SectionTitle } from "./Controls";
import { PeersSection, ShareToggle } from "./PeersSection";
import { Card, DeviceRow, Empty } from "./RemoteCard";
import { ServerCredentials } from "./ServerCredentials";
import {
  remoteReconnect, serverRemove, serverRename, useRemote,
  type MachineView, type PhoneView,
} from "@/lib/remote";

export type Status = PeerStatus & { phones?: PhoneView[] };

export function usePhones(): [Status | null, () => void] {
  const [status, setStatus] = useState<Status | null>(null);
  const inFlight = useRef(false);
  const dirty = useRef(false);
  const live = useRef(true);
  const refresh = useCallback(() => {
    if (inFlight.current) { dirty.current = true; return; }
    inFlight.current = true;
    peerStatus()
      .then(s => { if (live.current) setStatus(s as Status); })
      .catch(() => {})
      .finally(() => {
        inFlight.current = false;
        if (dirty.current && live.current) { dirty.current = false; refresh(); }
      });
  }, []);
  useEffect(() => {
    live.current = true;
    refresh();
    let un: (() => void) | undefined;
    let gone = false;
    void listen(PEER_CHANGED_EVENT, () => refresh()).then(f => { if (gone) f(); else un = f; }).catch(() => {});
    return () => { live.current = false; gone = true; un?.(); };
  }, [refresh]);
  return [status, refresh];
}

export function useRelative() {
  const { i18n } = useTranslation();
  return useCallback((ms: number) => {
    const fmt = new Intl.RelativeTimeFormat(i18n.language, { numeric: "auto" });
    const s = Math.round((ms - Date.now()) / 1000);
    const abs = Math.abs(s);
    if (abs < 60) return fmt.format(s, "second");
    if (abs < 3600) return fmt.format(Math.round(s / 60), "minute");
    if (abs < 86400) return fmt.format(Math.round(s / 3600), "hour");
    return fmt.format(Math.round(s / 86400), "day");
  }, [i18n.language]);
}

export async function confirmed(title: string, message: string, label: string): Promise<boolean> {
  const ok = await useUI.getState().askConfirm({ title, message, confirmLabel: label, destructive: true });
  return typeof ok === "boolean" ? ok : ok.confirmed;
}

/** Settings > Pair computers: other computers on this network. */
export function RemoteSection() {
  const { t } = useTranslation("remote");
  const { t: ts } = useTranslation("settings");
  return (
    <div className="flex flex-col gap-6" data-testid="remote-section">
      <div className="flex flex-col gap-1.5">
        <SectionTitle title={t("section.title")} badge={ts("shared.experimental")} />
        <p className="text-[13px] text-[var(--color-fg-dim)]">{t("section.lead")}</p>
      </div>
      <ShareToggle />
      <div data-testid="settings-peers"><PeersSection /></div>
    </div>
  );
}

/** Settings > Servers: the SSH boxes this computer runs projects on. */
export function ServersSection() {
  const { t } = useTranslation("remote");
  const { t: ts } = useTranslation("settings");
  const setDialog = useRemote(s => s.setDialog);
  const machines = useRemote(s => s.machines);
  const servers = useMemo(() => machines.filter(m => m.kind === "server"), [machines]);
  return (
    <div className="flex flex-col gap-6" data-testid="servers-section">
      <SectionTitle title={t("servers.sectionTitle")} badge={ts("shared.experimental")} />
      <Card
        icon={<Server className="h-4 w-4" />}
        title={t("servers.title")}
        lead={<>
          {t("servers.lead")}
          <ol data-testid="servers-how" className="mt-2 flex flex-col gap-1.5">
            {[t("servers.how1"), t("servers.how2"), t("servers.how3")].map((s, i) => (
              <li key={i} className="flex gap-2">
                <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-3)] text-[11px] font-semibold tabular-nums text-[var(--color-fg-dim)]">{i + 1}</span>
                <span>{s}</span>
              </li>
            ))}
          </ol>
          <span className="mt-2 block text-[var(--color-fg-faint)]">{t("servers.leadSsh")}</span>
        </>}
        action={
          <Button variant={servers.length === 0 ? "primary" : "secondary"} size="sm" data-testid="remote-add-server" className="shrink-0" onClick={() => setDialog({ serverDialog: true })}>
            <Plus className="h-3.5 w-3.5" />
            {t("servers.add")}
          </Button>
        }
      >
        {servers.length > 0 ? (
          <div data-testid="remote-servers">{servers.map(m => <ServerRow key={m.id} machine={m} />)}</div>
        ) : (
          <Empty>{t("servers.empty")}</Empty>
        )}
      </Card>

    </div>
  );
}

function ServerRow({ machine }: { machine: MachineView }) {
  const { t } = useTranslation("remote");

  async function remove() {
    if (!(await confirmed(t("servers.removeTitle", { name: machine.name }), t("servers.removeMessage", { name: machine.name }), t("servers.remove")))) return;
    await serverRemove(machine.id).catch(e => useUI.getState().pushToast(String(e), "error"));
  }

  const n = machine.tasks.length;
  const state = machine.state === "online"
    ? [t("servers.connected"), n === 1 ? t("servers.tasks_one", { count: n }) : t("servers.tasks_other", { count: n }), machine.version && t("servers.version", { version: machine.version })].filter(Boolean).join(" · ")
    : machine.state === "connecting" ? t("servers.connecting") : t("servers.offline");

  return (
    <div>
    <DeviceRow
      testId={`server-row-${machine.id}`}
      dataState={{ "data-state": machine.state }}
      icon={<Server className="h-4 w-4" />}
      dot={machine.state === "online" ? "bg-[var(--color-ok)]" : machine.state === "connecting" ? "bg-[var(--color-warn)]" : "bg-[var(--color-fg-faint)]"}
      name={machine.name}
      renameLabel={t("servers.renameLabel")}
      onRename={async next => { await serverRename(machine.id, next).catch(e => useUI.getState().pushToast(String(e), "error")); }}
      status={<><span className="font-mono">{machine.ssh}</span> · {state}</>}
      detail={<>
        {machine.state !== "online" && machine.error
          ? <div data-testid={`server-error-${machine.id}`} className="px-1.5 text-[12px] text-[var(--color-warn)]">{machine.error}</div>
          : null}
        <ServerReposDir server={machine.id} />
      </>}
      actions={<>
        {machine.state !== "online" && (
          <Button variant="ghost" size="sm" onClick={() => void remoteReconnect()}>
            <RefreshCw className="h-3.5 w-3.5" />
            {t("servers.reconnect")}
          </Button>
        )}
        <Button variant="ghost" size="sm" data-testid={`server-remove-${machine.id}`} className="text-[var(--color-fg-dim)] hover:text-[var(--color-err)]" onClick={() => void remove()}>
          {t("servers.remove")}
        </Button>
      </>}
    />
      {/* Under the row, lined up with its text: inside it, the icon and the
          buttons centred on the whole list. */}
      <div className="pt-1 pr-2 pb-2 pl-[62px]"><ServerCredentials machine={machine} /></div>
    </div>
  );
}

/** A server's repos folder: where its Add project looks for repos on the
 *  box (server_discover_repos), as Settings > General's is this machine's.
 *  Saved on blur or Enter; an empty field clears it. */
function ServerReposDir({ server }: { server: string }) {
  const { t } = useTranslation("remote");
  const [value, setValue] = useState("");
  const saved = useRef("");
  useEffect(() => {
    void invoke<string>("server_repos_dir", { server }).then(v => { saved.current = v; setValue(v); }).catch(() => {});
  }, [server]);
  const save = () => {
    if (value.trim() === saved.current) return;
    saved.current = value.trim();
    void invoke("server_set_repos_dir", { server, dir: value.trim() }).catch(e => useUI.getState().pushToast(String(e), "error"));
  };
  return (
    <label className="flex items-center gap-2 px-1.5 text-[12px] text-[var(--color-fg-dim)]">
      <span className="shrink-0">{t("servers.reposDir")}</span>
      <Input
        id={`server-repos-dir-${server}`}
        data-testid={`server-repos-dir-${server}`}
        value={value}
        placeholder="~/code"
        onChange={e => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); save(); } }}
        className="h-7 font-mono text-[12px]"
      />
    </label>
  );
}
