// Updates: the version, the channel (Stable or Beta), and how updates arrive.
// Opened from the version line at the foot of the Settings rail, the BETA pill
// and the channel label; it has no rail row of its own.
//
// The channel, auto-download and badge are one switch each for every profile,
// kept by Rust (updates.rs). The `make local-beta` build never updates itself,
// so it shows the version alone.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { betaBadgeSet, channelGet, channelSet, isBetaVersion } from "@/lib/updater";
import { updateAutoGet, updateAutoSet } from "@/lib/ipc";
import { useUpdate } from "@/store/update";
import { useUI } from "@/store/ui";
import { isBetaBuild } from "@/lib/build";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";
import { Block, SectionTitle, Toggle } from "./Controls";

export function UpdatesSection() {
  const { t } = useTranslation("settings");
  const version = useUpdate(s => s.currentVersion);
  const runningBeta = isBetaVersion(version);

  const [autoUpdate, setAutoUpdate] = useState(true);
  useEffect(() => { updateAutoGet().then(setAutoUpdate).catch(() => {}); }, []);
  async function saveAutoUpdate(on: boolean) {
    setAutoUpdate(on);
    try {
      await updateAutoSet(on);
      // Off drops what was downloaded; on fetches what is pending.
      if (on) void useUpdate.getState().prepare(); else useUpdate.setState({ ready: null });
    } catch (e) {
      setAutoUpdate(!on);
      console.error("[updater] could not save the setting:", e);
    }
  }

  const [beta, setBeta] = useState(false);
  useEffect(() => { channelGet().then(c => setBeta(c === "beta")).catch(() => {}); }, []);
  async function saveBeta(on: boolean) {
    if (on === beta) return;
    setBeta(on);
    try {
      await channelSet(on);
      useUpdate.setState({ channel: on ? "beta" : "stable" });
      // What was found or downloaded for the other channel is gone; look again.
      useUpdate.setState({ update: null, ready: null });
      void useUpdate.getState().checkNow();
    } catch (e) {
      setBeta(!on);
      console.error("[updater] could not save the channel:", e);
    }
  }

  const betaBadge = useUpdate(s => s.betaBadge);
  async function saveBetaBadge(on: boolean) {
    useUpdate.setState({ betaBadge: on });
    try { await betaBadgeSet(on); } catch (e) {
      useUpdate.setState({ betaBadge: !on });
      console.error("[updater] could not save the badge:", e);
    }
  }

  return (
    <div className="flex flex-col gap-7">
      <SectionTitle title={t("updates.title")} />

      <Block first id="setting-version">
        <div className="flex items-center gap-3">
          <div className="text-[14px] font-medium tabular-nums">Termic {version}</div>
          <Button size="sm" onClick={() => useUI.getState().openChangelog()} data-testid="updates-changelog">
            {t("updates.changelog")}
          </Button>
        </div>
      </Block>

      {!isBetaBuild() && <Block id="setting-beta-updates">
        <div className="text-[14px] font-medium">{t("updates.channel.label")}</div>
        <div className="mt-0.5 text-[12.5px] text-[var(--color-fg-dim)]">
          {t("updates.channel.hint")}
          {!beta && runningBeta ? " " + t("updates.channel.leaving") : ""}
        </div>
        <div className="mt-3 flex flex-col gap-1.5" role="radiogroup" aria-label={t("updates.channel.label")}>
          <ChannelOption id="stable" label={t("updates.channel.stable")} hint={t("updates.channel.stableHint")}
            checked={!beta} onPick={() => void saveBeta(false)} />
          <ChannelOption id="beta" label={t("updates.channel.beta")} hint={t("updates.channel.betaHint")}
            checked={beta} onPick={() => void saveBeta(true)} />
        </div>
      </Block>}

      {!isBetaBuild() && <Block id="setting-auto-update">
        <Toggle
          label={t("updates.autoUpdate.label")}
          hint={t("updates.autoUpdate.hint")}
          value={autoUpdate}
          onChange={saveAutoUpdate}
        />
      </Block>}

      {!isBetaBuild() && beta && <Block id="setting-beta-badge">
        <Toggle
          label={t("updates.betaBadge.label")}
          hint={t("updates.betaBadge.hint")}
          value={betaBadge}
          onChange={saveBetaBadge}
        />
      </Block>}
    </div>
  );
}

function ChannelOption({ id, label, hint, checked, onPick }: {
  id: string; label: string; hint: string; checked: boolean; onPick: () => void;
}) {
  return (
    <label
      data-testid={`channel-option-${id}`}
      className={cn(
        "flex max-w-xl cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2",
        checked ? "border-[var(--color-accent)]" : "border-[var(--color-border-soft)] hover:bg-[var(--color-hover)]",
      )}
    >
      <input type="radio" name="update-channel" checked={checked} onChange={onPick}
        className="mt-[3px] accent-[var(--color-accent)]" />
      <span className="min-w-0">
        <span className="block text-[13px] font-medium">{label}</span>
        <span className="block text-[12px] text-[var(--color-fg-dim)]">{hint}</span>
      </span>
    </label>
  );
}
