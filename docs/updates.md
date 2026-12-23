# Update channels: Stable and Beta

Two channels, both released by hand, when the maintainer decides:

- **Stable** (everyone, the default): `termic.dev/updates/latest.json`.
- **Beta** (opt-in): `termic.dev/updates/beta.json`. A continuous release of
  `main`, published after a batch of changes, before they go to Stable.

One app, one signing key, one bundle id. The channel only decides which
manifest the updater reads.

## Releasing

| Command | What it publishes | Changelog entry |
|---|---|---|
| `make release-beta` | `main` to Beta, as the next unused patch with `-beta` (`2.6.5-beta`); `BUMP=minor` for the next minor (`2.7.0-beta`) | its own entry, `## [2.6.5-beta]`, Beta-only (if missing, it prints the commits since the previous tag) |
| `make promote` | a beta to Stable: the newest since the last Stable, or `V=2.6.5-beta` | ONE entry for everything since the last Stable, drafted from the betas' entries |
| `make release` | `main` straight to Stable, skipping Beta (`BUMP=patch\|minor\|major`) | yes, and it covers whatever Beta had too |
| `make release-patch` | a fix folded onto the last Stable entry | the last entry, one bullet added |

All of them refuse anything but `main`. `release-beta` and `release` also
check that CI passed on `HEAD`; `promote` reuses a commit that already went
out as a beta. Then `git push` and push the tag; CI does the rest.

`make promote` lists the betas since the last Stable with their age and warns
when the one you picked is under three days old. It does not refuse: you
decide. It commits the changelog entry to `main` as `changelog: vX.Y.Z` and
tags **the beta's own commit**, so Stable is exactly what Beta users ran.

**Changelog entries, Beta and Stable.** Every beta has its own entry in
`CHANGELOG.md` (`## [2.6.5-beta]`), the notes of its GitHub prerelease. Stable
never shows them: CI publishes `changelog.{json,md}` without beta entries (the
Stable app, the /changelog page) and `changelog-beta.{json,md}` with them (the
app on the Beta channel), via `changelog.mjs publish`. The Stable entry is one
entry for everything since the last Stable: when it is missing, the script
puts a draft at the top holding every unpromoted beta's bullets by section,
oldest first, with no summary, and stops. Trim and merge it, write the
summary, run it again. Beta entries stay in `CHANGELOG.md` below it.

**While a beta waits for promote**, `main` holds changes Stable lacks, and
anything cut from `main` ships them:
- `make release-patch` refuses: one bullet on the last entry would ship
  them unlisted and untested. Promote first, or `make release`.
- `make release` warns and lists them: its entry must cover them.

A minor beta (`2.7.0-beta`) promotes to `2.7.0`; later patch betas on top
(`2.7.1-beta`) promote to `2.7.1`.

## Version numbers

Every beta takes a NEW patch number, and Stable is a beta's number without
the suffix:

```
2.6.4 (Stable)  <  2.6.5-beta  <  2.6.6-beta  <  2.6.6 (Stable, promoted from 2.6.6-beta)
```

That is what makes leaving Beta safe with no special code: the updater offers
only a higher version, a beta is above every Stable that lacks its changes,
and its own Stable is above it. So someone who leaves Beta on `2.6.6-beta`
is never offered `2.6.4` (older code that might not read what the beta
wrote); they move to Stable at `2.6.6` or later. Stable numbers skip
(2.6.4, then 2.6.6), which is the price, and it is cheap.

Not `2.6.5-beta.1`, `-beta.2` on one number: promote beta.1 to `2.6.5` and a
user leaving Beta on beta.2 sees `2.6.5 > 2.6.5-beta.2` and gets offered older
code.

## From the CLI

`termic update` checks this install's channel and downloads (`--check` only
looks), through the same `update_prepare` as the Update button. It never
installs: `termic restart` does, or `update --restart`. `restart` asks in the
terminal, not in the window (nobody may be there), names how many agents keep
running and how many stop and resume, and waits until the new app answers,
which it knows by the new token. The MCP tool is `app_update`; there is none
for restarting. A deb or rpm is told to use the button.

## In the app

