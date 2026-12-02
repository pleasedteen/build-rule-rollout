/**
 * 接单入口（Entry）。可启动多个实例（entry-a / entry-b / entry-c ...）。
 *
 * 核心行为：
 *  1. 接单时读取本入口「当前启用的规则版本」（由协调进程分批激活，或本地种子 v1），
 *     按分支计算构建级别，并把 ruleVersion 永久绑定到作业；
 *  2. 作业（含构建结果、制品、校验结果、转交状态）持久化到本地状态文件，
 *     进程重启后用同一作业标识重试会返回原作业，沿用原版本；
 *  3. 制品类型随后转交给独立执行服务，携带同一 ruleVersion；转交失败进入持久化
 *     重试队列，后台 worker 持续补发，执行服务不可用不影响接单；
 *  4. 可脱离协调进程独立启动：规则版本来自本地规则归档（种子样例）。
 */
import * as path from 'node:path';
import { createLogger, DEFAULT_SEED_DIR, flagNumber, flagString, newId, nowIso, parseArgs, PROJECT_ROOT, sleep } from '../core/config';
import { callJson, fetchJson, sendJson, startJsonServer } from '../core/http';
import { evaluateBuild, validateRuleSet } from '../core/rules';
import { JsonState, RuleArchive } from '../core/storage';
import { DomainError, Job, ValidationResult } from '../core/types';

interface EntryState {
  id: string;
  activeRuleVersion: string;
  jobs: Record<string, Job>;
}

interface EntryRuntime {
  entryId: string;
  executorUrl: string;
  coordinatorUrl?: string;
  archive: RuleArchive;
  state: JsonState<EntryState>;
  log: (msg: string) => void;
  coordinatorReachable: boolean;
}

const JOB_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function publicJob(job: Job): Job {
  return job;
}

function addHistory(job: Job, event: string, detail?: Record<string, unknown>): void {
  job.history.push({ at: nowIso(), event, detail });
  job.updatedAt = nowIso();
}

/** 把制品与绑定版本转交给执行服务；成功则写入校验结果 */
async function deliverHandoff(rt: EntryRuntime, job: Job): Promise<boolean> {
  if (!job.artifact) return false;
  const prevAttempts = job.handoff?.attempts ?? 0;
  job.handoff = { status: 'sending', attempts: prevAttempts + 1, updatedAt: nowIso() };
  rt.state.save();

  try {
    const resp = await fetchJson(
      rt.executorUrl,
      'POST',
      '/internal/validate',
      { jobId: job.id, entryId: rt.entryId, ruleVersion: job.ruleVersion, artifactType: job.artifact.type },
      8000,
    );
    if (resp.status >= 200 && resp.status < 300 && resp.json?.result) {
      const result = resp.json.result as ValidationResult;
      job.validation = result;
      job.phase = 'validated';
      job.handoff = { status: 'done', attempts: job.handoff.attempts, updatedAt: nowIso() };
      addHistory(job, 'validation.received', {
        ruleVersion: job.ruleVersion,
        level: result.level,
        executorReplayed: resp.json.replayed === true,
      });
      rt.state.save();
      rt.log(`作业 ${job.id} 校验完成: ${result.level}（版本 ${job.ruleVersion}）`);
      return true;
    }
    const code = resp.json?.error ?? `HTTP_${resp.status}`;
    job.handoff = {
      status: 'pending',
      attempts: job.handoff.attempts,
      lastError: `执行服务返回 ${resp.status} ${code}`,
      updatedAt: nowIso(),
    };
    addHistory(job, 'handoff.retry_scheduled', { code, status: resp.status });
    rt.state.save();
    rt.log(`作业 ${job.id} 转交失败（${code}），将后台重试`);
    return false;
  } catch (err) {
    job.handoff = {
      status: 'pending',
      attempts: job.handoff.attempts,
      lastError: (err as Error).message,
      updatedAt: nowIso(),
    };
    addHistory(job, 'handoff.retry_scheduled', { error: (err as Error).message });
    rt.state.save();
    rt.log(`作业 ${job.id} 转交异常: ${(err as Error).message}，将后台重试`);
    return false;
  }
}

/** 后台补发所有尚未完成转交的作业（进程重启后也会扫描到） */
function startHandoffWorker(rt: EntryRuntime): void {
  const timer = setInterval(async () => {
    const pending = Object.values(rt.state.data.jobs).filter(
      (j) => j.artifact && j.phase !== 'validated' && j.handoff?.status !== 'sending',
    );
    for (const job of pending) {
      // 避免并发重入：标记 sending 后再发送
      if (job.handoff?.status === 'sending') continue;
      await deliverHandoff(rt, job).catch(() => undefined);
      await sleep(100);
    }
  }, 1200);
  timer.unref();
}

