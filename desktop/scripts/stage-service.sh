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

# Computer use's driver (Cua Driver, `crates/aries-service/src/computer.rs`)
# on the Mac, beside the service, where it looks first: the release that
# file pins, checked against the SHA-256 it gives. Elsewhere the service
# downloads it when computer use is turned on. ARIES_SKIP_CUA_DRIVER=1 leaves
# it out.
if [ "$(uname -s)" = Darwin ] && [ -z "${ARIES_SKIP_CUA_DRIVER:-}" ]; then
    COMPUTER="$ROOT/crates/aries-service/src/computer.rs"
    CUA_VERSION="$(sed -n 's/^pub const VERSION: &str = "\(.*\)";$/\1/p' "$COMPUTER")"
    CUA_ASSET="cua-driver-rs-$CUA_VERSION-darwin-universal-binary.tar.gz"
    CUA_SHA="$(grep -A1 "asset: \"$CUA_ASSET\"" "$COMPUTER" | sed -n 's/.*sha256: "\([0-9a-f]\{64\}\)".*/\1/p' | head -n 1)"
    [ -n "$CUA_VERSION" ] && [ -n "$CUA_SHA" ] || { echo "no Cua Driver release in $COMPUTER" >&2; exit 1; }
    CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/aries-build"
    mkdir -p "$CACHE"
    if ! echo "$CUA_SHA  $CACHE/$CUA_ASSET" | shasum -a 256 -c - >/dev/null 2>&1; then
        curl --location --fail --silent --show-error --retry 3 --output "$CACHE/$CUA_ASSET.part" \
            "https://github.com/trycua/cua/releases/download/cua-driver-rs-v$CUA_VERSION/$CUA_ASSET"
        mv "$CACHE/$CUA_ASSET.part" "$CACHE/$CUA_ASSET"
        echo "$CUA_SHA  $CACHE/$CUA_ASSET" | shasum -a 256 -c - >/dev/null || {
            echo "$CUA_ASSET does not match its checksum" >&2
            rm -f "$CACHE/$CUA_ASSET"
            exit 1
        }
    fi
    tar -xzf "$CACHE/$CUA_ASSET" -C "$DEST" cua-driver
    chmod 755 "$DEST/cua-driver"
    "$DEST/cua-driver" --version >/dev/null
fi

"$DEST/aries-service$EXE" --version >/dev/null
if [ -x "$DEST/aries-p2p$EXE" ]; then "$DEST/aries-p2p$EXE" --version >/dev/null; fi
echo "staged $("$DEST/aries-service$EXE" --version) ($(lipo -archs "$DEST/aries-service$EXE" 2>/dev/null || uname -m)) and $(ls "$DEST/plugins" | wc -l | tr -d ' ') plugins in $DEST"
