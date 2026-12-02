/**
 * 独立执行服务（Executor）。
 *
 * 职责：接收（入口转交的）{jobId, ruleVersion, artifactType}，按作业绑定的
 * 规则版本计算校验级别；执行记录持久化，可按作业标识查询。
 *
 * 规则加载约束：内存中同时驻留的「完整规则版本」最多 2 版（RuleVersionCache），
 * 由 GET /admin/cache 暴露实时统计，供本地验证核对上限。磁盘 RuleArchive
 * 保存全部历史版本，被淘汰的旧版本可随时重新加载 —— 因此跨过多次发布的
 * 待制品作业补交制品时，仍能按接单时的旧版本完成校验。
 *
 * 该进程不依赖协调进程，可单独启动、单独提供校验能力。
 */
import * as path from 'node:path';
import { RuleVersionCache, CacheStats } from '../core/cache';
import { createLogger, DEFAULT_SEED_DIR, flagNumber, flagString, nowIso, parseArgs, PROJECT_ROOT } from '../core/config';
import { startJsonServer, sendJson, ApiContext } from '../core/http';
import { evaluateValidation, validateRuleSet } from '../core/rules';
import { JsonState, RuleArchive } from '../core/storage';
import { DomainError, ExecutionRecord, RuleSet } from '../core/types';

const MAX_LOADED_VERSIONS = 2;

interface ExecutorState {
  executions: Record<string, ExecutionRecord>;
}

interface ExecutorRuntime {
  archive: RuleArchive;
  cache: RuleVersionCache;
  state: JsonState<ExecutorState>;
  log: (msg: string) => void;
}

function buildRuntime(dataDir: string, seedDir: string, log: (msg: string) => void): ExecutorRuntime {
  const archive = new RuleArchive(path.join(dataDir, 'rules-store'));
  const seeded = archive.seedFromDir(seedDir);
  if (seeded.length) log(`从种子目录导入规则版本: ${seeded.join(', ')}`);

  const state = new JsonState<ExecutorState>(dataDir, 'executor-state.json', () => ({ executions: {} }));

  const cache = new RuleVersionCache(MAX_LOADED_VERSIONS, (version: string) => archive.get(version));
  log(`规则缓存上限 = ${MAX_LOADED_VERSIONS} 个完整版本（LRU；历史版本保留在磁盘归档）`);
  return { archive, cache, state, log };
}

function cachePayload(cache: RuleVersionCache): { maxCompleteVersions: number } & CacheStats {
  return cache.stats();
}

