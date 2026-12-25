#!/bin/zsh
# Regenerates every app icon from gen_icon.py: the SVGs, their PNGs, the macOS
# .icns, the iOS appiconset (with its dark and tinted variants), the phone
# app's icons (mobile/assets) and the site's (docs/icon.png).
# Needs Google Chrome (headless render), sips and iconutil (built into macOS).
set -e
cd "${0:A:h}"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
render() { "$CHROME" --headless=new --disable-gpu --hide-scrollbars --default-background-color=00000000 \
  --force-device-scale-factor=1 --window-size=1024,1024 --allow-file-access-from-files \
  --screenshot="$PWD/$2" "file://$PWD/$1" >/dev/null 2>&1; }
for kind in macos ios tinted android; do
  python3 gen_icon.py $kind icon-$kind.svg
  render icon-$kind.svg icon-$kind-1024.png
done
# iOS: the full-bleed icon for light and dark, the white lines for tinted.
sips -s format png icon-ios-1024.png --out AppIcon.appiconset/AppIcon-1024.png >/dev/null
cp AppIcon.appiconset/AppIcon-1024.png AppIcon.appiconset/AppIcon-1024-dark.png
cp icon-tinted-1024.png AppIcon.appiconset/AppIcon-1024-tinted.png
# The phone app (Expo): its icon, and Android's adaptive foreground over the dark it is drawn on.
cp icon-ios-1024.png ../../mobile/assets/icon.png
cp icon-android-1024.png ../../mobile/assets/adaptive-icon.png
# macOS.
rm -rf AppIcon.iconset && mkdir AppIcon.iconset
for sz in 16 32 128 256 512; do
  sips -z $sz $sz icon-macos-1024.png --out AppIcon.iconset/icon_${sz}x${sz}.png >/dev/null
  sips -z $((sz*2)) $((sz*2)) icon-macos-1024.png --out AppIcon.iconset/icon_${sz}x${sz}@2x.png >/dev/null
done
iconutil -c icns AppIcon.iconset -o AppIcon.icns && rm -rf AppIcon.iconset
# The site.
sips -z 256 256 icon-macos-1024.png --out ../../docs/icon.png >/dev/null
# The alternate icons (every theme but horns, the app's own), picked in
# Settings: the phone's (iOS full bleed, Android's adaptive foreground), and
# the Mac's Dock icon for each theme, horns too (to go back to), at 512.
mkdir -p ../../mobile/assets/icons/thumbs ../../desktop/resources/app-icons
# Settings' previews on the phone, small: horns's is the app's own icon.
sips -z 180 180 icon-ios-1024.png --out ../../mobile/assets/icons/thumbs/horns.png >/dev/null
# The circles' tinted icon, one for all of them (a tinted icon has no colour of its own).
python3 gen_icon.py tinted .tmp-tinted.svg synthwave
render .tmp-tinted.svg .tmp-tinted.png && rm .tmp-tinted.svg
mv .tmp-tinted.png ../../mobile/assets/icons/circle-tinted.png
for theme in $(python3 gen_icon.py - - list); do
  for kind in macos ios android; do
    [[ $theme == horns && $kind != macos ]] && continue
    python3 gen_icon.py $kind .tmp-$kind.svg $theme
    render .tmp-$kind.svg .tmp-$kind.png
    rm .tmp-$kind.svg
  done
  sips -z 512 512 .tmp-macos.png --out ../../desktop/resources/app-icons/$theme.png >/dev/null && rm .tmp-macos.png
  [[ $theme == horns ]] && continue
  if [[ " $(python3 gen_icon.py - - motifs) " == *" $theme "* ]]; then
    python3 gen_icon.py tinted .tmp-tinted.svg $theme
    render .tmp-tinted.svg .tmp-tinted.png && rm .tmp-tinted.svg
    mv .tmp-tinted.png ../../mobile/assets/icons/$theme-tinted.png
  fi
  mv .tmp-ios.png ../../mobile/assets/icons/$theme.png
  sips -z 180 180 ../../mobile/assets/icons/$theme.png --out ../../mobile/assets/icons/thumbs/$theme.png >/dev/null
  mv .tmp-android.png ../../mobile/assets/icons/$theme-android.png
done
echo "icons rebuilt"
