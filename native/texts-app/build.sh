#!/bin/bash
# Build the Texts app: a window onto the dashboard's /texts page.
#
#   native/texts-app/build.sh                 # ~/Applications/<Name> Texts.app
#   TEXTS_APP_DIR=/Applications native/texts-app/build.sh
#
# The app's name comes from the first of identity.names in config.toml, and
# the address it opens from [dashboard].port. It prints the app's path last;
# put that in [dashboard].texts_app to have it opened when the harness starts.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
DEST="${TEXTS_APP_DIR:-$HOME/Applications}"

# One line from the config the harness itself reads: "<port>\t<name>".
read -r PORT WHO < <(cd "$REPO" && bun -e '
  import { loadConfig } from "./src/config/config.ts";
  const c = loadConfig();
  const n = c.identity.names[0] ?? "";
  console.log(`${c.dashboard.port}\t${n ? n[0].toUpperCase() + n.slice(1) : "Harness"}`);
')
NAME="${TEXTS_APP_NAME:-$WHO Texts}"
APP="$DEST/$NAME.app"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/app/Contents/MacOS" "$WORK/app/Contents/Resources" "$WORK/icon.iconset"
swiftc -O -o "$WORK/app/Contents/MacOS/texts" "$HERE/main.swift" -framework Cocoa -framework WebKit

swiftc -O -o "$WORK/make-icon" "$HERE/make-icon.swift" -framework Cocoa
for size in 16 32 128 256 512; do
  "$WORK/make-icon" "$size" "$WORK/icon.iconset/icon_${size}x${size}.png"
  "$WORK/make-icon" "$((size * 2))" "$WORK/icon.iconset/icon_${size}x${size}@2x.png"
done
iconutil -c icns -o "$WORK/app/Contents/Resources/AppIcon.icns" "$WORK/icon.iconset"

cat > "$WORK/app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleIdentifier</key><string>dev.harness.texts</string>
  <key>CFBundleExecutable</key><string>texts</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>HarnessTextsURL</key><string>http://127.0.0.1:$PORT/texts</string>
  <!-- The dashboard is plain HTTP on this machine. -->
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
PLIST

codesign --force --sign - "$WORK/app" >/dev/null 2>&1

mkdir -p "$DEST"
rm -rf "$APP"
mv "$WORK/app" "$APP"
echo "$APP"
