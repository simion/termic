// The update channel, Stable or Beta, where people look for the version: the
// Settings rail's version line and the Changelog. A click leads to the switch
// (Settings > General > Beta updates, highlighted), the BETA pill's way in.
// Not in the `make local-beta` build: it never updates itself.

import { useTranslation } from "react-i18next";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { useUpdate } from "@/store/update";
import { isBetaBuild } from "@/lib/build";

export function ChannelLabel() {
  const { t } = useTranslation("chrome");
  const channel = useUpdate(s => s.channel);
  if (isBetaBuild()) return null;
  const beta = channel === "beta";
  return (
    <button
      type="button"
      data-testid="channel-label"
      title={t("channel.tip")}
      onClick={() => {
        useUI.getState().closeChangelog();
        useApp.getState().openSettings("general", undefined, "beta-updates");
      }}
      className={beta
        ? "shrink-0 rounded-full border border-[var(--color-info)]/40 bg-[var(--color-info)]/15 px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--color-info)] hover:bg-[var(--color-info)]/25"
        : "shrink-0 rounded-full border border-[var(--color-border)] px-2 py-0.5 text-[10.5px] font-medium uppercase tracking-wider text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg-dim)]"}
    >
      {t(beta ? "channel.beta" : "channel.stable")}
    </button>
  );
}
