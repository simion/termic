// Layout:
//   ┌──────────────────────────────────────────────────────────┐
//   │  unified bar (traffic-lights | toggle | breadcrumbs | …) │
//   ├────────┬──────────────────────────┬────────────────────┤
//   │ sidebr │ main (tabs + content)    │ right panel        │
//   └────────┴──────────────────────────┴────────────────────┘

import { initResumeAfterUpdate } from "@/lib/resumeAfterUpdate";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { listenRemoteInterrupts } from "@/lib/remoteInterrupt";
import { useApp } from "@/store/app";
import { usePr, initCommentWatcher, initPrStatusPoller } from "@/store/pr";
import { initForgeRate } from "@/store/forgeRate";
import { initScheduledTicker } from "@/lib/scheduledTicker";
import { initIdleBuildDirCleanup } from "@/lib/idleBuildDirs";
import { initSchedules } from "@/lib/schedules/watcher";
import { sudoTouchIdSetOffer, taskSpotlightStatus } from "@/lib/ipc";
import { reapOrphanedServers } from "@/lib/lsp/pageSession";
import { installPointerEventsGuard } from "@/lib/pointerEventsGuard";
import { initCliRpc } from "@/lib/cliRpc";
import { initAgentStatePush } from "@/lib/cliAgentState";
import { initTrayAttention } from "@/lib/trayAttention";
import { initActivityTitleBridge } from "@/lib/activityTitleBridge";
import { initDeepLinks } from "@/lib/deepLink";
import { maybePromptDesktopEntry } from "@/lib/desktopEntryPrompt";
import { cn } from "@/lib/utils";
import { Sidebar } from "@/components/sidebar/Sidebar";
import { invoke } from "@tauri-apps/api/core";
import { UnifiedBar } from "@/components/UnifiedBar";
import { WindowResizeEdges } from "@/components/WindowResizeEdges";
import { MainArea } from "@/components/task/MainArea";
import { useRemote } from "@/lib/remote";
import { startServerKit } from "@/lib/serverKit";
import { RightPanel } from "@/components/task/RightPanel";
import { RaceBoard } from "@/components/task/RaceBoard";
// Off the launch path: Settings is an overlay nobody sees at first paint, and
// it was the largest block of the entry chunk. Prefetched once the store has
// loaded, so the first open is still instant.
const loadSettings = () => import("@/components/settings/Settings");
const Settings = lazy(() => loadSettings().then(m => ({ default: m.Settings })));
// Every dialog is mounted closed, so none is needed for first paint: the host
// loads as its own chunk right after. An open flag set meanwhile (a shortcut
// in the first few ms) still shows its dialog once the chunk lands.
const Dialogs = lazy(() => import("@/components/dialogs/Dialogs").then(m => ({ default: m.Dialogs })));
import { RemoteGlobal } from "@/components/remote/RemoteGlobal";
import { Toaster } from "@/components/ui/Toaster";
import { GuideLayer } from "@/components/guide/GuideLayer";
import { useGuide } from "@/store/guide";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useShortcuts } from "@/hooks/useShortcuts";
import { useWindowTitle } from "@/hooks/useWindowTitle";
import { useAttentionNotifier } from "@/hooks/useAttentionNotifier";
import { useAttentionPanel } from "@/hooks/useAttentionPanel";
import { useSeenWhenWatched } from "@/hooks/useSeenWhenWatched";
import { useIsFullscreen } from "@/hooks/useIsFullscreen";
import { useUpdate } from "@/store/update";
import { onShownChanged } from "@/lib/shownTabs";
import { initPlans } from "@/store/plans";
import { listenCagedPartial, listenCagedSpawn } from "@/lib/cagedSpawnToast";
import { listenCagedAsk } from "@/lib/cagedAsk";
import { usePrefs } from "@/store/prefs";
import { focusMainTab } from "@/lib/tabFocus";
import { recordFirstPaint } from "@/lib/perfMarks";
import { refreshMainCheckoutBranches } from "@/lib/mainCheckoutBranches";
import { startAutoName } from "@/lib/autoName";

