#!/usr/bin/env bash
# Cut a release tag locally. CI (.github/workflows/release.yml) takes
# over once the tag is pushed: builds the macOS bundle, ed25519-signs
# the updater package, uploads to a GitHub Release, bumps the
# homebrew tap and the website's update manifest + changelog.
#
# Before bumping versions this script gates on CHANGELOG.md (the
# human-authored source of truth): the top entry must be the new version
# with a summary and at least one bullet. The slim changelog.json (what
# the in-app Update card reads) is regenerated from it. A stub is
# scaffolded if missing — fill it in and re-run. See the `release` skill.
#
# Usage:
#   ./scripts/release.sh patch          0.1.0 → 0.1.1
#   ./scripts/release.sh minor          0.1.0 → 0.2.0
#   ./scripts/release.sh major          0.1.0 → 1.0.0
#   ./scripts/release.sh 0.4.2-rc1      set explicit version
#
# Patch-merge mode (second arg `merge`) — fold an uncommitted working-tree
# change into a fresh patch on top of the last release, with the changelog
# bullet appended to the LAST entry (no new entry):
#   ./scripts/release.sh patch merge    0.11.0 → 0.11.1
# In this mode a dirty tree is expected (that's your change), and the top
# changelog entry must already be bumped to the new version with your
# bullet appended. Patch only. See the `release` skill.
#
# Channels (docs/updates.md):
#   ./scripts/release.sh beta [minor]   main → Beta: next unused patch, `-beta`
#                                       (2.6.4 → 2.6.5-beta), or the next minor
#                                       (2.7.0-beta). Its own entry, Beta-only.
#   ./scripts/release.sh promote [v]    a beta → Stable: tags the beta's commit
#                                       as its version without `-beta`. Takes the
#                                       newest beta since the last Stable, or v.
#                                       Needs one Stable entry, drafted from the betas'.
set -euo pipefail

BUMP="${1:-patch}"
MODE="${2:-}"

# Version without a `-pre` suffix.
core() { sed -E 's/-.*$//' <<<"$1"; }
# The last Stable tag, and the betas above it: what Beta has and Stable lacks.
last_stable() { git tag -l 'v[0-9]*' | grep -vE -- '-' | sed 's/^v//' | sort -V | tail -1; }
pending_betas() {
  local last; last="$(last_stable)"
  git tag -l 'v*-beta' | sed 's/^v//' | sort -V | while read -r b; do
    [[ "$(printf '%s\n%s\n' "$last" "$(core "$b")" | sort -V | tail -1)" != "$last" ]] && echo "$b"; done || true
}
# Commits between two refs, as changelog material (release plumbing left out).
changes() { git log --no-merges --format='    - %s' "$1..$2" | grep -vE -- '- (release|changelog): ' || true; }

if [[ "$BUMP" == "promote" ]]; then
  [[ "$(git rev-parse --abbrev-ref HEAD)" == "main" ]] || { echo "✗ promote from main only"; exit 1; }
  if [[ -n "$(git status --porcelain | grep -vE ' (CHANGELOG\.md|changelog\.json)$' || true)" ]]; then
    echo "✗ working tree dirty (other than CHANGELOG.md) — commit or stash first"; exit 1
  fi
  # A local tag that differs from origin's fails the whole fetch; promote can
  # go on with what is here, so say so rather than stop without a word.
  git fetch -q --tags origin 2>/dev/null || echo "⚠ could not fetch every tag from origin; using the local ones"
  LAST_STABLE="$(last_stable)"
  BETAS="$(pending_betas)"
  if [[ -z "$BETAS" ]]; then echo "✗ no beta since the last Stable ($LAST_STABLE)"; exit 1; fi
  echo "Betas since Stable $LAST_STABLE:"
  now=$(date +%s)
  while read -r b; do
    t=$(git log -1 --format=%ct "v$b"); echo "  $b   $(( (now - t) / 3600 ))h old"
  done <<<"$BETAS"
  PICK="${MODE:-$(tail -1 <<<"$BETAS")}"
  PICK="${PICK#v}"; [[ "$PICK" == *-beta ]] || PICK="$PICK-beta"
  grep -qx "$PICK" <<<"$BETAS" || { echo "✗ $PICK is not a beta since the last Stable"; exit 1; }
  NEW="$(core "$PICK")"
  AGE_H=$(( (now - $(git log -1 --format=%ct "v$PICK")) / 3600 ))
  if (( AGE_H < 72 )); then
    echo "⚠ $PICK has been out ${AGE_H}h, under the usual 3 days. Promoting anyway."
  fi
  echo "→ Promoting $PICK → $NEW"
  CL_STATUS="$(node scripts/changelog.mjs release-gate "$NEW")"
  if [[ "$CL_STATUS" != "OK" ]]; then
    echo ""
    echo "✗ CHANGELOG.md needs the $NEW entry: ONE entry for everything since"
    echo "  Stable $LAST_STABLE. Its draft at the top holds every beta's bullets"
    echo "  together: trim and merge them, write the summary, then re-run:"
    echo "      make promote V=$PICK"
    exit 1
  fi
  # main now says the Stable version too: left at X.Y.Z-beta, a build of
  # main (e2e) saw the shipped X.Y.Z as an update.
  node scripts/stamp-version.mjs "$NEW" >/dev/null
  ( cd src-tauri && cargo update -p termic >/dev/null 2>&1 || true )
  git add CHANGELOG.md changelog.json package.json package-lock.json \
    src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json
  git commit -m "changelog: v$NEW"
  # The beta's own commit: Stable is exactly what Beta users ran. CI stamps
  # the version from the tag, and reads the notes from main.
  git tag "v$NEW" "v$PICK^{commit}"
  echo ""
  echo "✓ Tagged v$NEW on $(git rev-parse --short "v$PICK^{commit}") (the $PICK commit). Push to trigger CI:"
  echo "    git push && git push origin v$NEW"
  exit 0