- **Settings > Updates** (`UpdatesSection.tsx`) holds the version, the
  changelog, the channel (Stable or Beta, Stable by default), automatic
  downloads and the BETA badge. It has no rail row: the version line at the
  foot of the Settings rail opens it and is lit while it is open, and the
  BETA pill and the channel label lead there too. The channel is a file
  in the global data dir (`updates-channel`, containing `beta`), like
  `updates-manual`, so one switch covers every profile. `updates.rs`:
  `update_channel_get` / `update_channel_set`.
- **The check is Rust's.** `update_check` builds the updater with the
  channel's manifests and returns the same handle as the plugin's JS
  `check()`, so `downloadAndInstall()` works unchanged
  (`src/lib/updater.ts`). The background download (`update_prepare`) and crash
  recovery read the same channel. Beta reads `beta.json`, then falls back to
  `latest.json`, so it works before the first beta exists.
- **Leaving Beta** downloads nothing and drops what was fetched for Beta. The
  switch's hint says Stable comes with the next Stable release.
- **The BETA badge** (Settings > General, under the Beta switch, on by
  default) covers the Dock icon and the pill below. Off is a file,
  `updates-beta-badge-off`, beside the channel file.
- **The Dock icon** turns BETA (`icons/beta/icon.png`) while the switch is on,
  painted onto the running app (`paint_channel_icon`), at launch and the moment
  the switch flips. The bundle's icon file is never touched: rewriting it
  breaks the signature. Finder, and the Dock after quitting, show the normal
  icon. Shipped app on macOS only (`com.simion.termic`): `make local`
  reads the same channel file and keeps its LOCAL icon.
- **The BETA pill** in the top bar shows on a version with `-beta` and opens
  the switch. The local `make local` bundle (`isBetaBuild()`, its own bundle
  id, never self-updates) is a different thing and keeps its own pill.
- **Agents keep running through an update restart** (`pty_handoff.rs`, macOS
  and Linux, not AppImage). `relaunch` sets `ON_EXIT`; `cleanup_children` then
  sends every local terminal in a tab, without a sandbox, Secrets role or
  container, to a holder: the newly installed binary run as
  `--termic-pty-holder <data dir>/pty-handoff.sock`. It gets the PTY masters
  over SCM_RIGHTS, keeps reading them, and gives them to the new app, which
  takes them at startup (`collect`). A spawn for the same tab
  (`pty_claim`, the server claim) attaches to the running process
  (`adopt_pty`) and replays the output so far. Unclaimed after 3 minutes, a
  terminal ends; with no new app after 10, the holder does. The rest stop and
  resume as on a quit (GH #510). A plain quit hands nothing off. The restart
  asks first only when some agent cannot be kept.
- **Remote servers follow the desktop.** A beta desktop carries beta
  termic-server builds and installs them on its boxes as usual. The switch's
  hint says so. `termic-remote/src/compat.rs` compares by `major.minor.patch`
  and ignores the `-beta` suffix.

## CI (`release.yml`)

A `-beta` tag is a beta; anything else is Stable.

| | Beta tag | Stable tag |
|---|---|---|
| Version | stamped from the tag (`scripts/stamp-version.mjs`) in every build job | same |
| Build, sign, notarize, launch check | yes | yes |
| GitHub Release | prerelease, not "latest", notes from `git log` | release, notes from main's `CHANGELOG.md` |
| `latest.json` | no | yes |
| `beta.json` | yes | yes, when it is newer than the current beta (`scripts/version-newer.mjs`) |
| Homebrew cask, `changelog.json`, `changelog.md` | no | yes |

The changelog is read from `main`, not from the tag: a promoted Stable is an
older commit, and its entry was written on `main` after it. GitHub's "latest
release" skips prereleases, so `install-server.sh` and the download links stay
on Stable.

## Not done, on purpose

- No schedule and no automatic promotion: the maintainer decides when each
  channel moves.
- No separate Beta app: switching would mean reinstalling, and data would be
  split or shared by two writers.
- No downgrade on leaving Beta, not even on request: a beta may have written
  data the older Stable cannot read, and nothing makes that safe in general.
  Waiting costs days at most (the next promote).
- Homebrew stays Stable only.
- No separate icon in the beta builds: the runtime one covers it, and the
  macOS icon cache would keep a BETA icon after leaving.

## Shipped

Stable 2.5.19 is the first release with the switch: promoted from
2.5.19-beta (after 2.5.18-beta), the first run of every path here (betas on
macOS, Linux and Windows, `beta.json`, both changelog cuts, the promote and
its drafted entry, `beta.json` following Stable).
