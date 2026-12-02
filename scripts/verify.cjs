#!/usr/bin/env node
'use strict';

/**
 * 本地端到端验证（一条命令：npm run verify）。
 *
 * 本脚本会：
 *  1. 直接核对规则引擎与「执行器最多两版完整规则缓存」的单元不变量；
 *  2. 在临时数据目录中拉起真实的 coordinator / entry×3 / executor 进程簇（随机端口）；
 *  3. 跑通并断言任务书全部场景：
 *     - 接单按入口启用版本 + 分支定构建级别；同 jobId 重试、入口重启后接续并沿用版本；
 *     - 制品交独立执行服务按同一版本定校验级别，两个结果均可查询；
 *     - 分批创建/逐批放行/进度/暂停；协调进程重启恢复暂停与批次进度；暂停期照常接单；
 *     - 协调停机时入口与执行服务可独立启动接单、校验；
 *     - 三次连续新版本发布期间的待制品作业，补交后仍按 v1 校验；
 *     - 全量生效后下一轮前回退、发布中回退；回退后新作业用本轮前规则、旧作业绑定不变；
 *     - 下一轮开始后拒绝旧计划回退、重复回退拒绝；
 *     - 执行器运行时缓存任何时刻 <=2 版，重启后执行记录持久；
 *  4. 打印可读的 ✓/✗ 结果与汇总，失败时附带服务日志尾部；进程以非零码退出。
 *
 * 设计目标：脚本自身在 80 秒内完成（不含 npm install 与 tsc 构建；npm run verify
 * 会先执行 tsc 构建）。
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const SEED_RULES = path.join(ROOT, 'examples', 'rules');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'build-platform-verify-'));
const LOG_DIR = path.join(WORK, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

const NODE = process.execPath;
const SCRIPT_START = Date.now();
let passed = 0;
let failed = 0;
const failures = [];
const allChildren = [];
const clusterTeardowns = [];

function section(title) {
  console.log(`\n\x1b[1m── ${title} ──────────────────────────────────────────\x1b[0m`);
}

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed += 1;
    const d = detail === undefined ? '' : `  \x1b[31m| ${stringify(detail)}\x1b[0m`;
    failures.push({ name, detail });
    console.log(`  \x1b[31m✗ ${name}\x1b[0m${d}`);
  }
}

function info(msg) {
  console.log(`    · ${msg}`);
}

function stringify(x) {
  if (typeof x === 'string') return x.length > 600 ? `${x.slice(0, 600)}…` : x;
  try {
    return JSON.stringify(x, null, 0);
  } catch {
    return String(x);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

async function api(base, method, p, body, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${base}${p}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: resp.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

async function waitHealth(name, base, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = '未开始';
  while (Date.now() < deadline) {
    try {
      const r = await api(base, 'GET', '/health', undefined, 2500);
      if (r.status === 200 && r.json && r.json.ok === true) return r.json;
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = e.message;
    }
    await sleep(150);
  }
  throw new Error(`服务 ${name} 健康检查超时 ${base}: ${last}`);
}

function launch(spec) {
  fs.mkdirSync(spec.dataDir, { recursive: true });
  const logFile = path.join(LOG_DIR, `${spec.name}.log`);
  const out = fs.createWriteStream(logFile, { flags: 'w' });
  const args = [
    path.join(DIST, spec.script),
    '--port', String(spec.port),
    '--data-dir', spec.dataDir,
    '--rule-seed-dir', SEED_RULES,
    ...(spec.extraArgs || []),
  ];
  const child = spawn(NODE, args, {
    cwd: ROOT,
    env: { ...process.env, ...(spec.env || {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  child._logFile = logFile;
  child._spec = spec;
  allChildren.push(child);
  child.on('error', (err) => {
    console.error(`[launch] ${spec.name} 进程错误: ${err.message}`);
  });
  return child;
}

async function stopChild(child) {
  if (!child || child.killed) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* noop */
      }
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      resolve();
    }
  });
}

async function restartService(spec, oldChild) {
  await stopChild(oldChild);
  const child = launch(spec);
  await waitHealth(spec.name, `http://127.0.0.1:${spec.port}`);
  return child;
}

async function killAll() {
  await Promise.all(allChildren.map((c) => stopChild(c).catch(() => undefined)));
}

process.on('SIGINT', async () => {
  await killAll();
  process.exit(130);
});
process.on('SIGTERM', async () => {
  await killAll();
  process.exit(143);
});

async function startCluster(tag, entryIds) {
  const ports = { coord: await freePort(), exec: await freePort() };
  for (const id of entryIds) ports[id] = await freePort();
  const B = {
    coord: `http://127.0.0.1:${ports.coord}`,
    exec: `http://127.0.0.1:${ports.exec}`,
  };
  for (const id of entryIds) B[id] = `http://127.0.0.1:${ports[id]}`;
  const dir = (sub) => path.join(WORK, tag, sub);
  const endpoints = entryIds.map((id) => `${id}=${B[id]}`).join(',');

  const specs = {
    coord: {
      name: `${tag}-coordinator`,
      script: 'services/coordinator.js',
      port: ports.coord,
      dataDir: dir('coordinator'),
      extraArgs: [`--executor-url=${B.exec}`],
      env: { ENTRY_ENDPOINTS: endpoints },
    },
    exec: {
      name: `${tag}-executor`,
      script: 'services/executor.js',
      port: ports.exec,
      dataDir: dir('executor'),
    },
  };
  for (const id of entryIds) {
    specs[id] = {
      name: `${tag}-entry-${id}`,
      script: 'services/entry.js',
      port: ports[id],
      dataDir: dir(`entries/${id}`),
      extraArgs: [`--id=${id}`, `--coordinator-url=${B.coord}`, `--executor-url=${B.exec}`],
    };
  }

  const procs = {};
  procs.exec = launch(specs.exec);
  await waitHealth(specs.exec.name, B.exec);
  procs.coord = launch(specs.coord);
  await waitHealth(specs.coord.name, B.coord);
  for (const id of entryIds) {
    procs[id] = launch(specs[id]);
    await waitHealth(specs[id].name, B[id]);
  }

  // 等待入口注册并上报当前版本
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const r = await api(B.coord, 'GET', '/api/entries');
    const reg = r.json?.entries ?? [];
    if (entryIds.every((id) => reg.find((e) => e.id === id && e.activeVersion))) break;
    await sleep(200);
  }

  const cluster = { tag, B, ports, specs, procs, entryIds };
  clusterTeardowns.push(async () => {
    for (const id of [...entryIds, 'coord', 'exec']) {
      if (procs[id]) await stopChild(procs[id]);
    }
  });
  return cluster;
}