/** 向协调进程注册并周期心跳（协调进程停机时静默失败，不影响入口接单） */
function startCoordinatorRegistration(rt: EntryRuntime, port: number): void {
  const coordinatorUrl = rt.coordinatorUrl;
  if (!coordinatorUrl) return;
  const baseUrl = `http://127.0.0.1:${port}`;
  const ping = async (): Promise<void> => {
    try {
      await callJson(coordinatorUrl, 'POST', '/api/entries/register', {
        id: rt.entryId,
        baseUrl,
        activeVersion: rt.state.data.activeRuleVersion,
      }, 4000);
      if (!rt.coordinatorReachable) {
        rt.coordinatorReachable = true;
        rt.log(`已连接协调进程并注册: ${coordinatorUrl}`);
      }
    } catch {
      if (rt.coordinatorReachable) {
        rt.coordinatorReachable = false;
        rt.log('协调进程不可达；入口继续独立接单，规则沿用本地已激活版本');
      }
    }
  };
  void ping();
  const timer = setInterval(() => void ping(), 3000);
  timer.unref();
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const entryId = flagString(args.flags, 'id', 'ENTRY_ID') ?? 'entry-default';
  const port = flagNumber(args.flags, 'port', 'ENTRY_PORT', 8101);
  const dataDir = flagString(args.flags, 'data-dir', 'ENTRY_DATA_DIR') ?? path.join(PROJECT_ROOT, 'data', 'entries', entryId);
  const seedDir = flagString(args.flags, 'rule-seed-dir', 'RULE_SEED_DIR') ?? DEFAULT_SEED_DIR;
  const executorUrl = flagString(args.flags, 'executor-url', 'EXECUTOR_URL') ?? 'http://127.0.0.1:8200';
  const coordinatorUrl = flagString(args.flags, 'coordinator-url', 'COORDINATOR_URL');
  const initialVersion = flagString(args.flags, 'initial-rule-version', 'INITIAL_RULE_VERSION');
  const log = createLogger(`entry:${entryId}`);

  const archive = new RuleArchive(path.join(dataDir, 'rules-store'));
  const seeded = archive.seedFromDir(seedDir);
  if (seeded.length) log(`从种子目录导入规则版本: ${seeded.join(', ')}`);

  const state = new JsonState<EntryState>(dataDir, 'entry-state.json', () => ({
    id: entryId,
    activeRuleVersion: initialVersion ?? 'v1',
    jobs: {},
  }));
  state.data.id = entryId;
  if (!archive.has(state.data.activeRuleVersion)) {
    const versions = archive.list();
    state.data.activeRuleVersion = initialVersion && archive.has(initialVersion) ? initialVersion : versions[0] ?? 'v1';
    state.save();
  }
  log(`当前启用规则版本: ${state.data.activeRuleVersion}；归档版本: ${archive.list().join(', ') || '（无）'}`);

  const rt: EntryRuntime = { entryId, executorUrl, coordinatorUrl, archive, state, log, coordinatorReachable: false };
  startHandoffWorker(rt);

  const { server, port: actualPort } = await startJsonServer(port, async (ctx) => {
    const { method, pathname } = ctx;

    if (method === 'GET' && pathname === '/health') {
      return {
        ok: true,
        service: 'entry',
        id: entryId,
        pid: process.pid,
        port: actualPort,
        activeRuleVersion: state.data.activeRuleVersion,
        archiveVersions: archive.list(),
        jobCount: Object.keys(state.data.jobs).length,
        executorUrl,
        coordinatorUrl: coordinatorUrl ?? null,
        coordinatorReachable: rt.coordinatorReachable,
      };
    }

    // 协调进程查询入口当前状态（创建发布计划时取回退基线）
    if (method === 'GET' && pathname === '/internal/state') {
      return {
        id: entryId,
        activeRuleVersion: state.data.activeRuleVersion,
        ruleVersions: archive.list(),
        jobCount: Object.keys(state.data.jobs).length,
      };
    }

    // 协调进程分批放行时激活某一规则版本（携带完整快照）；不影响已接作业
    if (method === 'POST' && pathname === '/internal/rules/activate') {
      const body = (ctx.body ?? {}) as { version?: string; rule?: unknown };
      const version = String(body.version ?? '').trim();
      if (!version) throw new DomainError('INVALID_RULE_VERSION', 'version 必填', 400);
      if (body.rule !== undefined) {
        const rule = validateRuleSet(body.rule);
        if (rule.version !== version) {
          throw new DomainError('RULE_VERSION_MISMATCH', `载荷规则版本 ${rule.version} 与目标 ${version} 不一致`, 400);
        }
        archive.put(rule);
      } else if (!archive.has(version)) {
        throw new DomainError('RULE_VERSION_MISSING', `入口本地缺少规则版本 ${version}，且未携带规则快照`, 404);
      }
      const previous = state.data.activeRuleVersion;
      state.mutate((s) => {
        s.activeRuleVersion = version;
      });
      log(`规则激活 ${previous} -> ${version}（已接作业仍绑定各自接单版本）`);
      return { ok: true, id: entryId, previousVersion: previous, activeRuleVersion: version };
    }

    // 接单：POST /api/orders 或 /api/jobs
    if (method === 'POST' && (pathname === '/api/orders' || pathname === '/api/jobs')) {
      const body = (ctx.body ?? {}) as {
        jobId?: string;
        branch?: string;
        note?: string;
        artifactType?: string;
      };
      const branch = String(body.branch ?? '').trim();
      if (!branch) throw new DomainError('INVALID_BRANCH', 'branch 必填', 400);

      const requestedId = body.jobId !== undefined ? String(body.jobId).trim() : '';
      if (requestedId && !JOB_ID_RE.test(requestedId)) {
        throw new DomainError('INVALID_JOB_ID', 'jobId 仅允许字母数字与 ._:- 且长度 <=128', 400);
      }

      // 同一作业标识重试：接续原作业，绝不重新绑定版本
      if (requestedId && state.data.jobs[requestedId]) {
        const existing = state.data.jobs[requestedId];
        addHistory(existing, 'order.retry', { branch, note: body.note });
        state.save();
        ctx.res.statusCode = 200;
        return { ...publicJob(existing), replay: true };
      }

      const jobId = requestedId || newId('JOB');
      const ruleVersion = state.data.activeRuleVersion;
      const rule = archive.get(ruleVersion);
      const build = evaluateBuild(rule, branch);
      const at = nowIso();
      const job: Job = {
        id: jobId,
        entryId,
        branch,
        note: body.note ? String(body.note) : undefined,
        phase: 'awaiting_artifact',
        ruleVersion,
        build,
        artifact: null,
        validation: null,
        handoff: null,
        createdAt: at,
        updatedAt: at,
        history: [{ at, event: 'order.accepted', detail: { ruleVersion, buildLevel: build.level, matched: build.matched } }],
      };

      // 允许接单时直接附带制品类型（样例作业使用）
      if (body.artifactType && String(body.artifactType).trim()) {
        const artifactType = String(body.artifactType).trim();
        job.artifact = { type: artifactType, submittedAt: nowIso() };
        job.phase = 'artifact_submitted';
        addHistory(job, 'artifact.submitted_at_intake', { artifactType });
      }

      state.mutate((s) => {
        s.jobs[jobId] = job;
      });
      log(`接单 job=${jobId} branch=${branch} -> 构建 ${build.level}（规则 ${ruleVersion}，命中 ${build.matched}）`);

      if (job.artifact) {
        await deliverHandoff(rt, job).catch(() => undefined);
      }

      ctx.res.statusCode = 201;
      return { ...publicJob(job), replay: false };
    }

    if (method === 'GET' && (pathname === '/api/jobs' || pathname === '/api/orders')) {
      const jobs = Object.values(state.data.jobs).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { count: jobs.length, jobs };
    }

    const jobMatch = pathname.match(/^\/api\/(?:jobs|orders)\/([^/]+)$/);
    if (method === 'GET' && jobMatch) {
      const jobId = decodeURIComponent(jobMatch[1]);
      const job = state.data.jobs[jobId];
      if (!job) throw new DomainError('JOB_NOT_FOUND', `未找到作业: ${jobId}`, 404);
      return { job };
    }

    const artifactMatch = pathname.match(/^\/api\/(?:jobs|orders)\/([^/]+)\/artifact$/);
    if (method === 'POST' && artifactMatch) {
      const jobId = decodeURIComponent(artifactMatch[1]);
      const job = state.data.jobs[jobId];
      if (!job) throw new DomainError('JOB_NOT_FOUND', `未找到作业: ${jobId}`, 404);
      const body = (ctx.body ?? {}) as { artifactType?: string };
      const artifactType = String(body.artifactType ?? '').trim();
      if (!artifactType) throw new DomainError('INVALID_ARTIFACT_TYPE', 'artifactType 必填', 400);

      if (job.artifact) {
        if (job.artifact.type !== artifactType) {
          throw new DomainError(
            'ARTIFACT_CONFLICT',
            `作业 ${jobId} 已提交制品类型 ${job.artifact.type}，不能改为 ${artifactType}`,
            409,
          );
        }
        // 同类型重复提交：幂等；若校验尚未完成则立即再尝试转交
        if (job.phase !== 'validated') await deliverHandoff(rt, job).catch(() => undefined);
        return { job: { ...job }, replay: true };
      }

      job.artifact = { type: artifactType, submittedAt: nowIso() };
      job.phase = 'artifact_submitted';
      addHistory(job, 'artifact.submitted', { artifactType });
      state.save();
      log(`作业 ${jobId} 提交制品 ${artifactType}，转交执行服务（版本 ${job.ruleVersion}）`);
      await deliverHandoff(rt, job).catch(() => undefined);
      return { job: { ...job }, replay: false };
    }

    sendJson(ctx.res, 404, { error: 'NOT_FOUND', path: pathname });
    return undefined;
  }, log);

  startCoordinatorRegistration(rt, actualPort);

  log(`接单入口已启动: http://127.0.0.1:${actualPort} 数据目录=${dataDir}`);
  log(`  接单: POST /api/orders {jobId?, branch, artifactType?}`);
  log(`  制品: POST /api/jobs/:id/artifact {artifactType}`);
  log(`  查询: GET /api/jobs/:id`);

  const shutdown = (sig: string) => {
    log(`收到 ${sig}，关闭入口...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`[entry] 启动失败:`, err);
  process.exit(1);
});
