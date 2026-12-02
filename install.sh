#!/bin/sh
# Installs Aries on macOS from its GitHub Releases:
#
#   curl -fsSL https://raw.githubusercontent.com/caoxing9/aries/main/install.sh | sh
#
# Options (environment variables):
#   ARIES_VERSION=0.1.0   a given version instead of the latest
#   ARIES_DIR=~/Applications   where the app goes (default /Applications,
#                               or ~/Applications when that is not writable)
#   ARIES_NO_OPEN=1       do not launch it afterwards
set -eu

REPO="caoxing9/aries"
APP="Aries"

say() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "Aries runs on macOS."
case "$(uname -m)" in
  arm64) ARCH="aarch64" ;;
  x86_64)
    # An Apple silicon Mac says x86_64 too, in a shell under Rosetta.
    if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then ARCH="aarch64"; else ARCH="x86_64"; fi
    ;;
  *) fail "unsupported CPU: $(uname -m)" ;;
esac

if [ -n "${ARIES_VERSION:-}" ]; then
  VERSION="${ARIES_VERSION#v}"
  BASE="https://github.com/$REPO/releases/download/v$VERSION"
else
  BASE="https://github.com/$REPO/releases/latest/download"
  VERSION="$(curl -fsSL "$BASE/latest-mac.yml" | sed -n 's/^version:[[:space:]]*//p' | head -n 1)"
  [ -n "$VERSION" ] || fail "cannot read the latest version from $BASE/latest-mac.yml"
fi

ARCHIVE="$APP-$VERSION-macos-$ARCH.tar.gz"
DIR="${ARIES_DIR:-/Applications}"
if [ ! -w "$DIR" ]; then
  DIR="$HOME/Applications"
  mkdir -p "$DIR"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say "Downloading $APP $VERSION ($ARCH)…"
curl -fL --progress-bar "$BASE/$ARCHIVE" -o "$TMP/$ARCHIVE" || fail "no build of $APP $VERSION for $ARCH"
tar -xzf "$TMP/$ARCHIVE" -C "$TMP"
[ -d "$TMP/$APP.app" ] || fail "the archive holds no $APP.app"

if pgrep -xq "$APP"; then
  say "Quitting the running $APP…"
  osascript -e "quit app \"$APP\"" >/dev/null 2>&1 || true
  sleep 1
fi

rm -rf "$DIR/$APP.app"
mv "$TMP/$APP.app" "$DIR/$APP.app"
# The same app under the name it had before 0.2.110: one copy, not two.
OLD="$DIR/Sophon.app"
if [ -d "$OLD" ] && [ "$(defaults read "$OLD/Contents/Info" CFBundleIdentifier 2>/dev/null)" = dev.sophon.app ]; then
  pgrep -xq Sophon && { osascript -e 'quit app "Sophon"' >/dev/null 2>&1 || true; sleep 1; }
  rm -rf "$OLD"
fi
# Not notarized yet: drop the download's quarantine so Gatekeeper lets it open.
xattr -dr com.apple.quarantine "$DIR/$APP.app" 2>/dev/null || true

say "Installed $APP $VERSION in $DIR. It updates itself from now on."
[ -n "${ARIES_NO_OPEN:-}" ] || open "$DIR/$APP.app"
