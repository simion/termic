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
| `make release-beta` | `main` to Beta, as the next unused patch with `-beta` (`2.6.5-beta`) | none: the notes are the commits since the previous tag |
| `make promote` | a beta to Stable: the newest since the last Stable, or `V=2.6.5-beta` | yes, covering everything since the last Stable |
| `make release` | `main` straight to Stable (a hotfix that skips Beta) | yes |

All three refuse anything but `main`. `release-beta` and `release` also
check that CI passed on `HEAD`; `promote` reuses a commit that already went
out as a beta. Then `git push` and push the tag; CI does the rest.

`make promote` lists the betas since the last Stable with their age and warns
when the one you picked is under three days old. It does not refuse: you
decide. It commits the changelog entry to `main` as `changelog: vX.Y.Z` and
tags **the beta's own commit**, so Stable is exactly what Beta users ran.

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

## In the app

- **Settings > General > Beta updates**, off by default. The channel is a file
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
- **The BETA pill** in the top bar shows on a version with `-beta` and opens
  the switch. The local `make beta` bundle (`isBetaBuild()`, its own bundle
  id, never self-updates) is a different thing and keeps its own pill.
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
- No downgrade on leaving Beta: it is the one path that can break data.
- Homebrew stays Stable only.

## Not verified yet

The first beta is the first prerelease version this repo has ever built. If
macOS or Windows bundling rejects `X.Y.Z-beta`, that build job fails and
nothing is published (the release job needs the macOS build). Windows failing
alone costs Windows users that beta, as for any release.
