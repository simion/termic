# Performance

## Bear traps

1. **Lazy editor.** `EditorPane`/`DiffPane` via `React.lazy` in `TaskView`. Don't break.
2. **Keep terminals mounted, hide with `display:none`.** `TaskView`/`MainArea` toggle `display:none` instead of unmounting. `mountedTasks: Set<string>` in app store keeps every visited task rendered. NEVER switch back to `visibility:hidden`: xterm's renderer pauses only on zero geometry (IntersectionObserver), so visibility-hidden terminals kept running WebGL draws for every background TUI repaint — GPU ~90% busy and ~0.5 core of WebContent CPU with the app nominally idle. `display:none` also blurs the hidden pane, pausing its cursor-blink loop. KNOWN COST: WKWebView zeroes scroll offsets inside a `display:none` subtree. xterm does NOT self-heal — its buffer position (ydisp) survives, but the DOM `.xterm-viewport` scroller stays zeroed and nothing re-syncs it when the on-reveal `fit()` lands on unchanged dims; scrolling reads as locked (wheel-up dead, or the bottom unreachable) until new output scrolls the buffer. Both terminal panes repair it on the ResizeObserver zero → non-zero edge via `resyncViewportAfterReveal` (`src/lib/xtermViewportSync.ts`). CodeMirror and plain overflow divs treat the DOM as the source of truth — any scrollable that must survive hiding needs `attachHiddenScrollRestore` (`src/lib/hiddenScrollRestore.ts`), as EditorPane/DiffPane do. ONE EXEMPTION: a hidden PDF tab keeps its `display` and goes to `opacity: 0` instead (`keepsDisplayWhenHidden`, TaskView). The native PDF view owns the page the reader is on, exposes it to no DOM API, and is destroyed inside a `display:none` subtree — so unlike every scroller above, there is nothing left to restore. It is safe there and nowhere else: a PDF is a static image that never repaints, so an invisible one costs a composite, not a draw loop. Do not read it as licence to hide anything else this way. COST ON SWITCH: `MainArea` re-renders on every task switch, so `TaskView` is `memo`ized; before that, every hidden TaskView re-rendered its whole tree on each switch, and the switch grew with the number of visited tasks (local perf build, 2026-12-09: render of `MainArea` 1.4 / 2.8 / 4.4 ms with 2 / 6 / 12 tasks mounted, frame after the switch 27 / 33 / 47 ms; memoized it is ~1.3 ms at every count and 27 / 29 / 33 ms). It only works because `task` is reference-stable: `loadAll` keeps unchanged task objects (`lib/structuralShare.ts`), so do not hand TaskView a freshly built object.
2b. **Hiding the WINDOW does not pause the renderers.** Same trap as 2, one level up, and the reason windowless mode has a webview half at all. `win.hide()` (plus `ActivationPolicy::Accessory`) takes the window off screen but leaves the DOM fully laid out — measured: `document.visibilityState === "hidden"` while `.xterm-screen` still reported **1368×1190 with 7 live canvases**. xterm keys its pause on ZERO GEOMETRY, which only `display:none` produces, so a windowless Termic would keep running WebGL draws for a window nobody can see. Rust emits `termic://windowless` on every windowless edge and `MainArea` drops the ACTIVE pane's display exemption (`src/lib/windowlessMode.ts`), which is what actually stops the draws. Deliberately NOT keyed on `visibilitychange`: that also fires for an occluded window or a Space switch, and collapsing panes on every Space switch would churn layout and xterm viewport state for a window still one gesture away. Measured cost, 3 tasks idle, WITH the collapse in place: hidden 0.23% CPU vs visible 0.33%. Both are near zero, so treat that delta as directional, not as a headline saving - and memory is not reclaimed at all (every mounted task keeps its scrollback and React tree). Windowless mode is about keeping agents alive, not about getting cheaper. Under load the comparison was confounded by the measurement harness and no reliable figure was obtained. THE 1 Hz CLAMP IS NOW LOAD-BEARING: `--wait`, `termic list` and the work-done indicator all ride the settle signal, and there is exactly one timer behind every settle path (the `setInterval` in TerminalPane's settle effect, period `SAMPLE_MS`). A knob tuned under the clamp stops being observable the moment Termic has no window, and nothing else catches it. The four knobs live in `src/lib/settleTiming.ts` with the floor asserted in `settleTiming.test.ts` — tune them freely above the floor; going below should mean deleting a test that says why.
3. **WebGL non-negotiable.** Load AFTER `term.open(host)`. Dispose `webglAddon` BEFORE `term.dispose()` — render loop fires on half-disposed terminal otherwise (`_isDisposed` crash). Same fix in TerminalPane AND AuxTerminal. A LOST context is a different thing from a disposed one and must be RECOVERED, not just disposed: WKWebView reaps GPU resources for an idle webview (sleep, hours backgrounded, memory pressure) and every context in the process dies at once, leaving every pane black with a live PTY behind it. `loadTerminalRenderer` re-attaches a fresh addon on a sliding budget (`CONTEXT_LOSS_MAX` per `CONTEXT_LOSS_WINDOW_MS`, then it stays on the DOM renderer and force-`refresh()`es until the losses age out), and probes `gl.isContextLost()` on focus/visibilitychange because a suspended webview can drop the context without ever firing `webglcontextlost`. Any new path that attaches WebGL must check the budget, or it silently undoes the give-up, and any new path must also attach only where the pane has pixels. A context WebKit RESTORES needs the same rebuild and reports none of this: `onContextLoss` never fires and `isContextLost()` is false, while xterm's in-place repair leaves the renderer on a stale glyph atlas, so the raw `webglcontextlost`/`webglcontextrestored` events on the addon's canvas are the signals that actually cover it. And a pane can go blank with NONE of that firing and no focus/visibility edge to probe on (a laptop driven over screen sharing, Termic frontmost, display asleep): the first input after `AWAY_MS` without any (`src/lib/userPresence.ts`) rebuilds the addon unconditionally, recovering a state nothing can detect. Mechanics and the "don't reduce this to a bare dispose" corollary: [gotchas.md](gotchas.md).
4. **`lineHeight: 1.0` in xterm.** Anything else inflates cells; TUIs show ribbons between rows.
5. **Tight Zustand selectors.** Never destructure the whole store. Use frozen empty constants (`EMPTY_TABS`) for referential stability — React 19 warns "getSnapshot should be cached". GUARDED: `src/store/selectorFanout.test.ts` mounts 500 `useTaskTabs` subscribers, runs 1000 `setSidebarWidth` writes (a sidebar drag) and asserts **zero** snapshot invalidations. Selector bodies are exported from `app.ts` (`selectTaskTabs`, `selectActiveTabId`) so the test measures the real thing. Making a selector derive a fresh array turns that 0 into 500,000 and fails the build — verified by injecting the regression, not assumed. **Selecting the whole `tabs` map is the same mistake one level up.** The Sidebar did (`useApp(s => s.tabs)`) to draw a handful of per-task booleans, and its rows were not memoized, so every `lastOutputAt` stamp (bear trap 9 limits those to one per 500 ms per streaming terminal; the problem was fan-out, not rate) re-rendered the sidebar and every row in it. A WebContent profile of the installed 1.9.1 app with 16 tasks and 10 live claude PTYs had the main thread about 12% busy, about 70% of that DOM timer callbacks followed by a microtask drain (React sync renders from store writes), about 10% drawing, and object spreads (`globalFuncCopyDataProperties`, `putOwnDataPropertyBatching`) as the hot leaves. The fix (`src/store/sidebarTabs.ts`) has two layers with opposite rules. The body reads only `SidebarTaskFacts`, an INCLUSION list: `tabs` is not in its scope, so a new read has to become a fact, and the selector returns the same record until a fact changes. Each row reads its own tabs through a comparator that skips `ROW_HIDDEN_TAB_FIELDS`, an EXCLUSION list, so a field missing from it costs a render and never shows stale; and `TaskRowSlot` is `memo`ized with a stable drag callback, so a body render passes through rows whose props did not move. Do not put the exclusion comparator on the whole map for the body: agents rewrite `liveTitle` about once a second while they work, and the body draws none of it. GUARDED in the same file: 1000 round-robin stamps over 16 tasks give 0 invalidations of the body and of every row (the old subscriptions give 1000 each); a finished turn, an attention mark, a tab rename and a main agent exiting each reach the body and exactly their own row; a live title reaches only its row; and a source check fails if `Sidebar.tsx` selects `s => s.tabs` again. Each was verified by injecting the regression. The sidebar's status section (docs/ui.md "The sidebar's status section") is a third consumer with a facts record of its OWN (`useStatusTabFacts`), and both alternatives are traps: as fields on `SidebarTaskFacts`, every idle -> working flip of every agent would re-render the whole body, section on or off; derived per row from `useRowTabs`, it would miss a task's first input, since `lastInputAt` is one of the fields the row comparator holds back. The status chips, drawn while the section is off, read the same record (`createStatusFactsSelector`) held inside `useTaskQuery`, whose column map the Kanban board reads too, and never mount alongside the section. A collapsed row selects values only (its badge, its tab count, whether a child holds the selection), not its tabs, so a live title reaches none of them; only an EXPANDED row's children hold tabs, through `useRowTabs`, because they draw the titles. A folded group caption's marks are one joined string (`selectRollupMarks`), so they move when the set of marks does; the tree's folded project and folder headers reuse the same selector, mounted only while folded (docs/ui.md "What a folded header shows"), and a working flip reaches only the headers that hold that task. GUARDED in the same file: stamps, live titles and a sidebar drag invalidate nothing; a task's first `lastInputAt` reaches the section once and its second not at all; a working flip reaches the section and NOT the body; and a source check fails if `StatusSection.tsx` selects `tabs`, or calls `useRowTabs` anywhere but the expanded children. Each was verified by injecting the regression.
5b. **A memoized row selects a BOOLEAN about the active task, never the id.** `TaskRow` read `activeTaskId` itself, so every task switch re-rendered every sidebar row through its `memo`. It selects `s.activeTaskId === w.id`: a switch renders the two rows it touches. With 183 tasks the sidebar's render per switch went 6.4 → 1.8 ms (2026-12-10, perf build, React Profiler per region). The same goes for any per-row read of a global "current" value (selection, focus, hover).
6. **`Math.round` every dimension.** Sub-pixel widths blur glyphs in WKWebView. All sidebar/right-panel/footer/split setters round on write AND on `localStorage` read.
7. **Disable transitions during drag.** `App.tsx` grid uses `transition: var(--cols-transition, …)` and `ResizeHandle` sets `--cols-transition: none` on `<html>` while dragging.
8. **A store setter that writes an UNCHANGED value is an idle CPU leak.** Zustand 5's `setState` does `Object.assign({}, state, next)` over the whole ~233-key `AppState`, and a fresh `tabs` record then invalidates every selector in every mounted task plus three module-level `useApp.subscribe` consumers (`cliAgentState`, `trayAttention`, `useAttentionNotifier`), each of which walks all tasks × all tabs. A fourth, the schedule watcher (`lib/schedules/watcher.ts`, GH #300), walks nothing: it returns on a `Map.size` check while no scheduled run is in flight, and otherwise compares only the in-flight runs' tab arrays by identity. So the cost of one write is paid across the whole app, not just the tab that changed. Those three now return early unless something they read moved (`tabs`, `tasks`, `agents`, and `projects` for the tray), and the notifier skips every task whose array is unchanged, but a real tab write still costs the two debounced ones a full walk. `lastOutputAt` is such a write every time, so it reaches them bounded only by their 80 ms and 150 ms debounce; query-only traffic now bypasses that reactive write (item 14), while other output remains coalesced. `setTabLiveTitle` had no equality check while `setWorkState` and `setWorkProgress` did, and that asymmetry was worth ~a third of idle CPU: xterm fires `onTitleChange` for EVERY OSC 0/2 without comparing it to the previous value (`InputHandler.setTitle`), and an agent TUI re-emits its unchanged title while it sits at the prompt. Measured on a 16-terminal fixture doing nothing but repainting one title twice a second per terminal: **19.02% of a core and 62 store writes/s, falling to 12.70% and 31 writes/s** once the setter bailed. Any new setter on a PTY-driven path needs the same bail, and the invariant is a count assertion (`app.test.ts` "notifies subscribers ONCE for a title repainted 100 times"), so it can gate a PR where a timing would not. NB the profile of this failure has **zero** WebCore layout/paint frames — it is all `globalFuncCopyDataProperties` plus GC — so "the terminals aren't drawing" does not mean the terminals are free.
9. **PTY firehose.** Coalesced in Rust: the flusher batches reader output into ≤1 event per 8ms. The flusher and exit-waiter BLOCK on a condvar the reader signals — no sleep-loop polling. A quiet PTY must cost zero timer wakeups; the old `loop { sleep(8ms) }` flusher burned 125 wakeups/s per PTY forever, and the old `sleep(1ms)` exit-drain spun at ~1000/s (forever, if an orphan held the PTY slave open). On the JS side, the per-chunk `lastOutputAt` store patch is coalesced to one per 500ms so streaming doesn't re-render tabs/sidebar at chunk rate. KNOWN COST (CLI Phase 2): role-tagged PTYs (agent tabs, aux shell) additionally append each read into a 256 KiB `PtyRing` under a mutex on the reader thread (`termic logs` / attach backlog) — one uncontended lock + a bounded VecDeque extend per ≤64 KiB read, off the UI path, zero wakeups when quiet; attach taps only cost when a session is live and are bounded (force-detach on overflow). If profiling ever fingers it, gating the ring on "CLI enabled" is the lever. WIRE FORMAT: a chunk crosses to the webview as ONE base64 string (`PtyChunk`'s hand-written `Serialize`, decoded in `ipc.ts` `onPtyData`). serde's default for `Vec<u8>` is a JSON number per byte, ~3.6x the output, formatted byte by byte in Rust and parsed back in JS; measured on a 20 MB burst (local perf build, 2026-12-09) it took 2.6 s end to end, 2.1 s of app CPU and ~1.3 s of WebContent CPU, against 0.75 s, 1.0 s and ~0.3 s as base64. Never derive `Serialize` on a byte payload that goes over an event.

