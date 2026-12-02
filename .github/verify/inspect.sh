#!/bin/bash
# inspect.sh <Aries.app>: what matters for whether the app runs on users' Macs
A="$1"; P="$A/Contents/Info.plist"
for k in CFBundleIdentifier CFBundleDisplayName LSMinimumSystemVersion CFBundleIconFile NSHighResolutionCapable; do echo "$k=$(/usr/libexec/PlistBuddy -c "Print :$k" "$P" 2>/dev/null)"; done
for b in "$A/Contents/MacOS/Aries" "$A/Contents/Resources/service/aries-service"; do
  echo "== ${b#$A/}: $(lipo -archs "$b")"
  vtool -show-build "$b" 2>/dev/null | grep -E "minos|sdk|platform" | sort -u | tr -s ' ' | tr '\n' ' '; echo
  otool -L "$b" | tail -n +2 | awk '{print $1}' | sort
done
echo "== native .node / dylib minos (max):"
find "$A" \( -name "*.node" -o -name "*.dylib" \) -type f | while read f; do vtool -show-build "$f" 2>/dev/null | awk '/minos/{print $2}'; done | sort -V | uniq -c
echo "== native modules:"; find "$A" -name "*.node" -type f | sed "s|$A/||" | sort
codesign -dv --verbose=2 "$A" 2>&1 | grep -E "Authority=Developer|TeamIdentifier|Runtime|flags" 
spctl -a -vv -t exec "$A" 2>&1 | tail -2
xcrun stapler validate "$A" 2>&1 | tail -1
codesign -d --entitlements - --xml "$A" 2>/dev/null | plutil -p - 2>/dev/null
