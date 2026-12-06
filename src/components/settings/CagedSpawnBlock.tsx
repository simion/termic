// Settings > Sandbox, "Agents creating tasks" (spec/caged-task-spawn, T7):
// whether, where and how much an agent in an enforcing cage may run
// `termic new`. Bound to `Settings.caged_spawn`, which is per profile and
// never synced; cli_policy.rs is what enforces it. The tier is the switch
// (there is no master toggle), and under Isolated the rest folds into one
// explainer of what turning it on would do.

import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Ban, Folder, Globe, Layers, Plus, X } from "lucide-react";
import type { CagedSpawn, Project, Settings } from "@/lib/types";
import { useApp } from "@/store/app";
import { useProfiles } from "@/store/profiles";
import { ACCENTS } from "@/lib/accents";
import { ProfileDot } from "@/components/ui/AccentDots";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { InfoTip } from "@/components/ui/InfoTip";
import { DropdownItem, DropdownLabel, DropdownMenu, DropdownRoot, DropdownTrigger } from "@/components/ui/Dropdown";
import {
  assignProject, deleteGroup, groupList, nextGroupName, parseBudget, reachRows, renameGroup,
  unassignProject, withDefaults, type Boundary, type Groups,
} from "@/lib/cagedSpawn";
import { cn } from "@/lib/utils";
import { Block } from "./Controls";

const NO_PROJECTS: Project[] = [];

/** Stable dot colour per group row. */
const groupColor = (i: number) => ACCENTS[(i + 5) % ACCENTS.length].css;