10. **A per-line editor annotation is a layout cost; a per-cursor-line one is not.** CodeMirror's own rule (`EditorView.decorations`): sets provided as a FUNCTION are computed after the viewport and so may not introduce block widgets, while sets provided DIRECTLY may affect layout but cannot read the viewport. An every-line blame column therefore has only two shapes, and both are bad: viewport-scoped and rebuilt on every scroll frame, or directly-provided and height-relevant on all 15,742 lines of `lib.rs`. The view's `heightRelevant` getter is the line to read: `this.block || !!this.widget && (this.widget.estimatedHeight >= 5 || this.widget.lineBreaks > 0)`. Inline blame (`inlineBlameExt.ts`) keeps ONE widget on the cursor's line with the default `estimatedHeight` (-1) and `lineBreaks` 0, so moving the cursor never dirties the height map at all, and the DecorationSet REFERENCE is reused whenever the rendered text is unchanged (an unchanged directly-provided set short-circuits CodeMirror's height-map compare; VS Code suppresses the same way via `isResourceBlameInformationEqual`). Two more things that are load-bearing rather than tidy: the git fork happens ONCE per file and every later cursor move is an array index (a 15k-line file is ~200 ms of `git blame`, so a per-move fork would be unusable), and the fetch does not start until the cursor leaves position 0, which is what stops a stack of mounted-but-hidden editor tabs from each forking git on open. If you add an every-line mode, read the CodeMirror rule above first and measure the height map, not the frame rate.
11. **The glyph atlas is SHARED, and a hidden pane's renderer freezes its half of the bookkeeping (GH #314).** `acquireTextureAtlas` hands ONE `TextureAtlas` to every terminal with the same font, theme and dpr, which in termic is usually all of them, while each terminal's `GlyphRenderer` keeps its OWN per-texture-unit version cache. Combine that with bear trap 2 and the consequence is not obvious: a pane hidden with `display:none` has zero geometry, so its render service pauses and its version cache stops moving, while the visible pane keeps mutating the shared atlas underneath it. Measured with two terminals in the live app: the hidden one logged **1** `GlyphRenderer.render` call while the visible one logged **163**. So "what this renderer last uploaded" can be arbitrarily stale relative to the atlas, and anything that reasons about atlas pages has to be correct for a renderer that has not looked in minutes. That is why the #314 fix makes page versions globally unique rather than fixing up indices at merge time: there is no moment at which every renderer is looking. **A counter is not an identity**, which is the general form of that bug and the thing to watch for elsewhere. Upstream aside, worth knowing before you profile this: `TextureAtlas._requestClearModel` is set true on the first page merge and **never reset**, so from then on `WebglRenderer.renderRows` takes the `_clearModel(true)` + `_updateModel(0, rows-1)` branch on EVERY frame, for every terminal sharing that atlas, for the rest of the session. Not ours to fix in the bundle, and not the cause of the garbling (a full rebuild each frame is why the glyph COORDINATES are always right), but it means a long colourful session is quietly paying for a full-viewport model rebuild per frame.
12. **Every PTY flush re-read every task file on disk.** Same hot path as bear trap 9, one layer further in. `emit_scoped` routes an event by parsing an id out of its topic and looking it up in the `TASK_WINDOW` memo, and it assumes that id is a task id. `pty://`, `pty-exit://` and `pty-sudo-touchid://` carry the PTY's own uuid instead, so every lookup missed. A miss ran `load_tasks_all()` (a `read_dir` plus an open, read and parse of every task JSON in every profile, archived ones included) while holding the memo's mutex, then returned before storing anything, so the next flush did it again. Measured on the installed 1.9.1 app: each streaming PTY's flusher thread burned **2.4 to 2.9% of a core**, mostly system time, with about 98% of `emit_scoped`'s samples inside that scan and the rest in `__psynch_mutexwait` from flushers queueing on the mutex. `fs_usage` counted about **50 full scans a second**, roughly **2,800 `open()` calls a second** across 57 task files (41 of them archived), from 7 flusher threads. The cost is output rate times every task ever created, so it grows on its own. The comment above the memo said the PTY path "captures its label at SPAWN"; nothing did, and nothing failed either, because a miss falls back to a broadcast and the one listener still got its bytes. Fixed by resolving the window once where the task is already in hand and emitting with `emit_to_window`: in `pty_spawn`, and in `task_grep_start`, whose topics carry a fresh search id per keystroke and missed the same way. The memo now remembers a miss, is seeded by `save_task` so a task created after one still resolves, and never holds its lock across the scan. Guarded as counts (`cargo test`, a per-thread scan counter on `load_tasks_in` that only exists in test builds): 1,000 repeat lookups of an unknown id cost no scans after the first (the unfixed code scanned on all of them), a saved task's events cost zero, and a source guard fails if `pty_spawn` or `task_grep_start` calls `emit_scoped` again. To check it by hand on a build that carries the fix, `sudo fs_usage -w -f filesys <pid> | grep 'Application Support/termic' | grep 'tasks/'` should stay quiet while an agent streams output, where the unfixed build printed thousands of `open` lines a second. Filter on the data dir, not on `/tasks/` alone: task WORKTREES also live under a `tasks/` directory and the app touches those constantly. An occasional write is a task being saved, which is unrelated.
13. **One system-wide `log stream` per sandboxed PTY.** The path watcher used to start its own `/usr/bin/log stream` for every sandboxed spawn, with a predicate that matches every seatbelt deny on the Mac, then drop other apps' lines by walking each pid's parent chain with `/bin/ps -p X -o ppid=`, one fork per hop, uncached in enforce mode. Cost scaled with open panes, not with what the agents did: measured with 25 panes open after 3 days, 25 streams at ~73% CPU, termic at ~36% (>=156 `ps` spawns/s), and `diagnosticd` (which feeds every stream client) around 50%. Now ONE refcounted stream for the app (`Watcher` in `sandbox.rs`), lines routed to a task once via a cached libproc ancestry walk (`Router`, `owner_of`); a cache hit costs one `proc_pidinfo` to confirm the pid still has the same parent. The stream is identified by a generation, not its pid, and a stream that dies while PTYs hold it is restarted by its own reader. GUARDED by counts in `sandbox::watcher_tests`, through an injected spawner: one start for N handles across tasks and modes, the stream handed back with the last hold, restarted after it dies, and one recorded line per deny however many PTYs a task has. Don't reintroduce a per-PTY stream or a `ps` in the per-line path.

