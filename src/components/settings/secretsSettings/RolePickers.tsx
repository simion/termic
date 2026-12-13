// Role defaults outside the Secrets page: an agent's "New <agent> tasks start
// as" (Agents & Terminals) and the project's "New tasks here start as". Both
// only seed a new task's role; neither moves an existing task.

import { useTranslation } from "react-i18next";
import { isTerminalEntry } from "@/lib/agents";
import { useApp } from "@/store/app";
import { ensureSecretsSync, useSecrets } from "@/store/secrets";
import { RoleOptions, roleOptions } from "@/components/secretsUi/RolePicker";
import { agentsSave, settingsLoad } from "@/lib/ipc";

/** The shared mirror (store/secrets.ts), which the Secrets page updates on
 *  every save, so a role made there shows here without a reload. */
function useRoles() {
  ensureSecretsSync();
  return { roles: useSecrets(s => s.roles), secrets: useSecrets(s => s.secrets) };
}

/** Which role each agent's new tasks start with, on the Secrets page's
 *  Roles tab beside the roles themselves. Only seeds new tasks. */
export function AgentRoleDefaults() {
  const { t } = useTranslation("secrets");
  const { roles } = useRoles();
  const agents = useApp(s => s.agents).filter(a => !a.disabled && !isTerminalEntry(a));
  const set = async (id: string, role: string) => {
    // Fresh from disk: the Agents page may hold edits this window has not seen.
    const s = await settingsLoad();
    const next = (s.agents || []).map(a => a.id === id ? { ...a, default_role: role || null } : a);
    await agentsSave(next);
    useApp.setState({ agents: next });
  };
  return (
    <div data-testid="agent-role-defaults">
      <div className="text-[14px] font-medium">{t("manage.agentDefault.title")}</div>
      <div className="mt-0.5 mb-3 text-[12.5px] text-[var(--color-fg-dim)]">{t("manage.agentDefault.hint")}</div>
      <div className="grid max-w-xl grid-cols-[1fr_minmax(0,16rem)] items-center gap-x-4 gap-y-2">
        {agents.map(a => {
          const current = a.default_role && roles.some(r => r.id === a.default_role) ? a.default_role : "";
          return (
            <div key={a.id} className="contents" data-testid="agent-default-role" data-agent={a.id}>
              <span className="text-[13px]">{a.display_name || a.id}</span>
              <select
                value={current}
                aria-label={t("manage.agentDefault.label", { agent: a.display_name || a.id })}
                onChange={e => void set(a.id, e.target.value)}
                className="h-8 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] pl-3 pr-8 text-[13px] text-[var(--color-fg)] outline-none focus:border-[var(--color-accent)]"
              >
                <option value="">{t("task.noSecrets")}</option>
                {roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ProjectRoleCards({ value, onChange }: { value: string | null | undefined; onChange: (v: string | null) => void }) {
  const { t } = useTranslation("secrets");
  const { roles, secrets } = useRoles();
  const agents = useApp(s => s.agents);
  // null leaves it to each agent's default; "" is No secrets. A role deleted
  // since seeds nothing, so it reads as No secrets.
  const current = value == null ? null : roles.some(r => r.id === value) ? value : "";
  // what "Each agent's choice" gives a new task: the agents with a role by
  // name, the rest as one "No secrets".
  const live = agents.filter(a => !a.disabled && !isTerminalEntry(a));
  const withRole = live.flatMap(a => {
    const r = roles.find(x => x.id === a.default_role);
    return r ? [t("manage.project.inheritItem", { agent: a.display_name || a.id, role: r.name })] : [];
  });
  const each = withRole.length === 0 ? t("manage.project.inheritNone")
    : t(withRole.length < live.length ? "manage.project.inheritSome" : "manage.project.inheritAll", { list: withRole.join(", ") });
  const options = [
    { id: null, name: t("manage.project.inheritName"), desc: each, colour: "none" as const },
    ...roleOptions(roles, secrets, t),
  ];

  return (
    <div className="flex flex-col gap-6" data-testid="project-secrets">
      <p className="text-[12.5px] text-[var(--color-fg-dim)]">{t("manage.project.intro")}</p>
      <div>
        <div className="text-[14px] font-medium">{t("manage.project.defaultTitle")}</div>
        <div className="mt-0.5 mb-3 text-[12.5px] text-[var(--color-fg-dim)]">{t("manage.project.defaultHint")}</div>
        <RoleOptions options={options} value={current} onChange={onChange} label={t("manage.project.defaultTitle")} />
        {roles.length === 0 && (
          <div className="mt-3 flex items-center gap-2 text-[12.5px] text-[var(--color-fg-dim)]">
            {t("manage.project.noRoles")}
            <button type="button" onClick={() => useApp.getState().openSettings("secrets")} className="text-[var(--color-accent)] hover:underline">
              {t("manage.project.manage")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
