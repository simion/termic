// The update check, read from this install's channel (Stable, or Beta when
// the user opted in). Same shape as the updater plugin's `check()`: the
// plugin's own command reads only the manifest in tauri.conf.json, so
// updates.rs builds the update for the channel and hands back the same
// handle, and `downloadAndInstall()` works on it unchanged.

import { invoke } from "@tauri-apps/api/core";
import { Update } from "@tauri-apps/plugin-updater";

type Found = ConstructorParameters<typeof Update>[0];

export async function check(options: { timeout?: number } = {}): Promise<Update | null> {
  const found = await invoke<Found | null>("update_check", { timeoutMs: options.timeout ?? null });
  return found ? new Update(found) : null;
}

export type UpdateChannel = "stable" | "beta";
export const channelGet = () => invoke<UpdateChannel>("update_channel_get");
export const channelSet = (beta: boolean) => invoke<void>("update_channel_set", { beta });
/** The BETA Dock icon and top-bar pill, on by default. */
export const betaBadgeGet = () => invoke<boolean>("update_beta_badge_get");
export const betaBadgeSet = (on: boolean) => invoke<void>("update_beta_badge_set", { on });

/** A build published to the Beta channel: its version carries `-beta`. Not the
 *  local `make local-beta` bundle, which is `isBetaBuild()`. */
export const isBetaVersion = (version: string) => /-beta\b/.test(version);