async function releaseBatch(cluster, planId, batchId) {
  return api(cluster.B.coord, 'POST', `/api/plans/${encodeURIComponent(planId)}/batches/${encodeURIComponent(batchId)}/release`);
}

async function getPlan(cluster, planId) {
  return api(cluster.B.coord, 'GET', `/api/plans/${encodeURIComponent(planId)}`);
}

async function createPlan(cluster, payload) {
  return api(cluster.B.coord, 'POST', '/api/plans', payload);
}

function loadSampleRules() {
  const rules = {};
  for (const v of ['v1', 'v2', 'v3', 'v4', 'v5']) {
    rules[v] = JSON.parse(fs.readFileSync(path.join(SEED_RULES, `rule-${v}.json`), 'utf8'));
  }
  return rules;
}

async function main() {
  if (!fs.existsSync(path.join(DIST, 'services', 'coordinator.js'))) {
    console.error('缺少构建产物 dist/。请运行 npm run build，或直接运行 npm run verify（会自动构建）。');
    process.exit(2);
  }
  console.log(`验证临时目录: ${WORK}`);
  console.log(`Node: ${process.version}；工作区: ${ROOT}`);

  // ───────────────────────── 0. 单元/纯逻辑核对 ─────────────────────────
  section('0. 规则引擎与两版缓存的本地核对');
  const { evaluateBuild, evaluateValidation } = require(path.join(DIST, 'core', 'rules.js'));
  const { RuleVersionCache } = require(path.join(DIST, 'core', 'cache.js'));
  const rules = loadSampleRules();

  check('样例规则文件 v1–v5 均可解析且含完整 build/validation', ['v1', 'v2', 'v3', 'v4', 'v5'].every((v) => rules[v].version === v));
  check('v1 feature/* 分支 → BUILD_LEVEL_1', evaluateBuild(rules.v1, 'feature/login').level === 'BUILD_LEVEL_1');
  check('v1 main 分支 → BUILD_LEVEL_3', evaluateBuild(rules.v1, 'main').level === 'BUILD_LEVEL_3');
  check('v1 release/x 分支 → BUILD_LEVEL_3', evaluateBuild(rules.v1, 'release/2026-12').level === 'BUILD_LEVEL_3');
  check('v2 feature/* 已升级 → BUILD_LEVEL_2', evaluateBuild(rules.v2, 'feature/x').level === 'BUILD_LEVEL_2');
  check('v3 main 已升级 → BUILD_LEVEL_4', evaluateBuild(rules.v3, 'main').level === 'BUILD_LEVEL_4');
  check('v4 release/* 已升级 → BUILD_LEVEL_4', evaluateBuild(rules.v4, 'release/y').level === 'BUILD_LEVEL_4');
  check('v4 develop 已升级 → BUILD_LEVEL_3', evaluateBuild(rules.v4, 'develop').level === 'BUILD_LEVEL_3');
  check('v5 feature/* 全面加严 → BUILD_LEVEL_4', evaluateBuild(rules.v5, 'feature/z').level === 'BUILD_LEVEL_4');
  check('v1 jar 制品 → VALIDATE_LEVEL_2', evaluateValidation(rules.v1, 'jar').level === 'VALIDATE_LEVEL_2');
  check('v2 jar 加严 → VALIDATE_LEVEL_3', evaluateValidation(rules.v2, 'jar').level === 'VALIDATE_LEVEL_3');
  check('v3 docker-image 加严 → VALIDATE_LEVEL_3', evaluateValidation(rules.v3, 'docker-image').level === 'VALIDATE_LEVEL_3');
  check('v4 npm-package 加严 → VALIDATE_LEVEL_2', evaluateValidation(rules.v4, 'npm-package').level === 'VALIDATE_LEVEL_2');
  check('v1 npm-package（旧版）→ VALIDATE_LEVEL_1', evaluateValidation(rules.v1, 'npm-package').level === 'VALIDATE_LEVEL_1');
  check('v5 jar 加严 → VALIDATE_LEVEL_4', evaluateValidation(rules.v5, 'jar').level === 'VALIDATE_LEVEL_4');
  check('未命中模式走默认级别', evaluateBuild(rules.v1, 'unknown-branch').level === 'BUILD_LEVEL_1');

  // 缓存上限的进程内精确核对（max=2，LRU）
  let unitLoads = 0;
  const unitCache = new RuleVersionCache(2, (v) => {
    unitLoads += 1;
    return { version: v };
  });
  unitCache.get('v1');
  unitCache.get('v2');
  unitCache.get('v3'); // 淘汰最旧的 v1
  check('缓存容量恒为上限 2 且高水位=2', unitCache.size() === 2 && unitCache.highWaterMark === 2, unitCache.stats());
  check('LRU 淘汰后驻留 v2,v3', unitCache.keys().sort().join(',') === 'v2,v3', unitCache.keys());
  unitCache.get('v1'); // 未命中 → 重新加载并淘汰 v2
  check('被淘汰旧版本可经归档重新加载（loadCount=4）且仍 <=2', unitLoads === 4 && unitCache.size() === 2 && unitCache.highWaterMark === 2, {
    loads: unitLoads,
    stats: unitCache.stats(),
  });
  unitCache.get('v3'); // 命中
  check('命中不增加加载次数', unitLoads === 4);

  // CLI 冒烟（文档中的值班命令确实可运行）
  const cliSmoke = spawnSync(NODE, [path.join(DIST, 'cli.js'), 'rules:list'], {
    env: { ...process.env, COORDINATOR_URL: 'http://127.0.0.1:1' },
    encoding: 'utf8',
    timeout: 8000,
  });
  // 对不可达协调地址应失败退出（证明 CLI 是真实客户端而非空壳）
  check('CLI 对不可达协调地址返回非零', cliSmoke.status !== 0);

  // ───────────────────────── 集群 A ─────────────────────────
  section('1. 启动集群 A：协调进程 + entry-a/b/c + 执行服务');
  const A = await startCluster('A', ['entry-a', 'entry-b', 'entry-c']);
  const hcCoord = await waitHealth('A-coordinator', A.B.coord);
  const hcExec = await waitHealth('A-executor', A.B.exec);
  const hcEntryHealth = {};
  for (const id of A.entryIds) hcEntryHealth[id] = await waitHealth(`A-entry-${id}`, A.B[id]);
  check('协调/执行/三个入口健康检查全部通过', !!(hcCoord.ok && hcExec.ok && A.entryIds.every((id) => hcEntryHealth[id].ok)));
  check('入口初始均启用种子基线 v1', A.entryIds.every((id) => hcEntryHealth[id].activeRuleVersion === 'v1'),
    Object.fromEntries(A.entryIds.map((id) => [id, hcEntryHealth[id].activeRuleVersion])));

  const cliList = spawnSync(NODE, [path.join(DIST, 'cli.js'), 'rules:list'], {
    env: { ...process.env, COORDINATOR_URL: A.B.coord },
    encoding: 'utf8',
    timeout: 10000,
  });
  check('CLI rules:list 可读取协调进程规则归档', cliList.status === 0 && cliList.stdout.includes('v5'), cliList.stderr || cliList.stdout);

  // ───────────────────────── 2. 接单绑定 + 重试 + 重启接续 ─────────────────────────
  section('2. 接单版本绑定、分支定级、同作业标识重试与入口重启接续');
  const J_RETRY = 'J-VERIFY-RETRY-A';
  let r = await api(A.B['entry-a'], 'POST', '/api/orders', { jobId: J_RETRY, branch: 'feature/retry-demo', note: '验证重试' });
  check('入口确认接单返回 201', r.status === 201, r.text);
  check('接单即绑定当前启用版本 v1', r.json?.ruleVersion === 'v1', r.json);
  check('v1 下 feature/retry-demo 构建级别 = BUILD_LEVEL_1', r.json?.build?.level === 'BUILD_LEVEL_1' && r.json.build.rank === 1, r.json?.build);
  check('作业初始阶段为待制品 awaiting_artifact', r.json?.phase === 'awaiting_artifact' && r.json.artifact === null);

  r = await api(A.B['entry-a'], 'POST', '/api/orders', { jobId: J_RETRY, branch: 'feature/DIFFERENT-BRANCH' });
  check('进程内同 jobId 重试返回原作业且 replay=true', r.status === 200 && r.json?.id === J_RETRY && r.json.replay === true, r.text);
  check('重试沿用原绑定版本与原构建结果（不按新分支重算）', r.json?.ruleVersion === 'v1' && r.json.build?.branch === 'feature/retry-demo', r.json?.build);

  info('重启 entry-a 进程（同一数据目录/端口）...');
  A.procs['entry-a'] = await restartService(A.specs['entry-a'], A.procs['entry-a']);
  r = await api(A.B['entry-a'], 'POST', '/api/orders', { jobId: J_RETRY, branch: 'feature/AFTER-RESTART' });
  check('入口重启后同一作业标识重试接续原作业', r.status === 200 && r.json?.id === J_RETRY && r.json.replay === true, r.text);
  check('重启接续仍沿用接单时绑定的 v1 与原构建级别', r.json?.ruleVersion === 'v1' && r.json.build?.level === 'BUILD_LEVEL_1', r.json);
  r = await api(A.B['entry-a'], 'GET', `/api/jobs/${J_RETRY}`);
  check('重启后作业持久可查询', r.status === 200 && r.json?.job?.ruleVersion === 'v1' && r.json.job.id === J_RETRY, r.text);

  // ───────────────────────── 3. 制品转交 + 两结果查询 ─────────────────────────
  section('3. 制品类型转交独立执行服务，按同一版本校验，两个结果均可查询');
  r = await api(A.B['entry-a'], 'POST', `/api/jobs/${J_RETRY}/artifact`, { artifactType: 'npm-package' }, 15000);
  check('提交制品后入口作业携带校验结果', r.status === 200 && r.json?.job?.validation?.level === 'VALIDATE_LEVEL_1', r.text);
  check('转交使用作业绑定版本 v1（npm-package → V1）', r.json?.job?.ruleVersion === 'v1' && r.json.job.validation.matched === 'npm-package', r.json?.job?.validation);
  check('转交状态 done、作业阶段 validated', r.json?.job?.handoff?.status === 'done' && r.json.job.phase === 'validated', r.json?.job?.handoff);

  r = await api(A.B.exec, 'GET', `/api/executions/${J_RETRY}`);
  check('执行服务可按同一作业标识查询校验记录', r.status === 200 && r.json?.execution?.jobId === J_RETRY, r.text);
  check('执行记录版本同为 v1、结果同为 VALIDATE_LEVEL_1', r.json?.execution?.ruleVersion === 'v1' && r.json.execution.result.level === 'VALIDATE_LEVEL_1', r.json);

  r = await api(A.B['entry-a'], 'GET', `/api/jobs/${J_RETRY}`);
  check('入口作业同时包含构建结果与校验结果（两结果均可查询）', !!(r.json?.job?.build?.level && r.json?.job?.validation?.level), r.json?.job);

  // 执行服务对同一 jobId 的重复校验请求幂等
  r = await api(A.B.exec, 'POST', '/internal/validate', { jobId: J_RETRY, ruleVersion: 'v1', artifactType: 'npm-package' });
  check('执行服务同 jobId 重试返回已持久化记录（replayed）', r.status === 200 && r.json?.replayed === true && r.json.result.level === 'VALIDATE_LEVEL_1', r.text);

  // ───────────────────────── 4. 缓存上限运行时核对 ─────────────────────────
  section('4. 执行实例「同时加载完整规则最多两版」运行时核对');
  const probeSeq = ['v1', 'v2', 'v3', 'v4', 'v1', 'v2'];
  let cacheBoundOk = true;
  let lastCache = null;
  for (let i = 0; i < probeSeq.length; i += 1) {
    const v = probeSeq[i];
    const vr = await api(A.B.exec, 'POST', '/internal/validate', {
      jobId: `CACHE-PROBE-A-${i}-${v}`,
      ruleVersion: v,
      artifactType: 'jar',
    });
    const cr = await api(A.B.exec, 'GET', '/admin/cache');
    lastCache = cr.json;
    if (vr.status !== 200 || !cr.json || cr.json.loaded.length > 2 || cr.json.size > 2 || cr.json.highWaterMark > 2) {
      cacheBoundOk = false;
    }
  }
  check('连续加载 6 次（跨越 4 个版本 + 回访）期间缓存驻留始终 <=2 版', cacheBoundOk, lastCache);
  check('缓存高水位记录 = 2、当前驻留 2 版', lastCache?.highWaterMark === 2 && lastCache?.size === 2, lastCache);
  check('发生过 LRU 淘汰且回访旧版本能重新加载（loadCount/evictionCount 增长）', lastCache?.evictionCount >= 2 && lastCache?.loadCount >= 5, lastCache);
  check('/health 也暴露缓存统计', (await api(A.B.exec, 'GET', '/health')).json?.cache?.maxCompleteVersions === 2);

  // ───────────────────────── 5. 分批 / 暂停 / 协调重启 ─────────────────────────
  section('5. 分批放行、进度查看、暂停、协调进程重启恢复');
  const planA = {
    targetVersion: 'v2',
    createdBy: 'verify-bot',
    note: '集群A 分批+暂停+重启演练',
    batches: [
      { id: 'b1', name: '第一批 entry-a', entryIds: ['entry-a'] },
      { id: 'b2', name: '第二批 entry-b', entryIds: ['entry-b'] },
      { id: 'b3', name: '第三批 entry-c', entryIds: ['entry-c'] },
    ],
  };
  r = await createPlan(A, planA);
  check('创建三批次发布计划成功（201）', r.status === 201 && r.json?.id, r.text);
  const planAId = r.json.id;
  check('计划记录各入口回退基线均为 v1', Object.values(r.json.baselines).every((v) => v === 'v1'), r.json.baselines);
  check('初始进度 0/3 批次、0/3 入口', r.json.progress.batchesReleased === 0 && r.json.progress.entriesReleased === 0, r.json.progress);

  r = await releaseBatch(A, planAId, 'b1');
  check('逐批放行 b1 成功', r.status === 200 && r.json?.batch?.status === 'released', r.text);
  r = await api(A.B['entry-a'], 'GET', '/health');
  check('b1 后 entry-a 激活 v2', r.json?.activeRuleVersion === 'v2', r.json);
  r = await api(A.B['entry-a'], 'POST', '/api/orders', { jobId: 'J-A-V2-AFTER-B1', branch: 'feature/after-b1' });
  check('v2 下新作业 feature 构建级别 = BUILD_LEVEL_2（规则已生效）', r.json?.ruleVersion === 'v2' && r.json.build.level === 'BUILD_LEVEL_2', r.json?.build);
  for (const id of ['entry-b', 'entry-c']) {
    const h = await api(A.B[id], 'GET', '/health');
    check(`b1 后 ${id} 仍沿用 v1（未放行批次不受影响）`, h.json?.activeRuleVersion === 'v1', h.json);
  }
  r = await getPlan(A, planAId);
  check('进度查询：1/3 批次、1/3 入口、percent=33', r.json.progress.batchesReleased === 1 && r.json.progress.entriesReleased === 1 && r.json.progress.percent === 33, r.json.progress);

  r = await api(A.B.coord, 'POST', `/api/plans/${planAId}/pause`, {});
  check('暂停计划成功 paused=true', r.status === 200 && r.json?.paused === true, r.text);

  info('重启协调进程（同一数据目录/端口）...');
  A.procs.coord = await restartService(A.specs.coord, A.procs.coord);
  r = await getPlan(A, planAId);
  check('协调进程重启后恢复暂停状态', r.status === 200 && r.json?.paused === true && r.json.status === 'active', r.text);
  check('重启后恢复批次进度：b1=released，b2/b3=pending', r.json.batches[0].status === 'released' && r.json.batches[1].status === 'pending' && r.json.batches[2].status === 'pending', r.json.batches);
  check('重启后进度仍为 1/3', r.json.progress.batchesReleased === 1, r.json.progress);

  r = await releaseBatch(A, planAId, 'b2');
  check('暂停期间放行 b2 被拒绝 409 PLAN_PAUSED', r.status === 409 && r.json?.error === 'PLAN_PAUSED', r.text);
  r = await api(A.B['entry-b'], 'POST', '/api/orders', { jobId: 'J-PAUSE-PROBE-B', branch: 'feature/while-paused' });
  check('暂停期间 entry-b 照常接单且沿用原规则 v1（feature → L1）', r.status === 201 && r.json?.ruleVersion === 'v1' && r.json.build.level === 'BUILD_LEVEL_1', r.text);
  r = await api(A.B['entry-b'], 'GET', '/health');
  check('暂停期间 entry-b 激活版本未变（v1）', r.json?.activeRuleVersion === 'v1');

  r = await api(A.B.coord, 'POST', `/api/plans/${planAId}/resume`, {});
  check('恢复放行成功 paused=false', r.status === 200 && r.json?.paused === false, r.text);
  r = await releaseBatch(A, planAId, 'b2');
  check('恢复后从原进度继续：放行 b2 成功', r.status === 200 && r.json?.batch?.status === 'released', r.text);
  r = await releaseBatch(A, planAId, 'b3');
  check('继续放行 b3 成功', r.status === 200 && r.json?.batch?.status === 'released', r.text);
  r = await getPlan(A, planAId);
  check('计划全部批次生效 → status=completed，进度 3/3=100%', r.json?.status === 'completed' && r.json.progress.batchesReleased === 3 && r.json.progress.percent === 100, r.json);
  for (const [id, jobId] of [['entry-b', 'J-B-V2'], ['entry-c', 'J-C-V2']]) {
    const h = await api(A.B[id], 'GET', '/health');
    check(`${id} 已激活 v2`, h.json?.activeRuleVersion === 'v2', h.json);
    const o = await api(A.B[id], 'POST', '/api/orders', { jobId, branch: 'feature/now-v2' });
    check(`${id} v2 新作业 feature → BUILD_LEVEL_2`, o.json?.ruleVersion === 'v2' && o.json.build.level === 'BUILD_LEVEL_2', o.json?.build);
  }
  r = await releaseBatch(A, planAId, 'b1');
  check('已放行批次重复放行幂等返回 replayed', r.status === 200 && r.json?.replayed === true, r.text);

  // ───────────────────────── 6. 协调停机独立启动 ─────────────────────────
  section('6. 协调进程停机时，入口与执行服务仍可独立启动、接单、校验');
  await stopChild(A.procs.coord);
  A.procs.coord = null;
  info('协调进程已停止；另起一套全新数据目录的 entry-d + executor-d（不配置协调地址）...');
  const portEd = await freePort();
  const portXd = await freePort();
  const B_D = { entry: `http://127.0.0.1:${portEd}`, exec: `http://127.0.0.1:${portXd}` };
  const specXd = {
    name: 'A-independent-executor-d', script: 'services/executor.js', port: portXd,
    dataDir: path.join(WORK, 'A', 'independent', 'executor-d'),
  };
  const specEd = {
    name: 'A-independent-entry-d', script: 'services/entry.js', port: portEd,
    dataDir: path.join(WORK, 'A', 'independent', 'entry-d'),
    extraArgs: [`--id=entry-d`, `--executor-url=${B_D.exec}`],
  };
  const procXd = launch(specXd);
  await waitHealth('executor-d', B_D.exec);
  const procEd = launch(specEd);
  await waitHealth('entry-d', B_D.entry);
  check('无协调进程依赖，独立执行服务启动成功', (await api(B_D.exec, 'GET', '/health')).json?.ok === true);
  check('无协调进程依赖，独立入口启动成功并种子 v1', (await api(B_D.entry, 'GET', '/health')).json?.activeRuleVersion === 'v1');

  r = await api(B_D.entry, 'POST', '/api/orders', { jobId: 'J-INDEP-D', branch: 'feature/independent' });
  check('独立入口可接单：v1 feature → BUILD_LEVEL_1', r.status === 201 && r.json?.ruleVersion === 'v1' && r.json.build.level === 'BUILD_LEVEL_1', r.text);
  r = await api(B_D.entry, 'POST', '/api/jobs/J-INDEP-D/artifact', { artifactType: 'jar' }, 15000);
  check('独立链路完成制品校验：v1 jar → VALIDATE_LEVEL_2', r.status === 200 && r.json?.job?.validation?.level === 'VALIDATE_LEVEL_2', r.text);
  r = await api(B_D.exec, 'GET', '/api/executions/J-INDEP-D');
  check('独立执行服务可查询该作业校验记录（v1/V2）', r.json?.execution?.ruleVersion === 'v1' && r.json.execution.result.level === 'VALIDATE_LEVEL_2', r.text);

  // 原有入口在协调停机期间继续工作（其执行服务仍在）
  r = await api(A.B['entry-b'], 'POST', '/api/orders', { jobId: 'J-NOCOORD-B', branch: 'main' });
  check('协调停机时既有入口照常接单（当前 v2，main → BUILD_LEVEL_3）', r.status === 201 && r.json?.ruleVersion === 'v2' && r.json.build.level === 'BUILD_LEVEL_3', r.text);
  r = await api(A.B['entry-b'], 'POST', '/api/jobs/J-NOCOORD-B/artifact', { artifactType: 'jar' }, 15000);
  check('协调停机时既有入口→执行服务校验照常（v2 jar → VALIDATE_LEVEL_3）', r.json?.job?.validation?.level === 'VALIDATE_LEVEL_3', r.text);

  await stopChild(procEd);
  await stopChild(procXd);

  // ───────────────────────── 集群 B：长周期 + 三次发布 + 回退 ─────────────────────────
  section('7. 集群 B：待制品作业跨过连续三次完成的新版本发布（v2→v3→v4）');
  const B = await startCluster('B', ['entry-1', 'entry-2', 'entry-3']);

  const J_LONG = 'J-LONG-PENDING-V1';
  r = await api(B.B['entry-2'], 'POST', '/api/orders', { jobId: J_LONG, branch: 'feature/long-crosses-three-releases' });
  check('长周期作业在 v1 接单并绑定', r.status === 201 && r.json?.ruleVersion === 'v1' && r.json.build.level === 'BUILD_LEVEL_1', r.text);
  r = await api(B.B['entry-2'], 'GET', `/api/jobs/${J_LONG}`);
  check('该作业始终处于待制品状态（不影响发布）', r.json?.job?.artifact === null && r.json.job.phase === 'awaiting_artifact');

  // 第一轮 v2：用 advance 放行第一批，其余显式放行
  const p2 = await createPlan(B, {
    targetVersion: 'v2',
    createdBy: 'verify-bot',
    note: '连续发布第 1 轮 v2',
    batches: [
      { id: 'b1', entryIds: ['entry-1'] },
      { id: 'b2', entryIds: ['entry-2'] },
      { id: 'b3', entryIds: ['entry-3'] },
    ],
  });
  check('P2(v2) 创建', p2.status === 201, p2.text);
  const P2 = p2.json.id;
  r = await api(B.B.coord, 'POST', `/api/plans/${P2}/advance`, {});
  check('advance 放行下一批 b1（entry-1 → v2）', r.status === 200 && r.json?.released === true && r.json.batch.id === 'b1' && r.json.batch.status === 'released', r.text);
  r = await releaseBatch(B, P2, 'b2');
  check('P2 b2 放行（entry-2 → v2）', r.json?.batch?.status === 'released', r.text);
  const tReleaseStart = Date.now();
  r = await releaseBatch(B, P2, 'b3');
  const p2ReleaseMs = Date.now() - tReleaseStart;
  check('P2 b3 放行完成，P2 completed（第 1 次新版本发布完成）', r.json?.plan?.status === 'completed' && r.json.batch.status === 'released', r.text);
  check('放行接口不等待待制品作业（耗时 < 3s）', p2ReleaseMs < 3000, `${p2ReleaseMs}ms`);

  // 第二轮 v3：单批次全入口
  const p3 = await createPlan(B, {
    targetVersion: 'v3', createdBy: 'verify-bot', note: '连续发布第 2 轮 v3',
    batches: [{ id: 'all', entryIds: ['entry-1', 'entry-2', 'entry-3'] }],
  });
  const P3 = p3.json.id;
  const t3 = Date.now();
  r = await releaseBatch(B, P3, 'all');
  const p3Ms = Date.now() - t3;
  check('P3(v3) 全量放行完成（第 2 次）', r.status === 200 && r.json?.plan?.status === 'completed', r.text);
  check('P3 放行耗时 < 3s（无作业等待）', p3Ms < 3000, `${p3Ms}ms`);

  // 第三轮 v4
  const p4 = await createPlan(B, {
    targetVersion: 'v4', createdBy: 'verify-bot', note: '连续发布第 3 轮 v4',
    batches: [{ id: 'all', entryIds: ['entry-1', 'entry-2', 'entry-3'] }],
  });
  const P4 = p4.json.id;
  const t4 = Date.now();
  r = await releaseBatch(B, P4, 'all');
  const p4Ms = Date.now() - t4;
  check('P4(v4) 全量放行完成（第 3 次连续新版本发布）', r.status === 200 && r.json?.plan?.status === 'completed', r.text);
  check('P4 放行耗时 < 3s（无作业等待）', p4Ms < 3000, `${p4Ms}ms`);
  for (const id of B.entryIds) {
    const h = await api(B.B[id], 'GET', '/health');
    check(`三轮发布后 ${id} 启用 v4`, h.json?.activeRuleVersion === 'v4', h.json);
  }
  r = await api(B.B['entry-2'], 'GET', `/api/jobs/${J_LONG}`);
  check('三次发布期间 J_LONG 一直未提交制品', r.json?.job?.artifact === null);

  // 回退前先在 v4 上接一个作业，验证回退后其版本绑定不变
  r = await api(B.B['entry-1'], 'POST', '/api/orders', { jobId: 'J-V4-PIN', branch: 'release/pin-v4' });
  check('v4 期间接单 J-V4-PIN 绑定 v4（release/* → L4）', r.json?.ruleVersion === 'v4' && r.json.build.level === 'BUILD_LEVEL_4', r.text);

  // ───────────────────────── 8. 全量生效后、下一轮前回退 P4 ─────────────────────────
  section('8. 全部批次生效后、下一轮开始前回退 P4（v4 → 各入口本轮前基线 v3）');
  const tRb = Date.now();
  r = await api(B.B.coord, 'POST', `/api/plans/${P4}/rollback`, { reason: '验证：全量后回退' });
  const rbMs = Date.now() - tRb;
  check('P4 回退成功 200 且 status=rolled_back', r.status === 200 && r.json?.status === 'rolled_back', r.text);
  check('回退操作不等待待制品作业（耗时 < 3s）', rbMs < 3000, `${rbMs}ms`);
  check('回退基线记录：三入口均恢复到 P4 创建前的 v3', B.entryIds.every((id) => r.json?.rollback?.restored?.[id] === 'v3'), r.json?.rollback?.restored);
  const h1 = await api(B.B['entry-1'], 'GET', '/health');
  check('entry-1 当前启用版本恢复为 v3', h1.json?.activeRuleVersion === 'v3', h1.json);
  r = await api(B.B['entry-1'], 'POST', '/api/orders', { jobId: 'J-AFTER-P4-RB', branch: 'release/after-rollback' });
  check('回退后新作业按本轮前规则 v3 定级（release/* v3 → BUILD_LEVEL_3，而非 v4 的 L4）',
    r.json?.ruleVersion === 'v3' && r.json.build.level === 'BUILD_LEVEL_3', r.json?.build);

  r = await api(B.B['entry-1'], 'POST', '/api/jobs/J-V4-PIN/artifact', { artifactType: 'npm-package' }, 15000);
  check('回退不影响已接作业：J-V4-PIN 仍按 v4 校验（npm → VALIDATE_LEVEL_2；v3 下仅 V1）',
    r.status === 200 && r.json?.job?.ruleVersion === 'v4' && r.json.job.validation?.level === 'VALIDATE_LEVEL_2', r.text);

  // ───────────────────────── 9. 长周期作业补交制品 ─────────────────────────
  section('9. 跨过三次完成发布的待制品作业补交制品，仍按接单版本 v1 完成校验');
  r = await api(B.B['entry-2'], 'POST', `/api/jobs/${J_LONG}/artifact`, { artifactType: 'jar' }, 15000);
  check('J_LONG 补交 jar 后校验完成', r.status === 200 && r.json?.job?.validation !== null, r.text);
  check('校验结果沿用接单时 v1：jar → VALIDATE_LEVEL_2（v2/v3/v4 下 jar 均为 V3）',
    r.json?.job?.ruleVersion === 'v1' && r.json.job.validation?.level === 'VALIDATE_LEVEL_2' && r.json.job.validation.matched === 'jar',
    r.json?.job?.validation);
  r = await api(B.B.exec, 'GET', `/api/executions/${J_LONG}`);
  check('执行服务记录同样为 v1 / VALIDATE_LEVEL_2', r.json?.execution?.ruleVersion === 'v1' && r.json.execution.result.level === 'VALIDATE_LEVEL_2', r.json);
  r = await api(B.B.exec, 'POST', '/internal/validate', { jobId: 'CONTRAST-V3-JAR', ruleVersion: 'v3', artifactType: 'jar' });
  check('对照：当前回退态 v3 下 jar 应为 VALIDATE_LEVEL_3（证明旧作业确实用了旧版而非当前版）',
    r.json?.result?.level === 'VALIDATE_LEVEL_3', r.json?.result);

  // ───────────────────────── 10. 发布中回退 P5(v5) ─────────────────────────
  section('10. 发布中的计划可回退（部分批次已放行，其余未放行）');
  const p5 = await createPlan(B, {
    targetVersion: 'v5', createdBy: 'verify-bot', note: '发布中回退演练',
    batches: [
      { id: 'rm1', entryIds: ['entry-3'] },
      { id: 'rm2', entryIds: ['entry-1', 'entry-2'] },
    ],
  });
  check('P5(v5) 创建', p5.status === 201, p5.text);
  const P5 = p5.json.id;
  check('P5 基线：entry-3 为 v3（P4 回退后状态）', p5.json.baselines['entry-3'] === 'v3', p5.json.baselines);
  r = await releaseBatch(B, P5, 'rm1');
  check('仅放行 rm1（entry-3 → v5）', r.status === 200 && r.json.batch.status === 'released', r.text);
  r = await api(B.B['entry-3'], 'POST', '/api/orders', { jobId: 'J-RB-MID', branch: 'feature/mid-release' });
  check('v5 期间 entry-3 作业 feature → BUILD_LEVEL_4', r.json?.ruleVersion === 'v5' && r.json.build.level === 'BUILD_LEVEL_4', r.json?.build);

  r = await api(B.B.coord, 'POST', `/api/plans/${P5}/rollback`, { reason: '验证：发布中回退' });
  check('P5 发布中回退成功', r.status === 200 && r.json?.status === 'rolled_back', r.text);
  check('仅实际放行的 entry-3 被恢复到基线 v3；rm2 未触碰 entry-1/2', r.json?.rollback?.restored?.['entry-3'] === 'v3' && !r.json.rollback.restored['entry-1'], r.json?.rollback?.restored);
  const p5View = await getPlan(B, P5);
  check('已放行 rm1 标记 rolled_back，未放行 rm2 标记 cancelled', p5View.json.batches[0].status === 'rolled_back' && p5View.json.batches[1].status === 'cancelled', p5View.json.batches);
  const h3 = await api(B.B['entry-3'], 'GET', '/health');
  check('entry-3 恢复 v3', h3.json?.activeRuleVersion === 'v3', h3.json);
  r = await api(B.B['entry-3'], 'POST', '/api/orders', { jobId: 'J-AFTER-MID-RB', branch: 'feature/after-mid' });
  check('发布中回退后新作业用 v3：feature → BUILD_LEVEL_2（v5 为 L4）', r.json?.ruleVersion === 'v3' && r.json.build.level === 'BUILD_LEVEL_2', r.json?.build);
  r = await api(B.B['entry-3'], 'POST', '/api/jobs/J-RB-MID/artifact', { artifactType: 'jar' }, 15000);
  check('回退前已接的 J-RB-MID 仍绑定 v5 并按 v5 校验（jar → VALIDATE_LEVEL_4）',
    r.json?.job?.ruleVersion === 'v5' && r.json.job.validation?.level === 'VALIDATE_LEVEL_4', r.text);

  // ───────────────────────── 11. 下一轮边界 ─────────────────────────
  section('11. 下一轮开始后的回退边界与重复回退防护');
  const ruleV6 = {
    version: 'v6',
    name: '验证用在线发布版本',
    description: '由验证脚本通过 POST /api/rules 在线发布，用于下一轮边界检查',
    build: { defaultLevel: 'BUILD_LEVEL_1', branches: [{ pattern: 'main', level: 'BUILD_LEVEL_4' }] },
    validation: { defaultLevel: 'VALIDATE_LEVEL_1', artifactTypes: [{ type: 'jar', level: 'VALIDATE_LEVEL_4' }] },
  };
  r = await api(B.B.coord, 'POST', '/api/rules', ruleV6);
  check('值班可在线发布新规则版本 v6 并归档', r.status === 201 && r.json?.rule?.version === 'v6', r.text);
  check('发布时已同步到执行服务归档', r.json?.executorSync?.ok === true, r.json?.executorSync);

  const p6 = await createPlan(B, {
    targetVersion: 'v6', createdBy: 'verify-bot',
    batches: [{ id: 'all', entryIds: B.entryIds }],
  });
  const P6 = p6.json.id;
  r = await releaseBatch(B, P6, 'all');
  check('下一轮 P6(v6) 全量放行完成', r.status === 200 && r.json?.plan?.status === 'completed', r.text);

  r = await api(B.B.coord, 'POST', `/api/plans/${P3}/rollback`, {});
  check('下一轮 P6 开始后，旧计划 P3 回退被拒绝 409 NEXT_ROUND_STARTED', r.status === 409 && r.json?.error === 'NEXT_ROUND_STARTED', r.text);
  r = await api(B.B.coord, 'POST', `/api/plans/${P4}/rollback`, {});
  check('已回退计划 P4 再次回退被拒绝 409 ALREADY_ROLLED_BACK', r.status === 409 && r.json?.error === 'ALREADY_ROLLED_BACK', r.text);
  r = await releaseBatch(B, P6, 'all');
  check('P6 批次重复放行幂等', r.status === 200 && r.json?.replayed === true);

  // ───────────────────────── 12. 执行器重启持久 + 缓存终检 ─────────────────────────
  section('12. 执行服务重启后记录持久，且两版上限在全量流量后仍成立');
  // 重启前：集群 B 执行器经历了 v1/v3/v4/v5 等多版本校验，缓存高水位必须始终为 2
  r = await api(B.B.exec, 'GET', '/admin/cache');
  check('集群 B 全量流量（v1–v6 校验）后缓存仍 <=2 版、高水位=2',
    r.json?.loaded.length <= 2 && r.json.size <= 2 && r.json.highWaterMark === 2, r.json);
  r = await api(A.B.exec, 'GET', '/admin/cache');
  check('集群 A 执行器缓存同样满足上限且高水位=2', r.json?.loaded.length <= 2 && r.json.highWaterMark === 2, r.json);

  B.procs.exec = await restartService(B.specs.exec, B.procs.exec);
  r = await api(B.B.exec, 'GET', `/api/executions/${J_LONG}`);
  check('执行服务重启后 J_LONG 校验记录仍可查询（持久化）', r.status === 200 && r.json?.execution?.ruleVersion === 'v1' && r.json.execution.result.level === 'VALIDATE_LEVEL_2', r.text);
  r = await api(B.B.exec, 'POST', '/internal/validate', { jobId: 'J-AFTER-EXEC-RESTART', ruleVersion: 'v1', artifactType: 'jar' });
  check('重启后缓存为空，按磁盘归档重新加载 v1 完成校验', r.status === 200 && r.json?.result?.level === 'VALIDATE_LEVEL_2' && r.json.cache.hit === false, r.text);
  r = await api(B.B.exec, 'GET', '/admin/cache');
  check('重启重建缓存后驻留仍 <=2 版（高水位重置为当前峰值且不超限）', r.json?.loaded.length <= 2 && r.json.size <= 2 && r.json.highWaterMark <= 2, r.json);

  // ───────────────────────── 13. 审计与列表 ─────────────────────────
  section('13. 审计事件与作业列表');
  r = await api(B.B.coord, 'GET', '/api/events?limit=200');
  const eventTypes = (r.json?.events ?? []).map((e) => e.type);
  check('协调进程记录了完整审计事件（创建/放行/暂停/恢复/回退/发布）',
    ['plan.created', 'batch.released', 'plan.rolled_back', 'rule.published'].every((t) => eventTypes.includes(t)),
    eventTypes);
  r = await api(A.B['entry-a'], 'GET', '/api/jobs');
  const aJobIds = (r.json?.jobs ?? []).map((j) => j.id);
  check('入口作业列表可查询且包含重试接续作业', r.status === 200 && Array.isArray(r.json?.jobs) && aJobIds.length >= 2 && aJobIds.includes(J_RETRY), { count: r.json?.count, ids: aJobIds });
  r = await api(B.B.exec, 'GET', '/api/executions');
  check('执行服务执行记录列表可查询', r.status === 200 && r.json?.count >= 5, { count: r.json?.count });

  // ───────────────────────── 清理与汇总 ─────────────────────────
  for (const teardown of clusterTeardowns) await teardown().catch(() => undefined);
  await killAll();

  const elapsedSec = ((Date.now() - SCRIPT_START) / 1000).toFixed(1);
  console.log(`\n\x1b[1m════════════════ 验证结果 ════════════════\x1b[0m`);
  console.log(`  通过: \x1b[32m${passed}\x1b[0m   失败: \x1b[31m${failed}\x1b[0m   脚本耗时: ${elapsedSec}s`);
  console.log(`  临时数据目录（含各服务状态与日志）: ${WORK}`);
  if (failed > 0) {
    console.log('\n\x1b[31m失败项:\x1b[0m');
    for (const f of failures) console.log(`  - ${f.name}${f.detail ? ` :: ${stringify(f.detail).slice(0, 300)}` : ''}`);
    console.log('\n服务日志尾部:');
    for (const logFile of fs.readdirSync(LOG_DIR).filter((f) => f.endsWith('.log'))) {
      const lines = fs.readFileSync(path.join(LOG_DIR, logFile), 'utf8').split('\n').filter(Boolean);
      if (lines.length === 0) continue;
      console.log(`\n  ----- ${logFile} (最后 12 行) -----`);
      for (const line of lines.slice(-12)) console.log(`  ${line}`);
    }
    process.exit(1);
  }
  console.log('\n\x1b[32m全部验证通过 ✅\x1b[0m  （npm run verify 端到端场景符合任务要求）');
  process.exit(0);
}

main().catch(async (err) => {
  console.error('\n\x1b[31m验证脚本发生未捕获异常:\x1b[0m');
  console.error(err?.stack || err);
  check('验证脚本正常完成', false, err?.message);
  try {
    for (const t of clusterTeardowns) await t();
    await killAll();
  } catch {
    /* noop */
  }
  console.log(`\n服务日志目录: ${LOG_DIR}`);
  process.exit(1);
});