export function App() {
  const { t } = useTranslation("chrome");
  const loadAll = useApp(s => s.loadAll);
  const compact = useApp(s => s.compactSidebar);
  const hideRP  = useApp(s => s.rightPanelHidden);
  const activeTask = useApp(s => s.activeTaskId);
  const view = useApp(s => s.view.page);
  const settingsOpen = useApp(s => !!s.view.settingsOpen);
  // The dialogs host mounts after the first frame, so its chunk is fetched
  // and evaluated after first paint instead of inside it.
  const [painted, setPainted] = useState(false);
  useEffect(() => { const id = requestAnimationFrame(() => setPainted(true)); return () => cancelAnimationFrame(id); }, []);
  // #512: placeholder-named tasks take their agent's session title.
  useEffect(() => startAutoName(), []);

  // Track the last terminal or editor element that had keyboard focus so we
  // can restore to the exact pane (main, split, bottom, editor) when the
  // window regains focus. Only track terminal/editor — not buttons, dialogs,
  // or inputs, which either don't need restoring or handle it themselves.
  const lastTermFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest(".xterm, .cm-editor")) lastTermFocusRef.current = t;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);

  // macOS native full-screen hides the traffic lights, so the Settings modal
  // doesn't need to reserve the top-left titlebar gap there.
  const isFullscreen = useIsFullscreen();

  useShortcuts();
  useAttentionNotifier();
  useAttentionPanel();
  useSeenWhenWatched();
  useWindowTitle();
  useEffect(() => startServerKit(), []);

  useEffect(() => {
    // Before loadAll(): this marks when the shell is on screen, which is what
    // the user perceives as "started". Waiting for loadAll would measure disk
    // IO for projects/tasks, a different metric with a different owner.
    recordFirstPaint();
    installPointerEventsGuard();
    // Rust defaults the Touch ID for sudo offer on; only an opt-out needs
    // to reach it.
    if (!usePrefs.getState().offerTouchIdForSudo) sudoTouchIdSetOffer(false).catch(() => {});
    // `termic://` deep links (GH #192) drain AFTER loadAll: a link names
    // its project by name, and resolving that against an empty store would
    // reject the very link that launched the app. A failed load still wires
    // the listener, so later links keep working.
    const loaded = Promise.resolve(loadAll()).catch(() => {});
    void loaded.then(() => refreshMainCheckoutBranches());
    // GH #510: after an update, the tasks whose agents were running open again.
    void loaded.then(() => initResumeAfterUpdate());
    const deepLinks = loaded.then(() => initDeepLinks());
    // PR/MR status for every task that has one, not just the task whose Git
    // tab happens to be open (issue #281) - that is what colours the sidebar
    // badge and what notices a merge. Also after loadAll: a pass before the
    // tasks are in the store has nothing to poll.
    void loaded.then(() => initPrStatusPoller());
    // Scheduled queue messages (GH #300): the minute tick that sends a due
    // one into a chat that is already open and idle. Writes nothing when
    // nothing is due.
    void loaded.then(() => initScheduledTicker());
    // Recurring schedules (GH #300): the same once-a-minute shape, a
    // different job. That ticker kicks queued messages in open chats; this one
    // creates runs, and its watcher settles them when they end.
    void loaded.then(() => initSchedules());
    // Idle build-folder cleanup: a pass two minutes in, then every 6 hours.
    void loaded.then(() => initIdleBuildDirCleanup());
    // Linux AppImage only: offer to add a launcher entry, once ever. A no-op
    // on every other platform and on a build that is not an AppImage, and it
    // asks only once whatever the answer, so it cannot become a thing that
    // greets you at every launch. After loadAll so it does not compete with
    // the first paint.
    void loaded.then(() => maybePromptDesktopEntry());
    // Tips (docs/guide.md) read "no projects" as "show how to add one", which
    // is also what an unloaded store looks like. Nothing is drawn before this.
    void loaded.then(() => useGuide.getState().setReady());
    // Config sync (docs/ideas/config-sync.md): the pull on launch, another
    // when the window regains focus if the last one is old, and the
    // listeners that reload this window when another one syncs. After
    // loadAll, so it never competes with first paint; imported dynamically,
    // so the module and the prefs registry stay off the app-start path.
    // Launch is one status read when sync is not set up. A later focus
    // reads status again, and fetches only when Rust says a pull is due.
    void loaded.then(loadSettings).catch(() => {});
    void loaded.then(() => import("@/lib/configSync").then(m => m.initConfigSync())).catch(() => {});
    // CLI install detection runs at startup + when Settings → Agent CLIs
    // opens (AgentsSection drives the latter). Deliberately NOT on every
    // window focus — `loadAll` re-runs on focus, detection does not.
    useApp.getState().refreshClis();
    // Again if the login-shell PATH lands after that ran on the fallback
    // (a slow .zshrc): an nvm-installed agent was marked missing and hidden
    // from the New Task picker for the whole session (GH #441).
    void listen("termic://shell-env-healed", () => useApp.getState().refreshClis());
    // Which agents report their own state. Drives whether the terminal title
    // is still allowed to end a turn for them (docs/agent-hooks.md). Syncs
    // first: an install from an older termic is upgraded to this build's hook
    // set before its status is read, so a user who opted in once keeps getting
    // the set that opt-in now means.
    void useApp.getState().syncAgentHooks();
    // Forge CLI (gh / glab / az) detection for the PR integrations - same
    // policy as agent CLI detection: startup + Settings visits only.
    // The rate ledger's first probe needs the signed-in GitHub hosts, which
    // detection learns.
    void usePr.getState().refreshForges().then(() => initForgeRate());
    // PR comment watcher: one global slow tick; only workspaces with a
    // LIVE agent and the watch opt-in (bell or project setting) poll.
    initCommentWatcher();
    // Kick off the update check + changelog fetch (idempotent).
    useUpdate.getState().init();
    // Tell Rust this launch came up. One that never does gets a newer
    // release installed without the UI (updates.rs, rescue). After a few
    // seconds, so a window that dies right after mounting does not count.
    const healthy = window.setTimeout(() => { void invoke("app_healthy").catch(() => {}); }, 5_000);

    // Language servers left over from a PREVIOUS page load. A reload throws
    // away the map that keeps one server per (checkout, language) while the
    // processes it tracked keep running, unreachable, holding their index.
    // Here rather than in the LSP code because the orphans exist whether or
    // not this session ever arms anything, and `lib/lsp/host` is not allowed
    // on the app-start path at all (lib/mainChunkGuard.test.ts).
    void reapOrphanedServers();

    // Custom theme files: the first-paint cache already painted the active
    // one at module load — this fetch populates the picker list and
    // reconciles the selection against the folder (edited / deleted file).
    usePrefs.getState().loadCustomThemes();

    // Hydrate spotlight state from Rust (survives hot-reloads).
    taskSpotlightStatus().then(map => {
      const { setSpotlight } = useApp.getState();
      for (const [projectId, taskId] of Object.entries(map)) setSpotlight(projectId, taskId);
    }).catch(() => {});

    // Keep spotlight store in sync with Rust events.
    const unlistenStatus = listen<{ project_id: string; ws_id: string | null }>(
      "spotlight://status",
      ev => useApp.getState().setSpotlight(ev.payload.project_id, ev.payload.ws_id),
    );
    // Answer the `termic` CLI control socket's orchestration RPCs
    // (src-tauri/src/cli_server.rs). Idempotent; runs in release builds.
    const unlistenCliRpc = initCliRpc();
    // A Stop from a phone ends the turn like a watched Escape
    // (lib/remoteInterrupt.ts).
    const unlistenRemoteInterrupt = listenRemoteInterrupts();
    // A server's projects and tasks were mirrored into the store
    // (src-tauri/src/server_projects.rs): show them.
    const unlistenStoreReload = listen("store://reload", () => { void loadAll(); });
    // A phone opened a task's chat or terminal (remote_server.rs
    // seen_by_phone): what it finished is read, as a visit here reads it.
    const unlistenRemoteSeen = listen<string>("remote://seen", (e) => useApp.getState().markSeenRemotely(e.payload));
    // A phone answered the question on a tab's screen: clear its "Needs you"
    // as typing here would (after a deny the agent never works again to).
    const unlistenRemoteAnswered = listen<{ taskId: string; pty: string }>("remote://answered", (e) => {
      const s = useApp.getState();
      const tab = (s.tabs[e.payload.taskId] ?? []).find((t) => t.type === "terminal" && t.ptyId === e.payload.pty);
      if (tab?.type === "terminal" && tab.unread?.reason === "attention") s.clearAttention(e.payload.taskId, tab.id);
    });
    // An agent showed the user a file (shown.rs): its task's Shown tab.
    const unlistenShown = listen<string>("shown://changed", (e) => { void onShownChanged(e.payload); });
    // Each task's plan, its agent's `termic plan` (store/plans.ts).
    const stopPlans = initPlans();
    // A caged agent created a task (lib/cagedSpawnToast.ts): a toast, no
    // focus change.
    const unlistenCagedSpawn = listenCagedSpawn();
    const unlistenCagedPartial = listenCagedPartial();
    // ...and one asking first (lib/cagedAsk.ts): the Ask prompt queue.
    const unlistenCagedAsk = listenCagedAsk();
    // Push per-task agent state down to the Rust cache the CLI's
    // list/status/wait verbs read (lib/cliAgentState.ts).
    const stopAgentPush = initAgentStatePush();
    // Keep the tray dropdown/badge in sync with tasks waiting on the user
    // or done (lib/trayAttention.ts).
    const stopTrayAttention = initTrayAttention();
    // Answer the separate Activity window's title requests — it cannot read
    // this window's Zustand state (lib/activityTitleBridge.ts).
    const stopActivityTitles = initActivityTitleBridge();
    const onFocus = () => {
      void loadAll().then(() => refreshMainCheckoutBranches()).catch(() => {});
      // Restore focus to whichever terminal/editor was last active when the
      // window lost focus. One rAF lets the click event settle first so we
      // don't race with elements that capture focus from the triggering click.
      // Guard: if the click already landed on a focusable interactive element
      // (terminal, editor, input, button, dialog) leave it alone.
      requestAnimationFrame(() => {
        const ae = document.activeElement as HTMLElement | null;
        const alreadyCaptured = ae && (
          ae.closest(".xterm, .cm-editor") ||
          ae.closest("input, textarea, button, a, [contenteditable]") ||
          ae.closest('[role="dialog"]')
        );
        if (alreadyCaptured) return;
        // Restore to last focused terminal/editor, or fall back to main tab.
        const last = lastTermFocusRef.current;
        if (last && document.contains(last)) {
          last.focus();
        } else {
          const s = useApp.getState();
          if (s.activeTaskId) focusMainTab(s.activeTab[s.activeTaskId]);
        }
      });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(healthy);
      window.removeEventListener("focus", onFocus);
      unlistenStatus.then(u => u());
      unlistenCliRpc.then(u => u());
      unlistenRemoteInterrupt.then(u => u()).catch(() => {});
      unlistenRemoteAnswered.then(u => u()).catch(() => {});
      unlistenStoreReload.then(u => u()).catch(() => {});
      unlistenRemoteSeen.then(u => u()).catch(() => {});
      unlistenShown.then(u => u()).catch(() => {});
      stopPlans();
      unlistenCagedSpawn.then(u => u()).catch(() => {});
      unlistenCagedPartial.then(u => u()).catch(() => {});
      unlistenCagedAsk.then(u => u()).catch(() => {});
      deepLinks.then(u => u());
      stopAgentPush();
      stopTrayAttention();
      stopActivityTitles();
    };
  }, [loadAll]);

  // Column widths come from the store so the resize handles can mutate them.
  // Compact sidebar mode is always a fixed 56px; the user-set sidebarWidth
  // only applies in full mode.
  const sidebarWidth = useApp(s => s.sidebarWidth);
  const rightPanelWidth = useApp(s => s.rightPanelWidth);
  const showRP = !!activeTask && !hideRP;
  // Another computer's task covers the main area: the local task's files
  // beside it would read as that computer's. Hidden, not unmounted, because
  // its footer terminals end with it.
  const remoteOpen = useRemote(s => !!s.open);
  // Sidebar / right panel widths use CSS `clamp(MIN, PREFERRED, vw-CAP)`:
  //   - PREFERRED is whatever the user manually dragged to (their ceiling).
  //   - vw-CAP kicks in when the viewport shrinks below `preferred / cap%`,
  //     so a small window doesn't get sidebars proportionally stealing
  //     half the screen — they shrink down to their MIN until the window
  //     grows again, at which point they return to PREFERRED but never
  //     exceed it.
  //   - Compact sidebar is a fixed 56px (icon-only mode — no clamping).
  // Net: drag-to-resize sets the "max ever" ceiling. Window shrinking
  // squeezes the panels down. Window growing back restores them — but
  // not beyond what the user actually wanted.
  const sbCol = compact
    ? "56px"
    : `clamp(160px, ${sidebarWidth}px, 33vw)`;
  const rpCol = `clamp(220px, ${rightPanelWidth}px, 35vw)`;
  const cols = showRP && !remoteOpen
    ? `${sbCol} 1fr ${rpCol}`
    : `${sbCol} 1fr`;

  // Settings is rendered as a full-window OVERLAY (z-50) on top of the
  // normal app layout. The grid below it stays mounted so every task
  // keeps its PTYs alive — closing settings dumps you straight back into
  // your live terminals. Previous "if (settings) return <Settings/>" branch
  // unmounted MainArea and killed every PTY.
  void view;
  // Settings is now a transient overlay flag — see store comment.
  const showSettings = settingsOpen;

  return (
    <>
      <WindowResizeEdges />
      <div className="flex h-screen w-screen flex-col">
        <UnifiedBar />
        {/* grid-template-columns transition animates sidebar/right-panel show/hide. */}
        <div
          className="grid min-h-0 flex-1 overflow-hidden"
          style={{
            gridTemplateColumns: cols,
            gridTemplateRows: "minmax(0, 1fr)",
            // Animate show/hide of side panels, but DISABLE the transition
            // while the user is actively dragging a resize handle — otherwise
            // the column lerps toward each new width and visibly lags ~220ms
            // behind the cursor, which feels like the handle is fighting back.
            transition: "var(--cols-transition, grid-template-columns 220ms cubic-bezier(0.4, 0, 0.2, 1))",
          }}
        >
          <SidebarSlot />
          <main className="flex min-w-0 flex-col bg-[var(--color-bg)]">
            <RaceBoard />
            <ErrorBoundary label="MainArea"><MainArea /></ErrorBoundary>
          </main>
          {showRP && (
            <div className={remoteOpen ? "hidden" : "contents"}>
              <ErrorBoundary label="RightPanel"><RightPanel /></ErrorBoundary>
            </div>
          )}
        </div>
      </div>
      {showSettings && (
        <div
          // Hand-rolled overlay rather than a Radix dialog, so say so
          // explicitly: it's what screen readers and our own "is a modal
          // eating this keystroke" checks look for.
          role="dialog"
          aria-modal="true"
          aria-label={t("app.settingsOverlay")}
          className={`fixed inset-0 z-40 flex bg-black/50 ${isFullscreen ? "p-4" : "px-4 pb-4 pt-10"}`}
          onMouseDown={e => { if (e.target === e.currentTarget) useApp.getState().closeSettings(); }}
        >
          <div className="relative w-full overflow-hidden rounded-xl border border-[var(--color-border-soft)] bg-[var(--color-bg)] shadow-2xl">
            <ErrorBoundary label="Settings"><Suspense fallback={null}><Settings /></Suspense></ErrorBoundary>
          </div>
        </div>
      )}
      {painted && <Suspense fallback={null}><Dialogs /></Suspense>}
      <RemoteGlobal />
      <GuideLayer />
      <Toaster />
    </>
  );
}

