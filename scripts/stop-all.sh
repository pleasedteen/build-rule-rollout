#!/usr/bin/env bash
# 停止 scripts/start-all.sh 启动的全部服务（按 pid 文件）。
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_DIR="$ROOT/data/runtime/pids"

if [ ! -d "$PID_DIR" ]; then
  echo "[stop-all] 没有找到 pid 目录 $PID_DIR，集群可能未通过 start-all.sh 启动"
  exit 0
fi

for pidfile in "$PID_DIR"/*.pid; do
  [ -e "$pidfile" ] || continue
  name="$(basename "$pidfile" .pid)"
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    echo "[stop-all] 停止 $name (pid=$pid) ..."
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "[stop-all] $name 未退出，发送 KILL"
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$pidfile"
done

echo "[stop-all] 全部服务已停止"
