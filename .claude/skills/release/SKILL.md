---
name: release
description: Cut a termic release: a beta (make release-beta), promote a beta to Stable (make promote), a Stable release straight from main, or fold a small change into a patch on the last release. Use whenever the user wants to release, ship a beta, promote, ship a version, cut a tag, bump the version, publish an update, or push a quick patch/hotfix. Covers beta and Stable changelog entries, what CI does, and developing the update UI.
---

# Releasing termic

Releases are cut from a single Mac, on `main`. CI does everything else once the
tag is pushed.

**Two channels** (docs/updates.md): Stable (everyone) and Beta (opt-in in
Settings). Four paths:

- **Path C, beta** (`make release-beta`): `main` to Beta, with its own
  Beta-only changelog entry. The usual way changes go out.
- **Path D, promote** (`make promote`): a beta to Stable, with ONE Stable
  entry covering every beta since the last Stable.
- **Path A, normal release** (`make release`): `main` straight to Stable,
  skipping Beta. For when Beta is not worth it; with an unpromoted beta out, it
  ships the beta's changes too.
- **Path B, patch-merge** (`make release-patch`): fold a small fix into a
  patch on the last Stable. Refused while a beta is unpromoted.

Paths A and B in more detail:

- **Normal release** (`make release`) — a fresh version with its own changelog
  entry. Patch, minor, major, or explicit. Requires a clean tree.
- **Patch-merge** (`make release-patch`) — fold an uncommitted working-tree
  change into a *patch on top of the last release*, appending the bullet to the
  **last** changelog entry (no new entry). Patch only. Dirty tree expected.

A, B and C bump `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`,
and `Cargo.lock` in lockstep, commit `release: vX`, and tag `vX`. The push of
the tag triggers `.github/workflows/release.yml`.

`CHANGELOG.md` (repo root, Keep a Changelog format) is the **single source of
truth** for release notes. From it, `scripts/changelog.mjs` derives a slim
`changelog.json` (`{version, date, summary}` per version) that the in-app Update
card reads for its one-line summary. The full notes render straight from the
markdown: the in-app Changelog dialog and the `/changelog` page on `termic.dev`
both fetch/render `changelog.md`. CI publishes it to `termic.dev` in two
cuts, with and without beta entries (see "What CI does"), and the GitHub
Release notes are extracted
from the new version's section. Never hand-edit `changelog.json` — it's
generated; edit `CHANGELOG.md`.

## When invoked — what to confirm, what to infer

Don't interrogate. There are only two things you can't read off the repo, so
confirm them in a single question and then proceed:

1. **Which path.** "Ship a beta", "release to beta" → C. "Promote", "release
   the beta to everyone", "make it stable" → D. "Cut a release" with no channel
   named → ask whether it is a beta (C) or straight to Stable (A). "Quick
   patch", "hotfix", "ride along with the last release" → B. If the user
   already said, don't ask; state which you're taking.
2. **Bump level** (Paths A and C) — A: patch / minor / major / explicit, ask if
   unstated. C: patch unless the batch is a minor's worth of features
   (`BUMP=minor`); propose one. B is always patch; D takes the beta's number.

Infer everything else yourself, don't ask:
- current version (`package.json`), the computed new version, today's date
  (the script stamps it);
- the changelog summary + bullets — draft them from the diff / commits and
  show the user the entry for a quick yes before running. Obey the copy rule
  (no em dashes) and keep the summary line ≤15 words.

After cutting the tag, push it: `git push && git push --tags`. This kicks off
the CI publish (build, sign, GitHub Release, tap + website bump) — it's the
point of the release, so don't stop short of it. Then report the pushed tag and
that CI is running.

---

## Path A — normal release (`make release`)

```sh
# 0. Prune the README roadmap (see "Roadmap upkeep"):
gh issue list --label planned --state closed
# 0b. Check the compatibility floors and PROPOSE a bump if the wire broke
#     (see "Compatibility floors"). Never skip; never bump without asking.
# 1. Author the changelog entry for the new version (see "Changelog entry").
#    Add a new "## [x.y.z] - " section at the TOP of CHANGELOG.md.
# 2. Cut the release:
make release                 # patch bump (0.4.4 → 0.4.5)
make release BUMP=minor      # 0.4.4 → 0.5.0
make release BUMP=major      # 0.4.4 → 1.0.0
make release BUMP=0.5.0-rc1  # explicit version
# 3. Push to trigger CI:
git push && git push --tags
```

`scripts/release.sh`:

