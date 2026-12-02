# 内部构建平台（Build Rule Release Platform）

供值班人员给**多个接单入口**分批更新构建规则的内部平台。核心语义：

- 每个接单入口在**接单瞬间**读取本入口当前启用的规则版本，按**分支**确定构建级别，并把版本号**永久绑定**到作业；
- 制品类型随后交给**独立的执行服务**，执行服务按**同一个绑定版本**确定校验级别；
- 构建结果与校验结果都可按作业标识查询；
- 作业持久化，入口重启后用**同一作业标识**重试会接续原作业、沿用原版本（幂等）；
- 值班人员通过**协调进程**创建发布计划、指定入口与批次、逐批放行、查看进度、暂停/恢复、回退；
- 协调进程重启后恢复批次进度与暂停状态；协调进程停机时，入口与执行服务仍可**独立启动**接单与校验；
- 支持发布中回退、全部批次生效后下一轮开始前回退；回退后新作业用本轮开始前的规则，已接作业版本不变；
- 待制品作业可以跨过连续三次新版本发布，补交制品后仍按接单时的旧版本校验；
- 每个执行实例同时加载的**完整规则最多两版**（LRU 缓存），本地验证会核对该上限。

技术栈：**TypeScript + Node.js（≥18）**，零运行时第三方依赖（仅开发期 `typescript`、`@types/node`）；持久化使用**本地 JSON 文件 + 原子替换 + 每版本规则归档**，无需数据库或外部服务。

---

## 1. 架构与进程拓扑

```
                       值班人员（CLI / curl / 验证脚本）
                                  │
                                  ▼
                     ┌────────────────────────┐
                     │   协调进程 Coordinator  │  端口 8090（可改）
                     │  - 规则版本归档/发布     │  data/coordinator/
                     │  - 发布计划·批次·进度    │  coordinator-state.json
                     │  - 暂停/恢复/回退/审计   │  rules-store/v*.json
                     └───┬──────────┬─────────┘
            分批激活规则  │          │ 同步新规则快照（归档）
            (HTTP)       │          ▼
        ┌────────────┬───┴───────┐  ┌──────────────────────────┐
        ▼            ▼           ▼  │    执行服务 Executor      │  端口 8200
 ┌────────────┐┌────────────┐┌────────────┐ │  - 按作业绑定版本校验      │
 │ 接单入口 A ││ 接单入口 B ││ 接单入口 C │ │  - RuleVersionCache ≤ 2版 │
 │  :8101     ││  :8102     ││  :8103     │ │  - 规则全量归档在磁盘      │
 │ 分支→构建级││            ││            │ │  - 校验记录持久化          │
 │ 作业持久化 ││            ││            │ │  data/executor/           │
 └─────┬──────┘└─────┬──────┘└─────┬──────┘ │  executor-state.json     │
       │  提交制品 {jobId,ruleVersion,artifactType}（含持久化重试队列）     │
       └──────────────┴──────────────┴──────────▶│  rules-store/v*.json      │
                                                └──────────────────────────┘

 每个入口各自独立的数据目录：data/entries/<entry-id>/entry-state.json + rules-store/
```

三个进程均可独立启动：协调进程只负责控制面；入口在没有协调进程时使用本地规则归档中的种子/已激活版本接单；执行服务只依赖本地规则归档即可校验。

---

## 2. 目录结构

