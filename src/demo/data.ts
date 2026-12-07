// Demo showcase data: a day in the life of someone running agents in parallel.
// Three projects an agentic dev would recognise (an MCP agent router, a Rust
// vector store, an eval harness), one task per agent, each with a real diff.
// All fiction: generic project names, no real hosts or people (see CLAUDE.md
// "Fixtures"), paths use the /Users/alice placeholder.
import type { Project, Settings, Task } from "@/lib/types";

const min = 60_000, hour = 60 * min, day = 24 * hour;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();

const project = (id: string, name: string, cli: string, run: string, setup: string): Project => ({
  id, name, root_path: `/Users/alice/code/${name}`, tasks_path: "", base_branch: "main", remote: "origin",
  preview_url: "", files_to_copy: [".env"], setup_script: setup, run_script: run, archive_script: "",
  default_cli: cli, created: iso(40 * day),
} as Project);

export const projects: Project[] = [
  project("p1", "agent-router", "claude", "pnpm dev", "pnpm install"),
  project("p2", "vector-store", "codex", "cargo run --release", "cargo fetch"),
  project("p3", "eval-harness", "agy", "uv run evals --watch", "uv sync"),
];

export function makeTask(id: string, project_id: string, name: string, cli: string, agoMs = hour): Task {
  const p = projects.find(x => x.id === project_id);
  return {
    id, project_id, name, branch: `termic/${name}`, base_branch: "main",
    path: `/Users/alice/termic/${p?.name ?? "repo"}/${name}`,
    cli, port: 4100 + (Number(id.replace(/\D/g, "").slice(0, 3)) || 0), created: iso(agoMs), archived: false,
    has_resumable_history: true,
  } as Task;
}

export const tasks: Task[] = [
  makeTask("t1", "p1", "mcp-tool-retries", "claude", 12 * min),
  makeTask("t2", "p1", "stream-tool-calls", "codex", 40 * min),
  makeTask("t3", "p2", "hnsw-incremental-rebuild", "claude", 2 * hour),
  makeTask("t4", "p2", "simd-cosine", "codex", 5 * hour),
  makeTask("t5", "p3", "flaky-eval-detector", "agy", day),
];

/** What each task's agent was asked, shown as the first prompt in its tab. */
export const prompts: Record<string, string> = {
  t1: "retry MCP tool calls with backoff when the server drops, but never retry non-idempotent tools",
  t2: "stream tool-call deltas to the client instead of waiting for the full JSON",
  t3: "rebuild the HNSW graph incrementally on upsert instead of from scratch",
  t4: "add a SIMD cosine distance with a scalar fallback, benchmark both",
  t5: "flag evals whose pass rate swings more than 10% across 5 seeded runs",
};

const agent = (id: string, display_name: string, color: string) =>
  ({ id, display_name, command: id, args: [], icon_id: id, color, builtin: true });

export const settings = {
  repos_dir: "/Users/alice/code",
  welcomed: true,
  brand_v5_seen: true, // no one-time "new look" splash over the demo
  agents: [
    agent("claude", "Claude Code", "#d97757"),
    agent("codex", "Codex", "#10a37f"),
    agent("agy", "Antigravity", "#8b5cf6"),
    agent("opencode", "OpenCode", "#a1a1aa"),
  ],
} as unknown as Settings;

// ── agent welcome screens ──────────────────────────────────────────────
// What each CLI prints when it starts, reduced to its shape: a logo beside a
// few lines, or a box. Versions and models are illustrative: bump them here
// when the CLIs change, nothing else reads them. `{cwd}` is the task's
// worktree. An agent without an entry gets a one-line header.

export interface AgentIntro { logo?: string[]; box?: boolean; title: string; version: string; lines: string[] }

export const AGENT_INTROS: Record<string, AgentIntro> = {
  claude: { logo: [" \u2590\u259b\u2588\u2588\u2588\u259c\u258c", "\u259d\u259c\u2588\u2588\u2588\u2588\u2588\u259b\u2598", "  \u2598\u2598 \u259d\u259d"],
    title: "Claude Code", version: "v2.1.335", lines: ["Opus 5.5 \u00b7 Claude Max", "{cwd}"] },
  codex: { box: true, title: ">_ OpenAI Codex", version: "(v0.98.0)",
    lines: ["", "model:     gpt-5.5-codex high   /model to change", "directory: {cwd}"] },
  agy: { logo: [" \u259d\u259c\u2584", "   \u259d\u259c\u2584", "  \u2597\u259f\u2580", " \u259d\u2580"],
    title: "Antigravity CLI", version: "v1.0.0", lines: ["gemini-3-pro", "{cwd}"] },
};

// ── virtual repos ───────────────────────────────────────────────────────

export interface DemoFile { content: string; before?: string }
export type DemoRepo = Record<string, DemoFile>;

