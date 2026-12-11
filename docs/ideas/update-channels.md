# Update channels: Stable and Beta

Status: idea, not approved. Written 2026-12-11.

## What we want

- **Stable** (everyone, the default): a release that has run on Beta for at
  least 3 days without a regression. About weekly.
- **Beta** (opt-in): a nightly build of `main`, published only when CI on that
  commit is green and something changed since the last one.
- Joining and leaving Beta is one switch in Settings. Leaving must never
  move anyone onto older code.

## Recommendation in one paragraph

One app, one signing key, one bundle id, two manifests:
`termic.dev/updates/latest.json` (Stable, as today) and
`termic.dev/updates/beta.json` (Beta). The channel is a file in the global
data dir, read by Rust, which points the updater at one manifest or the
other. **Every nightly takes the next patch number**, as a semver prerelease
(`2.6.4-beta.20261211`). A Stable release is that same commit rebuilt without
the suffix (`2.6.4`). Version numbers then do the opt-out for free: someone
leaving Beta on `2.6.5-beta.*` is never offered Stable `2.6.4`, because it is
lower, and moves to Stable on the first one that contains their code.

## How it works today (the parts this builds on)

- `tauri.conf.json` has one updater endpoint, `termic.dev/updates/latest.json`,
  written by `release.yml`'s `bump-website` job on every `v*` tag.
- The check runs twice: the webview calls the plugin's JS `check()`
  (`src/store/update.ts`, hourly and on "Check for updates"), and Rust
  downloads ahead with `app.updater_builder()` (`updates.rs`, installs on
  quit). The JS `check()` cannot choose an endpoint; the Rust builder can
  (`.endpoints(...)`).
- Versions are committed by `scripts/release.sh` (`release: vX`), and CI reads
  the version from the tag name.
- "Termic Beta" today is something else: `make beta`, a local build of the
  current branch with its own bundle id, for the maintainer. It never updates
  itself (`isBetaBuild()` turns the check off).

## The pieces

### 1. Versions

| Build | Version | Tag | Example |
|---|---|---|---|
| Beta (nightly) | next unused patch + `-beta.<date>` | `v2.6.4-beta.20261211` | |
| Stable | the soaked beta's number, no suffix | `v2.6.4` | same commit as the beta |

Each nightly takes a NEW patch number, so Stable numbers skip (2.6.4, then
2.6.9). That is the price of the clean opt-out, and it is cheap: nobody reads
meaning into a patch gap.

Why not `2.6.4-beta.1 ... beta.7` all on one number: promote beta.3 to `2.6.4`
and a user leaving Beta on beta.7 sees `2.6.4 > 2.6.4-beta.7` (semver ranks a
release above its prereleases) and gets offered OLDER code. Data written by
beta.7 could then be read by a build that does not know it. One number per
nightly removes that case with no custom version comparator.

Betas do not commit a version bump: the nightly workflow stamps the version
from its tag into `package.json`, `Cargo.toml` and `tauri.conf.json` in the
CI checkout before building. Stable keeps `make release` (its changelog entry
and `release: vX` commit), but tags the SOAKED commit's version.

### 2. CI

- **`nightly.yml`** (new, `schedule` at night, plus `workflow_dispatch`):
  1. Skip if `main` has no commits since the last `v*-beta.*` tag.
  2. Skip if the `Tests` run on `main`'s HEAD is not green (the same gate
     `release.sh` already applies).
  3. Tag `vX.Y.N-beta.<date>` and run the existing release jobs through a
     `channel: beta` input: build, sign, notarize, launch-check as today;
     publish the GitHub Release as a **prerelease**; write `beta.json` only.
     No Homebrew bump, no `latest.json`, no `changelog.json`.
  4. Notes: the commit subjects since the previous beta, generated. Betas do
     not get a hand-written `CHANGELOG.md` entry.
- **`release.yml`** (existing) becomes `workflow_call`-able with that
  `channel` input; Stable is today's path unchanged, and it ALSO writes
  `beta.json` when Stable is newer than the newest beta, so a Beta user is
  never behind Stable.

### 3. Promotion to Stable

`make promote` (replaces `make release` for normal releases):

1. Finds the newest beta tag that is at least 72 hours old and has no open
   issue labelled `regression` against it.
2. Prints the commits since the last Stable and drafts the `CHANGELOG.md`
   entry for the maintainer to edit (the changelog rules in the `release`
   skill are unchanged).
3. Tags that beta's commit `vX.Y.N` and pushes. CI rebuilds it as Stable.

A weekly scheduled reminder (an issue or a notification) says "2.6.4 has
soaked 3 days, promote?". Stable stays a human decision: it carries the
changelog, and the changelog is the maintainer's.

A hotfix skips the soak: `make release` on `main` as today. It takes the next
unused patch number, so it ranks above every beta, and it also lands in
`beta.json`.

### 4. In the app

- **Settings > Updates: "Beta updates"** switch, off by default. Text: "Get
  new versions every night, a few days before everyone else. They have had
  less testing." Stored as a file in the global data dir (`updates-channel`),
  like `updates-manual` today, so one switch covers every profile.
- **The check moves to Rust.** A `update_check` command builds the updater
  with `.endpoints([channel manifest])` and returns what the JS `check()`
  returned; `src/store/update.ts` calls it instead of the plugin's `check()`.
  `update_prepare` uses the same endpoint. The `tauri.conf.json` endpoint
  stays as the Stable default.
- **Leaving Beta**: nothing is downloaded. The card says "You will move to
  Stable with the next Stable release, usually within a week." No downgrade
  button: a downgrade is the one path that can break data, and the wait is
  short.
- **The BETA pill**: shown when the running version has a `-beta` suffix, with
  "Leave Beta" in its menu. `isBetaBuild()` (the local `make beta`) keeps its
  meaning, and that build keeps its update check off.
- Crash recovery (`rescue_watch`) works unchanged: on Beta it installs the next
  beta, which is the next night.

### 5. What else reads the version

- `termic-remote/src/compat.rs` `core()` already ignores a `-pre` suffix, so
  the floors compare betas by their number. A beta must still satisfy
  `this_build_works_with_itself`.
- termic-server builds carried by a beta are beta builds; a phone or a paired
  computer on Stable talks to them through the same floors.
- Homebrew and the website download links stay Stable only.

## Rejected

- **A second app (separate bundle id) for Beta.** Two data dirs or a shared
  one with two writers, two Dock icons, and switching means reinstalling.
  That is what `make beta` is for, and it is the wrong shape for users.
- **One manifest with a channel field.** The Tauri updater reads one
  `version` per manifest; a second file is simpler than a custom server.
- **Allowing downgrades on opt-out.** Needs `allowDowngrades` plus a promise
  that every data format reads backwards. The week-long wait costs nothing.
- **Promoting Stable automatically after 3 days.** It would publish without a
  changelog entry, which the release rules forbid, and a quiet regression is
  not the same as no regression.

## Cost

- CI: one full release build per night with changes (the macOS notarized build
  is the long one).
- Code: one Rust command and a setting; the JS store swaps one call. The bulk
  is workflow YAML (`nightly.yml`, a `channel` input) and `make promote`.

## Open questions

- Nightly time (UTC) and whether a weekend with no commits skips.
- Whether Windows betas ship while Windows is experimental.
- Whether betas should report crashes back (today nothing leaves the machine;
  soak signal is issues only).