```
/workspace
├── package.json            # 脚本与开发依赖（无运行时依赖）
├── tsconfig.json           # 严格模式 TS → dist/
├── verify.sh               # 验证命令的 shell 包装（内部调用 npm run verify）
├── scripts/
│   ├── verify.cjs          # ★ 端到端本地验证（拉起真实进程簇，126 项断言）
│   ├── start-all.sh        # 一键启动 协调+3入口+执行（后台，写 pid/日志）
│   └── stop-all.sh         # 按 pid 停止一键集群
├── examples/               # ★ 自带样例
│   ├── rules/rule-v1..v5.json   # 五个可演进的完整规则版本
│   ├── jobs/                     # 接单/制品请求样例
│   └── plans/release-v2-batches.json  # 分批计划样例
├── src/
│   ├── core/
│   │   ├── types.ts        # 领域类型与错误码
│   │   ├── rules.ts        # 规则校验、glob 匹配、构建/校验定级
│   │   ├── cache.ts        # RuleVersionCache：LRU，上限 2 个完整版本
│   │   ├── storage.ts      # JsonState 原子持久化 + RuleArchive 版本归档
│   │   ├── http.ts         # 零依赖 HTTP 服务/客户端工具
│   │   └── config.ts       # 参数/环境变量解析、id、日志
│   ├── services/
│   │   ├── coordinator.ts  # 协调进程
│   │   ├── entry.ts        # 接单入口（可多实例）
│   │   └── executor.ts     # 独立执行服务
│   └── cli.ts              # 值班命令行
└── dist/                   # tsc 构建产物（npm run build 生成）
```

---

## 3. 快速开始与一条验证命令

环境要求：Node.js **≥ 18.17**（开发与验证在 Node 22 上完成；使用内置 `fetch`）。

```bash
npm install        # 仅安装 TypeScript / @types/node（依赖安装时间不计入 80 秒）
npm run verify     # ★ 一条本地验证命令：先 tsc 构建，再跑端到端验证
```

`npm run verify` 在本机约 **4–5 秒**完成（脚本自身约 3 秒，含构建；即使较慢机器也远低于 80 秒）。输出为中文可读报告：每个断言一行 `✓/✗`，结尾给出 `通过: N 失败: 0` 与 `全部验证通过 ✅`；任何失败都会打印失败项与相关服务日志尾部并以非零码退出。也可以运行 `bash verify.sh`（等价包装）或 `npm test`。

验证脚本在**系统临时目录**创建两套完全隔离的进程簇与数据目录、使用随机端口，不会影响你正在运行的演示集群；结束后自动清理所有子进程。

### 验证覆盖的需求点（126 项断言摘要）

| 主题 | 验证方式 |
|---|---|
| 规则定级引擎 | 直接调用编译后的 `evaluateBuild/evaluateValidation`，对 v1–v5 的分支/制品签名逐一定级 |
| 两版缓存上限 | 进程内对 `RuleVersionCache(max=2)` 做 LRU/淘汰/重载精确断言；HTTP 连续驱动 6 次跨版本校验，每次采样 `/admin/cache`，断言 `loaded≤2、highWaterMark≤2` |
| 接单绑定与幂等 | 固定 `jobId` 接单 → 进程内重试 → **杀掉入口进程并以同一数据目录重启** → 同 ID 重试返回原作业、版本仍是 v1 |
| 两结果可查询 | 入口 `GET /api/jobs/:id` 同时含 `build` 与 `validation`；执行服务 `GET /api/executions/:jobId` 版本/级别一致；重复校验幂等 |
| 分批/进度/暂停/重启 | 三批次计划：放行 b1 → 暂停 → **重启协调进程** → 断言 `paused=true` 与 b1 进度恢复 → 暂停期放行被 `409 PLAN_PAUSED` 拒绝且入口照常接 v1 作业 → 恢复后从 b2 继续到 3/3 |
| 协调停机独立运行 | 停掉协调进程后，另起全新数据目录的 `entry-d`+`executor-d`（不配置协调地址）完成接单+校验；既有入口在协调停机期间仍可接单/校验 |
| 三次发布 + 长待制品 | `J-LONG-PENDING-V1` 在 v1 接单后一直不提交制品；依次完成 v2、v3、v4 三轮全量发布（每轮放行耗时断言 <3s，证明不等待作业）；最后补交 `jar`，结果仍是 **v1 的 VALIDATE_LEVEL_2**（对照 v3 下 jar 为 V3） |
| 全量后回退 | v4 全量生效后、下一轮前回退 P4：三入口恢复基线 v3；回退后新作业按 v3 定级；v4 期间接的 `J-V4-PIN` 回退后仍按 v4 校验 |
| 发布中回退 | v5 计划仅放行 `rm1=[entry-3]` 后回退：entry-3 恢复基线 v3、未放行批次 `cancelled`；v5 期间作业仍按 v5 校验（jar→V4） |
| 回退边界 | 在线发布 v6 并开启下一轮 P6 后，回退旧计划 P3 返回 `409 NEXT_ROUND_STARTED`；重复回退返回 `409 ALREADY_ROLLED_BACK`；已放行批次重复放行幂等 |
| 执行器持久化 | 重启执行服务后历史校验记录仍可查询；重启后缓存清空并从磁盘归档重载，上限仍成立 |
| CLI 与审计 | `cli rules:list` 连通真实协调进程；不可达地址返回非零；协调进程事件流包含 created/released/paused/resumed/rolled_back/rule.published |