/** Sidebar grid cell. In full mode it's just the sidebar. In compact mode
 *  it's the 56px icon rail, PLUS an Arc-style hover reveal that slides the
 *  full sidebar in over the main content when `sidebarHoverReveal` is on. */
function SidebarSlot() {
  const compact = useApp(s => s.compactSidebar);
  const hoverReveal = usePrefs(s => s.sidebarHoverReveal);
  if (!compact) return <ErrorBoundary label="Sidebar"><Sidebar /></ErrorBoundary>;
  if (!hoverReveal) return <ErrorBoundary label="Sidebar"><Sidebar compact /></ErrorBoundary>;
  return <CompactSidebarReveal />;
}

/** Arc-style peek for the collapsed sidebar. The 56px icon rail holds the
 *  grid column; hovering it slides the full sidebar in from the left as a
 *  floating overlay (it covers part of the main area, never reflows it),
 *  then retracts off the left edge when the cursor leaves. */
function CompactSidebarReveal() {
  const sidebarWidth = useApp(s => s.sidebarWidth);
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | undefined>(undefined);

  const cancelClose = () => {
    if (closeTimer.current !== undefined) {
      clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
    }
  };
  // Retract after a short grace period — but stay pinned while a Radix
  // menu/popover spawned from inside the panel is open (those portal to
  // <body>, so moving the cursor onto one fires mouseleave on the panel)
  // OR while focus lives inside the panel (an inline rename/create input).
  // Closing in either case would yank the surface out from under the user.
  const tryClose = () => {
    if (
      document.querySelector("[data-radix-popper-content-wrapper]") ||
      panelRef.current?.contains(document.activeElement)
    ) {
      closeTimer.current = window.setTimeout(tryClose, 120);
      return;
    }
    setOpen(false);
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(tryClose, 120);
  };
  useEffect(() => () => cancelClose(), []);

  return (
    <div
      className="relative"
      onMouseEnter={() => { cancelClose(); setOpen(true); }}
      onMouseLeave={scheduleClose}
    >
      {/* 56px icon rail — always present, owns the grid column width. */}
      <ErrorBoundary label="Sidebar"><Sidebar compact /></ErrorBoundary>
      {/* Full sidebar overlay. Kept mounted so the slide animates both
          ways; pointer-events are dropped while retracted so it never
          eats clicks over the content beneath it. */}
      <div
        ref={panelRef}
        aria-hidden={!open}
        className={cn(
          "absolute inset-y-0 left-0 z-30 transition-transform duration-200 ease-out",
          open ? "shadow-2xl shadow-black/40" : "pointer-events-none",
        )}
        style={{
          width: `clamp(160px, ${sidebarWidth}px, 33vw)`,
          transform: open ? "translateX(0)" : "translateX(-100%)",
        }}
      >
        <ErrorBoundary label="Sidebar"><Sidebar compact={false} /></ErrorBoundary>
      </div>
    </div>
  );
}
