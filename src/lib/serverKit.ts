// What a server needs to start a task with no computer around, when a phone
// connected straight to it asks for one (docs/remote.md, "A phone straight to a
// server"): how each agent is started, and the prompt library. Built by the
// functions this window's own starts use (agents.ts), with the task's
// placeholders left for the server to fill in, so the server needs no agent
// table of its own. Sent when a server connects, and again when any of it
// changes.

import { invoke } from "@tauri-apps/api/core";
import { builtinBaseId, envForCli, isTerminalCli, nameArgsForCli, spawnArgsForCli, spawnCommandForCli, yoloArgsForCli } from "@/lib/agents";
import { listPromptsHandler } from "@/lib/cliRpc";
import { useRemote } from "@/lib/remote";
import type { Agent } from "@/lib/types";
import { useApp } from "@/store/app";
import { currentColorFgBg, usePrefs } from "@/store/prefs";
import { usePromptLibrary } from "@/store/prompts";

/** One edit in Settings is many store writes. */
const SETTLE_MS = 1500;

export function kitAgents(agents: Agent[]) {
  return agents
    .filter(a => !a.disabled && !isTerminalCli(a.id) && spawnCommandForCli(a.id))
    .map(a => ({
      id: a.id,
      base: builtinBaseId(a.id, agents),
      argv: [spawnCommandForCli(a.id), ...spawnArgsForCli(a.id, { yolo: false, resume: false, isPrimary: true, sessionUuid: "{UUID}" })],
      name: nameArgsForCli(a.id),
      yolo: yoloArgsForCli(a.id),
      // As TerminalPane's spawn has it; the rest is added in Rust
      // (agent_spawn_env).
      env: Object.entries({
        TERMIC_TASK: "{WORKSPACE_NAME}",
        TERMIC_TASK_ID: "{WORKSPACE_ID}",
        TERMIC_WORKSPACE_NAME: "{WORKSPACE_NAME}",
        COLORFGBG: currentColorFgBg(),
        ...envForCli(a.id),
      }),
    }));
}

/** Keep the servers this window has projects on up to date. Returns the stop. */
export function startServerKit(): () => void {
  /** Per online server, what it was last sent. */
  const sent = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const push = () => {
    const { agents, projects } = useApp.getState();
    // Settings not loaded yet: an empty list would erase the server's.
    if (!agents.length) return;
    const online = useRemote.getState().machines.filter(m => m.kind === "server" && m.state === "online").map(m => m.id);
    for (const server of online) {
      const mine = projects.filter(p => p.server === server);
      if (!mine.length) continue;
      const kit = { agents: kitAgents(agents), prompts: listPromptsHandler().prompts };
      const now = JSON.stringify([kit, mine]);
      if (sent.get(server) === now) continue;
      sent.set(server, now);
      // A server from before this refuses it; once updated it reconnects.
      invoke("server_kit", { server, ...kit }).catch(e => {
        console.warn("server kit:", e);
        if (sent.get(server) === now) sent.delete(server);
      });
    }
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(push, SETTLE_MS);
  };
  // Stores that change many times a second: a few identity checks each.
  const stops = [
    useApp.subscribe((s, p) => { if (s.agents !== p.agents || s.projects !== p.projects) later(); }),
    useRemote.subscribe((s, p) => {
      if (s.machines === p.machines) return;
      // Noted as it drops, not at the next send: a server restarting onto a
      // new build is back before that.
      for (const id of sent.keys()) if (!s.machines.some(m => m.id === id && m.state === "online")) sent.delete(id);
      later();
    }),
    usePromptLibrary.subscribe((s, p) => { if (s.prompts !== p.prompts) later(); }),
    usePrefs.subscribe(later),
  ];
  later();
  return () => {
    clearTimeout(timer);
    for (const stop of stops) stop();
  };
}