export function CagedSpawnBlock({ settings, patch }: {
  settings: Settings | null;
  patch: (fields: Partial<Settings>) => Promise<boolean>;
}) {
  const { t } = useTranslation("settings");
  const cfg = withDefaults(settings?.caged_spawn);
  const profile = useProfiles(s => s.profiles.find(p => p.slug === s.current));
  const allProjects = useApp(s => s.projects) ?? NO_PROJECTS;
  // server projects are refused by the policy outright, so they have no
  // place in a group
  const projects = allProjects.filter(p => !p.server);

  // arriving from the new-task dialog's "Settings" link: scroll here once.
  const highlight = useApp(s => s.view.settingsHighlight);
  useEffect(() => {
    if (highlight !== "caged-spawn") return;
    useApp.getState().clearSettingsHighlight();
    const raf = window.requestAnimationFrame(() =>
      document.getElementById("caged-spawn")?.scrollIntoView({ behavior: "smooth", block: "start" }));
    return () => window.cancelAnimationFrame(raf);
  }, [highlight]);

  const save = (fields: Partial<CagedSpawn>) => {
    const next = { ...cfg, ...fields };
    // never write an unchanged value (CLAUDE.md)
    if (JSON.stringify(next) === JSON.stringify(cfg)) return;
    void patch({ caged_spawn: next });
  };

  const tiers: { id: Boundary; label: string; desc: string; Icon: typeof Ban; color: string }[] = [
    { id: "isolated", label: t("sandbox.cagedSpawn.tierIsolated"), desc: t("sandbox.cagedSpawn.tierIsolatedDesc"), Icon: Ban, color: "var(--color-fg-faint)" },
    { id: "own_project", label: t("sandbox.cagedSpawn.tierOwnProject"), desc: t("sandbox.cagedSpawn.tierOwnProjectDesc"), Icon: Folder, color: "var(--color-accent)" },
    { id: "groups", label: t("sandbox.cagedSpawn.tierGroups"), desc: t("sandbox.cagedSpawn.tierGroupsDesc"), Icon: Layers, color: "var(--color-accent)" },
    // the widest blast radius gets the warn tint on its icon, not because it
    // is wrong
    { id: "whole_profile", label: t("sandbox.cagedSpawn.tierWholeProfile"), desc: t("sandbox.cagedSpawn.tierWholeProfileDesc"), Icon: Globe, color: "var(--color-warn)" },
  ];

  return (
    <Block id="caged-spawn">
      <div data-testid="caged-spawn" className="flex flex-col gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="text-[16px] font-medium">{t("sandbox.cagedSpawn.title")}</div>
            <span className="rounded bg-[var(--color-accent)]/15 px-1.5 py-0.5 text-[11px] uppercase tracking-wider text-[var(--color-accent)]">
              {t("shared.experimental")}
            </span>
          </div>
          <div className="mt-0.5 text-[13px] text-[var(--color-fg-dim)]">
            <Trans t={t} i18nKey="sandbox.cagedSpawn.hint" components={{ 1: <code className="font-mono" /> }} />
          </div>
          <div data-testid="caged-spawn-profile" className="mt-1 flex items-center gap-2 text-[12.5px] text-[var(--color-fg-faint)]">
            {profile && <ProfileDot accent={profile.accent} />}
            <Trans
              t={t}
              i18nKey={profile ? "sandbox.cagedSpawn.profileNamed" : "sandbox.cagedSpawn.profileOnly"}
              values={{ name: profile?.name }}
              components={{ 1: <span className="text-[var(--color-fg-dim)]" />, 3: <code className="font-mono" /> }}
            />
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="text-[12px] font-medium text-[var(--color-fg-dim)]">{t("sandbox.cagedSpawn.tiersLabel")}</div>
          <div className="grid grid-cols-4 gap-2">
            {tiers.map(({ id, label, desc, Icon, color }) => {
              const on = cfg.boundary === id;
              // Isolated selected is neutral: it is the safe default, not an
              // opinion. The accent is for the tiers that widen something.
              const sel = id === "isolated" ? "var(--color-fg-faint)" : "var(--color-accent)";
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`caged-spawn-tier-${id}`}
                  aria-pressed={on}
                  onClick={() => save({ boundary: id })}
                  // no transition-colors: WKWebView does not repaint a themed
                  // colour mid-transition (docs/gotchas.md)
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-md border px-3 py-2.5 text-left",
                    !on && "border-[var(--color-border)] bg-[var(--color-bg)] hover:border-[var(--color-accent-soft)]",
                  )}
                  style={on ? { borderColor: sel, background: `color-mix(in srgb, ${sel} 10%, transparent)` } : undefined}
                >
                  <span className="flex items-center gap-1.5">
                    <Icon className="h-4 w-4 shrink-0" style={{ color }} />
                    <span
                      className="text-[12px] font-semibold uppercase tracking-wide"
                      style={{ color: on ? "var(--color-fg)" : "var(--color-fg-dim)" }}
                    >{label}</span>
                  </span>
                  <span className="text-[11.5px] leading-snug text-[var(--color-fg-dim)]">{desc}</span>
                </button>
              );
            })}
          </div>
        </div>

        {cfg.boundary === "isolated" ? (
          <IsolatedExplainer cfg={cfg} />
        ) : (
          <>
            {cfg.boundary === "groups" && (
              <GroupsEditor groups={cfg.groups} projects={projects} onChange={groups => save({ groups })} />
            )}
            {/* under the other tiers the readout only restates the card */}
            {cfg.boundary === "groups" && groupList(cfg.groups, projects.map(p => p.id)).length > 0 && (
              <ReachReadout cfg={cfg} projects={projects} />
            )}
            <div className="grid grid-cols-2 gap-6 border-t border-[var(--color-border-soft)] pt-4">
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--color-fg-dim)]">
                  {t("sandbox.cagedSpawn.approval")}
                  <InfoTip text={t("sandbox.cagedSpawn.approvalHint")} />
                </div>
                {/* Ask leads and is the default; Allow is never the focused
                    choice, only one click away. */}
                <div role="radiogroup" aria-label={t("sandbox.cagedSpawn.approval")} className="inline-flex gap-1 self-start rounded-lg border border-[var(--color-border-soft)] bg-[var(--color-bg)] p-1">
                  {(["ask", "allow"] as const).map(a => (
                    <button
                      key={a}
                      type="button"
                      role="radio"
                      aria-checked={cfg.approval === a}
                      data-testid={`caged-spawn-approval-${a}`}
                      onClick={() => save({ approval: a })}
                      className={cn(
                        "rounded-md px-3 py-1 text-[12.5px] font-medium",
                        cfg.approval === a
                          ? "bg-[var(--color-bg-3)] text-[var(--color-fg)]"
                          : "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                      )}
                    >{a === "ask" ? t("sandbox.cagedSpawn.approvalAsk") : t("sandbox.cagedSpawn.approvalAllow")}</button>
                  ))}
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <div className="text-[12px] font-medium text-[var(--color-fg-dim)]">{t("sandbox.cagedSpawn.alsoLabel")}</div>
                {/* checked = no limits, so both rows read as something extra
                    the agent may do; the stored field stays `limits`. */}
                <label className="flex cursor-pointer items-center gap-2 text-[13px]">
                  <Checkbox data-testid="caged-spawn-limits" checked={!cfg.limits} onChange={on => save({ limits: !on })} />
                  {t("sandbox.cagedSpawn.unlimitedLabel")}
                  <InfoTip text={t("sandbox.cagedSpawn.budgetHint", { depth: cfg.max_depth })} />
                </label>
                {cfg.limits ? (
                  <div className="ml-[26px] grid grid-cols-3 gap-2.5">
                    <BudgetField testId="caged-spawn-budget-children" label={t("sandbox.cagedSpawn.budgetChildren")} value={cfg.max_children} onCommit={n => save({ max_children: n })} />
                    <BudgetField testId="caged-spawn-budget-depth" label={t("sandbox.cagedSpawn.budgetDepth")} value={cfg.max_depth} onCommit={n => save({ max_depth: n })} />
                    <BudgetField testId="caged-spawn-budget-rate" label={t("sandbox.cagedSpawn.budgetRate")} value={cfg.per_minute} onCommit={n => save({ per_minute: n })} />
                  </div>
                ) : (
                  <div data-testid="caged-spawn-limits-off" className="ml-[26px] text-[12px] text-[var(--color-warn)]">{t("sandbox.cagedSpawn.limitsOffHint")}</div>
                )}
                <label className="flex cursor-pointer items-center gap-2 text-[13px]">
                  <Checkbox data-testid="caged-spawn-archive" checked={cfg.archive} onChange={on => save({ archive: on })} />
                  {t("sandbox.cagedSpawn.archiveLabel")}
                  <InfoTip text={t("sandbox.cagedSpawn.archiveHint")} />
                </label>
              </div>
            </div>
            <div data-testid="caged-spawn-restart-note" className="text-[12px] text-[var(--color-fg-faint)]">
              {t("sandbox.cagedSpawn.restartNote")}
            </div>
          </>
        )}
      </div>
    </Block>
  );
}

