// The credentials a server keeps (docs/agent-accounts.md "On a server"): its
// own list per agent, signed in to on that box. Nothing here is this
// computer's, and nothing of this computer's goes there.
//
// The same components draw both lists, so a server's is mapped to the view
// the desktop's own takes (`AgentAccountsView`), and everything that sets or
// reads a TASK's credential goes through here, which asks whichever computer
// the task runs on.

import { create } from "zustand";
import { emit } from "@tauri-apps/api/event";
import * as ipc from "@/lib/ipc";
import { builtinBaseId } from "@/lib/agents";
import { remoteCall, useRemote, type MachineView } from "@/lib/remote";
import { useApp } from "@/store/app";
import type { Agent, AgentAccountsView } from "@/lib/types";

export const ACCOUNTS_CHANGED = "termic://agent-accounts-changed";
/** The name of the login an agent already had on the server. */
export const MAIN = "main";

export interface ServerCredential {
  name: string;
  label: string;
  main: boolean;
  signed_in: boolean;
  is_default: boolean;
  email?: string;
  plan?: string;
  share?: { key: string; shared: boolean; locked: boolean }[];
}
export interface ServerSignIn {
  agent: string;
  name: string;
  running: boolean;
  done: boolean;
  url?: string;
  code?: string;
  takes_code: boolean;
  output?: string;
}
export interface ServerCredentials {
  agents: { agent: string; installed: boolean; credentials: ServerCredential[] }[];
  sign_ins?: ServerSignIn[];
}
export type CredentialOp =
  | { op: "list" }
  | { op: "add" | "remove" | "default" | "sign_in" | "sign_in_end"; agent: string; name: string }
  | { op: "label"; agent: string; name: string; label: string }
  | { op: "share"; agent: string; name: string; item: string; shared: boolean }
  | { op: "sign_in_code"; agent: string; name: string; code: string };

/** The agents a server can hold several credentials for. */
export const SERVER_AGENTS = ["claude", "codex", "agy"] as const;
export const AGENT_TITLES: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };

/** Which of them `agentId` runs as on a server: itself or what it extends.
 *  Null for any other, and for an entry with a login place of its own (a
 *  clone with CLAUDE_CONFIG_DIR), which keeps that on a server too. */
export function serverAgent(agentId: string, agents: Agent[]): string | null {
  const base = builtinBaseId(agentId, agents);
  const agent = base === "antigravity" ? "agy" : base;
  if (!(SERVER_AGENTS as readonly string[]).includes(agent)) return null;
  const env = agents.find(a => a.id === agentId)?.env ?? {};
  return ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"].some(k => env[k]) ? null : agent;
}

/** Does this server keep credentials? An older termic-server does not. */
export const keepsCredentials = (m: MachineView | undefined): boolean => !!m?.caps.includes("credentials");

/** Ask or change a server's list; resolves to it. A change is announced, so
 *  every open view of it reads again. */
export async function serverCredentials(server: string, op: CredentialOp): Promise<ServerCredentials> {
  const r = await remoteCall(server, { cmd: "credentials", op });
  if (!r.ok) throw new Error(r.error?.message ?? "");
  if (["add", "remove", "default", "label", "share"].includes(op.op)) await emit(ACCOUNTS_CHANGED).catch(() => {});
  return r.data as ServerCredentials;
}

/** The server a task runs on, or null for this computer. */
export function taskServer(taskId: string): string | null {
  const s = useApp.getState();
  const project = s.tasks.find(t => t.id === taskId)?.project_id;
  return s.projects.find(p => p.id === project)?.server ?? null;
}

/** One agent's list on a server, as the desktop's own is drawn. With only the
 *  main login there is nothing to pick, so it reads as none, as here. */
export function toView(server: string, agentId: string, agent: string | null, data: ServerCredentials | null): AgentAccountsView {
  const entry = data?.agents.find(a => a.agent === agent);
  const list = entry?.credentials ?? [];
  return {
    agentId,
    accounts: list.length < 2 ? [] : list.map(c => ({
      name: c.name, label: c.label, signedIn: c.signed_in, isDefault: c.is_default,
      share: c.share ?? [], email: c.email ?? null, plan: c.plan ?? null,
    })),
    supported: !!entry,
    unsupportedReason: null,
    envVar: null,
    envIsSharedRoot: false,
    // A server does not switch by itself.
    reportsUsage: false,
    autoSwitch: false,
    adoptedAccount: MAIN,
    server,
  };
}

/** An agent's credentials where the task runs: `server`, or here. */
export async function accountsView(agentId: string, docker: boolean, server: string | null): Promise<AgentAccountsView> {
  if (!server) return ipc.agentAccounts(agentId, docker);
  const agent = serverAgent(agentId, useApp.getState().agents);
  const m = useRemote.getState().machines.find(x => x.id === server);
  if (!agent || !keepsCredentials(m)) return toView(server, agentId, null, null);
  return toView(server, agentId, agent, await serverCredentials(server, { op: "list" }));
}

/** What a server's task is set to, and what its running agent was started on. */
export async function serverTaskAccount(server: string, taskId: string): Promise<{ current: string | null; running: string | null }> {
  const r = await remoteCall(server, { cmd: "account", task: taskId, op: { op: "show" } });
  if (!r.ok) throw new Error(r.error?.message ?? "");
  return { current: r.data?.current ?? null, running: r.data?.running ?? null };
}

/** Put a task on a credential (null: the agent's default), wherever it runs.
 *  A running agent keeps its login until it starts again. `server`: for a
 *  task just made, which the store does not have yet. */
export async function setTaskAccount(taskId: string, agentId: string, name: string | null, server: string | null = taskServer(taskId)): Promise<void> {
  if (!server) return ipc.taskSetAccount(taskId, agentId, name);
  const r = await remoteCall(server, { cmd: "account", task: taskId, op: { op: "use", name: name ?? "", stage: true } });
  if (!r.ok) throw new Error(r.error?.message ?? "");
}

/** Make `name` the agent's default, on the task's computer. */
export async function setDefaultAccount(taskId: string, agentId: string, name: string): Promise<void> {
  const server = taskServer(taskId);
  const agent = serverAgent(agentId, useApp.getState().agents);
  if (!server) return ipc.accountSetDefault(agentId, name);
  if (agent) await serverCredentials(server, { op: "default", agent, name });
}

/** What usage is filed under: two computers can both have a "Work". */
export const serverAccountKey = (server: string, name: string | null): string => `server/${server}/${name ?? MAIN}`;
/** The name in such a key; any other value as it is. */
export const accountNameOf = <T extends string | null | undefined>(key: T): T =>
  (typeof key === "string" ? key.replace(/^server\/[^/]*\//, "") : key) as T;

export interface SignInTarget { server: string; agent: string; name: string; label: string }
/** The sign-in window (ServerSignInDialog), opened from Settings or from the
 *  footer of a task that was pointed at a credential with no login yet. */
export const useServerSignIn = create<{ target: SignInTarget | null; open(t: SignInTarget): void; close(): void }>(set => ({
  target: null,
  open: target => set({ target }),
  close: () => set({ target: null }),
}));
