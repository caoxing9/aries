#!/bin/sh
# Puts the release `aries-service`, `aries-p2p` (the bridge's peer to peer
# endpoint) and the plugins that come with the service into build/service/:
# electron-builder carries that folder into the app as
# Contents/Resources/service/, where the main process looks first and the
# service finds its plugins beside itself. No Node is carried: the service
# runs the agents' own CLIs, found on the login shell's PATH and in the Claude and Codex apps.
#
#   scripts/stage-service.sh              # this Mac's architecture
#   scripts/stage-service.sh --universal  # arm64 and x86_64 in one binary
#
# ARIES_SERVICE_BIN=path/to/aries-service (and ARIES_P2P_BIN=path/to/aries-p2p)
# use builds made elsewhere. On Windows (Git Bash) the programs are
# `aries-service.exe` and `aries-p2p.exe`.
set -eu
DESKTOP="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$DESKTOP/.." && pwd)"
DEST="$DESKTOP/build/service"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*) EXE=.exe ;;
    *) EXE="" ;;
esac

rm -rf "$DEST"
mkdir -p "$DEST"

if [ -n "${ARIES_SERVICE_BIN:-}" ]; then
    install -m 755 "$ARIES_SERVICE_BIN" "$DEST/aries-service$EXE"
    if [ -n "${ARIES_P2P_BIN:-}" ]; then install -m 755 "$ARIES_P2P_BIN" "$DEST/aries-p2p$EXE"; fi
elif [ "${1:-}" = "--universal" ]; then
    for triple in aarch64-apple-darwin x86_64-apple-darwin; do
        cargo build --locked --release --manifest-path "$ROOT/Cargo.toml" -p aries-service -p aries-p2p --target "$triple"
    done
    for bin in aries-service aries-p2p; do
        lipo -create -output "$DEST/$bin" \
            "$TARGET_DIR/aarch64-apple-darwin/release/$bin" \
            "$TARGET_DIR/x86_64-apple-darwin/release/$bin"
        chmod 755 "$DEST/$bin"
    done
else
    cargo build --locked --release --manifest-path "$ROOT/Cargo.toml" -p aries-service -p aries-p2p
    install -m 755 "$TARGET_DIR/release/aries-service$EXE" "$DEST/aries-service$EXE"
    install -m 755 "$TARGET_DIR/release/aries-p2p$EXE" "$DEST/aries-p2p$EXE"
fi

# The integrations and plugins that come with Aries: a folder is one by
# the manifest in it.
mkdir -p "$DEST/plugins"
for plugin in "$ROOT"/plugins/*/; do
    [ -f "$plugin/.aries-plugin/integration.json" ] || [ -f "$plugin/.aries-plugin/plugin.json" ] || continue
    cp -Rp "$plugin" "$DEST/plugins/$(basename "$plugin")"
done
find "$DEST/plugins" -name '__pycache__' -prune -exec rm -rf {} +
find "$DEST/plugins" -name 'test_*' -delete

"$DEST/aries-service$EXE" --version >/dev/null
if [ -x "$DEST/aries-p2p$EXE" ]; then "$DEST/aries-p2p$EXE" --version >/dev/null; fi
echo "staged $("$DEST/aries-service$EXE" --version) ($(lipo -archs "$DEST/aries-service$EXE" 2>/dev/null || uname -m)) and $(ls "$DEST/plugins" | wc -l | tr -d ' ') plugins in $DEST"
