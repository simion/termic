// "Sign in to Claude on Blackview": the agent's own login, run on the server,
// with only what a person needs of it here. It prints a link; the page shows a
// code to paste back (Claude, Antigravity) or takes the one shown here
// (Codex). The login itself is written by the agent, on the server, and never
// passes through this computer.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { AppDialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { openExternalUrl } from "@/lib/ipc";
import { emit } from "@tauri-apps/api/event";
import { ACCOUNTS_CHANGED, AGENT_TITLES, serverCredentials, useServerSignIn, type ServerSignIn, type SignInTarget } from "@/lib/serverCredentials";
import { useMachine } from "@/lib/remote";

const POLL_MS = 1200;
/** A code still not taken after this long was not accepted. */
const CODE_WAIT_MS = 15_000;

export function ServerSignInDialog() {
  const target = useServerSignIn(s => s.target);
  return target ? <Body key={`${target.server}/${target.agent}/${target.name}`} target={target} /> : null;
}

function Body({ target }: { target: SignInTarget }) {
  const { t } = useTranslation("remote");
  const close = useServerSignIn(s => s.close);
  const server = useMachine(target.server)?.name ?? "";
  const agent = AGENT_TITLES[target.agent] ?? target.agent;
  const [state, setState] = useState<ServerSignIn | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [late, setLate] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [round, setRound] = useState(0);
  const finished = useRef(false);

  const { server: id, agent: agentId, name } = target;
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    finished.current = false;
    setState(null); setErr(null); setCode(""); setSentAt(null); setLate(false);
    const take = (d: Awaited<ReturnType<typeof serverCredentials>>) => {
      if (!live) return;
      const s = d.sign_ins?.find(x => x.agent === agentId && x.name === name) ?? null;
      setState(s);
      if (s && !s.running) {
        finished.current = true;
        setEmail(d.agents.find(a => a.agent === agentId)?.credentials.find(c => c.name === name)?.email ?? null);
        if (s.done) void emit(ACCOUNTS_CHANGED).catch(() => {});
        return;
      }
      timer = window.setTimeout(poll, POLL_MS);
    };
    const poll = () => {
      void serverCredentials(id, { op: "list" }).then(take).catch(e => {
        if (!live) return;
        // The connection may be back in a moment; the login goes on there.
        setErr(String(e instanceof Error ? e.message : e));
        timer = window.setTimeout(() => { setErr(null); poll(); }, POLL_MS * 3);
      });
    };
    void serverCredentials(id, { op: "sign_in", agent: agentId, name }).then(take)
      .catch(e => { if (live) { finished.current = true; setErr(String(e instanceof Error ? e.message : e)); } });
    return () => { live = false; window.clearTimeout(timer); };
  }, [id, agentId, name, round]);

  useEffect(() => {
    if (sentAt === null) return;
    const h = window.setTimeout(() => { setLate(true); setSentAt(null); }, CODE_WAIT_MS);
    return () => window.clearTimeout(h);
  }, [sentAt]);

  // Ended there too, whether it finished or was given up on.
  const leave = useCallback(() => {
    void serverCredentials(id, { op: "sign_in_end", agent: agentId, name }).catch(() => {});
    close();
  }, [id, agentId, name, close]);

  const submit = async () => {
    if (!code.trim() || sentAt !== null) return;
    setSentAt(Date.now()); setLate(false); setErr(null);
    try { await serverCredentials(id, { op: "sign_in_code", agent: agentId, name, code: code.trim() }); setCode(""); }
    catch (e) { setSentAt(null); setErr(String(e instanceof Error ? e.message : e)); }
  };
  const copy = (text: string) => {
    void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500); }).catch(() => {});
  };

  const phase = state?.done ? "done" : state && !state.running ? "failed" : err && !state ? "failed" : state?.url ? "link" : "starting";
  return (
    <AppDialog open onOpenChange={v => { if (!v) leave(); }} title={t("credentials.signInTitle", { agent, server })} className="max-w-md">
      <div data-testid="server-sign-in" data-phase={phase} className="flex flex-col gap-3 pt-1 text-[13px]">
        <p className="text-[var(--color-fg-dim)]">{t("credentials.signInFor", { name: target.label, server })}</p>

        {phase === "starting" && (
          <p className="flex items-center gap-2 text-[var(--color-fg-dim)]"><Loader2 className="h-4 w-4 animate-spin" />{t("credentials.starting", { agent, server })}</p>
        )}

        {phase === "link" && state && (
          <>
            <Step n={1}>
              <div>{t("credentials.openPage", { agent })}</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button variant="primary" size="sm" data-testid="server-sign-in-open" data-url={state.url} onClick={() => void openExternalUrl(state.url!, "").catch(e => setErr(String(e)))}>
                  <ExternalLink className="h-3.5 w-3.5" />{t("credentials.open")}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copy(state.url!)}>
                  {copied && !state.code ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{t("credentials.copyLink")}
                </Button>
              </div>
            </Step>
            {state.takes_code ? (
              <Step n={2}>
                <label htmlFor="server-sign-in-code">{t("credentials.pasteCode")}</label>
                <div className="mt-2 flex items-center gap-2">
                  <Input id="server-sign-in-code" data-testid="server-sign-in-code" value={code} disabled={sentAt !== null}
                    autoComplete="off" spellCheck={false} placeholder={t("credentials.codePlaceholder")}
                    onChange={e => setCode(e.target.value)} onKeyDown={e => { if (e.key === "Enter") void submit(); }} className="h-8 font-mono text-[12.5px]" />
                  <Button variant="secondary" size="sm" data-testid="server-sign-in-submit" disabled={!code.trim() || sentAt !== null} onClick={() => void submit()}>
                    {sentAt !== null ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}{sentAt !== null ? t("credentials.checking") : t("credentials.signIn")}
                  </Button>
                </div>
                {late && <p data-testid="server-sign-in-late" className="mt-2 text-[12px] text-[var(--color-warn)]">{t("credentials.codeLate")}</p>}
              </Step>
            ) : state.code ? (
              <Step n={2}>
                <div>{t("credentials.typeCode")}</div>
                <button type="button" data-testid="server-sign-in-device-code" title={t("credentials.copyCode")} onClick={() => copy(state.code!)}
                  className="mt-2 inline-flex items-center gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-1.5 font-mono text-[20px] font-semibold tracking-[0.12em] hover:border-[var(--color-fg-faint)]">
                  {state.code}{copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4 opacity-60" />}
                </button>
                <p className="mt-2 flex items-center gap-2 text-[12px] text-[var(--color-fg-dim)]"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("credentials.waiting")}</p>
              </Step>
            ) : null}
          </>
        )}

        {phase === "done" && (
          <p data-testid="server-sign-in-done" className="flex items-start gap-2">
            <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-ok)]" />
            <span>{email ? t("credentials.doneAs", { email, server }) : t("credentials.doneNoEmail", { name: target.label, server })} {t("credentials.doneNext", { server })}</span>
          </p>
        )}

        {phase === "failed" && (
          <>
            <p className="text-[var(--color-err)]">{t("credentials.failed", { agent })}</p>
            {state?.output && <pre data-testid="server-sign-in-output" className="whitespace-pre-wrap rounded-md bg-[var(--color-bg)] px-3 py-2 font-mono text-[12px] text-[var(--color-fg-dim)]">{state.output}</pre>}
          </>
        )}
        {err && <p data-testid="server-sign-in-error" className="text-[12px] text-[var(--color-err)]">{err}</p>}

        <div className="flex justify-end gap-2 pt-1">
          {phase === "done" ? (
            <Button variant="primary" size="sm" data-testid="server-sign-in-close" onClick={leave}>{t("credentials.close")}</Button>
          ) : (
            <>
              <Button variant="ghost" size="sm" data-testid="server-sign-in-close" onClick={leave}>{t("credentials.cancel")}</Button>
              {phase === "failed" && <Button variant="primary" size="sm" data-testid="server-sign-in-retry" onClick={() => setRound(r => r + 1)}>{t("credentials.again")}</Button>}
            </>
          )}
        </div>
      </div>
    </AppDialog>
  );
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <div className="flex gap-2.5">
      <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-3)] text-[11px] font-semibold tabular-nums text-[var(--color-fg-dim)]">{n}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