14. **Cursor queries do not need reactive UI timestamps.** An idle Claude TUI
    can emit `ESC[?6n` (a cursor-position query) about five times a second.
    xterm must receive and answer every query, even in a hidden tab, but a
    query-only chunk must not keep rewriting the UI's `lastOutputAt`.
    Those writes used to fan out through every mounted task and the
    CLI/tray subscribers while nothing was being drawn.
    `terminalStatusQuery.ts` recognizes only complete chunks of DSR queries;
    mixed and fragmented chunks take the
    ordinary path. Raw liveness is kept in a non-reactive, PTY-keyed map
    (`ptyOutputActivity.ts`) for readiness and queue watchdogs, and cleared
    on exit/disposal. The byte-quiet clock, done timers, first-output stamp,
    raw debug log and Rust's Activity byte counter still count all bytes.
    Terminal rendering receives every chunk immediately, before activity
    bookkeeping. The publishing controller has unit tests for zero query
    writes, advancing raw clocks, mixed/fragmented chunks, trailing snapshots
    retaining the last non-query time, and disposal/restart cleanup. These
    counts run in the required unit suite. The classifier test also checks
    replies through real xterm;
    `agent.e2e.ts` checks 100 round trips through a real PTY,
    zero tab writes during those queries, advancing raw liveness, and
    activity on subsequent text. This proves avoided store writes, not a
    measured reduction in agent CPU, Termic CPU, or battery discharge.