function IsolatedExplainer({ cfg }: { cfg: CagedSpawn }) {
  const { t } = useTranslation("settings");
  const code = { 1: <code className="font-mono" /> };
  return (
    <div data-testid="caged-spawn-explainer" className="flex flex-col gap-2.5 rounded-lg border border-[var(--color-border-soft)] bg-[var(--color-bg-1)] px-4 py-3.5">
      <div className="text-[13px] font-semibold">{t("sandbox.cagedSpawn.explainerTitle")}</div>
      <ul className="flex list-disc flex-col gap-1.5 pl-[18px] text-[12.5px] leading-normal text-[var(--color-fg-dim)]">
        <li><Trans t={t} i18nKey="sandbox.cagedSpawn.explainerCreate" components={code} /></li>
        <li>{t("sandbox.cagedSpawn.explainerBudget", { children: cfg.max_children, depth: cfg.max_depth, rate: cfg.per_minute })}</li>
      </ul>
    </div>
  );
}

/** A count that saves on blur or Enter; anything but a whole number of at
 *  least 1 reverts to the stored value. */
function BudgetField({ testId, label, value, onCommit }: {
  testId: string; label: string; value: number; onCommit: (n: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = parseBudget(text);
    if (n === null) setText(String(value));
    else onCommit(n);
  };
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[11.5px] text-[var(--color-fg-faint)]">{label}</span>
      <input
        type="number"
        min={1}
        step={1}
        data-testid={testId}
        value={text}
        onChange={e => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        className="h-[30px] w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 text-[13.5px] text-[var(--color-fg)] outline-none focus:border-[var(--color-accent)]"
      />
    </label>
  );
}

function GroupsEditor({ groups, projects, onChange }: {
  groups: Groups; projects: Project[]; onChange: (g: Groups) => void;
}) {
  const { t } = useTranslation("settings");
  // a group the user just made has no project yet, and the stored map (project
  // -> group) cannot hold an empty group, so it lives here until it gets one
  const [pending, setPending] = useState<string[]>([]);
  const ids = projects.map(p => p.id);
  const nameOf = (id: string) => projects.find(p => p.id === id)?.name ?? id;
  const list = groupList(groups, ids, pending);
  const ungrouped = projects.filter(p => !groups[p.id]);

  return (
    <div data-testid="caged-spawn-groups" className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-4">
        <div className="text-[12px] font-medium text-[var(--color-fg-dim)]">{t("sandbox.cagedSpawn.groups")}</div>
        <span className="text-[12px] text-[var(--color-fg-faint)]">{t("sandbox.cagedSpawn.groupsPartition")}</span>
      </div>
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-1)]">
        {list.map((g, i) => (
          <GroupRow
            key={g.name}
            name={g.name}
            color={groupColor(i)}
            projectIds={g.projectIds}
            projects={projects}
            groups={groups}
            nameOf={nameOf}
            onRename={to => {
              const next = renameGroup(groups, g.name, to, pending);
              if (!next) return false;
              setPending(p => p.map(x => (x === g.name ? to.trim() : x)));
              onChange(next); // no write when only a pending group was renamed
              return true;
            }}
            onAdd={id => onChange(assignProject(groups, id, g.name))}
            onRemove={id => onChange(unassignProject(groups, id))}
            onDelete={() => {
              setPending(p => p.filter(x => x !== g.name));
              onChange(deleteGroup(groups, g.name)); // no write when it held nothing
            }}
          />
        ))}
        {ungrouped.length > 0 && (
          <div data-testid="caged-group-ungrouped" className="flex items-center gap-3 border-b border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3.5 py-3">
            <span className="h-[9px] w-[9px] shrink-0 rounded-full border-[1.5px] border-dashed border-[var(--color-fg-faint)]" />
            <span className="w-[150px] shrink-0 px-1 text-[13.5px] text-[var(--color-fg-dim)]">{t("sandbox.cagedSpawn.ungrouped")}</span>
            <div className="flex flex-1 flex-wrap items-center gap-1.5">
              {ungrouped.map(p => (
                <span key={p.id} data-project-id={p.id} className="inline-flex h-6 items-center rounded-md border border-[var(--color-border)] bg-[var(--color-bg-2)] px-2 text-[12.5px] text-[var(--color-fg-dim)]">{p.name}</span>
              ))}
              <span className="text-[12px] text-[var(--color-fg-faint)]">{t("sandbox.cagedSpawn.ungroupedHint")}</span>
            </div>
          </div>
        )}
        <div className="px-3.5 py-2.5">
          <Button
            size="sm"
            variant="ghost"
            data-testid="caged-group-new"
            className="border border-dashed border-[var(--color-border)]"
            onClick={() => setPending(p => [...p, nextGroupName([...Object.values(groups), ...p], n => t("sandbox.cagedSpawn.groupDefaultName", { n }))])}
          >
            <Plus className="h-3.5 w-3.5" />{t("sandbox.cagedSpawn.newGroup")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function GroupRow({ name, color, projectIds, projects, groups, nameOf, onRename, onAdd, onRemove, onDelete }: {
  name: string; color: string; projectIds: string[]; projects: Project[]; groups: Groups;
  nameOf: (id: string) => string;
  /** False when the name is blank or taken; the field then reverts. */
  onRename: (to: string) => boolean;
  onAdd: (id: string) => void; onRemove: (id: string) => void; onDelete: () => void;
}) {
  const { t } = useTranslation("settings");
  const [draft, setDraft] = useState(name);
  useEffect(() => setDraft(name), [name]);
  const free = projects.filter(p => !groups[p.id]);
  const elsewhere = projects.filter(p => groups[p.id] && groups[p.id] !== name);

  return (
    <div data-testid="caged-group-row" data-group-name={name} className="flex items-center gap-3 border-b border-[var(--color-border-soft)] px-3.5 py-3">
      <span className="h-[9px] w-[9px] shrink-0 rounded-full" style={{ backgroundColor: color }} />
      <input
        data-testid="caged-group-name"
        aria-label={t("sandbox.cagedSpawn.groupName")}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => { if (!onRename(draft)) setDraft(name); }}
        onKeyDown={e => {
          if (e.key === "Enter") e.currentTarget.blur();
          else if (e.key === "Escape") { setDraft(name); e.currentTarget.blur(); }
        }}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        className="h-7 w-[150px] shrink-0 rounded-md border border-transparent bg-transparent px-1 text-[13.5px] font-semibold text-[var(--color-fg)] outline-none hover:border-[var(--color-border)] focus:border-[var(--color-accent)]"
      />
      <div className="flex flex-1 flex-wrap items-center gap-1.5">
        {projectIds.map(id => (
          <span key={id} data-testid="caged-group-chip" data-project-id={id} className="inline-flex h-6 items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-2)] pl-2 pr-1 text-[12.5px] text-[var(--color-fg)]">
            {nameOf(id)}
            <button
              type="button"
              data-testid="caged-group-remove"
              aria-label={t("sandbox.cagedSpawn.removeProject", { name: nameOf(id) })}
              onClick={() => onRemove(id)}
              className="rounded p-px text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        <DropdownRoot>
          <DropdownTrigger asChild>
            <button
              type="button"
              data-testid="caged-group-add"
              className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-[var(--color-border)] px-2 text-[12.5px] text-[var(--color-fg-dim)] hover:border-[var(--color-accent)] hover:text-[var(--color-fg)] aria-expanded:border-[var(--color-accent)] aria-expanded:text-[var(--color-fg)]"
            >
              <Plus className="h-3 w-3" />{t("sandbox.cagedSpawn.addProject")}
            </button>
          </DropdownTrigger>
          <DropdownMenu align="start" className="min-w-[260px]">
            {free.length > 0 && <DropdownLabel>{t("sandbox.cagedSpawn.ungrouped")}</DropdownLabel>}
            {free.map(p => (
              <DropdownItem key={p.id} data-testid="caged-group-add-item" data-project-id={p.id} onSelect={() => onAdd(p.id)}>
                {p.name}
              </DropdownItem>
            ))}
            {elsewhere.length > 0 && <DropdownLabel>{t("sandbox.cagedSpawn.inAnotherGroup")}</DropdownLabel>}
            {elsewhere.map(p => (
              <DropdownItem key={p.id} data-testid="caged-group-add-item" data-project-id={p.id} onSelect={() => onAdd(p.id)}>
                <span className="flex-1">{p.name}</span>
                <span className="text-[12px] text-[var(--color-fg-faint)]">{t("sandbox.cagedSpawn.movesFrom", { group: groups[p.id] })}</span>
              </DropdownItem>
            ))}
            {free.length === 0 && elsewhere.length === 0 && (
              <DropdownItem disabled>{t("sandbox.cagedSpawn.allInGroup")}</DropdownItem>
            )}
          </DropdownMenu>
        </DropdownRoot>
      </div>
      <Button size="sm" variant="ghost" data-testid="caged-group-delete" aria-label={t("sandbox.cagedSpawn.deleteGroupLabel", { name })} onClick={onDelete}>
        {t("sandbox.cagedSpawn.deleteGroup")}
      </Button>
    </div>
  );
}

/** Who reaches whom, so the tiers do not have to be simulated in your head.
 *  Each row reads the same in both columns because reach is symmetric. */
function ReachReadout({ cfg, projects }: { cfg: CagedSpawn; projects: Project[] }) {
  const { t } = useTranslation("settings");
  const rows = reachRows(cfg.boundary, cfg.groups, projects.map(p => p.id));
  if (rows.length === 0) return null;
  const names = (ids: string[]) => ids.map(id => projects.find(p => p.id === id)?.name ?? id).join(", ");
  return (
    <div data-testid="caged-spawn-reach" className="grid grid-cols-[minmax(120px,auto)_1fr] gap-x-4 gap-y-1.5 rounded-lg border border-[var(--color-border-soft)] bg-[var(--color-bg)] px-3.5 py-2.5 text-[12.5px]">
      <div className="col-span-2 mb-0.5 text-[11.5px] uppercase tracking-wider text-[var(--color-fg-faint)]">{t("sandbox.cagedSpawn.reachTitle")}</div>
      {rows.map(r => (
        <div key={r.join(",")} data-testid="caged-spawn-reach-row" className="contents">
          <span className="font-mono text-[var(--color-fg-dim)]">{names(r)}</span>
          <span>{names(r)}</span>
        </div>
      ))}
    </div>
  );
}
