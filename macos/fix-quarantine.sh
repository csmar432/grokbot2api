#!/usr/bin/env bash
set -euo pipefail

APP_PATH="${1:-/Applications/GrokBot Studio.app}"
if [ ! -d "$APP_PATH" ]; then
  echo "未找到应用：$APP_PATH" >&2
  exit 1
fi

echo "正在移除 macOS Gatekeeper 隔离属性：$APP_PATH"
xattr -cr "$APP_PATH"
echo "正在执行本地 ad-hoc 重签并校验..."
codesign --force --deep --sign - "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"
echo "✔ 已修复隔离属性与签名，可直接打开：$APP_PATH"