1. Refuses to run on a dirty tree (dirty `CHANGELOG.md` / `changelog.json` are
   allowed — that's the entry you just wrote + its derived file) or off `main`.
2. Gates on `CHANGELOG.md` via `scripts/changelog.mjs release-gate`: scaffolds a
   stub section if the top entry is missing, stamps today's date, regenerates
   `changelog.json`, and aborts if the summary is empty. (If you forget step 1,
   this is what scaffolds the stub and stops — write its summary, then re-run.)
3. Bumps the four version files in lockstep.
4. Commits the version files **+ `CHANGELOG.md` + `changelog.json`** as
   `release: vX` and tags `vX`.

---

## Compatibility floors (every release, both paths)

Termic does not demand a 1:1 version match with the machines it talks to.
`termic-remote/src/compat.rs` holds two minimums, and nothing else decides
compatibility:

- `REQUIRES_SERVER`: the oldest termic-server this desktop works with. A
  server below it is upgraded AND restarted by itself once no agent is
  mid-turn. A server at or above it but older than the carried build is
  upgraded quietly and restarts only when the user clicks Restart now (or
  the box restarts). A newer server is never downgraded.
- `REQUIRES_DESKTOP`: the oldest Termic desktop this build works with, as a
  paired computer (checked both ways) and as the desktop driving a
  termic-server built from this tree. A desktop below a host's floor is
  told to update itself.

Most releases change nothing on the wire, and then the floors stay. Raise
one only when this release stops working with what is older. **Each
release, before the changelog, do this and tell the maintainer the result
in one line** ("floors unchanged: no wire changes since v1.25.0", or a
proposal):

```sh
last=$(git describe --tags --abbrev=0)
git diff --stat "$last"..HEAD -- termic-remote termic-proto termic-server \
  src-tauri/src/remote_server.rs src-tauri/src/remote_client.rs src-tauri/src/peers.rs
grep -n 'REQUIRES_' termic-remote/src/compat.rs
```

Read the diff (not just the stat) and ask, per side:

- Does this desktop now SEND something an older server or computer cannot
  handle and cannot ignore: a new required field, a changed meaning, a
  request the feature depends on (an unknown request merely fails with
  "unknown variant", which `explainReply` and the CLI already explain, so
  an optional new verb is not a break)? Then propose raising the floor for
  that side to the version that first understands it.
- Does it now RELY on something older ones do not send (a reply field, a
  message, a behaviour)? Same.
- Did `termic_proto::PROTOCOL_VERSION` change? That alone is not a break
  for paired computers any more (they are judged by version once both
  send one); look at what changed under it.
- Additive changes (a new optional field with `#[serde(default)]`, a new
  message type an old side ignores, a new capability string) are never a
  break.

A proposal names the side, the new floor, and the one change that forces
it: "REQUIRES_SERVER 1.25.0 → 1.27.0: the desktop now opens server shells
with `pty_open2`, which 1.26 servers reject." The floor is always at or
below the version being released (`remote_client` test
`this_build_works_with_itself` fails otherwise), and the bump lands in the
release commit's tree, so edit it before `make release`. Never lower a
floor to "fix" a refusal without finding why it was raised.

## Roadmap upkeep (Path A, step 0)

The README roadmap goes stale silently: nothing in the build, the tests or
the release flow reads it, so a shipped item sits in the list until someone
notices by eye. This step is the only thing that catches it.

The roadmap has two halves. **Planned** items each have an issue labelled
`planned`, and that issue, not the position in the list, is the item's
identity: never cite a roadmap item by position, in a doc, a commit message
or a comment. **Ideas** deliberately have NO issue (see CLAUDE.md's docs-tree
section) and are checked against `docs/ideas/` instead.

```sh
gh issue list --label planned --state closed    # shipped, may still be in Planned
gh issue list --label planned --state open      # should match README ## Planned
ls docs/ideas docs/plans                        # should match README ## Ideas
```

For each closed one: delete its Planned item (do not mark it done, the
roadmap is what is *not* built), and if it shipped in this release make sure
the changelog entry covers it. If an item shipped only in part, narrow the
README text to the remaining half rather than deleting it, and say so.

For each open one with no Planned item, either add it or drop the label. For
each `docs/ideas/` file with no Ideas bullet, add one (or delete the file if
the idea is dead).

A new PLANNED item needs a `planned` issue and a `docs/plans/` spec. A new
idea needs neither: it is a file and a bullet. Do not open issues for ideas.

---

## Path C — beta (`make release-beta`)

```sh
# 0. Check the compatibility floors (see "Compatibility floors").
# 1. Write the beta's entry at the TOP of CHANGELOG.md (see "Beta entry"):
#      ## [2.5.18-beta] -
#    The version is core(current)+1 patch with -beta, or the next minor with
#    BUMP=minor. If unsure, run step 2 first: it scaffolds the stub, prints
#    the commits since the previous tag, and stops.
# 2. Cut it:
make release-beta            # 2.5.17 → 2.5.18-beta (2.5.18-beta → 2.5.19-beta)
make release-beta BUMP=minor # → 2.6.0-beta
# 3. Push:
git push && git push --tags
```

Same gates as Path A (main, clean tree, CI green on HEAD). CI publishes a
GitHub prerelease (the entry is its notes), `beta.json`, and the Beta
changelog. No Homebrew, no `latest.json`: Stable users see nothing.

## Path D — promote (`make promote`)

```sh
# 1. See what is waiting and how long it has soaked:
make promote                 # lists betas since the last Stable, with ages
# 2. First run, the Stable entry missing: it puts a DRAFT at the top of
#    CHANGELOG.md (every pending beta's bullets, by section, oldest first, no
#    summary) and stops. Edit it into one entry (see "Stable entry after
#    betas"), show the user, then:
make promote                 # newest beta, or: make promote V=2.5.19-beta
# 3. Push (it prints the exact line):
git push && git push origin v2.5.19
```

It commits `changelog: vX.Y.Z` to main and tags **the beta's own commit**
`vX.Y.Z`, so Stable is the exact build Beta users ran. It warns under 72h of
soak and goes ahead anyway: say so to the user. No version files change (CI
stamps the version from the tag).

## Path B — patch-merge (`make release-patch`)

For when you have a small uncommitted change sitting in the working tree and
want to ship it as a patch *riding along with the last release* — no separate
feature commit, no new changelog block. **Patch only.**

What it does: bumps patch on top of the last release (0.11.0 → 0.11.1), folds
your working change + the version bumps into one new `release: v0.11.1` commit,
tags it. The previous release commit and tag are left untouched (new commit on
top, nothing rewritten).

```sh
# 0. Check the compatibility floors (see "Compatibility floors").
# 1. In CHANGELOG.md, edit the TOP (latest) entry in place:
#      - bump its heading version  (## [0.11.0] → ## [0.11.1])
#      - append your change as a bullet under one of its existing ### subsections
#        (do NOT add a new top entry — the change merges into the last release)
# 2. Fold + cut:
make release-patch
# 3. Push:
git push && git push --tags
```

`scripts/release.sh patch merge` (via `changelog.mjs merge-gate`):

1. Requires `main`. **Allows a dirty tree** — that change is the whole point.
2. Gates on `CHANGELOG.md`: the top entry must already be bumped to the new
   patch version with a non-empty summary and at least one bullet. If it's still
   on the previous version, it tells you to bump-in-place + append, then re-run.
   It restamps the date and regenerates `changelog.json`, but never scaffolds a
   new entry.
3. Bumps the four version files.
4. `git add -A` (sweeps your working change in too), commits `release: vX`, tags.

Guardrails: non-patch bumps are rejected in this mode; an unknown second arg is
rejected. If you actually want a distinct release with its own notes, use Path A.

---

## Changelog entry (Path A)

Add a new section to the **top** of `CHANGELOG.md` (just under the `# Changelog`
title + intro), newest first:

```markdown
## [0.4.5] - 

Short headline that becomes the summary (≤15 words).

### Features
- First new thing.
- Second new thing.

### Bug fixes
- Something broken that is now fixed.
```

Format notes:

- **heading** — `## [<version>] - <date>`. The version must equal the version
  being released (`make release` gates on it). Leave the date blank after the
  `- `; `release.sh` stamps today's date.
- **summary** — the lead paragraph, the first line under the heading before any
  `###`. Required, ≤15 words; it's what `scripts/changelog.mjs` extracts into the
  slim `changelog.json` for the sidebar Update card. `release.sh` warns if it
  exceeds 15 words.
- **subsections** — `### Features` / `### Bug fixes` / `### Improvements` /
  `### Sponsors` (use whatever fits), each with `-` bullets. At least one bullet
  is required. Inline `[text](url)` links are fine (markdown-native).

### Beta entry (Path C)

Same format, heading `## [X.Y.Z-beta] - `. Written for Beta users: what
changed since the PREVIOUS beta (or Stable), not since the last Stable. A bug
that shipped in an earlier beta and is fixed now IS a fix here (Beta users had
it). Keep it short. Only Beta users and the GitHub prerelease see it; Stable
apps and termic.dev/changelog never do.

### Stable entry after betas (Path D, and Path A with a beta out)

One entry for everything since the last Stable, written for someone coming
from that Stable. Start from the draft the script put at the top:

- Merge bullets that describe the same feature across betas into one; keep
  the final state, not the history ("added X", "X now does Y" → one bullet).
- Apply "A fix only counts if the bug SHIPPED" against the last STABLE: a bug
  introduced in one beta and fixed in a later one never reached Stable, so it
  goes. Beta-only fixes are the common case to cut.
- Write the ≤15-word summary for the whole batch.
- Leave the beta entries below it alone; they stay as history.

Newest entry first. Never reorder or delete old entries — the dialog + the
website show the whole history. `changelog.json` is generated from this file;
don't edit it by hand.

**Copy rule:** no em dashes (—) anywhere in user-visible text, including
`CHANGELOG.md`. Use a comma, period, parentheses, or colon.

### A fix only counts if the bug SHIPPED

`### Bug fixes` is for things that were broken **in a release a user could
already be running**. A bug found and fixed inside the same cycle that
introduces the feature never existed for anybody outside this repo, so listing
it is noise at best and actively misleading at worst: it makes a feature's
debut read like a maintenance release for something users have been suffering
through.

So, for every fix you are about to list, ask: **was the thing it fixes in the
previous release?**

- **Yes** → it belongs under `### Bug fixes`.
- **No, the feature debuts in THIS release** → delete the bullet. The feature's
  own `### Features` entry describes what ships; that it works correctly is not
  a separate accomplishment. This covers the whole cluster: a new feature's
  rough edges, its UI polish, its performance work, and the fixes that came out
  of reviewing it before release.

The same goes for a REGRESSION introduced and repaired between releases: it
never reached a user, so it is not a fix, it is just development.

Concretely, in the 1.0.0 entry: code navigation, PR/MR integration and Docker
sandboxing all debuted there, so **none** of their fixes were listed, however
real the bugs were (a second agent tab killing the first one's container,
switching a Docker task out of Docker leaving it uncaged, PR polling pinned to
a closed PR). That cut roughly thirty commits' worth of candidate bullets. What
survived were only fixes against surfaces that existed in 0.29.0: `files_to_copy`
on multi-repo tasks, a blank glob copying a whole repo, a retired built-in agent
that could not be deleted, the sidebar sandbox badge claiming a task was caged
before it had ever run, five competing focus rings, and a word collision after
inline code.

Note the last three: each of those changes ALSO touched a debuting feature, and
the bullet is scoped to the half that shipped. The focus work unified rings that
existed in 0.29.0, so it counts, but it is not written up as "the sandbox cards
had a clipped ring" because those cards are new. The `<code>` fix repaired two
sites; only the multi-repo one shipped, so only that one is named. Ask what a
0.29.0 user would notice, not which commit the fix rode in on.

Two other things that are not user-facing fixes and never belong in the
changelog at all: **test/CI work** (a flaky spec, a suite that steals focus)
and **internal refactors** with no behaviour change. Neither is something a
user can observe in the app.

---

## What CI does (after `git push --tags`)

A release that shows as failed with a Mac job "cancelled" and no steps got no
runner: GitHub cancels a job that waits 15 minutes for one.
`release-retry.yml` reruns those by itself, up to 10 attempts; a job that ran
and failed is left for you. Do not cut a new version for it.

`.github/workflows/release.yml`:

1. **validate** — frontend type-check.
2. **build-mac** — universal (arm64 + x86_64) build, ad-hoc codesigned and
   ed25519-signed for the updater.
   Every build job first stamps the tag's version into the version files.
3. **release** — creates the GitHub Release with the signed `.dmg` + updater
   `.tar.gz`. Notes body leads with the new version's section (extracted from
   `CHANGELOG.md` via `changelog.mjs notes`; for Stable, main's copy, since a
   promoted tag is older than its entry) followed by a short install footer.
   A `-beta` tag is a prerelease, never marked latest.
