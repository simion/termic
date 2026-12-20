// Full-page settings takeover, mirroring Termic's design: a left rail
// with sections + a per-repo list, a right content pane that swaps based on
// the selected section. Reached via the gear icon in the sidebar or ⌘,.

import { ChannelLabel } from "@/components/ChannelLabel";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { useUpdate, readyFor } from "@/store/update";
import { Button } from "@/components/ui/Button";
import { X, Palette, FolderGit2, Settings as SettingsIcon, Keyboard, Terminal, Layers, Library, ListTodo, Bell, ShieldCheck, Bot, Container, UsersRound, RefreshCw, RotateCw, KeyRound, Smartphone, Server, Monitor } from "lucide-react";
import { useRemote } from "@/lib/remote";
import { mine } from "@/components/remote/RemoteMachines";
import { cn } from "@/lib/utils";
import { AppearanceSection } from "./AppearanceSection";
import { RepositorySection } from "./RepositorySection";
import { GeneralSection } from "./GeneralSection";
import { UpdatesSection } from "./UpdatesSection";
import { TasksSection } from "./TasksSection";
import { NotificationsSection } from "./NotificationsSection";
import { SandboxSection } from "./SandboxSection";
import { AgentAccessSection } from "./AgentAccessSection";
import { ProfilesSection } from "@/components/settings/ProfilesSection";
import { ShortcutsSection } from "./ShortcutsSection";
import { AgentsSection } from "./AgentsSection";
import { PromptLibrarySection } from "./PromptLibrarySection";
import { DockerSection } from "./DockerSection";
import { RemoteSection, ServersSection } from "./RemoteSection";
import { MobileSection } from "./MobileSection";
import { SettingsSearchInput, SettingsSearchResults, useSearchHighlight, useSettingsIndex, type SearchTarget } from "./SettingsSearch";
import { search, type SearchEntry, type SettingsTab } from "./searchIndex";

// Rail order, which is also the order search hits are listed in.
const ORDER: SettingsTab[] = ["general", "appearance", "agents", "cli", "mcp", "mobile", "remote", "servers", "tasks", "notifications", "prompts", "shortcuts", "profiles", "sync", "sandbox", "secrets", "docker", "repositories"];

// Lazy: it pulls in the prefs registry and the sync module, neither of which
// belongs on the app-start path (Settings itself is imported by App).
const SyncSection = lazy(() => import("./SyncSection"));
// Lazy for the same reason: three tabs of broker management nobody needs
// until they open the page.
const SecretsSection = lazy(() => import("./secretsSettings/SecretsSection").then(m => ({ default: m.SecretsSection })));

