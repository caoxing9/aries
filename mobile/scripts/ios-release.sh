#!/bin/sh
# Builds the iPhone app for the App Store / TestFlight: the native project
# from app.config.ts, its pods, an archive signed with the identity and
# provisioning profile given, and its .ipa in mobile/build/.
#   ios-release.sh "<Apple Distribution: … (TEAM)>" path/to/app.mobileprovision
set -eu
IDENTITY="$1"
PROFILE="$2"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

# What the profile is: its UUID, name and team.
PLIST="$(mktemp)"
security cms -D -i "$PROFILE" > "$PLIST"
UUID=$(/usr/libexec/PlistBuddy -c 'Print :UUID' "$PLIST")
NAME=$(/usr/libexec/PlistBuddy -c 'Print :Name' "$PLIST")
TEAM=$(/usr/libexec/PlistBuddy -c 'Print :TeamIdentifier:0' "$PLIST")
mkdir -p ~/Library/MobileDevice/Provisioning\ Profiles
cp "$PROFILE" ~/Library/MobileDevice/Provisioning\ Profiles/"$UUID".mobileprovision

CI=1 npx expo prebuild -p ios --clean --no-install
(cd ios && pod install)

rm -rf build && mkdir -p build
# Prebuild names the workspace and its scheme after the app (app.config.ts `name`).
WORKSPACE=$(ls -d ios/*.xcworkspace | head -1)
SCHEME=$(basename "$WORKSPACE" .xcworkspace)
xcodebuild -workspace "$WORKSPACE" -scheme "$SCHEME" -configuration Release \
  -sdk iphoneos -destination 'generic/platform=iOS' -archivePath build/App.xcarchive \
  CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_IDENTITY="$IDENTITY" \
  PROVISIONING_PROFILE_SPECIFIER="$NAME" CURRENT_PROJECT_VERSION="${BUILD_NUMBER:-1}" \
  archive

cat > build/ExportOptions.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>teamID</key><string>$TEAM</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>$IDENTITY</string>
  <key>provisioningProfiles</key><dict><key>dev.sophon.app</key><string>$NAME</string></dict>
  <key>uploadSymbols</key><true/>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath build/App.xcarchive -exportPath build -exportOptionsPlist build/ExportOptions.plist
ls build/*.ipa
