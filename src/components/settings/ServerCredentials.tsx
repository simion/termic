// The credentials ONE server keeps, for one agent (its card in Settings >
// Agents) or for all of them (the server's row in Settings > Servers). Always
// under that server's name: these are not this computer's, and the button
// that makes one says where it is made.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { LogIn, Plus, Server, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { CliIcon, CLI_BRAND_COLOR } from "@/icons/cli";
import { cn } from "@/lib/utils";
import { useRemote, type MachineView } from "@/lib/remote";
import { ACCOUNTS_CHANGED, AGENT_TITLES, MAIN, SERVER_AGENTS, keepsCredentials, serverCredentials, useServerSignIn, type CredentialOp, type ServerCredential, type ServerCredentials as Data } from "@/lib/serverCredentials";
import { AccountDetails } from "./AgentAccountsRow";

const words = (e: unknown) => String(e instanceof Error ? e.message : e);

/** One block per server, for an agent's card. */
export function AgentOnServers({ agent }: { agent: string }) {
  const machines = useRemote(s => s.machines);
  return <>{machines.filter(m => m.kind === "server").map(m => <ServerCredentials key={m.id} machine={m} agent={agent} />)}</>;
}

export function ServerCredentials({ machine, agent }: { machine: MachineView; agent?: string }) {
  const { t } = useTranslation("remote");
  const { id, name: server } = machine;
  const online = machine.state === "online";
  const able = keepsCredentials(machine);
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!online || !able) return;
    void serverCredentials(id, { op: "list" }).then(d => { setData(d); setErr(null); }).catch(e => setErr(words(e)));
  }, [id, online, able]);
  useEffect(load, [load]);
  useEffect(() => {
    let un: (() => void) | undefined;
    let gone = false;
    void listen(ACCOUNTS_CHANGED, load).then(f => { if (gone) f(); else un = f; }).catch(() => {});
    return () => { gone = true; un?.(); };
  }, [load]);

  const run = async (op: CredentialOp): Promise<boolean> => {
    try { setData(await serverCredentials(id, op)); setErr(null); return true; }
    catch (e) { setErr(words(e)); return false; }
  };

  const shown = (agent ? [agent] : SERVER_AGENTS).map(a => data?.agents.find(x => x.agent === a)).filter(a => !!a && (!!agent || a.installed));
  return (
    <div data-testid={`server-credentials-${id}${agent ? `-${agent}` : ""}`} className={cn(agent && "mb-4")}>
      <div className="mb-1.5 flex items-center gap-1.5 text-[13px] font-medium text-[var(--color-fg)]">
        {agent ? <><Server className="h-3.5 w-3.5 text-[var(--color-fg-dim)]" />{t("credentials.onServer", { server })}</> : t("credentials.allOnServer", { server })}
      </div>
      {!online ? (
        <p className="text-[12.5px] text-[var(--color-fg-faint)]">{t("credentials.offline", { server })}</p>
      ) : !able ? (
        <p data-testid={`server-credentials-old-${id}`} className="text-[12.5px] text-[var(--color-fg-faint)]">{t("credentials.tooOld", { server })}</p>
      ) : !data ? null : shown.length === 0 ? (
        <p className="text-[12.5px] text-[var(--color-fg-faint)]">{t("credentials.noAgents", { server })}</p>
      ) : (
        <div className="flex flex-col gap-3">
          {shown.map(a => <AgentList key={a!.agent} server={id} serverName={server} entry={a!} titled={!agent} run={run} onError={setErr} />)}
        </div>
      )}
      {err && <p className="mt-2 text-[12px] text-[var(--color-err)]">{err}</p>}
    </div>
  );
}

