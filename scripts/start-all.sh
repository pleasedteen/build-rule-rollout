#!/usr/bin/env bash
# 一键启动本地完整演示集群：1 个协调进程 + 3 个接单入口 + 1 个执行服务。
# 所有数据与日志落在 data/runtime/，可用 scripts/stop-all.sh 停止。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ ! -f dist/services/coordinator.js ]; then
  echo "[start-all] 未发现构建产物，先执行 npm run build ..."
  npm run build
fi

RUNTIME="$ROOT/data/runtime"
mkdir -p "$RUNTIME/pids" "$RUNTIME/logs"

COORD_PORT="${COORDINATOR_PORT:-8090}"
EXEC_PORT="${EXECUTOR_PORT:-8200}"
EA_PORT="${ENTRY_A_PORT:-8101}"
EB_PORT="${ENTRY_B_PORT:-8102}"
EC_PORT="${ENTRY_C_PORT:-8103}"

export ENTRY_ENDPOINTS="entry-a=http://127.0.0.1:${EA_PORT},entry-b=http://127.0.0.1:${EB_PORT},entry-c=http://127.0.0.1:${EC_PORT}"

start_service() {
  local name="$1"; shift
  local pidfile="$RUNTIME/pids/${name}.pid"
  if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
    echo "[start-all] $name 已在运行 (pid=$(cat "$pidfile"))，跳过"
    return 0
  fi
  nohup node "$@" >"$RUNTIME/logs/${name}.log" 2>&1 &
  echo $! >"$pidfile"
  echo "[start-all] 启动 $name (pid=$!) -> 日志 data/runtime/logs/${name}.log"
}

wait_health() {
  local name="$1" url="$2" tries="${3:-80}"
  for ((i = 0; i < tries; i++)); do
    if node -e "fetch('${url}/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      echo "[start-all] $name 健康检查通过: $url"
      return 0
    fi
    sleep 0.5
  done
  echo "[start-all] 错误: $name 在 ${url} 等待超时，请看 data/runtime/logs/${name}.log" >&2
  return 1
}

start_service executor  dist/services/executor.js    --port "$EXEC_PORT" --data-dir "$RUNTIME/executor"
wait_health executor "http://127.0.0.1:${EXEC_PORT}"

start_service coordinator dist/services/coordinator.js --port "$COORD_PORT" --data-dir "$RUNTIME/coordinator" \
  --executor-url "http://127.0.0.1:${EXEC_PORT}"
wait_health coordinator "http://127.0.0.1:${COORD_PORT}"

start_service entry-a dist/services/entry.js --id entry-a --port "$EA_PORT" --data-dir "$RUNTIME/entries/entry-a" \
  --coordinator-url "http://127.0.0.1:${COORD_PORT}" --executor-url "http://127.0.0.1:${EXEC_PORT}"
start_service entry-b dist/services/entry.js --id entry-b --port "$EB_PORT" --data-dir "$RUNTIME/entries/entry-b" \
  --coordinator-url "http://127.0.0.1:${COORD_PORT}" --executor-url "http://127.0.0.1:${EXEC_PORT}"
start_service entry-c dist/services/entry.js --id entry-c --port "$EC_PORT" --data-dir "$RUNTIME/entries/entry-c" \
  --coordinator-url "http://127.0.0.1:${COORD_PORT}" --executor-url "http://127.0.0.1:${EXEC_PORT}"

wait_health entry-a "http://127.0.0.1:${EA_PORT}"
wait_health entry-b "http://127.0.0.1:${EB_PORT}"
wait_health entry-c "http://127.0.0.1:${EC_PORT}"

cat <<EOF

================================================================
 内部构建平台演示集群已启动
----------------------------------------------------------------
 协调进程 (值班操作面): http://127.0.0.1:${COORD_PORT}
   CLI 示例: npm run cli -- status
 执行服务 (独立校验):   http://127.0.0.1:${EXEC_PORT}
   缓存上限核对:        curl -s http://127.0.0.1:${EXEC_PORT}/admin/cache
 接单入口:
   entry-a: http://127.0.0.1:${EA_PORT}
   entry-b: http://127.0.0.1:${EB_PORT}
   entry-c: http://127.0.0.1:${EC_PORT}

 快速体验:
   npm run cli -- rules:list
   npm run cli -- plan:create --target v2 \
     --batch b1=entry-a --batch b2=entry-b,entry-c --batches-file examples/plans/release-v2-batches.json
   npm run cli -- plan:list
   npm run cli -- batch:release <PLAN_ID> b1
   npm run cli -- order --entry http://127.0.0.1:${EA_PORT} --job-id DEMO-1 --branch feature/x
   npm run cli -- artifact --entry http://127.0.0.1:${EA_PORT} --job-id DEMO-1 --type jar
   npm run cli -- job:get --entry http://127.0.0.1:${EA_PORT} --job-id DEMO-1
 停止: bash scripts/stop-all.sh
 日志: data/runtime/logs/*.log
================================================================
EOF