const router: DemoRepo = {
  "README.md": { content: "# agent-router\n\nRoutes model tool calls to MCP servers. One process, many servers, typed results.\n" },
  "package.json": { content: '{\n  "name": "agent-router",\n  "type": "module",\n  "scripts": { "dev": "tsx watch src/index.ts", "test": "vitest run" }\n}\n' },
  "src/index.ts": { content: 'import { Router } from "./router";\n\nconst router = new Router({ servers: ["filesystem", "github", "postgres"] });\nawait router.listen(4100);\n' },
  "src/router.ts": { content: 'import { callTool } from "./mcp/client";\n\nexport class Router {\n  constructor(private opts: { servers: string[] }) {}\n  async listen(port: number) {\n    console.log(`router on :${port}`);\n  }\n  route(server: string, tool: string, args: unknown) {\n    return callTool(server, tool, args);\n  }\n}\n' },
  "src/mcp/client.ts": { content: 'export async function callTool(server: string, tool: string, args: unknown) {\n  const res = await fetch(`mcp://${server}/tools/${tool}`, { method: "POST", body: JSON.stringify(args) });\n  return res.json();\n}\n' },
  "src/stream.ts": { content: 'export async function* toolCalls(res: Response) {\n  const body = await res.json();\n  for (const call of body.tool_calls) yield call;\n}\n' },
};

const vectors: DemoRepo = {
  "README.md": { content: "# vector-store\n\nEmbedded vector store: HNSW index, mmap'd segments, cosine and dot product.\n" },
  "Cargo.toml": { content: '[package]\nname = "vector-store"\nversion = "0.7.0"\nedition = "2021"\n\n[dependencies]\nrayon = "1"\n' },
  "src/lib.rs": { content: "pub mod distance;\npub mod hnsw;\n" },
  "src/hnsw.rs": { content: "pub struct Hnsw {\n    layers: Vec<Layer>,\n}\n\nimpl Hnsw {\n    pub fn upsert(&mut self, id: u64, v: &[f32]) {\n        self.rebuild();\n    }\n\n    fn rebuild(&mut self) {\n        // full rebuild, O(n log n)\n    }\n}\n" },
  "src/distance.rs": { content: "pub fn cosine(a: &[f32], b: &[f32]) -> f32 {\n    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();\n    dot / (norm(a) * norm(b))\n}\n\nfn norm(v: &[f32]) -> f32 {\n    v.iter().map(|x| x * x).sum::<f32>().sqrt()\n}\n" },
  "benches/distance.rs": { content: "// criterion benches live here\n" },
};

const evals: DemoRepo = {
  "README.md": { content: "# eval-harness\n\nRuns agent evals against fixtures, seeds every run, writes a report.\n" },
  "pyproject.toml": { content: '[project]\nname = "eval-harness"\nversion = "0.3.0"\nrequires-python = ">=3.12"\n' },
  "evals/runner.py": { content: "def run(suite, seed):\n    return [case(seed) for case in suite]\n" },
  "evals/report.py": { content: "def summarize(results):\n    passed = sum(r.ok for r in results)\n    return passed / len(results)\n" },
};

const withChange = (base: DemoRepo, path: string, content: string): DemoRepo =>
  ({ ...base, [path]: { content, before: base[path]?.content ?? "" } });

