// Demo mode: the real Termic frontend in a plain browser, Rust replaced by an
// in-memory mock. Loaded before the app by src/demo-main.tsx (demo.html), never
// by the desktop build.
//
// Every command answers in three layers:
//   1. `handlers` below: showcase data and state (tasks, git, files, PTYs).
//   2. generated/defaults.json: a type-correct empty value for every
//      `invoke<T>("cmd")` in src/, rebuilt by scripts/demo/gen-defaults.mjs.
//   3. anything else: null, and the command is recorded in
//      `window.__demoUnmocked` so the demo smoke test can fail on it.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { CreateTaskArgs, Project, Settings } from "@/lib/types";
import defaults from "./generated/defaults.json";
import { changedFiles, makeTask, projects, repoFor, settings as baseSettings, tasks, unifiedDiff } from "./data";
import * as pty from "./pty";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Args = any;
let settings: Settings = baseSettings;
let nextTask = tasks.length + 1;

const task = (id: string) => tasks.find(t => t.id === id);

function dirList(taskId: string, rel: string) {
  const prefix = rel ? rel.replace(/\/$/, "") + "/" : "";
  const seen = new Map<string, boolean>();
  for (const path of Object.keys(repoFor(taskId))) {
    if (!path.startsWith(prefix)) continue;
    const [head, ...rest] = path.slice(prefix.length).split("/");
    seen.set(head, (seen.get(head) ?? false) || rest.length > 0);
  }
  return [...seen].map(([name, is_dir]) => ({ name, is_dir }))
    .sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name));
}

function gitStatus(taskId: string) {
  const t = task(taskId);
  const files = changedFiles(taskId);
  return {
    repos: [{
      name: projects.find(p => p.id === t?.project_id)?.name ?? "repo", branch: t?.branch ?? "main",
      kind: "worktree", dir_name: "", staged: [], unstaged: files, changed: files.length,
      last_commit_message: "Initial import", ahead: 0,
    }],
    total_changed: files.length, repos_changed: files.length ? 1 : 0,
  };
}

function diffStat(taskId: string) {
  const files = changedFiles(taskId);
  return {
    files_changed: files.length,
    insertions: files.reduce((s, f) => s + f.added, 0),
    deletions: files.reduce((s, f) => s + f.removed, 0),
    untracked: files.filter(f => f.status === "A").length,
  };
}