4. **bump-tap** — bumps the Homebrew cask in `simion/homebrew-termic`. Stable
   only.
5. **bump-website** — commits to `simion/termic.dev`, `public/updates/`:
   - `latest.json` (Stable) or `beta.json` (beta): the Tauri updater manifest.
     A Stable newer than the current beta also overwrites `beta.json`.
   - `changelog.json` + `changelog.md`: without beta entries.
   - `changelog-beta.json` + `changelog-beta.md`: with them.
   All four come from main's `CHANGELOG.md` via `changelog.mjs publish`.

## How updates reach users

- **Tauri updater** fetches `termic.dev/updates/latest.json`, or on Beta
  `beta.json` then `latest.json` (Rust-side, `updates.rs`, ed25519-verified). Running apps see a new release within ~5 min (the CF Pages
  cache TTL). The in-app Update card / pill surfaces it.
- **Homebrew** users get it via `brew upgrade --cask`.
- The **Update card** fetches `termic.dev/updates/changelog.json` (slim summary)
  and the **Changelog dialog** fetches `termic.dev/updates/changelog.md` (full
  notes, rendered with the in-app markdown pipeline); on Beta, the
  `changelog-beta.*` pair. Both are WebView `fetch()`
  — the host is allowlisted in `tauri.conf.json`'s CSP `connect-src` and served
  with `Access-Control-Allow-Origin: *`.