## The Activity monitor's own cost

The process monitor ([ui.md](ui.md#activity-window-per-agent-cpu--memory), `src-tauri/src/procmon.rs`) measures agents' CPU and memory, so it is the one feature where being cheap is the feature. Four decisions, in the order they matter:

1. **No sampler thread, ever.** `procmon_start` allocates a session, the Activity window's `setTimeout` loop is the clock, `procmon_stop` frees everything. With the window closed the module holds nothing and there is nothing to wake up — the alternative would have been a `sleep`-poll loop, i.e. bear trap 9 with extra steps.
2. **Cost proportional to OUR processes, not the machine's.** One pass of `PROC_PIDT_SHORTBSDINFO` over every pid builds the pid→ppid map (64 bytes, one syscall each); the expensive per-process calls (`PROC_PIDTASKINFO`, `proc_pid_rusage`) run only for pids inside one of our subtrees. Shelling out to `ps` per pid would fork dozens of processes a second; the sandbox path watcher did exactly that until it showed up in a profile (bear trap 13), and now uses `procmon::short_info`.
3. **Measured, and shown.** Every snapshot reports its own wall-clock cost in the window's footer (`sampleMs`). On this machine, ~700 pids: **8.5 ms in a debug build**, i.e. under 1% of a core at 1 Hz, and the number is on screen rather than in a comment. If a future change regresses it, the user sees it before we do.
4. **An occluded window backs off, it does not stop.** 1 Hz visible, 5 s hidden. The tick also carries the live-tab-title request to the main window ([ui.md](ui.md#activity-window-per-agent-cpu--memory)); that is an emit of a small map, and an unchanged reply is dropped before it reaches React, so it does not add a render. Stopping dead was the first design and it was wrong twice: it leaves a hole in the history exactly when the user was doing something else ("what spiked while I was in Chrome?" is the question the window exists to answer), and the cost it saves is ~2 ms every 5 s.

The window itself is not free and the docs should not pretend otherwise: a second WKWebView means a second WebContent process, **measured at 21 MB `phys_footprint` / 55 MB RSS** next to the main window's 49 MB. That is the price of not being a modal, and the monitor lists its own sidecars rather than hiding them.

`phys_footprint`, not RSS, and not a sum of RSS: summing resident size across a process tree double-counts every shared page (an agent and its children share the binary and every dylib), which reads ~2× reality. `ri_phys_footprint` is what Activity Monitor labels "Memory". Cross-checked against an independent ctypes implementation on the same live process before being believed.

Windows reports the private working set for the same reason (`PrivateWorkingSetSize` from `PROCESS_MEMORY_COUNTERS_EX2`): it is what Task Manager labels "Memory", and it leaves shared image pages out. Cross-checked the same way: for one live process the sampler's working set and private working set were byte-identical to PowerShell's `WorkingSet64` and the `WorkingSetPrivate` performance counter. The commit charge (`PrivateUsage`) was not used: it counts memory that was reserved and never touched, and read 3x the private working set on that process. The pid table there is one ToolHelp snapshot rather than a call per pid, and decision 2 holds: a handle is opened only for processes under one of our roots.

CPU% divides a mach-absolute-time delta by a mach-absolute-time wall delta, so the units cancel and no `mach_timebase_info` conversion is involved — which is the trap it avoids, since that conversion is 1/1 on Intel and 125/3 on Apple silicon (a raw-ticks-as-nanoseconds bug reads 24× low on every current Mac). The timebase is still needed for the cumulative "CPU time" column, and `timebase_is_sane` pins it.

## Forge budget (GitHub API)

Every GitHub read spends from the user's `gh` token, and that token is shared
with their terminal and with every agent running `gh` in a task. Termic does
not get the whole limit, so it budgets itself (`src-tauri/src/forge_rate.rs`):

- **Two numbers, kept apart.** GitHub's window (limit / remaining / reset,
  from the `x-ratelimit-*` headers or the GraphQL `rateLimit` object) is the
  account's, everyone's spend included. Termic's own spend is a one-hour ring
  tagged by feature. Settings > General shows both, per host.
- **The decision is made where the token is spent.** `forge::gh_api`
  refuses, without spawning `gh`, while GitHub's own refusal for that bucket
  stands (`forge_rate::refused_until`), for ANY caller: GitHub's guidance is
  not to retry while limited, and a refused secondary-limit call doubles the
  wait. The legacy `gh pr` / `gh issue` calls ask the same before they run
  (`gh_cli_admit`), and one that comes back refused on a limit (`gh` prints
  "rate limit" on stderr, no headers) records the refusal itself
  (`charge_gh_cli`, held until the known window reset, else an hour, or the
  secondary backoff), so callers left on the CLI path stop too. A GitHub
  refusal is per bucket (a core 403 does not hold GraphQL); a secondary
  limit is account-wide and holds both. Reset times are moved into the
  local clock by the answer's `Date` header, and a window reporting a limit
  of 0 is ignored rather than read as a cap of 0.
- **Background work also waits out termic's own policy** (`background_gate`,
  per host, GraphQL bucket): under 15% left on the account (`FLOOR`), or 20%
  of the GraphQL limit spent by termic this hour (`TERMIC_SHARE`). Both,
  and the REST cap (`CORE_CAP`), are Settings › General choices
  (`Settings.forge_budget`, machine-wide, clamped in `BudgetSettings::
  resolve` and applied by `forge_rate::configure` at launch and on save);
  the constants are the defaults. How OFTEN the background asks is a set of
  prefs in the same section: open PRs every `prPollMinutes` (the batch;
  the per-task path waits 3x that), merged or closed ones every
  `prSettledMinutes`, comments every `prCommentsMinutes`
  (`pollStaleness` in store/pr.ts). The timers still tick every minute and
  cost nothing; the prefs decide when a call is due.
  Background means a timer, not a user: the batched PR pass (`gh_api`'s
  `background`, checked per 50-PR chunk), the per-task poll and its
  multi-repo member lookups, the PR card's minute tick and blocked-state
  re-probe, the board's multi-repo card refresh, the refresh on agent
  spawn, turn-end PR discovery and the comment watcher. The per-task ones
  pass `background` and **Rust** decides (`forge::background_held`, which
  resolves a task with no recorded forge from its remote, so a GitLab or
  Azure task never waits on github.com); the webview's mirror of the ledger
  only draws the pill. A user action (focus, push, the refresh button, a
  dialog, the Todos view) does not wait for termic's budget. The Core
  bucket's cap (300 an hour) gates the comment watcher's inline-comments
  call, termic's one REST read, which goes through `gh api --include` so
  its headers feed the ledger; held, the watcher skips the whole pass rather
  than reading half the comments.
- **One host, however it is spelled.** The gate and the legacy-call charges
  both use `forge::api_host_for`: the stored PR url's host, else the
  remote's, and a host `gh` is not signed in to counts as github.com. An SSH
  alias (`github-work`) is gated like the github.com it resolves to, and a
  remote an agent pointed at junk never becomes a ledger row of its own.
  The Todos batch is the exception: it queries the remote's own host, so an
  SSH-alias project takes the per-project CLI path rather than risk asking
  github.com about a GHE repo.
- **The token is shared, so this can hold termic for someone else's
  spend.** An agent burning the account below the floor pauses termic's
  background polling too, merge auto-archive included, until the window
  resets. That is the floor doing its job, not a bug.
- **A pause is never throttled away.** The `forge-rate-changed` event is
  throttled to one per 2s, except when a host's pause starts, ends or moves.
  A budget or floor pause starts on an ordinary answer, and if the throttle
  dropped that one, Rust would stop background work with nothing left to
  announce it. The snapshot and the emit happen under one lock, so two
  threads cannot emit out of order.
- **GitHub's limit replies are followed exactly.** `retry-after` first, then
  `x-ratelimit-reset` when nothing is left, otherwise a minute doubling per
  repeat (secondary limits). A GraphQL primary limit comes back as **HTTP
  200** with `errors[].type == "RATE_LIMITED"`, so the body is read, not just
  the status.
- **Batch, do not fan out.** GraphQL costs per connection, minimum 1 point a
  call, so one aliased query for 50 PRs costs about what one PR costs. A new
  GitHub read that runs once per task or per project is the regression to
  look for, and so is a failed batch that retries item by item:
  - the PR batch skips the host on a limit; on a missing CLI or a signed-out
    `gh` it answers each task with that hint; any other failure is left out
    for a pass, and only a host that keeps failing falls back to the
    per-task lookup (`gh pr view <n>` by number, `gh pr list --head` by
    branch);
  - every per-task lookup a batched pass starts (that fallback, a
    closed or missing PR, a moved branch, a url the query cannot hold)
    spends from one budget of eight a pass (`BATCH_FALLBACK_MAX`), and each
    task gets one at most every three minutes (`RECHECK_SECS`). A deleted
    repo's PR is missing forever, and before this it cost a subprocess every
    pass. The webview stamps a failure that lands over a good lookup, so the
    task waits its cadence instead of staying the stalest;
  - a batch answer whose url is not the PR that was asked is neither trusted
    nor persisted (a host re-homing a task, a renamed repo), and a stored url
    whose number does not fit GraphQL's 32-bit `Int` never joins the query,
    where it would fail every alias beside it;
  - the Todos lists answer a limit with the limit (and skip the host's later
    chunks); a chunk past the output cap is split in half and asked again,
    and a single list still too large answers an error rather than going to
    the CLI path, which has no cap; any other failure does fall back to the
    per-project CLI path, which is what turns it into the usual cli-missing /
    cli-unauthed status;
  - a Todos query carries at most 30 lists (`LISTS_BATCH_MAX`), which bounds
    both the answer (each repo list carries up to 100 bodies) and the query
    string, one argv entry under Windows' 32,767-character command line.
- **`gh api` is a trust boundary.** Its host comes from a stored PR url or a
  project remote, both writable by an agent in a task, so `forge::gh_api`
  only talks to github.com or a host `gh auth status` reports, and kills the
  call at 45s. An answer past 32 MiB is refused rather than held (issue
  bodies are attacker-sized on a public repo), and the body is parsed from
  `gh`'s output without a copy. The signed-in list is parsed from `gh auth
  status`'s "Logged in to" lines only. Owner and repo must match GitHub's
  charset and lengths (39 / 100). Pause and reset times a host sends are
  capped a day ahead, and a reported cost at 10,000. `forge_rate_status
  { probe }` probes a host at most once a minute.

## Worktree creation

The wait after picking an agent is `git fetch` + `git worktree add` + `files_to_copy`. On APFS the copy is `clonefile(2)` (copy-on-write; writes still diverge). Linux and Windows still walk + `fs::copy`. `libc::clonefile` does not link off Darwin, so the fast path is `#[cfg(target_os = "macos")]`.

The default list includes `node_modules`. A byte copy of a multi-GB tree was 10-15s before the PTY started. `ENOTSUP`/`EXDEV` (other volume, non-APFS) fall back to the walk and do not retry clonefile per file.

Do not drop `node_modules` from the default list to "fix" a slow create without measuring. The clone is what makes that default viable on Mac.

## Git on macOS

`/usr/bin/git` is Apple's shim: each call asks `xcrun` for the real git, 12.5 ms a call against 4.2 ms for the binary it finds. Termic runs git constantly (the Git panel's poll, creates, diffs), so `git_command` asks `xcrun --find git` once when PATH leads to the shim and runs that binary (same config, exec path and credential helpers). A worktree create in the e2e fixture went from about 190 ms to about 82 ms. Any other git on PATH is used as is. New git calls must go through `git_command`, not `Command::new("git")`.

## Worktree archive

Archiving deleted the worktree in line (`git worktree remove --force`): every file, `node_modules` and build output included, while the archive (and a phone's or the CLI's wait on it) held. Measured on APFS: 60,000 files (234 MB) took 2.79 s; moving the dir aside and `git worktree prune` took 0.04 s. So `task_archive_sync` renames a worktree under `~/<APP_DIR>` into `~/<APP_DIR>/.trash`, prunes git's record before `branch -D` (git refuses to delete a branch it still sees checked out), and deletes the files on a thread (`empty_trash_in_background`, which also clears leftovers over an hour old). A worktree elsewhere (a custom tasks path on another disk), a symlink, or a rename Windows refuses takes the old in-line path. Tests: `worktree_trash_tests`.

## Agent session files

A Claude session file grows for the life of the session: 726 MB and 130 MB ones were on a dev Mac. A phone watching a working agent asks for its chat every 5 s, so reading the file whole cost 659 ms a request at 726 MB. Read a local session from its end: `parse_claude_file` (chat turns, desktop and termic-server) and `last_turn_text_file` (`termic result`) parse a tail window and widen it only until the answer cannot change, and match the whole read on every session file tested. A new reader of these files should do the same. Other agents' files were 16 MB or less; they are still read whole.

## Sub-pixel / rendering hardening

- Font smoothing is per platform. macOS: `html` leaves `-webkit-font-smoothing` at `auto` (`index.css`), the WKWebView default. Windows: WebView2 defaults to ClearType, which antialiases each glyph edge per colour channel and reads as a red or blue shadow beside every letter on a dark theme, in DOM text and in the terminal alike (xterm's glyph atlas is an opaque 2D canvas, which gets the same treatment). No CSS property turns it off there, so every window passes `--disable-lcd-text` (`with_grayscale_text` in `lib.rs`). Measured on WebDriver screenshots of the Activity window: 69% of text pixels tinted before, 1% after. Do not add a second browser argument in one window only: see [windows.md](windows.md).
- Dialogs use flexbox centering on a full-viewport wrapper, no transforms on `Dialog.Content` — `-translate-x-1/2 -translate-y-1/2` hits sub-pixel offsets on odd viewport widths.
- Streaming output / `pre` boxes inside dialogs need `min-w-0` on grid items (default `min-width: auto` overflows).
- `ResizeHandle` is 1px wide (`-ml-px`/`-mt-px`) with 4px invisible hit area each side.
- Terminal text lighter than native: WebGL atlas rasterizes via Canvas 2D. Mitigation: `terminalFontWeight` pref, Medium (500) closes most of the gap.
- `document.fonts.check()` lies in WKWebView — use canvas measurement against two baselines (monospace + serif) instead.

## Measuring

Two places, and the split is deliberate: **counts can gate a PR, timings
cannot.**

- **CI-gateable (counts, invariants, static facts).** Runs in `npm test` /
  `cargo test` / the e2e job. `selectorFanout.test.ts` is the worked example.
  Machine-independent, so a 3-core CI VM gives the same answer as an M1 Max.
- **Nightly, ungated (startup, memory).** [`perf/`](../perf/README.md), run by
  `.github/workflows/perf.yml` at 03:30 UTC and never on a PR. Durations and
  RSS: measurable on a runner, too noisy there to gate a merge. Reports to the
  run's step summary and a 90-day JSON artifact.
- **Local only (CPU, GPU, compositor).** [`perf/local/`](../perf/local/README.md).
  Requires a real GPU, a real display and an undisturbed desktop. Read
  `perf/local/README.md` before trusting any number it prints: seven documented
  traps, every one of which produces a plausible wrong number rather than an
  error.

```sh
make perf       # perf/nightly, then the local-only perf/local, reported separately
make perf-ci    # nightly suite only
```

Idle CPU is deliberately absent from CI. Why, and what it would take to gate
any of this: [docs/perf-ci.md](perf-ci.md).
