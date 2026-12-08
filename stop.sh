#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
PID_FILE=".grokbot2api.pid"

if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE")"
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    echo "✔ 已停止 grokbot2api (PID $PID)"
  fi
  rm -f "$PID_FILE"
else
  pkill -f "src/server.mjs" 2>/dev/null && echo "✔ 已停止 grokbot2api" || echo "grokbot2api 未在运行"
fi
