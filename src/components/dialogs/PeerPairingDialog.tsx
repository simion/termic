// After a pairing completes, on BOTH machines (docs/peers.md): who it is,
// what pairing means, and what the other machine is for. Global rather than
// part of Settings > Pair computers, because the machine that showed the code
// may be on any screen when the other side types it.
//
// Driven by the backend's `peer://pairing` event, sent once per completed
// pairing on each side. The note it asks for is the same one Settings edits
// ("What it is for"); agents read it.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { PEER_PAIRING_EVENT, mcpStatus, peerRename, peerSetNote, settingsLoad } from "@/lib/ipc";
import type { McpStatus, PairingView } from "@/lib/types";
import { useUI } from "@/store/ui";
import { AppDialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PeerRoleChips } from "@/components/settings/PeerRoles";
import { AgentSetup } from "@/components/settings/PeersSection";
import { useBackendSettings } from "@/components/settings/Controls";

export function PeerPairingDialog() {
  const { t } = useTranslation("dialogs");
  const [current, setCurrent] = useState<PairingView | null>(null);
  const [note, setNote] = useState("");
  // What THIS computer calls the other one. Local only: the Mac stays
  // "MacBook Pro" to itself and on every other pair, and is "Orchestrator"
  // here, which is the name agents here use for it (`--peer`, the MCP
  // `peer` argument). Starts as the name it gives itself.
  const [alias, setAlias] = useState("");
  const [aliasTouched, setAliasTouched] = useState(false);
  // A pairing this side's agents cannot use: no coding agent has Termic's
  // MCP server, which is the only way an agent here reaches the peer.
  const [noAgent, setNoAgent] = useState(false);
  const [mcp, setMcp] = useState<McpStatus | null>(null);
  const { patch } = useBackendSettings();
  const readMcp = () =>
    mcpStatus()
      .then(s => { setMcp(s); setNoAgent(!s.claude_registered && !s.codex_registered && !s.agy_registered); })
      .catch(() => {});

  useEffect(() => {
    let un: (() => void) | undefined;
    let gone = false;
    void listen<PairingView>(PEER_PAIRING_EVENT, ev => {
      setCurrent(ev.payload);
      setNote("");
      setAlias(ev.payload.peer_name);
      setAliasTouched(false);
      setNoAgent(false);
      // Pairing is for agents, so the endpoint they use comes on with it:
      // MCP and the CLI were off here only if someone turned them off since
      // sharing came on, and a pairing with neither reaches no agent. Read
      // from disk, as useSharing does; adding Termic to Claude Code or
      // Codex writes their config, so that stays a click below.
      void settingsLoad()
        .then(async s => {
          if (s.mcp_enabled !== true || s.cli_enabled !== true) await patch({ mcp_enabled: true, cli_enabled: true });
        })
        .catch(() => {})
        .finally(readMcp);
    })
      .then(f => { if (gone) f(); else un = f; })
      .catch(() => {});
    return () => { gone = true; un?.(); };
  }, []);

  if (!current) return null;
  const name = current.peer_name;

  async function done() {
    const text = note.trim();
    const local = alias.trim();
    try {
      if (local && local !== current!.peer_name) await peerRename(current!.peer_id, local);
      if (text) await peerSetNote(current!.peer_id, text);
    } catch (e) {
      useUI.getState().pushToast(String(e), "error");
      return;
    }
    setCurrent(null);
  }

  return (
    <AppDialog open onOpenChange={v => { if (!v) setCurrent(null); }} title={t("peerPairing.title", { name })} className="max-w-lg">
      <div
        data-testid="peer-pair-dialog"
        data-direction={current.direction}
        data-peer={current.peer_id}
        className="flex flex-col gap-4 pt-1"
      >
        <p data-testid="peer-pair-together" className="text-[12.5px] text-[var(--color-fg-dim)]">
          {t("peerPairing.together", { name })}
        </p>
        {noAgent && (
          <div data-testid="peer-pair-no-agent">
            <AgentSetup mcp={mcp} ready={false} onChanged={readMcp} onOther={() => setNoAgent(false)} />
          </div>
        )}
        {current.replaces_existing && (
          <p data-testid="peer-pair-replaces" className="text-[12.5px] text-[var(--color-fg-dim)]">
            {t("peerPairing.replaced", { name })}
          </p>
        )}
        <div className="flex flex-col gap-1.5">
          <label htmlFor="peer-pair-alias" className="text-[13.5px] font-medium">{t("peerPairing.nameLabel")}</label>
          <div className="text-[12px] text-[var(--color-fg-faint)]">{t("peerPairing.nameHint", { name })}</div>
          <Input
            id="peer-pair-alias"
            data-testid="peer-pair-alias"
            autoFocus
            value={alias}
            maxLength={63}
            onFocus={e => e.currentTarget.select()}
            onChange={e => { setAlias(e.target.value); setAliasTouched(true); }}
            onKeyDown={e => { if (e.key === "Enter") void done(); }}
          />
        </div>
        <div className="flex flex-col gap-2">
          <div className="text-[13.5px] font-medium">{t("peerPairing.question", { name: alias.trim() || name })}</div>
          <div className="text-[12px] text-[var(--color-fg-faint)]">{t("peerPairing.questionHint")}</div>
          <PeerRoleChips
            note={note}
            // A role is also a good name for it here, unless one was typed.
            onPick={(text, label) => { setNote(text); if (!aliasTouched) setAlias(label || current.peer_name); }}
            testid="peer-pair-roles"
          />
          <Input
            data-testid="peer-pair-note"
            value={note}
            maxLength={200}
            onChange={e => setNote(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") void done(); }}
          />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" data-testid="peer-pair-skip" onClick={() => setCurrent(null)}>
            {t("peerPairing.skip")}
          </Button>
          <Button variant="primary" data-testid="peer-pair-done" onClick={() => void done()}>
            {t("peerPairing.done")}
          </Button>
        </div>
      </div>
    </AppDialog>
  );
}
