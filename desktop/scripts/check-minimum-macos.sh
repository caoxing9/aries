#!/bin/sh
set -eu

APP="$1"
MINIMUM="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$APP/Contents/Info.plist")"

newest_of() { sort -V | tail -n 1; }

newest_macos_needed_by() {
    xcrun vtool -show-build "$1" | awk '
        $1 == "cmd" { command = $2 }
        command == "LC_BUILD_VERSION" && $1 == "minos" { print $2 }
        command == "LC_VERSION_MIN_MACOSX" && $1 == "version" { print $2 }' | newest_of
}

PROGRAMS="$(mktemp)"
trap 'rm -f "$PROGRAMS"' EXIT
find "$APP" -type f -exec file {} + | grep 'Mach-O' | sed -E 's/( \(for architecture [^)]*\))?:.*//' | sort -u >"$PROGRAMS"
[ -s "$PROGRAMS" ] || { echo "::error::no programs in $APP" >&2; exit 1; }

FAILED=0
while IFS= read -r program; do
    needs="$(newest_macos_needed_by "$program")"
    if [ -z "$needs" ]; then
        echo "::error::could not read which macOS $program needs" >&2
        FAILED=1
    elif [ "$(printf '%s\n%s\n' "$needs" "$MINIMUM" | newest_of)" != "$MINIMUM" ]; then
        echo "::error::$program needs macOS $needs, but $APP says it runs on $MINIMUM" >&2
        FAILED=1
    fi
done <"$PROGRAMS"
[ "$FAILED" = 0 ] || exit 1
echo "$(wc -l <"$PROGRAMS" | tr -d ' ') programs in $APP run on macOS $MINIMUM"
