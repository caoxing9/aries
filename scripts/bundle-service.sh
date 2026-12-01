#!/bin/sh
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:?usage: $0 path/to/Aries.app}"
[ -d "$APP/Contents" ] || { echo "$APP is not an app bundle" >&2; exit 1; }
DEST="$APP/Contents/Resources/service"
BUILD="$ROOT/target/service-bundle"
cargo build --locked --release --manifest-path "$ROOT/Cargo.toml" --target-dir "$BUILD" -p aries-service
mkdir -p "$DEST"
install -m 755 "$BUILD/release/aries-service" "$DEST/aries-service"
rm -rf "$DEST/node"
# The integrations and plugins that come with Aries, beside the service
# that runs them: a folder is one by the manifest in it.
rm -rf "$DEST/plugins"
mkdir -p "$DEST/plugins"
for plugin in "$ROOT"/plugins/*/; do
    [ -f "$plugin/.aries-plugin/integration.json" ] || [ -f "$plugin/.aries-plugin/plugin.json" ] || continue
    cp -Rp "$plugin" "$DEST/plugins/$(basename "$plugin")"
done
find "$DEST/plugins" -name '__pycache__' -prune -exec rm -rf {} +
find "$DEST/plugins" -name 'test_*' -delete