async function handleValidate(ctx: ApiContext, rt: ExecutorRuntime): Promise<unknown> {
  const body = (ctx.body ?? {}) as {
    jobId?: string;
    ruleVersion?: string;
    artifactType?: string;
    entryId?: string;
  };
  const jobId = String(body.jobId ?? '').trim();
  const ruleVersion = String(body.ruleVersion ?? '').trim();
  const artifactType = String(body.artifactType ?? '').trim();
  if (!jobId) throw new DomainError('INVALID_JOB_ID', 'jobId 必填', 400);
  if (!ruleVersion) throw new DomainError('INVALID_RULE_VERSION', 'ruleVersion 必填', 400);
  if (!artifactType) throw new DomainError('INVALID_ARTIFACT_TYPE', 'artifactType 必填', 400);

  // 同一作业标识的重试：直接返回已持久化的校验记录，沿用原版本与原结果
  const existing = rt.state.data.executions[jobId];
  if (existing) {
    return {
      ok: true,
      replayed: true,
      jobId,
      ruleVersion: existing.ruleVersion,
      result: existing.result,
      execution: existing,
      cache: rt.cache.stats(),
    };
  }

  // 关键：按作业绑定版本取规则；缓存最多驻留两版，未命中则从磁盘归档加载
  const { rule, cached } = rt.cache.get(ruleVersion);
  const result = evaluateValidation(rule, artifactType);

  const record: ExecutionRecord = {
    jobId,
    entryId: body.entryId ? String(body.entryId) : undefined,
    ruleVersion,
    artifactType,
    result,
    createdAt: nowIso(),
    validatedAt: nowIso(),
  };
  rt.state.mutate((s) => {
    s.executions[jobId] = record;
  });
  rt.log(
    `校验 job=${jobId} version=${ruleVersion} artifact=${artifactType} -> ${result.level}（${result.matched}；缓存${cached ? '命中' : '加载'}，驻留 ${rt.cache.keys().join(',') || '空'}）`,
  );
  return {
    ok: true,
    replayed: false,
    jobId,
    ruleVersion,
    result,
    execution: record,
    cache: { hit: cached, ...rt.cache.stats() },
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const port = flagNumber(args.flags, 'port', 'EXECUTOR_PORT', 8200);
  const dataDir = flagString(args.flags, 'data-dir', 'EXECUTOR_DATA_DIR') ?? path.join(PROJECT_ROOT, 'data', 'executor');
  const seedDir = flagString(args.flags, 'rule-seed-dir', 'RULE_SEED_DIR') ?? DEFAULT_SEED_DIR;
  const log = createLogger('executor');

  const rt = buildRuntime(dataDir, seedDir, log);

  const { server, port: actualPort } = await startJsonServer(port, async (ctx) => {
    const { method, pathname } = ctx;

    if (method === 'GET' && pathname === '/health') {
      return {
        ok: true,
        service: 'executor',
        pid: process.pid,
        port: actualPort,
        startedAt: processStartTime(),
        archiveVersions: rt.archive.list(),
        cache: cachePayload(rt.cache),
        executionCount: Object.keys(rt.state.data.executions).length,
      };
    }

    if (method === 'GET' && pathname === '/admin/cache') {
      return {
        ...cachePayload(rt.cache),
        enforcement: 'RuleVersionCache(max=2, LRU)；磁盘归档保留全部版本，淘汰不删除归档',
      };
    }

    // 协调进程/发布流程把新版本完整规则推送到执行服务归档（仅归档，不主动加载进缓存）
    if (method === 'POST' && pathname === '/internal/rules/ingest') {
      const incoming = (ctx.body ?? {}) as { rule?: RuleSet } | RuleSet;
      const ruleInput = (incoming as { rule?: RuleSet }).rule ?? (incoming as RuleSet);
      const rule = rt.archive.put(validateRuleSet(ruleInput));
      log(`归档规则版本 ${rule.version}（${rule.name ?? ''}）；当前缓存驻留 ${rt.cache.keys().length} 版`);
      return { ok: true, version: rule.version, archiveVersions: rt.archive.list(), cache: rt.cache.stats() };
    }

    if (method === 'POST' && (pathname === '/internal/validate' || pathname === '/api/validate')) {
      return handleValidate(ctx, rt);
    }

    if (method === 'GET' && pathname === '/api/executions') {
      return { count: Object.keys(rt.state.data.executions).length, executions: Object.values(rt.state.data.executions) };
    }

    const execMatch = pathname.match(/^\/api\/executions\/([^/]+)$/);
    if (method === 'GET' && execMatch) {
      const jobId = decodeURIComponent(execMatch[1]);
      const record = rt.state.data.executions[jobId];
      if (!record) throw new DomainError('EXECUTION_NOT_FOUND', `未找到执行记录: ${jobId}`, 404);
      return { execution: record };
    }

    sendJson(ctx.res, 404, { error: 'NOT_FOUND', path: pathname });
    return undefined;
  }, log);

  log(`执行服务已启动: http://127.0.0.1:${actualPort} 数据目录=${dataDir}`);
  log(`  校验接口: POST /internal/validate {jobId,ruleVersion,artifactType}`);
  log(`  缓存核对: GET /admin/cache （完整规则同时驻留上限 ${MAX_LOADED_VERSIONS} 版）`);

  const shutdown = (sig: string) => {
    log(`收到 ${sig}，关闭执行服务...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function processStartTime(): string {
  return new Date(Date.now() - process.uptime() * 1000).toISOString();
}

main().catch((err) => {
  console.error('[executor] 启动失败:', err);
  process.exit(1);
});