export function Settings() {
  const { t } = useTranslation("settings");
  const { t: tr } = useTranslation("remote");
  const view = useApp(s => s.view);
  const closeSettings = useApp(s => s.closeSettings);
  const openSettings = useApp(s => s.openSettings);
  const allProjects = useApp(s => s.projects);
  // This computer's projects, then each server with its projects: the
  // sidebar's order. Paired computers have no settings of their own here
  // (they are managed in Remote), so they get no rail rows.
  const projects = allProjects.filter(p => !p.server);
  const all = useRemote(s => s.machines);
  const machines = all.filter(mine);
  const servers = machines.filter(m => m.kind === "server");

  const tab = view.settingsTab ?? "general";
  const repoId = view.settingsRepoId;
  const isRepoSelected = tab === "repositories" && !!repoId;

  // Search: the box sits above General; while it has text the rail lists
  // hits instead of pages, and the open page marks every occurrence.
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<SearchTarget | null>(null);
  const paneRef = useRef<HTMLElement>(null);
  // Project settings are per project: their hits open the first one.
  const firstProject = projects[0];
  const labels = useMemo(() => {
    const l: Partial<Record<SettingsTab, string>> = {
      general: t("rail.general"), appearance: t("rail.appearance"), agents: t("rail.agents"), cli: t("rail.cli"),
      mobile: tr("rail.mobile"), remote: tr("rail.label"), servers: tr("rail.servers"), tasks: t("rail.tasks"), notifications: t("rail.notifications"),
      prompts: t("rail.prompts"), shortcuts: t("rail.shortcuts"), profiles: t("rail.profiles"), sync: t("rail.sync"),
      sandbox: t("rail.sandbox"), secrets: t("rail.secrets"), docker: t("rail.docker"),
      updates: t("rail.updates"),
    };
    if (firstProject) l.repositories = firstProject.name;
    return l;
  }, [t, tr, firstProject]);
  const fullIndex = useSettingsIndex(labels);
  // mcp shares the cli page's rail row; hits for a page you can't open drop
  const index = useMemo(() => fullIndex.filter(e => e.tab === "mcp" || labels[e.tab]), [fullIndex, labels]);
  const resultLabels = useMemo(() => ({ ...labels, mcp: labels.cli }), [labels]);
  function pick(e: SearchEntry) {
    setTarget(prev => ({ entry: e, n: (prev?.n ?? 0) + 1 }));
    if (e.tab === "repositories") openSettings("repositories", firstProject?.id);
    else openSettings(e.tab);
  }
  useSearchHighlight(paneRef, query, target, `${tab}:${repoId ?? ""}`);

  // Two-step Esc to close: the first press "arms" (the Close button relabels to
  // a confirmation), a second press within 2s closes. Guards against an Esc
  // muscle-memory dismiss losing unsaved input in a section's text fields.
  const [escArmed, setEscArmed] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // a popover, menu or dialog that took this Esc (Radix preventDefaults
      // the one it dismisses on) already used it: arming here too meant
      // closing two verb pickers in a row closed Settings.
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (escArmed) closeSettings();
      else setEscArmed(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [escArmed, closeSettings]);
  useEffect(() => {
    if (!escArmed) return;
    const t = setTimeout(() => setEscArmed(false), 2000);
    return () => clearTimeout(t);
  }, [escArmed]);

  return (
    <div className="grid h-full" style={{ gridTemplateColumns: "240px 1fr", gridTemplateRows: "minmax(0, 1fr)" }}>
      {/* Left rail */}
      {/* data-testid: the app's own sidebar is an <aside> too and stays in the
          DOM behind this overlay, so e2e needs an unambiguous handle. */}
      <aside data-testid="settings-rail" className="flex h-full flex-col overflow-hidden border-r border-[var(--color-border-soft)] bg-[var(--color-bg-1)] px-2 py-3">
        <div className="mb-2 border-b border-[var(--color-border-soft)] pb-2">
          <Button
            variant="ghost"
            className={cn(
              "h-10 w-full justify-start gap-2.5 px-3 text-[14px]",
              escArmed && "text-[var(--color-accent)] hover:text-[var(--color-accent)]",
            )}
            onClick={closeSettings}
          >
            <X className="h-[18px] w-[18px]" />
            {escArmed ? t("rail.closeArmed") : t("rail.close")}
          </Button>
        </div>

        <SettingsSearchInput
          query={query}
          onQuery={q => { setQuery(q); setTarget(null); }}
          onEnter={() => { const first = search(index, query, ORDER)[0]; if (first) pick(first); }}
        />

        {/* The rail scrolls, the version footer does not. Without this the
            footer is the first thing pushed off the bottom, and a machine with
            a dozen projects is exactly where you want to read a version
            number off the screen. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {query ? (
          <SettingsSearchResults index={index} query={query} order={ORDER} labels={resultLabels}
            picked={target?.entry ?? null} onPick={pick} />
        ) : (<>
        {/* Rail order is: the pages you open by choice, then the ones you set
            once, then the perimeter. Hairlines mark the three bands; they get
            no uppercase labels (PROJECTS earns one only because it is a
            dynamic list with an empty state). */}
        <RailItem icon={<SettingsIcon className="h-4 w-4" />} label={t("rail.general")} tabId="general"
          active={tab === "general"} onClick={() => openSettings("general")} />
        <RailItem icon={<Palette className="h-4 w-4" />} label={t("rail.appearance")} tabId="appearance"
          active={tab === "appearance"} onClick={() => openSettings("appearance")} />
        <RailItem icon={<Terminal className="h-4 w-4" />} label={t("rail.agents")} tabId="agents"
          active={tab === "agents"} onClick={() => openSettings("agents")} />
        {/* Three rail items, three questions. MCP & CLI: how agents on this
            computer drive Termic (each a tab of one page; under Agents,
            where people look for it). Remote control: what drives it over
            the network, phones and other computers, sharing one listener.
            Servers: where a project's tasks run when not here. */}
        <RailItem icon={<Bot className="h-4 w-4" />} label={t("rail.cli")} tabId="cli"
          active={tab === "cli" || tab === "mcp"} onClick={() => openSettings("mcp")} />
        {/* Mobile: the phone app, its voice and its pushes. Pair computers:
            other computers. Two pages, one listener (Share on this network
            sits on both). "peers" is an old tab id that lands on Pair computers. */}
        <RailItem icon={<Smartphone className="h-4 w-4" />} label={tr("rail.mobile")} subtitle={tr("rail.mobileSub")} badge={t("rail.badgeExp")} tabId="mobile"
          active={tab === "mobile"} onClick={() => openSettings("mobile")} />
        <RailItem icon={<Monitor className="h-4 w-4" />} label={tr("rail.label")} subtitle={tr("rail.labelSub")} badge={t("rail.badgeExp")} tabId="remote"
          active={tab === "remote" || tab === "peers"} onClick={() => openSettings("remote")} />
        <RailItem icon={<Server className="h-4 w-4" />} label={tr("rail.servers")} badge={t("rail.badgeExp")} tabId="servers"
          active={tab === "servers"} onClick={() => openSettings("servers")} />

        <RailDivider />

        <RailItem icon={<ListTodo className="h-4 w-4" />} label={t("rail.tasks")} tabId="tasks"
          active={tab === "tasks"} onClick={() => openSettings("tasks")} />
        <RailItem icon={<Bell className="h-4 w-4" />} label={t("rail.notifications")} tabId="notifications"
          active={tab === "notifications"} onClick={() => openSettings("notifications")} />
        <RailItem icon={<Library className="h-4 w-4" />} label={t("rail.prompts")} tabId="prompts"
          active={tab === "prompts"} onClick={() => openSettings("prompts")} />
        <RailItem icon={<Keyboard className="h-4 w-4" />} label={t("rail.shortcuts")} tabId="shortcuts"
          active={tab === "shortcuts"} onClick={() => openSettings("shortcuts")} />
        {/* No Experimental badge: Profiles graduated (docs/ui.md "Experimental
            features"). Still dormant until you create one, and still able to
            be turned off keeping every byte of data. */}
        <RailItem icon={<UsersRound className="h-4 w-4" />} label={t("rail.profiles")} tabId="profiles"
          active={tab === "profiles"} onClick={() => openSettings("profiles")} />
        {/* Experimental in the sense docs/ui.md defines: off until you connect
            a repo, and Disconnect is the stated way out. */}
        <RailItem icon={<RefreshCw className="h-4 w-4" />} label={t("rail.sync")} badge={t("rail.badgeExp")} tabId="sync"
          active={tab === "sync"} onClick={() => openSettings("sync")} />

        <RailDivider />

        {/* The perimeter: the sandbox pages, which change what an agent's
            process is allowed to do. The Experimental badge is a badge, not a separate "Experimental"
            page: the CLI is the only feature that qualifies today, and exiling
            the release's headline feature to a Labs page costs more
            discoverability than the label is worth. See docs/ui.md. */}
        <RailItem icon={<ShieldCheck className="h-4 w-4" />} label={t("rail.sandbox")} tabId="sandbox"
          active={tab === "sandbox"} onClick={() => openSettings("sandbox")} />
        {/* Experimental in the sense docs/ui.md defines: nothing changes
            until a task has a role, and No secrets is the way out. */}
        <RailItem icon={<KeyRound className="h-4 w-4" />} label={t("rail.secrets")} badge={t("rail.badgeExp")} tabId="secrets"
          active={tab === "secrets"} onClick={() => openSettings("secrets")} />
        <RailItem icon={<Container className="h-4 w-4" />} label={t("rail.docker")} badge={t("rail.badgeExp")} tabId="docker"
          active={tab === "docker"} onClick={() => openSettings("docker")} />

        <div className="mt-5 px-2 pb-1 text-[11.5px] uppercase tracking-wider text-[var(--color-fg-faint)]">
          {t("rail.projects")}
        </div>
        {projects.length === 0 && (
          <div className="px-3 py-2 text-[12.5px] text-[var(--color-fg-faint)]">{t("rail.noProjects")}</div>
        )}
        {projects.map(p => {
          const isMulti = (p.type ?? "single") === "multi";
          return (
            <RailItem
              key={p.id}
              // Multi-repo projects get the same Layers icon used in
              // the main sidebar / breadcrumb, accent-tinted so it
              // pops next to the muted RailItem label.
              icon={isMulti
                ? <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
                : undefined}
              label={p.name}
              active={tab === "repositories" && repoId === p.id}
              onClick={() => openSettings("repositories", p.id)}
            />
          );
        })}
        {servers.map(m => (
          <div key={m.id} data-testid={`settings-rail-server-${m.id}`}>
            <button type="button" onClick={() => openSettings("servers")}
              className="mt-4 flex w-full items-center gap-1.5 px-2 pb-1 text-left text-[11.5px] uppercase tracking-wider text-[var(--color-fg-faint)] hover:text-[var(--color-fg-dim)]">
              <Server className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{m.name}</span>
            </button>
            {allProjects.filter(p => p.server === m.id).map(p => (
              <RailItem key={p.id} label={p.name} active={tab === "repositories" && repoId === p.id}
                onClick={() => openSettings("repositories", p.id)} />
            ))}
          </div>
        ))}
        </>)}
        </div>

        <RailFooterVersion active={tab === "updates"} />
      </aside>

      {/* Right pane */}
      <section ref={paneRef} data-testid="settings-pane" className="min-h-0 overflow-auto">
        <div className="max-w-6xl p-8">
          {tab === "general"     && <GeneralSection />}
          {tab === "updates"     && <UpdatesSection />}
          {tab === "tasks"       && <TasksSection />}
          {tab === "notifications" && <NotificationsSection />}
          {tab === "sandbox"     && <SandboxSection />}
          {tab === "secrets"     && <Suspense fallback={null}><SecretsSection /></Suspense>}
          {tab === "docker"      && <DockerSection />}
          {tab === "mobile" && <MobileSection />}
          {(tab === "remote" || tab === "peers") && <RemoteSection />}
          {tab === "servers" && <ServersSection />}
          {/* MCP & CLI: the CLI and MCP are two presentations of the
              same verbs (docs/ideas/mcp.md). */}
          {(tab === "cli" || tab === "mcp") && <AgentAccessSection tab={tab} />}
          {tab === "appearance"  && <AppearanceSection />}
          {tab === "agents"      && <AgentsSection />}
          {tab === "prompts"     && <PromptLibrarySection />}
          {tab === "shortcuts"   && <ShortcutsSection />}
          {tab === "profiles"    && <ProfilesSection />}
          {tab === "sync"        && <Suspense fallback={null}><SyncSection /></Suspense>}
          {tab === "repositories" && (
            isRepoSelected
              ? <RepositorySection projectId={repoId!} />
              : <div className="text-[13.5px] text-[var(--color-fg-faint)]">{t("rail.pickProject")}</div>
          )}
        </div>
      </section>
    </div>
  );
}

