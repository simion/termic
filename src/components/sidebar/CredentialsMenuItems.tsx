// Bulk credentials for a project or a task group: point every task in it at
// one credential set, or back to the agent's default. The same per-task
// setting the footer's switcher writes (`task_set_account`), so a running
// agent keeps its login until it next starts, exactly as a single switch.
//
// ContextMenu primitives: both call sites are right-click menus.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound } from "lucide-react";
import { emit } from "@tauri-apps/api/event";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuLabel } from "@/components/ui/ContextMenu";
import { SERVER_AGENTS, accountsView, serverAgent, setTaskAccount, taskServer } from "@/lib/serverCredentials";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import type { AgentAccountsView } from "@/lib/types";

/** Write `name` (null: the agent's default) for `agentId` on every task.
 *  Returns how many took it. Exported for tests. */
export async function setCredentialsFor(taskIds: string[], agentId: string, name: string | null): Promise<number> {
  const done = await Promise.allSettled(taskIds.map(id => setTaskAccount(id, agentId, name)));
  // Every mounted footer re-reads its task's credential on this.
  await emit("termic://agent-accounts-changed").catch(() => {});
  return done.filter(r => r.status === "fulfilled").length;
}

/** Is there anything to pick between? Two credentials, or one that is not
 *  the default (the default is then the agent's ordinary login). One that IS
 *  the default would make both items do the same thing. Exported for tests. */
export function hasChoice(v: AgentAccountsView): boolean {
  return v.supported && (v.accounts.length >= 2 || (v.accounts.length === 1 && !v.accounts[0].isDefault));
}

/** `projectId`: every live task of the project, read only once the menu is
 *  open (a sidebar render must not filter every project's tasks for it). */
export function CredentialsMenuItems({ taskIds: given, projectId }: { taskIds?: string[]; projectId?: string }) {
  const { t } = useTranslation("sidebar");
  const taskIds = given ?? useApp.getState().tasks.filter(w => w.project_id === projectId && !w.archived).map(w => w.id);
  const agents = useApp(s => s.agents);
  // A server's tasks pick from that server's own.
  const server = taskIds[0] ? taskServer(taskIds[0]) : null;
  const named = agents.filter(a => server ? (SERVER_AGENTS as readonly string[]).includes(a.id) && serverAgent(a.id, agents) : (a.accounts?.length ?? 0) > 0);
  const [views, setViews] = useState<AgentAccountsView[]>([]);
  // The menu mounts on open, so this reads the credentials fresh each time.
  const key = `${server ?? ""}:${named.map(a => a.id).join(",")}`;
  useEffect(() => {
    let live = true;
    void Promise.all(named.map(a => accountsView(a.id, false, server).catch(() => null)))
      .then(vs => { if (live) setViews(vs.filter((v): v is AgentAccountsView => !!v && hasChoice(v))); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (taskIds.length === 0 || views.length === 0) return null;

  const apply = async (v: AgentAccountsView, name: string | null) => {
    // One agent per task on a server: only its own tasks can move.
    const ids = server ? useApp.getState().tasks.filter(w => taskIds.includes(w.id) && serverAgent(w.cli, agents) === serverAgent(v.agentId, agents)).map(w => w.id) : taskIds;
    const n = await setCredentialsFor(ids, v.agentId, name);
    const label = name === null
      ? t("credentials.defaultShort")
      : v.accounts.find(a => a.name === name)?.label ?? name;
    useUI.getState().pushToast(t("credentials.done", { count: n, name: label }), "success");
  };
  const agentName = (id: string) => agents.find(a => a.id === id)?.display_name ?? id;
  const items = (v: AgentAccountsView) => {
    const def = v.accounts.find(a => a.isDefault);
    return (
      <>
        <ContextMenuItem data-testid={`bulk-credentials-default-${v.agentId}`} onSelect={() => void apply(v, null)}>
          {def ? t("credentials.resetTo", { name: def.label ?? def.name }) : t("credentials.reset")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        {v.accounts.map(a => (
          <ContextMenuItem key={a.name} data-testid={`bulk-credentials-${v.agentId}-${a.name}`} onSelect={() => void apply(v, a.name)}>
            {a.label ?? a.name}
          </ContextMenuItem>
        ))}
      </>
    );
  };
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger data-testid="bulk-credentials">
        <KeyRound />
        {t("credentials.menu")}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent>
        <ContextMenuLabel>{t("credentials.hint", { count: taskIds.length })}</ContextMenuLabel>
        {views.length === 1 ? items(views[0]) : views.map(v => (
          <ContextMenuSub key={v.agentId}>
            <ContextMenuSubTrigger>{agentName(v.agentId)}</ContextMenuSubTrigger>
            <ContextMenuSubContent>{items(v)}</ContextMenuSubContent>
          </ContextMenuSub>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
