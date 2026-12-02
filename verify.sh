#!/usr/bin/env bash
# 本地一条验证命令：等价于 npm run verify（先构建再运行端到端验证）。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if [ ! -d node_modules/typescript ]; then
  echo "缺少依赖，请先执行: npm install"
  exit 1
fi

npm run verify