fi

if [[ "$BUMP" == "beta" ]]; then
  [[ -z "$MODE" || "$MODE" == patch || "$MODE" == minor ]] || { echo "✗ beta takes patch or minor (got $MODE)"; exit 1; }
elif [[ -n "$MODE" && "$MODE" != "merge" ]]; then
  echo "✗ unknown mode '$MODE' (only 'merge' is supported)"
  exit 1
fi
if [[ "$MODE" == "merge" && "$BUMP" != "patch" ]]; then
  echo "✗ patch-merge mode is patch-only (got BUMP=$BUMP)"
  exit 1
fi

# ─── preflight ──────────────────────────────────────────────────────
# The CHANGELOG.md entry for the new version is authored right before the
# release (and changelog.json is regenerated from it), so both are
# expected to be uncommitted here — exempt them from the dirty check.
# release.sh commits them together with the version bump below.
#
# Patch-merge mode is the exception: the whole point is to fold an
# uncommitted working-tree change into the release, so any dirty tree is
# allowed and `git add -A` sweeps it into the release commit.
if [[ "$MODE" != "merge" ]]; then
  if [[ -n "$(git status --porcelain | grep -vE ' (CHANGELOG\.md|changelog\.json)$' || true)" ]]; then
    echo "✗ working tree dirty (other than CHANGELOG.md) — commit or stash first"
    echo "  (to fold a change into a patch on the last release, use: make release-patch)"
    exit 1
  fi
fi
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$BRANCH" != "main" ]]; then
  echo "✗ releases cut from main only (currently on $BRANCH)"
  exit 1
fi

# ─── CI must have passed on this exact commit ───────────────────────
# A tag publishes to every user after only a type check (release.yml), so the
# tests have to have run here first. In patch-merge mode this vouches for the
# commit underneath; the folded-in change itself has not been through CI.
# SKIP_CI_CHECK=1 is for an emergency fix that cannot wait for CI.
SHA="$(git rev-parse HEAD)"
if [[ -z "${SKIP_CI_CHECK:-}" ]]; then
  RUNS="$(gh run list --commit "$SHA" --json workflowName,status,conclusion \
    -q '.[] | "\(.workflowName)|\(.status)|\(.conclusion)"' 2>/dev/null)" || {
    echo "✗ could not ask GitHub for CI on $SHA (is gh signed in?)"; exit 1; }
  for W in Tests Windows; do
    LINE="$(grep "^$W|" <<<"$RUNS" | head -1 || true)"
    # Windows skips docs-only commits (paths-ignore): then the newest commit
    # under this one where it passed vouches, if only docs changed since.
    if [[ -z "$LINE" && "$W" == Windows ]]; then
      OK_SHA="$(gh run list --workflow windows.yml --branch main --status success --limit 30 \
        --json headSha -q '.[].headSha' 2>/dev/null | while read -r c; do
          git merge-base --is-ancestor "$c" "$SHA" 2>/dev/null && { echo "$c"; break; }; done || true)"
      if [[ -n "$OK_SHA" && -z "$(git diff --name-only "$OK_SHA" "$SHA" | grep -vE '^docs/|\.md$' || true)" ]]; then
        echo "→ CI 'Windows' skipped docs-only ${SHA:0:8}; passed on ${OK_SHA:0:8}"
        continue
      fi
    fi
    if [[ "$LINE" != "$W|completed|success" ]]; then
      echo "✗ CI '$W' on ${SHA:0:8}: ${LINE:-has not run (push first)}"
      echo "  Release a commit whose CI passed, or SKIP_CI_CHECK=1 for an emergency."
      exit 1
    fi
  done
  echo "→ CI passed on ${SHA:0:8}"
fi

# ─── compute new version ────────────────────────────────────────────
CUR="$(node -p 'require("./package.json").version')"
case "$BUMP" in
  # Every beta takes a new patch number, so leaving Beta is never offered
  # older code: Stable 2.6.4 < 2.6.5-beta < Stable 2.6.5.
  beta)
    if [[ "$MODE" == minor ]]; then
      NEW="$(awk -F. -v OFS=. '{$2++; $3=0; print}' <<<"$(core "$CUR")")-beta"
    else
      NEW="$(awk -F. -v OFS=. '{$3++; print}' <<<"$(core "$CUR")")-beta"
    fi
    ;;
  patch)
    NEW=$(awk -F. -v OFS=. '{$3++; print}' <<<"$(core "$CUR")")
    ;;
  minor)
    NEW=$(awk -F. -v OFS=. '{$2++; $3=0; print}' <<<"$CUR")
    ;;
  major)
    NEW=$(awk -F. -v OFS=. '{$1++; $2=0; $3=0; print}' <<<"$CUR")
    ;;
  *)
    NEW="$BUMP"
    ;;