Both `changelog.md` and `changelog.json` are also seeded directly in the
`termic.dev` repo so the feature works before the first release that runs the
updated CI.

## Post-release notifications (every release, Beta included)

After EVERY release that is live (Beta, Stable, promote, patch), tell the
people who reported or contributed what shipped. Wait until it is live: for
a beta, `termic.dev/updates/beta.json` shows the version; for Stable,
`latest.json`. A promote re-announces only issues whose reporters were told
about the beta and are on Stable; say "now on Stable" for those.

Claude never posts on its own. It drafts the comments and **asks the human
to approve posting them** (or to post them themselves), every time, in the
same reply that reports the release is live. Never skip the ask because the
release is small.

### Workflow

1. **Find what this release closed**: the issues the release's commits fix
   (`Fixes #N` / `Closes #N` / `(#N)` in `git log vPREV..vNEW`), plus issues
   closed since the previous release of ANY channel:
   ```sh
   git log --format='%s%n%b' vPREV..vNEW | grep -oE '#[0-9]+' | sort -u
   gh issue list -R simion/termic --state closed --limit 50 --json number,title,closedAt
   ```
2. **Merged PRs with no linked issue** (user-facing only; skip internal
   tooling and docs):
   ```sh
   gh pr list -R simion/termic --state merged --limit 30 --json number,title,mergedAt,body
   ```