export const repos: Record<string, DemoRepo> = {
  t1: {
    ...withChange(router, "src/mcp/client.ts", 'import { backoff } from "./retry";\n\nconst IDEMPOTENT = new Set(["read_file", "list_dir", "search", "query"]);\n\nexport async function callTool(server: string, tool: string, args: unknown) {\n  const attempt = () => fetch(`mcp://${server}/tools/${tool}`, { method: "POST", body: JSON.stringify(args) });\n  const res = IDEMPOTENT.has(tool) ? await backoff(attempt, { tries: 4, baseMs: 200 }) : await attempt();\n  return res.json();\n}\n'),
    "src/mcp/retry.ts": { before: "", content: 'export async function backoff<T>(fn: () => Promise<T>, o: { tries: number; baseMs: number }): Promise<T> {\n  for (let i = 0; ; i++) {\n    try {\n      return await fn();\n    } catch (e) {\n      if (i + 1 >= o.tries) throw e;\n      await new Promise(r => setTimeout(r, o.baseMs * 2 ** i + Math.random() * 100));\n    }\n  }\n}\n' },
    "src/mcp/retry.test.ts": { before: "", content: 'import { expect, it, vi } from "vitest";\nimport { backoff } from "./retry";\n\nit("gives up after the last try", async () => {\n  const fn = vi.fn().mockRejectedValue(new Error("ECONNRESET"));\n  await expect(backoff(fn, { tries: 3, baseMs: 1 })).rejects.toThrow();\n  expect(fn).toHaveBeenCalledTimes(3);\n});\n' },
  },
  t2: withChange(router, "src/stream.ts", 'export async function* toolCalls(res: Response) {\n  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();\n  let buf = "";\n  for (;;) {\n    const { value, done } = await reader.read();\n    if (done) return;\n    buf += value;\n    let nl;\n    while ((nl = buf.indexOf("\\n")) >= 0) {\n      yield JSON.parse(buf.slice(0, nl));\n      buf = buf.slice(nl + 1);\n    }\n  }\n}\n'),
  t3: withChange(vectors, "src/hnsw.rs", "pub struct Hnsw {\n    layers: Vec<Layer>,\n    dirty: Vec<u64>,\n}\n\nimpl Hnsw {\n    pub fn upsert(&mut self, id: u64, v: &[f32]) {\n        self.insert_node(id, v);\n        self.dirty.push(id);\n        if self.dirty.len() > 1024 {\n            self.repair_neighbours();\n        }\n    }\n\n    /// Re-links only the neighbourhoods touched since the last repair.\n    fn repair_neighbours(&mut self) {\n        for id in self.dirty.drain(..) {\n            // reconnect id's M nearest on each layer\n        }\n    }\n}\n"),
  t4: {
    ...withChange(vectors, "src/distance.rs", "#[cfg(target_arch = \"aarch64\")]\nuse std::arch::aarch64::*;\n\npub fn cosine(a: &[f32], b: &[f32]) -> f32 {\n    #[cfg(target_arch = \"aarch64\")]\n    unsafe { return cosine_neon(a, b) }\n    #[allow(unreachable_code)]\n    cosine_scalar(a, b)\n}\n\npub fn cosine_scalar(a: &[f32], b: &[f32]) -> f32 {\n    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();\n    dot / (norm(a) * norm(b))\n}\n\nfn norm(v: &[f32]) -> f32 {\n    v.iter().map(|x| x * x).sum::<f32>().sqrt()\n}\n"),
    "benches/distance.rs": { before: "// criterion benches live here\n", content: "use criterion::{criterion_group, criterion_main, Criterion};\n\nfn bench(c: &mut Criterion) {\n    let (a, b) = (vec![0.5f32; 1536], vec![0.25f32; 1536]);\n    c.bench_function(\"cosine_scalar 1536d\", |x| x.iter(|| vector_store::distance::cosine_scalar(&a, &b)));\n    c.bench_function(\"cosine_neon 1536d\", |x| x.iter(|| vector_store::distance::cosine(&a, &b)));\n}\n\ncriterion_group!(benches, bench);\ncriterion_main!(benches);\n" },
  },
  t5: {
    ...withChange(evals, "evals/report.py", "from statistics import pstdev\n\n\ndef summarize(results):\n    passed = sum(r.ok for r in results)\n    return passed / len(results)\n\n\ndef flaky(runs_by_case, threshold=0.10):\n    \"\"\"Cases whose pass rate swings more than `threshold` across seeds.\"\"\"\n    return [\n        case for case, runs in runs_by_case.items()\n        if max(runs) - min(runs) > threshold or pstdev(runs) > threshold / 2\n    ]\n"),
  },
};

export const repoFor = (taskId: string): DemoRepo => (repos[taskId] ??= { ...router });

/** Tiny LCS line diff: enough for counts and a readable unified hunk. */
function lineDiff(before: string[], after: string[]) {
  const m = before.length, n = after.length;
  const L = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--)
    L[i][j] = before[i] === after[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (before[i] === after[j]) { out.push(" " + before[i]); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push("-" + before[i++]);
    else out.push("+" + after[j++]);
  }
  while (i < m) out.push("-" + before[i++]);
  while (j < n) out.push("+" + after[j++]);
  return out;
}

const lines = (s?: string) => (s ? s.replace(/\n$/, "").split("\n") : []);

export function changedFiles(taskId: string) {
  return Object.entries(repoFor(taskId))
    .filter(([, f]) => f.before !== undefined && f.before !== f.content)
    .map(([path, f]) => {
      const d = lineDiff(lines(f.before), lines(f.content));
      return {
        path, status: f.before === "" ? "A" : "M",
        added: d.filter(l => l[0] === "+").length, removed: d.filter(l => l[0] === "-").length,
        fp: `${path}:${f.content.length}`,
      };
    });
}

export function unifiedDiff(path: string, f: DemoFile): string {
  const b = lines(f.before), a = lines(f.content);
  const from = f.before === "" ? "/dev/null" : `a/${path}`;
  return `diff --git a/${path} b/${path}\n--- ${from}\n+++ b/${path}\n@@ -${b.length ? 1 : 0},${b.length} +1,${a.length} @@\n${lineDiff(b, a).join("\n")}\n`;
}