/** The running version, bottom left.
 *
 *  Reads `useUpdate`, which `App` initialises at boot, so it is already
 *  resolved by the time anyone opens settings. It stays empty outside Tauri
 *  (`getVersion()` is the only source), and an empty footer is better than one
 *  reading "Termic". Clicking opens the changelog: the number and the notes
 *  for it are the same question, and the dialog renders at z-50 over this
 *  overlay's z-40. */
function RailFooterVersion({ active }: { active: boolean }) {
  const { t } = useTranslation("settings");
  const { t: ts } = useTranslation("sidebar");
  const version = useUpdate(s => s.currentVersion);
  const update = useUpdate(s => s.update);
  const ready = useUpdate(readyFor);
  const readyOnQuit = useUpdate(s => readyFor(s) && !!s.ready?.on_quit);
  const installing = useUpdate(s => s.installing);
  const install = useUpdate(s => s.install);
  // Only while a check is in flight. The RESULT goes to a toast, matching the
  // command palette's "Check for updates" exactly: two surfaces for one action
  // that reported differently would read as two different actions.
  const [checking, setChecking] = useState(false);
  if (!version) return null;
  async function checkForUpdates() {
    if (checking) return;
    setChecking(true);
    try {
      const r = await useUpdate.getState().checkNow();
      useUI.getState().pushToast(
        r === "available" ? t("rail.updateAvailable") : r === "error" ? t("rail.updateCheckFailed") : t("rail.upToDate"),
        r === "error" ? "error" : "success",
      );
    } finally {
      setChecking(false);
    }
  }
  return (
    <div className="mt-2 flex shrink-0 items-center gap-1 border-t border-[var(--color-border-soft)] pt-2">
      <button
        data-testid="settings-version"
        // The way into the Updates page, which has no rail row of its own:
        // lit like one while it is open.
        onClick={() => useApp.getState().openSettings("updates")}
        title={t("rail.updates")}
        aria-current={active ? "page" : undefined}
        className={cn(
          "min-w-0 flex-1 rounded-md px-2.5 py-1.5 text-left text-[11.5px] tabular-nums",
          active ? "bg-[var(--color-sel)] text-[var(--color-fg)]" : "text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg-dim)]",
        )}
      >
        {version}
      </button>
      <ChannelLabel />
      {/* Icon only: the row is the version line, and a labelled button here
          would compete with it for a rail this narrow. The title carries the
          name for anyone hovering or using a screen reader. */}
      {update ? (
        // An update is waiting: the same action as the sidebar's Update card.
        <button
          data-testid="settings-install-update"
          onClick={() => void install()}
          disabled={installing !== null}
          title={readyOnQuit ? ts("updateCard.onQuit") : undefined}
          className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-hover)] disabled:opacity-60"
        >
          {installing !== null && <RotateCw className="h-3 w-3 animate-spin" />}
          {installing === "downloading" ? ts("updateCard.downloading")
            : installing === "installing" ? ts("updateCard.restarting")
            : ready ? ts("updateCard.restart") : ts("updateCard.update")}
        </button>
      ) : <button
        data-testid="settings-check-updates"
        onClick={() => void checkForUpdates()}
        disabled={checking}
        title={t("rail.checkUpdates")}
        aria-label={t("rail.checkUpdates")}
        className="shrink-0 rounded-md p-1.5 text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg-dim)] disabled:opacity-60"
      >
        <RefreshCw className={cn("h-3.5 w-3.5", checking && "animate-spin")} />
      </button>}
    </div>
  );
}