3. **Read each issue's comments first.** Skip one already told about this
   version; keep it to the shipped line where the fix was explained already.
4. **Draft, then ask.** One list, one approval for the batch (a human's
   "reply and close them" in chat is that approval). Every comment uses the
   house template below, so they read the same on every issue: a heading
   with the version, one sentence on what changed in the reporter's terms,
   then a GitHub callout with how to get it. GitHub joins single line breaks
   into one paragraph, so keep the blank lines.
   - **Beta**:
     ```
     ### Shipped in [vX.Y.Z-beta](<release-url>)

     <One sentence: what changed, in the reporter's words.>

     > [!TIP]
     > **Try it today on the Beta channel:** open **Settings**, click the version at the bottom left, choose **Beta**, then restart when Termic offers the update.
     >
     > Happy on Stable? It arrives with the next Stable release; those usually go out at the weekend.

     Thanks for reporting!
     ```
   - **Stable** (and a promote, for issues told about the beta):
     ```
     ### Shipped in [vX.Y.Z](<release-url>)

     <One sentence: what changed. A promote says "now on Stable".>

     > [!NOTE]
     > Termic updates itself: restart when it offers the update, or check now from **Settings**, under the version at the bottom left.

     Thanks for reporting!
     ```
   - **PR with no issue**: the same, with "Thanks for the contribution!".
   - An issue with real back-and-forth may get a second sentence, never more:
     the release notes carry the detail.
5. **Post only after approval**, all in one step: `gh issue comment N -F file`
   (a file keeps the callout's `>` lines intact), then close what the
   release solved, Beta included, so the open list is what is still to do:
   `gh issue close N --reason completed`. An issue the release only partly
   solves stays open and its comment says what is left.

---

## Developing the update UI

`check()` never returns an update in a `tauri dev` build (no signed release to
verify against). Mock it with an env var:

```sh
VITE_MOCK_UPDATE=available npm run tauri dev   # update-available card + pill
VITE_MOCK_UPDATE=whatsnew  npm run tauri dev   # post-update "what's new" card
VITE_MOCK_UPDATE=patch     npm run tauri dev   # a patch update: the slim one-line row
```

The mock is fully self-contained (no network) — see `src/store/update.ts`.
