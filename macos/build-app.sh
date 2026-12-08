#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="GrokBot Studio.app"
BUILD_APP="$ROOT/$APP_NAME"
INSTALL_APP="/Applications/$APP_NAME"
SIGN_ID="${APPLE_SIGN_IDENTITY:--}"
APP_VERSION="${GROKBOT_VERSION:-1.2.0}"

rm -rf "$BUILD_APP"
mkdir -p "$BUILD_APP/Contents/MacOS" "$BUILD_APP/Contents/Resources"

echo "[1/5] Building AppIcon.icns..."
if [ -f "$ROOT/macos/app-icon-1024.png" ]; then
  ICONSET="$ROOT/macos/AppIcon.iconset"
  rm -rf "$ICONSET"
  mkdir -p "$ICONSET"
  for sz in 16 32 128 256 512; do
    sips -z $sz $sz "$ROOT/macos/app-icon-1024.png" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z $sz2 $sz2 "$ROOT/macos/app-icon-1024.png" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$BUILD_APP/Contents/Resources/AppIcon.icns"
  rm -rf "$ICONSET"
fi

echo "[2/5] Bundling Node runtime + app files + lmfpd into Contents/Resources..."
mkdir -p "$BUILD_APP/Contents/Resources/app"
cp -R "$ROOT/src" "$ROOT/public" "$ROOT/package.json" "$BUILD_APP/Contents/Resources/app/"
if [ -d "$ROOT/node_modules" ]; then
  cp -R "$ROOT/node_modules" "$BUILD_APP/Contents/Resources/app/"
fi
NODE_SRC="$(command -v node || echo "$HOME/.local/bin/node")"
if [ ! -x "$NODE_SRC" ] && [ -x "$INSTALL_APP/Contents/Resources/node" ]; then
  NODE_SRC="$INSTALL_APP/Contents/Resources/node"
fi
if [ -x "$NODE_SRC" ]; then
  NODE_VER="$("$NODE_SRC" -p "process.versions.node" 2>/dev/null || echo "0.0.0")"
  echo "  Bundling Node v${NODE_VER} from $NODE_SRC"
  cp -L "$NODE_SRC" "$BUILD_APP/Contents/Resources/node"
fi

sign_binary() {
  local target="$1"
  if [ "$SIGN_ID" = "-" ]; then
    # Ad-hoc signing MUST omit --options runtime to avoid dyld/Gatekeeper crashes on unsigned builds
    codesign --force --sign - "$target"
  else
    codesign --force --timestamp --options runtime --sign "$SIGN_ID" "$target"
  fi
}

if [ -f "$BUILD_APP/Contents/Resources/node" ]; then
  chmod +x "$BUILD_APP/Contents/Resources/node"
  sign_binary "$BUILD_APP/Contents/Resources/node"
fi

echo "[3/5] Compiling native Swift macOS App (AppKit + WKWebView)..."
swiftc -O \
  -framework Cocoa \
  -framework WebKit \
  "$ROOT/macos/GrokBotStudio.swift" \
  -o "$BUILD_APP/Contents/MacOS/GrokBotStudio"

cat > "$BUILD_APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>GrokBot Studio</string>
  <key>CFBundleDisplayName</key>
  <string>GrokBot Studio</string>
  <key>CFBundleIdentifier</key>
  <string>com.local.grokbotstudio</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleExecutable</key>
  <string>GrokBotStudio</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

echo "[4/5] Signing $APP_NAME (identity: $SIGN_ID) and verifying signature..."
if [ "$SIGN_ID" = "-" ]; then
  codesign --force --deep --sign - "$BUILD_APP"
else
  codesign --force --deep --timestamp --options runtime --sign "$SIGN_ID" "$BUILD_APP"
fi
codesign --verify --deep --strict --verbose=2 "$BUILD_APP"

echo "[5/5] Installing to $INSTALL_APP..."
rm -rf "$INSTALL_APP"
cp -R "$BUILD_APP" "$INSTALL_APP"
if [ "$SIGN_ID" = "-" ]; then
  codesign --force --deep --sign - "$INSTALL_APP"
else
  codesign --force --deep --timestamp --options runtime --sign "$SIGN_ID" "$INSTALL_APP"
fi
codesign --verify --deep --strict "$INSTALL_APP"
touch "$INSTALL_APP" "$BUILD_APP"

# Migrate existing accounts to standard macOS Application Support directory
DATA_ACCTS="$HOME/Library/Application Support/GrokBot Studio/accounts"
mkdir -p "$DATA_ACCTS"
if [ -d "$ROOT/accounts" ]; then
  cp -n "$ROOT/accounts/"*.json "$DATA_ACCTS/" 2>/dev/null || true
  chmod 600 "$DATA_ACCTS/"*.json 2>/dev/null || true
fi
echo "✔ Built, signed, verified, and installed: $INSTALL_APP"