function AgentList({ server, serverName, entry, titled, run, onError }: {
  server: string; serverName: string; entry: Data["agents"][number]; titled: boolean;
  run: (op: CredentialOp) => Promise<boolean>; onError: (e: string | null) => void;
}) {
  const { t } = useTranslation("remote");
  const { agent, credentials } = entry;
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const busy = useRef(false);
  const signIn = (c: Pick<ServerCredential, "name" | "label">) => useServerSignIn.getState().open({ server, agent, name: c.name, label: c.label });
  const title = AGENT_TITLES[agent] ?? agent;
  const key = `${server}-${agent}`;

  if (!entry.installed) return <p className="text-[12.5px] text-[var(--color-fg-faint)]">{t("credentials.notInstalled", { agent: title, server: serverName })}</p>;

  const add = async () => {
    const name = draft.trim();
    if (!name || busy.current) return;
    busy.current = true;
    const ok = await run({ op: "add", agent, name });
    busy.current = false;
    if (!ok) return;
    setDraft(""); setAdding(false);
    signIn({ name, label: name });
  };
  const detail = credentials.find(c => c.name === open);
  const many = credentials.length > 1;
  return (
    <div>
      {titled && (
        <div className="mb-1 flex items-center gap-1.5 text-[12.5px] text-[var(--color-fg-dim)]">
          <span style={{ color: CLI_BRAND_COLOR[agent as keyof typeof CLI_BRAND_COLOR] }}><CliIcon cli={agent} className="h-3.5 w-3.5" /></span>{title}
        </div>
      )}
      <div role="radiogroup" aria-label={t("credentials.defaultGroup", { server: serverName })} className="divide-y divide-[var(--color-border-soft)] rounded-lg border border-[var(--color-border-soft)] bg-[var(--color-bg-1)]">
        {credentials.map(c => (
          <div key={c.name} data-testid={`server-credential-${key}-${c.name}`} data-signed-in={c.signed_in ? "1" : "0"} data-default={c.is_default ? "1" : "0"} className="flex min-h-9 items-center gap-2.5 px-3 py-1.5">
            {many && (
              <button type="button" role="radio" aria-checked={c.is_default} aria-label={t("credentials.useForNew", { name: c.label, server: serverName })}
                title={c.is_default ? t("credentials.isDefault", { server: serverName }) : t("credentials.useForNew", { name: c.label, server: serverName })}
                data-testid={`server-credential-default-${key}-${c.name}`}
                onClick={() => { if (!c.is_default) void run({ op: "default", agent, name: c.name }); }}
                className={cn("flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)]",
                  c.is_default ? "border-[var(--color-accent)]" : "border-[var(--color-border)]")}>
                {c.is_default && <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />}
              </button>
            )}
            <div className="min-w-0 flex-1">
              <span className="text-[13px] text-[var(--color-fg)]">{c.label}</span>
              <span className="ml-2 text-[12px] text-[var(--color-fg-faint)]">
                {c.signed_in ? [c.email ?? t("credentials.signedIn"), c.plan].filter(Boolean).join(" · ") : t("credentials.notSignedIn")}
              </span>
            </div>
            <Button variant={c.signed_in ? "ghost" : "secondary"} size="sm" data-testid={`server-credential-sign-in-${key}-${c.name}`} onClick={() => signIn(c)}>
              <LogIn className="h-3.5 w-3.5" />{c.signed_in ? t("credentials.signInAgain") : t("credentials.signIn")}
            </Button>
            <button type="button" aria-expanded={open === c.name} aria-label={t("credentials.settingsOf", { name: c.label })} title={t("credentials.settingsOf", { name: c.label })}
              data-testid={`server-credential-settings-${key}-${c.name}`} onClick={() => setOpen(o => o === c.name ? null : c.name)}
              className={cn("rounded p-1 hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]",
                open === c.name ? "bg-[var(--color-hover)] text-[var(--color-fg)]" : "text-[var(--color-fg-faint)]")}>
              <Settings2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
      {detail && (
        <AccountDetails key={detail.name} agentId={key} label={detail.label}
          a={{ name: detail.name, label: detail.label, signedIn: detail.signed_in, isDefault: detail.is_default, share: detail.share }}
          mainName={credentials.find(c => c.main)?.label ?? MAIN}
          removeNote={t("credentials.removeNote", { server: serverName })}
          onShare={async (item, shared) => { if (!await run({ op: "share", agent, name: detail.name, item, shared })) throw new Error(); }}
          onLabel={async label => { if (!await run({ op: "label", agent, name: detail.name, label })) throw new Error(); }}
          onClose={() => setOpen(null)} onChanged={() => {}} onError={e => { if (e === null) onError(null); }}
          onRemove={detail.main ? null : () => { setOpen(null); void run({ op: "remove", agent, name: detail.name }); }} />
      )}
      {adding ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Input autoFocus value={draft} placeholder={t("credentials.namePlaceholder")} aria-label={t("credentials.nameLabel")} data-testid={`server-credential-name-${key}`}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") void add(); if (e.key === "Escape") { e.stopPropagation(); setAdding(false); setDraft(""); onError(null); } }}
            className="h-8 w-44 text-[13px]" />
          <Button variant="primary" size="sm" disabled={!draft.trim()} data-testid={`server-credential-create-${key}`} onClick={() => void add()}>{t("credentials.addAndSignIn")}</Button>
          <Button variant="ghost" size="sm" onClick={() => { setAdding(false); setDraft(""); onError(null); }}>{t("credentials.cancel")}</Button>
        </div>
      ) : (
        <Button variant="ghost" size="sm" className="mt-1.5" data-testid={`server-credential-add-${key}`} onClick={() => setAdding(true)}>
          <Plus className="h-3.5 w-3.5" />{titled ? t("credentials.addAgentOn", { agent: title, server: serverName }) : t("credentials.addOn", { server: serverName })}
        </Button>
      )}
      <p className="mt-1 text-[12px] text-[var(--color-fg-faint)]">{t("credentials.nothingCopied", { server: serverName })}</p>
    </div>
  );
}
