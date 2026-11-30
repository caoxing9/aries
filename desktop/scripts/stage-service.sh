#!/bin/sh
# Puts the release `sophon-service`, and the plugins that come with it,
# into build/service/: electron-builder carries that folder into the app as
# Contents/Resources/service/, where the main process looks first and the
# service finds its plugins beside itself (as scripts/bundle-service.sh does
# for the NSH app). No Node is carried: the service runs the agents' own
# CLIs, found on the login shell's PATH and in the Claude and Codex apps.
#
#   scripts/stage-service.sh              # this Mac's architecture
#   scripts/stage-service.sh --universal  # arm64 and x86_64 in one binary
#
# SOPHON_SERVICE_BIN=path/to/sophon-service uses a build made elsewhere.
set -eu
DESKTOP="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$DESKTOP/.." && pwd)"
DEST="$DESKTOP/build/service"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"

rm -rf "$DEST"
mkdir -p "$DEST"

if [ -n "${SOPHON_SERVICE_BIN:-}" ]; then
    install -m 755 "$SOPHON_SERVICE_BIN" "$DEST/sophon-service"
elif [ "${1:-}" = "--universal" ]; then
    for triple in aarch64-apple-darwin x86_64-apple-darwin; do
        cargo build --locked --release --manifest-path "$ROOT/Cargo.toml" -p sophon-service --target "$triple"
    done
    lipo -create -output "$DEST/sophon-service" \
        "$TARGET_DIR/aarch64-apple-darwin/release/sophon-service" \
        "$TARGET_DIR/x86_64-apple-darwin/release/sophon-service"
    chmod 755 "$DEST/sophon-service"
else
    cargo build --locked --release --manifest-path "$ROOT/Cargo.toml" -p sophon-service
    install -m 755 "$TARGET_DIR/release/sophon-service" "$DEST/sophon-service"
fi

# The integrations and plugins that come with Sophon: a folder is one by
# the manifest in it.
mkdir -p "$DEST/plugins"
for plugin in "$ROOT"/plugins/*/; do
    [ -f "$plugin/.sophon-plugin/integration.json" ] || [ -f "$plugin/.sophon-plugin/plugin.json" ] || continue
    cp -Rp "$plugin" "$DEST/plugins/$(basename "$plugin")"
done
find "$DEST/plugins" -name '__pycache__' -prune -exec rm -rf {} +
find "$DEST/plugins" -name 'test_*' -delete

# What the NSH app's updater reads to take this app as its next version
# (Contents/Resources/nsh/app.json, as `nsh package` writes it): the same
# id, so an installed NSH app moves itself over to this one.
NSH_DIR="$(dirname "$DEST")/nsh"
mkdir -p "$NSH_DIR"
python3 - "$ROOT/nsh.json" "$NSH_DIR/app.json" <<'PY2'
import json, sys
nsh = json.load(open(sys.argv[1]))
info = {"name": nsh["name"], "id": nsh["id"], "version": nsh["version"], "schemes": nsh.get("schemes", [])}
open(sys.argv[2], "w").write(json.dumps(info, separators=(",", ":")))
PY2

"$DEST/sophon-service" --version >/dev/null
echo "staged $("$DEST/sophon-service" --version) ($(lipo -archs "$DEST/sophon-service" 2>/dev/null || uname -m)) and $(ls "$DEST/plugins" | wc -l | tr -d ' ') plugins in $DEST"