esac

echo "→ Bumping $CUR → $NEW"

# ─── what Beta has and Stable lacks ─────────────────────────────────
# Stable straight from main also ships every beta not promoted yet.
if [[ "$BUMP" != "beta" ]]; then
  git fetch -q --tags origin || true
  PENDING="$(pending_betas)"
  if [[ -n "$PENDING" ]]; then
    if [[ "$MODE" == "merge" ]]; then
      echo "✗ Beta has changes Stable does not ($(tr '\n' ' ' <<<"$PENDING")). A patch on top of main"
      echo "  would ship them to everyone, untested and missing from the changelog."
      echo "  Promote first (make promote), or make release with an entry covering them."
      exit 1
    fi
    echo "⚠ This also ships what is only in Beta so far ($(tr '\n' ' ' <<<"$PENDING")), not soaked."
    echo "  The $NEW entry must cover it all; since Stable $(last_stable):"
    changes "v$(last_stable)" HEAD
    echo "  (make promote ships a tested beta instead.)"
  fi
fi

# ─── changelog gate ─────────────────────────────────────────────────
if [[ "$MODE" == "merge" ]]; then
  # Patch-merge: the change folds into the LAST release's notes rather
  # than getting its own entry. The top CHANGELOG.md entry must already be
  # bumped in place to $NEW (with the new bullet appended) before this runs
  # — we do NOT scaffold a new entry here. merge-gate restamps the date,
  # validates, and regenerates changelog.json.
  CL_STATUS="$(node scripts/changelog.mjs merge-gate "$NEW" "$CUR")"
  if [[ "$CL_STATUS" != "OK" ]]; then
    echo ""
    echo "✗ patch-merge needs the top CHANGELOG.md entry bumped to $NEW."
    case "$CL_STATUS" in
      NOT_BUMPED)
        echo "  The top entry is still $CUR. Bump its heading to ## [$NEW] in place,"
        echo "  append your change as a bullet under one of its ### subsections,"
        echo "  then re-run:  make release-patch" ;;
      MISMATCH:*)
        echo "  The top entry is ${CL_STATUS#MISMATCH:}, expected $NEW. Fix it and re-run." ;;
      *)
        echo "  The top entry needs a non-empty summary and at least one bullet." ;;
    esac
    exit 1
  fi
  echo "→ CHANGELOG.md top entry folded into $NEW: ok"
else
# Every release must ship a filled-in CHANGELOG.md entry for $NEW — it's
# the source the in-app Changelog dialog + termic.dev render, and the slim
# changelog.json (the Update card's summary) is regenerated from it.
# release-gate scaffolds a stub if the entry is missing, stamps today's
# date, validates, and regenerates changelog.json on success.
CL_STATUS="$(node scripts/changelog.mjs release-gate "$NEW")"
if [[ "$CL_STATUS" != "OK" ]]; then
  echo ""
  echo "✗ CHANGELOG.md needs the $NEW entry filled in."
  echo "  A stub for $NEW is now at the top of CHANGELOG.md — write its"
  echo "  short summary line (≤15 words) and at least one bullet,"
  if [[ "$BUMP" == "beta" ]]; then
    PREV_TAG="$(git describe --tags --abbrev=0 2>/dev/null || true)"
    echo "  A beta's entry is for Beta users only; Stable never shows it. Since ${PREV_TAG:-the start}:"
    changes "${PREV_TAG:-$(git rev-list --max-parents=0 HEAD | tail -1)}" HEAD
    echo "  then re-run:  make release-beta${MODE:+ BUMP=$MODE}"
  else
    echo "  then re-run:"
    echo "      make release BUMP=$BUMP"
  fi
  exit 1
fi
echo "→ CHANGELOG.md entry for $NEW: ok"
fi

# ─── bump the three version files in lockstep ──────────────────────
node scripts/stamp-version.mjs "$NEW" >/dev/null

# Keep Cargo.lock in sync so it doesn't drift in CI.
( cd src-tauri && cargo update -p termic >/dev/null 2>&1 || true )

# ─── commit + tag ──────────────────────────────────────────────────
# Patch-merge sweeps the whole working tree (your change is the point of
# the merge) into the release commit. The normal path stages only the
# version files + changelog, leaving anything else for a separate commit.
if [[ "$MODE" == "merge" ]]; then
  git add -A
else
  git add \
    package.json package-lock.json \
    src-tauri/Cargo.toml src-tauri/Cargo.lock \
    src-tauri/tauri.conf.json
  git add CHANGELOG.md changelog.json
fi
git commit -m "release: v$NEW"
git tag "v$NEW"

echo ""
echo "✓ Tagged v$NEW. Push to trigger CI:"
echo "    git push && git push --tags"