---

## 4. 启动演示集群（启动说明）

### 方式 A：一键启动完整集群（推荐首次体验）

```bash
npm run start:all      # = bash scripts/start-all.sh
npm run stop:all       # 停止（按 data/runtime/pids/*.pid）
```

启动后（默认端口与数据目录）：

| 进程 | 地址 | 数据/日志 |
|---|---|---|
| 协调进程 | http://127.0.0.1:8090 | `data/runtime/coordinator/`，日志 `data/runtime/logs/coordinator.log` |
| 执行服务 | http://127.0.0.1:8200 | `data/runtime/executor/`，日志 `.../executor.log` |
| 接单入口 entry-a | http://127.0.0.1:8101 | `data/runtime/entries/entry-a/` |
| 接单入口 entry-b | http://127.0.0.1:8102 | `data/runtime/entries/entry-b/` |
| 接单入口 entry-c | http://127.0.0.1:8103 | `data/runtime/entries/entry-c/` |

脚本会先确保 `dist/` 已构建，按「执行服务 → 协调 → 入口」顺序启动并做健康检查；端口可用环境变量覆盖（`COORDINATOR_PORT`、`EXECUTOR_PORT`、`ENTRY_A_PORT/B_PORT/C_PORT`）。

### 方式 B：分别独立启动（验证“协调停机也能独立运行”）

先构建：`npm run build`。每个服务都可用命令行参数或环境变量配置（参数优先）：

```bash
# 1) 执行服务（不依赖任何其他进程）
node dist/services/executor.js --port 8200 --data-dir data/executor \
  --rule-seed-dir examples/rules

# 2) 接单入口（可开任意多个，靠 --id 区分；不接协调地址也能跑）
node dist/services/entry.js --id entry-a --port 8101 \
  --data-dir data/entries/entry-a \
  --executor-url http://127.0.0.1:8200 \
  --coordinator-url http://127.0.0.1:8090   # 可选：配了才注册/心跳

# 3) 协调进程（控制面；ENTRY_ENDPOINTS 告知入口地址，逗号分隔 id=url）
ENTRY_ENDPOINTS="entry-a=http://127.0.0.1:8101,entry-b=http://127.0.0.1:8102" \
  node dist/services/coordinator.js --port 8090 --data-dir data/coordinator \
  --executor-url http://127.0.0.1:8200
```

> 即使协调进程从未启动或已停机，入口会用本地 `rules-store/` 中种子（`examples/rules/`）或上次激活的版本接单；执行服务用自己的规则归档校验。入口→执行的转交失败会进入持久化重试队列（每 1.2s 扫描补发），不影响接单。

### 健康检查与缓存核对

```bash
curl -s http://127.0.0.1:8090/health | jq .
curl -s http://127.0.0.1:8200/health | jq .
curl -s http://127.0.0.1:8101/health | jq .
curl -s http://127.0.0.1:8200/admin/cache | jq .
# { "maxCompleteVersions": 2, "loaded": [...], "size": 1, "highWaterMark": 2,
#   "loadCount": n, "evictionCount": n, ... }
```

---

## 5. 值班操作手册（操作说明）

CLI 入口：`npm run cli -- <命令> [参数]`（协调地址用 `--base` 或环境变量 `COORDINATOR_URL`，默认 `http://127.0.0.1:8090`）。以下示例也全部可用 `curl` 调用等价 HTTP 接口。

### 5.1 规则版本样例（`examples/rules/`）

