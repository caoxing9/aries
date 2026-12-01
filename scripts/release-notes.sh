#!/bin/sh
# Prints what release v$1 changes, one line per pull request merged since
# the release before it: `- fix(desktop): … (#178)`. From GitHub's generated
# notes (GH_TOKEN, GITHUB_REPOSITORY); the version bump is left out. The
# Mac app's update dialog shows these when it cannot read GitHub itself
# (`latest-mac.yml`'s releaseNotes), as do Mac apps before 0.2.106
# (`latest.json`'s notes).
#   scripts/release-notes.sh 0.2.108 [commit]
set -eu
V=${1#v}
TARGET=${2:-$(git rev-parse HEAD)}
REPO=${GITHUB_REPOSITORY:-caoxing9/sophon}
gh api "repos/$REPO/releases/generate-notes" -f tag_name="v$V" -f target_commitish="$TARGET" --jq .body |
  sed -n 's|^\* \(.*\) by @[^ ]* in https://github\.com/[^ ]*/pull/\([0-9]*\)$|- \1 (#\2)|p' |
  grep -v '^- chore(release)' || true
