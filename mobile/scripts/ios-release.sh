#!/bin/sh
# Builds the iPhone app for the App Store / TestFlight: the native project
# from app.config.ts, its pods, an archive signed with the identity and
# provisioning profiles given, and its .ipa in mobile/build/.
#   ios-release.sh "<Apple Distribution: … (TEAM)>" path/to/app.mobileprovision [path/to/live-activity.mobileprovision]
# The Live Activity's extension (targets/live-activity) has a bundle id and
# a profile of its own; without that profile the app is built without it.
set -eu
IDENTITY="$1"
PROFILE="$2"
WIDGET_PROFILE="${3:-}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

# What a profile is (its name and team), installed where Xcode looks.
mkdir -p ~/Library/MobileDevice/Provisioning\ Profiles
install_profile() {
  PLIST="$(mktemp)"
  security cms -D -i "$1" > "$PLIST"
  UUID=$(/usr/libexec/PlistBuddy -c 'Print :UUID' "$PLIST")
  cp "$1" ~/Library/MobileDevice/Provisioning\ Profiles/"$UUID".mobileprovision
  /usr/libexec/PlistBuddy -c "Print :$2" "$PLIST"
}
NAME=$(install_profile "$PROFILE" Name)
TEAM=$(install_profile "$PROFILE" TeamIdentifier:0)
# The app's bundle id, as the profile names it (`<team>.<bundle id>`); it
# has to be app.config.ts's.
APP_ID=$(install_profile "$PROFILE" Entitlements:application-identifier)
APP_ID="${APP_ID#"$TEAM".}"
CONFIGURED=$(node -e "console.log(require('fs').readFileSync('app.config.ts','utf8').match(/bundleIdentifier: '([^']+)'/)[1])")
if [ "$APP_ID" != "$CONFIGURED" ]; then
  echo "The profile is for $APP_ID, the app is $CONFIGURED" >&2
  exit 1
fi
export APP_ID
WIDGET_NAME=""
if [ -n "$WIDGET_PROFILE" ] && [ -s "$WIDGET_PROFILE" ]; then
  WIDGET_NAME=$(install_profile "$WIDGET_PROFILE" Name)
else
  echo "No profile for the Live Activity: the app is built without it"
  export ARIES_LIVE_ACTIVITY=0
fi
export APPLE_TEAM_ID="$TEAM"

# The app group the Home Screen widgets read the usage from (app.config.ts):
# only when both profiles have it (its bundle ids given it at the developer
# portal), else the app is built without it, and the widgets ask to open it.
APP_GROUP=group.dev.aries.app
has_group() {
  PLIST="$(mktemp)"
  security cms -D -i "$1" > "$PLIST"
  /usr/libexec/PlistBuddy -c 'Print :Entitlements:com.apple.security.application-groups' "$PLIST" 2>/dev/null | grep -qx "[[:space:]]*$APP_GROUP"
}
if [ -n "$WIDGET_NAME" ] && has_group "$PROFILE" && has_group "$WIDGET_PROFILE"; then
  echo "The profiles have $APP_GROUP: the widgets show the usage"
else
  echo "::warning::A profile lacks the app group $APP_GROUP: the widgets cannot show the usage"
  export ARIES_APP_GROUP=0
fi

CI=1 pnpm exec expo prebuild -p ios --clean --no-install
(cd ios && pod install)

# Each target signs with its own profile (one given on the command line
# would be every target's): named in each of its configurations.
PROFILE_NAME="$NAME" WIDGET_PROFILE_NAME="$WIDGET_NAME" perl -0pi -e '
  s/(PRODUCT_BUNDLE_IDENTIFIER = "?\Q$ENV{APP_ID}\E"?;)/$1\n\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "$ENV{PROFILE_NAME}";/g;
  s/(PRODUCT_BUNDLE_IDENTIFIER = "?\Q$ENV{APP_ID}\E\.LiveActivity"?;)/$1\n\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "$ENV{WIDGET_PROFILE_NAME}";/g if $ENV{WIDGET_PROFILE_NAME};
' ios/*.xcodeproj/project.pbxproj

rm -rf build && mkdir -p build
# Prebuild names the workspace and its scheme after the app (app.config.ts `name`).
WORKSPACE=$(ls -d ios/*.xcworkspace | head -1)
SCHEME=$(basename "$WORKSPACE" .xcworkspace)
xcodebuild -workspace "$WORKSPACE" -scheme "$SCHEME" -configuration Release \
  -sdk iphoneos -destination 'generic/platform=iOS' -archivePath build/App.xcarchive \
  CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_IDENTITY="$IDENTITY" \
  CURRENT_PROJECT_VERSION="${BUILD_NUMBER:-1}" \
  archive

WIDGET_ENTRY=""
[ -n "$WIDGET_NAME" ] && WIDGET_ENTRY="<key>$APP_ID.LiveActivity</key><string>$WIDGET_NAME</string>"
cat > build/ExportOptions.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>teamID</key><string>$TEAM</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>$IDENTITY</string>
  <key>provisioningProfiles</key><dict><key>$APP_ID</key><string>$NAME</string>$WIDGET_ENTRY</dict>
  <key>uploadSymbols</key><true/>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath build/App.xcarchive -exportPath build -exportOptionsPlist build/ExportOptions.plist
ls build/*.ipa
