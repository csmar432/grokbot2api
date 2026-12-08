#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")"
PORT="${GROKBOT_PORT:-3010}"
PID_FILE=".grokbot2api.pid"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[x] 未找到 node，请先安装 Node.js 22.13+" >&2
  exit 1
fi

export NODE_USE_ENV_PROXY=1
if [ -z "${HTTPS_PROXY:-}" ] && [ -z "${https_proxy:-}" ]; then
  if nc -z 127.0.0.1 7897 >/dev/null 2>&1; then
    export HTTP_PROXY="http://127.0.0.1:7897"
    export HTTPS_PROXY="http://127.0.0.1:7897"
  fi
fi

echo "================================================"
echo "  grokbot2api (macOS)  http://127.0.0.1:${PORT}/v1"
echo "  软件管理面板:        http://127.0.0.1:${PORT}/"
echo "  模型名: grok-bot     按 Ctrl+C 或运行 ./stop.sh 停止"
echo "================================================"

(
  for _ in $(seq 1 60); do
    if nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1; then
      if command -v open >/dev/null 2>&1; then
        open "http://127.0.0.1:${PORT}/" >/dev/null 2>&1 || true
      elif command -v xdg-open >/dev/null 2>&1; then
        xdg-open "http://127.0.0.1:${PORT}/" >/dev/null 2>&1 || true
      fi
      break
    fi
    sleep 0.5
  done
) &
"$NODE_BIN" src/server.mjs "$PORT" &
SERVER_PID=$!
echo "$SERVER_PID" > "$PID_FILE"
trap 'rm -f "$PID_FILE"' EXIT
wait "$SERVER_PID"
