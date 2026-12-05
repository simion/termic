# Browser demo

The live demo on termic.dev is this frontend, unchanged, running in a plain
browser with the Rust side replaced by an in-memory mock. Because it is the
real UI, a change to the app reaches the demo on the next `npm run
demo:build`; nothing in the demo describes what the UI looks like.

```sh
npm run demo:build     # regenerate IPC defaults, build dist-demo/
npm run demo:preview   # serve it, open /demo.html
```

The website copies `dist-demo/` into its `public/demo/` (termic-web,
`scripts/sync-demo.mjs`).

## How it is put together

`demo.html` loads `src/demo-main.tsx` instead of `src/main.tsx`. That entry
imports, in order:

1. `src/demo/mockIpc.ts`: `mockIPC` / `mockWindows` from
   `@tauri-apps/api/mocks`, with event mocking on. Every `invoke` is answered
   in three layers:
   - a showcase handler in the same file (projects, tasks, settings, git
     status, diffs, files, PTYs), with state that lasts until reload;
   - otherwise `src/demo/generated/defaults.json`: a type-correct empty
     value for every `invoke<T>("cmd")` in `src/`, generated from the
     TypeScript types by `scripts/demo/gen-defaults.mjs`;
   - otherwise `null`, and the command is recorded in
     `window.__demoUnmocked`, which the website's smoke test requires to be
     empty.
2. `src/demo/chrome.ts`: browser-only fixes so the page behaves like the
   macOS window: painted traffic lights, WebKit's "buttons do not take focus
   on click" (without it the non-modal command palette, and so the theme
   picker, closes on open in Chromium), and the DOM terminal renderer as the
   default (the WebGL renderer drew nothing at devicePixelRatio 2 in
   headless Chromium).
3. `src/main.tsx`: the app.
4. `src/demo/scenario.ts`: opens each showcase task once so their agents
   start, shows the start screen, posts `termic-demo:ready` to the embedding
   page (which fades the demo in then), and opens the first task 1.6 s
   later. Stops as soon as the visitor clicks or types.

`src/demo/data.ts` holds the showcase: three projects (`agent-router`,
`vector-store`, `eval-harness`), five tasks on four agents, and a tiny
virtual repo per task whose `before`/`content` pairs produce the diffs.
Paths use the `/Users/alice` placeholder (see CLAUDE.md "Fixtures").

`src/demo/cli.ts` holds how each agent CLI draws a turn (Claude Code,
Codex, Gemini CLI): the submitted prompt, text, tool calls, the spinner, the
input field under the transcript and the permission question. The welcome
screens and their versions are `AGENT_INTROS` in `data.ts`. When a CLI changes
its look, those two places change; nothing else does.

`src/demo/pty.ts` fakes the PTYs on the same `pty://<id>` event Rust emits.
Agent tabs print one turn and drive their state with the real hook signals
(OSC 777, `src/lib/agentHooks.ts`), so the sidebar spinner, done dot and
needs-you bell come from the app's own state machine. Long turns animate a
spinner line like the real CLIs do; a silent "working" screen would read as
waiting. `mockIpc.ts` reports the hooks as installed so Termic trusts those
signals over its quiet-screen heuristics.

## Keeping it in step

- `src/demo/defaults.test.ts` regenerates the defaults and compares them
  with the committed file. A new command, or a changed return type, fails
  `npm test` until `node scripts/demo/gen-defaults.mjs` is rerun.
- A new screen that needs showcase data (not just an empty answer) gets a
  handler in `mockIpc.ts` and, if it is content, an entry in `data.ts`.
- None of this is in the desktop bundle: `vite.config.ts` has no `demo`
  entry, and nothing under `src/` imports `src/demo/`.
