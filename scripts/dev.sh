#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_dir"

if [[ ! -x server/.venv/bin/python || ! -d web/node_modules ]]; then
  echo "请先按 README 安装前后端依赖。"
  exit 1
fi
if [[ ! -f server/.env ]]; then
  cp server/.env.example server/.env
  chmod 600 server/.env
  echo "已创建 server/.env，请填入 Spatius 配置后重新启动。"
  exit 1
fi

server/.venv/bin/python -m uvicorn app:app --app-dir server --host 127.0.0.1 --port 8000 --reload --timeout-graceful-shutdown 5 &
server_pid=$!
npm --prefix web run dev &
web_pid=$!
cleanup() {
  trap - EXIT INT TERM
  kill "$server_pid" "$web_pid" 2>/dev/null || true
  wait "$server_pid" "$web_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "后采页面：http://localhost:5173"
echo "按 Ctrl+C 同时关闭前后端服务。"
while kill -0 "$server_pid" 2>/dev/null && kill -0 "$web_pid" 2>/dev/null; do
  sleep 1
done