const handlers: Record<string, (a: Args) => unknown> = {
  // projects + tasks (stateful for the session, reset on reload)
  // Copies, like the JSON that crosses the real IPC: the store must never hold
  // the objects the handlers below mutate, or a rename would not re-render.
  projects_list: () => structuredClone(projects),
  tasks_list: () => structuredClone(tasks),
  task_create: ({ args }: { args: CreateTaskArgs }) => {
    const p = projects.find(x => x.id === args.project_id);
    const t = makeTask(args.id || `t${nextTask++}`, args.project_id, args.name || "new-task", args.cli || p?.default_cli || "claude", 0);
    tasks.push(t);
    return structuredClone(t);
  },
  // "Main checkout": a task on the project's own checkout, no worktree.
  task_open_repo: ({ projectId, cli, name }) => {
    const p = projects.find(x => x.id === projectId);
    const t = makeTask(`t${nextTask++}`, projectId, name || "main", cli || p?.default_cli || "claude", 0);
    Object.assign(t, { branch: "main", path: p?.root_path ?? t.path, is_main_checkout: true });
    tasks.push(t);
    return structuredClone(t);
  },
  task_archive:({ id }) => { const t = task(id); if (t) Object.assign(t, { archived: true, archived_at: new Date().toISOString() }); return null; },
  task_restore: ({ id }) => { const t = task(id); if (t) t.archived = false; return t && structuredClone(t); },
  task_delete: ({ id }) => { const i = tasks.findIndex(t => t.id === id); if (i >= 0) tasks.splice(i, 1); return null; },
  task_rename: ({ id, name }) => { const t = task(id); if (t) t.name = name; return null; },
  task_set_pinned: ({ id, pinned }) => { const t = task(id); if (t) t.pinned = pinned || undefined; return null; },
  task_set_cli: ({ id, cli }) => { const t = task(id); if (t) t.cli = cli; return t && structuredClone(t); },
  project_update: ({ p }: { p: Project }) => { const i = projects.findIndex(x => x.id === p.id); if (i >= 0) projects[i] = p; return null; },
  settings_load: () => structuredClone(settings),
  settings_save: ({ s }: { s: Settings }) => { settings = s; return null; },

  // git + files
  task_git_status: ({ id }) => gitStatus(id),
  task_changes: ({ id }) => { const files = changedFiles(id); return { files, count: files.length }; },
  task_diff_stat: ({ id }) => diffStat(id),
  task_diff: ({ id }) => ({
    ...diffStat(id), commits: "",
    diff: changedFiles(id).map(f => unifiedDiff(f.path, repoFor(id)[f.path])).join(""),
  }),
  task_file_diff: ({ id, path }) => { const f = repoFor(id)[path]; return f ? unifiedDiff(path, f) : ""; },
  task_dir_list: ({ id, rel }) => dirList(id, rel ?? ""),
  task_file_read: ({ id, path }) => repoFor(id)[path]?.content ?? "",
  task_file_diff_sides: ({ id, path }) => {
    const f = repoFor(id)[path];
    return { original: f?.before ?? "", modified: f?.content ?? "", original_exists: !!f?.before, modified_exists: !!f, fp: `${path}:${f?.content.length ?? 0}`, kind: "text" };
  },
  task_git_compare: ({ id }) => {
    const files = changedFiles(id);
    return { base: "main", base_sha: "4f2a9c1", base_short: "4f2a9c1", branch: task(id)?.branch ?? "", no_merge_base: false, files, ...diffStat(id), added: diffStat(id).insertions, removed: diffStat(id).deletions, truncated: false };
  },

  // terminals
  pty_spawn: ({ args }) => pty.spawn(args),
  pty_write: ({ ptyId, data }) => { pty.input(ptyId, data); return null; },
  pty_kill: ({ ptyId }) => { pty.kill(ptyId); return null; },
  pty_resize: ({ ptyId, cols }) => { pty.resize(ptyId, cols); return null; },
  pty_alive: ({ id }) => pty.alive(id),

  // environment
  detect_clis: () => ["claude", "codex", "agy", "opencode"].map(name => ({ name, found: true, path: `/usr/local/bin/${name}`, version: "1.0.0" })),
  home_dir: () => "/Users/alice",
  list_monospace_fonts: () => ["JetBrains Mono", "Menlo", "SF Mono"],
  list_font_families: () => ["Inter", "JetBrains Mono", "Menlo", "SF Mono"],
  sandbox_available: () => true,
  // The demo PTYs emit the real hook signals (pty.ts), so report the hooks as
  // installed: Termic then trusts them over its quiet-screen heuristics.
  agent_hooks_status: ({ agentId }) => {
    const s = structuredClone((defaults as Record<string, any>).agent_hooks_status);
    return { ...s, agent_id: agentId, supported: true, host: { ...s.host, installed: true } };
  },
  "plugin:app|version": () => "demo",
  "plugin:window|is_fullscreen": () => false,
  "plugin:updater|check": () => null,
  "plugin:webview|set_webview_zoom": () => null,
  "plugin:window|set_title": () => null,
  "plugin:notification|register_listener": () => 0,
  "plugin:notification|remove_listener": () => null,
};

const unmocked = new Map<string, number>();
(window as unknown as { __demoUnmocked: Map<string, number> }).__demoUnmocked = unmocked;

mockWindows("main");
const log: string[] = [];
(window as unknown as { __demoLog: string[] }).__demoLog = log;

mockIPC((cmd, args) => {
  if (/log/.test(cmd)) log.push(`${cmd} ${JSON.stringify(args).slice(0, 300)}`);
  const h = handlers[cmd];
  if (h) return h((args ?? {}) as Args);
  if (cmd in defaults) return structuredClone((defaults as Record<string, unknown>)[cmd]);
  unmocked.set(cmd, (unmocked.get(cmd) ?? 0) + 1);
  return null;
}, { shouldMockEvents: true });