/** Band separator. Same hairline as the one under "Close settings", inset to
 *  the rail items' text column so it reads as a group break rather than a
 *  second header rule. */
function RailDivider() {
  return <div className="mx-2.5 my-2 h-px bg-[var(--color-border-soft)]" />;
}

function RailItem({ icon, label, subtitle, badge, tabId, active, onClick }: {
  icon?: React.ReactNode; label: string; subtitle?: string; badge?: string; tabId?: string; active: boolean; onClick: () => void;
}) {
  return (
    <button
      // data-rail-item marks the fixed section rows (not the per-project ones)
      // so e2e can walk the rail in DOM order and prove every entry routes to
      // a rendered page. See e2e/specs/settings.e2e.ts.
      data-rail-item={tabId}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] font-medium",
        active ? "bg-[var(--color-sel)] text-[var(--color-fg)]" : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
      )}
    >
      <FolderGit2 className="hidden" /> {/* keep lucide tree-shake happy when we later add per-section icons */}
      {icon}
      {subtitle ? (
        // A div, so the label stays the row's first span (e2e clickRail reads it).
        <div className="flex min-w-0 flex-col">
          <span className="truncate">{label}</span>
          <span className="truncate text-[11px] font-normal text-[var(--color-fg-faint)]">{subtitle}</span>
        </div>
      ) : (
        <span className="truncate">{label}</span>
      )}
      {badge && (
        <span className="ml-auto shrink-0 rounded bg-[var(--color-bg-3)] px-1 py-px text-[10px] uppercase tracking-wider text-[var(--color-fg-faint)]">
          {badge}
        </span>
      )}
    </button>
  );
}