| 版本 | 分支构建级别变化（关键签名） | 制品校验变化 |
|---|---|---|
| `v1` 基线 | main/release/*=L3，develop=L2，feature/*=**L1** | jar/docker=V2，npm=**V1** |
| `v2` 第 1 轮 | feature/* L1→**L2** | jar V2→**V3** |
| `v3` 第 2 轮 | main L3→**L4** | docker-image V2→**V3** |
| `v4` 第 3 轮 | release/* L3→**L4**，develop L2→**L3** | npm V1→**V2** |
| `v5` 回退演练 | feature/* L2→**L4** | jar/docker →**V4** |

规则为不可变 JSON：`build.branches[]` 按数组顺序首条命中（支持 `*` 通配），否则取 `build.defaultLevel`；校验侧 `validation.artifactTypes[]` 同理。

### 5.2 发布一个新规则版本

```bash
npm run cli -- rules:list
npm run cli -- rules:publish examples/rules/rule-v5.json
# 等价: curl -s -X POST localhost:8090/api/rules -d @examples/rules/rule-v5.json
```

发布后规则写入协调进程归档，并自动把完整快照同步到执行服务归档（仅归档，不加载进缓存）。

### 5.3 指定发布入口与批次，创建分批计划

批次文件样例 `examples/plans/release-v2-batches.json`：

```json
{
  "targetVersion": "v2",
  "createdBy": "oncall-zhang",
  "batches": [
    { "id": "b1", "name": "第一批：灰度 entry-a", "entryIds": ["entry-a"] },
    { "id": "b2", "name": "第二批：其余入口", "entryIds": ["entry-b", "entry-c"] }
  ]
}
```

两种创建方式：

```bash
# 方式一：批次文件
npm run cli -- plan:create --target v2 --batches-file examples/plans/release-v2-batches.json --note "12月规则更新"

# 方式二：命令行直接指定批次（可重复 --batch <批次id>=<入口逗号列表>）
npm run cli -- plan:create --target v2 \
  --batch b1=entry-a --batch b2=entry-b,entry-c
```

创建时协调进程会**实时查询每个入口当前启用版本**，记录为该计划的回退基线 `baselines`（例如全为 `v1`）。

### 5.4 逐批放行与查看进度

```bash
npm run cli -- status                      # 入口版本 + 所有计划/批次状态与百分比（可读文本）
npm run cli -- plan:list                   # JSON 列表（含 progress）
npm run cli -- plan:show PLAN-xxxx        # 单个计划详情

npm run cli -- batch:release PLAN-xxxx b1  # 放行指定批次（把目标规则快照激活到批次内入口）
npm run cli -- plan:advance PLAN-xxxx      # 或：自动放行下一个 pending 批次
```

放行某批次后，仅该批次内入口切换版本；其他入口仍启用旧规则。重复放行同一已完成批次返回 `replayed:true`（幂等）。每次放行/暂停/恢复/回退/发布都写入 `GET /api/events` 审计流。

### 5.5 暂停与恢复

```bash
npm run cli -- plan:pause  PLAN-xxxx       # 暂停：后续批次放行返回 409 PLAN_PAUSED
npm run cli -- plan:resume PLAN-xxxx       # 恢复：从第一个未放行批次继续
```

暂停**不影响入口接单**：入口继续按当前已激活版本接单；尚未放行的批次在放行前一直沿用原规则。暂停标记与批次进度持久化在协调进程状态文件中——`kill` 协调进程后重新启动（同样的 `--data-dir`/端口），`plan:show` 会看到 `paused=true` 与原进度，恢复后从原进度继续（`scripts/verify.cjs` 第 5 节自动验证了这一过程）。

### 5.6 回退

```bash
# 发布中回退（部分批次已放行、其余待放行）
npm run cli -- plan:rollback PLAN-xxxx --reason "发现规则问题"

# 全部批次生效后、下一轮计划开始前，同样可以回退
npm run cli -- plan:rollback PLAN-yyyy
```

回退行为：

- 对**实际被本计划激活过**的入口，逐一下发 `baselines[entryId]`（本轮开始前各自启用的版本，可能因入口历史不同而不同）；
- 已放行批次标记 `rolled_back`，未放行批次标记 `cancelled`，计划状态 `rolled_back`；
- 回退后新接单按恢复的基线版本定级；**回退前已接作业的 `ruleVersion` 不变**，其制品仍按接单版本校验；
- 回退/放行都是纯配置下发，**不查询、不等待待制品作业**；
- 保护边界：若存在更晚创建且仍有效的后续发布计划（下一轮已开始/完成），旧计划回退返回 `409 NEXT_ROUND_STARTED`（应回退最新计划）；已回退计划再次回退返回 `409 ALREADY_ROLLED_BACK`。

### 5.7 接单、提交制品、查询两个结果

```bash
# 接单（jobId 建议由上游生成；缺省自动生成。同 jobId 重试永远返回原作业）
curl -s -X POST http://127.0.0.1:8101/api/orders \
  -H 'content-type: application/json' \
  -d @examples/jobs/order-feature.json

# 或 CLI
npm run cli -- order --entry http://127.0.0.1:8101 \
  --job-id SAMPLE-JOB-FEATURE-0001 --branch feature/payment-refund

# 制品类型随后提交 → 入口转交执行服务（携带作业绑定版本）
curl -s -X POST http://127.0.0.1:8101/api/jobs/SAMPLE-JOB-FEATURE-0001/artifact \
  -H 'content-type: application/json' -d @examples/jobs/artifact-jar.json

# 查询入口侧：构建结果 build + 校验结果 validation
npm run cli -- job:get --entry http://127.0.0.1:8101 --job-id SAMPLE-JOB-FEATURE-0001

# 查询执行服务侧校验记录
npm run cli -- execution:get --executor http://127.0.0.1:8200 --job-id SAMPLE-JOB-FEATURE-0001
```

样例作业 `examples/jobs/order-with-artifact.json` 演示接单时直接附带 `artifactType`。

---

## 6. HTTP API 速查

### 协调进程（默认 :8090）

| 方法与路径 | 说明 |
|---|---|
| `GET /health` | 健康、计划数、入口、已归档版本 |
| `POST /api/entries/register` | 入口注册/心跳 `{id,baseUrl,activeVersion}` |
| `GET /api/entries` | 注册表 |
| `GET /api/rules` / `GET /api/rules/:version` | 规则版本列表/完整快照 |
| `POST /api/rules` | 发布规则（body 为 RuleSet，或 `{rule}`），并同步执行服务 |
| `POST /api/plans` | 创建计划 `{targetVersion, createdBy, note, batches:[{id,name,entryIds}]}` |
| `GET /api/plans` / `GET /api/plans/:id` | 列表/详情（含 `progress`、`baselines`） |
| `POST /api/plans/:id/batches/:batchId/release` | 逐批放行（暂停时 409） |
| `POST /api/plans/:id/advance` | 放行下一个 pending 批次 |
| `POST /api/plans/:id/pause` · `/resume` | 暂停/恢复 |
| `POST /api/plans/:id/rollback` | 回退（可带 `{reason}`） |
| `GET /api/events?limit=N` | 审计事件（倒序） |

### 接单入口（每实例一端口）

| 方法与路径 | 说明 |
|---|---|
| `GET /health` | 当前 `activeRuleVersion`、归档版本、作业数、协调连通性、缓存无关 |
| `GET /internal/state` | 供协调进程取当前版本（回退基线） |
| `POST /internal/rules/activate` | 激活版本 `{version, rule}`（rule 为完整快照，可选；本地已有归档时可省略） |
| `POST /api/orders`（或 `/api/jobs`） | 接单 `{jobId?, branch, note?, artifactType?}`；同 jobId 幂等返回原作业（`replay:true`） |
| `GET /api/jobs` · `GET /api/jobs/:id` | 作业列表/详情（含 build、artifact、validation、handoff、history） |
| `POST /api/jobs/:id/artifact` | 提交制品 `{artifactType}`，同步尝试转交执行服务，失败进持久化重试 |

### 执行服务（默认 :8200）

| 方法与路径 | 说明 |
|---|---|
| `GET /health` | 健康 + `cache` 统计 + 归档版本 + 执行记录数 |
| `GET /admin/cache` | **两版上限核对接口**：`maxCompleteVersions=2`、`loaded`、`size`、`highWaterMark`、`loadCount`、`evictionCount` |
| `POST /internal/rules/ingest` | 归档规则快照 `{rule}`（发布流程同步用） |
| `POST /internal/validate`（或 `/api/validate`） | 校验 `{jobId,ruleVersion,artifactType,entryId?}`；同 jobId 幂等 |
| `GET /api/executions` · `GET /api/executions/:jobId` | 校验记录列表/详情 |

错误响应统一为 `{ "error": "<错误码>", "message": "..." }`，常用码：`PLAN_PAUSED(409)`、`PLAN_NOT_ACTIVE(409)`、`NEXT_ROUND_STARTED(409)`、`ALREADY_ROLLED_BACK(409)`、`BATCH_RELEASE_FAILED(502)`、`RULE_VERSION_MISSING(404)`、`JOB_NOT_FOUND(404)`、`ARTIFACT_CONFLICT(409)`。

---

## 7. 关键机制与持久化

### 7.1 版本绑定与“重启接续”

- 接单时 `Job.ruleVersion = EntryState.activeRuleVersion`，此后任何激活/回退都只改入口的当前指针，**不修改已有作业**；
- 作业整记录（含构建结果、制品、校验结果、转交状态、历史）在每次变更后通过「写临时文件 + `rename`」原子落盘到 `<data-dir>/entry-state.json`；
- `jobId` 是幂等键：入口重启后状态仍在，同一 `jobId` 的接单/重试直接返回原记录；执行服务侧按 `jobId` 保存校验记录，重复校验返回 `replayed`；
- 入口→执行的转交若失败（执行服务停机/网络），`Job.handoff.status='pending'` 持久化，后台 worker 每 1.2s 重试；入口重启后同样扫描补发。

### 7.2 两版完整规则缓存上限

- 规则正文按版本存为不可变文件 `<data-dir>/rules-store/<version>.json`（`RuleArchive`），进程启动**不**把全部规则读进内存；
- 执行服务的 `RuleVersionCache(max=2)` 是唯一持有完整 `RuleSet` 对象的工作集，LRU 淘汰；未命中时从磁盘归档加载（因此被淘汰的 v1 仍能为跨三次发布的长周期作业完成校验）；
- 任意时刻 `cache.size ≤ 2`、`highWaterMark ≤ 2` 由实现保证，并通过 `/admin/cache` 与 `scripts/verify.cjs` 的单元+运行时断言双重核对。

### 7.3 协调状态恢复

- `coordinator-state.json` 保存 `entries`、`plans`（含每批次状态/结果、`paused`、`baselines`、`releasedEntryIds`、`rollback`）、`planOrder`、`events`；
- 协调进程重启后原样恢复；放行操作对入口激活是幂等的（重复激活同版本无害），失败批次可重新放行；
- 一键脚本的 pid/日志在 `data/runtime/`；验证脚本使用 `os.tmpdir()` 下的独立目录，互不干扰。

---

## 8. 配置项一览（参数 / 环境变量）

| 服务 | 参数 | 环境变量 | 默认 |
|---|---|---|---|
| 全部 | `--data-dir` | `<SERVICE>_DATA_DIR` | `data/<service>`（入口为 `data/entries/<id>`） |
| 全部 | `--rule-seed-dir` | `RULE_SEED_DIR` | `examples/rules`（相对项目根） |
| coordinator | `--port` | `COORDINATOR_PORT` | 8090 |
| coordinator | `--executor-url` | `EXECUTOR_URL` | `http://127.0.0.1:8200` |
| coordinator | `--entry-endpoints` | `ENTRY_ENDPOINTS` | 无（也可靠入口注册） |
| entry | `--id` | `ENTRY_ID` | `entry-default` |
| entry | `--port` | `ENTRY_PORT` | 8101 |
| entry | `--coordinator-url` | `COORDINATOR_URL` | 无（不注册，独立运行） |
| entry | `--executor-url` | `EXECUTOR_URL` | `http://127.0.0.1:8200` |
| entry | `--initial-rule-version` | `INITIAL_RULE_VERSION` | `v1`（缺失则取归档首个版本） |
| executor | `--port` | `EXECUTOR_PORT` | 8200 |

---

## 9. 故障排查

- **验证失败**：脚本结尾会打印失败项与各服务日志尾部；完整日志也在运行开始时打印的临时目录 `…/build-platform-verify-*/logs/` 下。重跑 `npm run verify` 即可（随机端口，可重复）。
- **端口被占用**：用环境变量/`--port` 换端口；一键集群先 `npm run stop:all`。
- **`npm run verify` 报找不到 tsc**：先执行 `npm install`（验证命令本身会先 `tsc` 构建）。
- **入口连不上协调**：入口日志会提示“协调进程不可达；入口继续独立接单”，属预期降级；协调恢复后 3s 内心跳重新注册。
- **作业一直没有 validation**：查入口日志中的转交错误与 `GET /api/jobs/:id` 的 `handoff.lastError`；确认执行服务地址与规则版本已归档（`GET /admin/cache` 所在进程的 `/health` 含 `archiveVersions`）。worker 会自动重试。
- **想清空演示数据重来**：`npm run stop:all && rm -rf data/runtime`，再 `npm run start:all`。

---

## 10. 需求与实现对照

| 任务要求 | 实现位置 | 验证 |
|---|---|---|
| TS + Node，本地文件持久化 | `src/**`、`src/core/storage.ts` | `npm run build` 严格通过；verify 全程真实进程 |
| 多个接单入口分批更新规则 | coordinator 计划/批次 + entry 激活 | verify 第 5/7 节（3 入口、多批次） |
| 接单按启用版本 + 分支定构建级别 | `entry.ts` 接单、`rules.evaluateBuild` | verify 第 0/2/5/7 节定级断言 |
| 制品交独立执行服务按同版本定校验 | `entry.ts` 转交 + `executor.ts` | verify 第 3/9 节 |
| 两个结果均可查询 | `/api/jobs/:id`、`/api/executions/:id` | verify 第 3/13 节 |
| 重启后同 jobId 重试接续、沿用版本 | `JsonState` 持久化 + jobId 幂等 | verify 第 2 节杀进程重启入口 |
| 指定入口/批次、逐批放行、查看进度 | `POST /api/plans`、`.../release`、`planView.progress`、CLI | verify 第 5 节 + `/tmp` 冒烟 15 项 |
| 暂停期照常接单、未放行批次沿用旧规 | `PLAN_PAUSED` 门控 + 激活指针 | verify 第 5 节 |
| 协调重启恢复进度与暂停、恢复后继续 | `coordinator-state.json` | verify 第 5 节重启协调 |
| 协调停机时入口/执行独立启动 | 规则归档种子、注册可选 | verify 第 6 节独立 pair |
| 发布中回退 + 全量后下一轮前回退 | `rollbackPlan` 基线恢复 | verify 第 8/10 节 |
| 回退后新作业用本轮前规则、旧作业不变 | `baselines` + 作业绑定不可变 | verify 第 8/10 节 |
| 放行/回退不等待待制品作业 | 纯配置下发，无作业等待 | verify 中 <3s 耗时断言 + J_LONG 全程 pending |
| 跨三次连续发布的待制品作业旧版校验 | 不可变版本归档 + 缓存按需重载 | verify 第 7/9 节（v2/v3/v4 后 v1 结果） |
| 执行实例最多两版完整规则、本地可核对 | `RuleVersionCache(2)` + `/admin/cache` | verify 第 0/4/12 节单元+运行时 |
| 自带规则与作业样例、启动与操作说明 | `examples/`、`scripts/start-all.sh`、本 README | 冒烟脚本实测 CLI 全流程 |
| 一条验证命令 80 秒内可读结果 | `npm run verify`（本机约 4–5s，126 断言） | 连续 3 次运行均退出码 0 |
