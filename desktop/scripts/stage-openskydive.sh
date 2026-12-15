#!/bin/sh
# Builds OpenSkydive (openskydive/, the voice capsule that works the Mac's
# apps) into build/openskydive/OpenSkydive.app: electron-builder carries it
# into Aries as Contents/Resources/OpenSkydive.app and signs it with the
# rest, so it needs no install of its own. It keeps its own bundle id and so
# its own line in System Settings' privacy lists (as ChatGPT's Skydive.app).
#
#   scripts/stage-openskydive.sh              # this Mac's architecture
#   scripts/stage-openskydive.sh --universal  # arm64 and x86_64 in one binary
#
# Needs Xcode 26's SDK (Liquid Glass). ARIES_SKIP_OPENSKYDIVE=1 or another
# system than macOS leaves the folder empty, and Aries without it.
set -eu
DESKTOP="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$(cd "$DESKTOP/../openskydive" && pwd)"
DEST="$DESKTOP/build/openskydive"

rm -rf "$DEST"
mkdir -p "$DEST"
if [ "$(uname -s)" != Darwin ] || [ -n "${ARIES_SKIP_OPENSKYDIVE:-}" ]; then
    echo "OpenSkydive left out"
    exit 0
fi

if [ "${1:-}" = "--universal" ]; then
    set -- -c release --package-path "$SRC" --arch arm64 --arch x86_64
else
    set -- -c release --package-path "$SRC"
fi
swift build "$@"
BIN="$(swift build "$@" --show-bin-path)/openskydive"

APP="$DEST/OpenSkydive.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$SRC/App/Info.plist" "$APP/Contents/Info.plist"
cp "$SRC/App/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
install -m 755 "$BIN" "$APP/Contents/MacOS/openskydive"
# Signed ad hoc here, so it runs from this folder; electron-builder signs it
# again with Aries's identity and the hardened runtime.
codesign --force --sign - --identifier dev.openskydive.app "$APP"
"$APP/Contents/MacOS/openskydive" --version >/dev/null
echo "staged $APP ($(lipo -archs "$APP/Contents/MacOS/openskydive"))"
