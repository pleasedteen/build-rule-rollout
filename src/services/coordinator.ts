/**
 * 协调进程（Coordinator）—— 值班人员的发布控制面。
 *
 * 能力：
 *  - 管理不可变规则版本归档，并把新版本完整快照同步给执行服务归档；
 *  - 创建「发布计划」：目标规则版本 + 有序批次（每批指定若干接单入口），
 *    创建时记录每个入口本轮开始前的启用版本作为回退基线（实时查询入口）；
 *  - 逐批放行：把目标规则快照激活到批次内各入口；进度持久化；
 *  - 暂停 / 恢复：暂停只拦截新的批次放行，不影响入口接单；
 *  - 进程重启后从 state.json 恢复全部计划、批次状态与暂停标记，恢复后从原进度继续；
 *  - 回退：发布中可回退（未放行批次取消，已放行入口恢复基线版本）；
 *    全部批次生效后、下一轮（后续有效发布）开始前也可回退；
 *  - 所有发布/回退操作只做配置下发，不等待任何待制品作业。
 *
 * 协调进程停机期间，入口与执行服务仍可用本地归档独立启动、接单与校验。
 */
import * as path from 'node:path';
import { createLogger, DEFAULT_SEED_DIR, flagNumber, flagString, nowIso, parseArgs, parseEntryEndpoints, PROJECT_ROOT } from '../core/config';
import { callJson, fetchJson, sendJson, startJsonServer } from '../core/http';
import { validateRuleSet } from '../core/rules';
import { JsonState, RuleArchive } from '../core/storage';
import {
  AuditEvent,
  CoordinatorState,
  DomainError,
  ReleaseBatch,
  ReleasePlan,
  RuleSet,
} from '../core/types';

interface CtxDeps {
  state: JsonState<CoordinatorState>;
  archive: RuleArchive;
  executorUrl: string;
  log: (msg: string) => void;
}

function addEvent(deps: CtxDeps, type: string, detail?: Record<string, unknown>): void {
  const ev: AuditEvent = { at: nowIso(), type, detail };
  deps.state.data.events.push(ev);
  if (deps.state.data.events.length > 500) {
    deps.state.data.events.splice(0, deps.state.data.events.length - 500);
  }
  deps.state.save();
}

function planView(plan: ReleasePlan): ReleasePlan & { progress: ReturnType<typeof computeProgress> } {
  return { ...plan, progress: computeProgress(plan) };
}

function computeProgress(plan: ReleasePlan) {
  const allEntries = new Set<string>();
  for (const b of plan.batches) b.entryIds.forEach((id) => allEntries.add(id));
  const released = plan.batches.filter((b) => b.status === 'released').length;
  const pending = plan.batches.filter((b) => b.status === 'pending').length;
  const failed = plan.batches.filter((b) => b.status === 'failed').length;
  const rolledBack = plan.batches.filter((b) => b.status === 'rolled_back').length;
  return {
    batchesTotal: plan.batches.length,
    batchesReleased: released,
    batchesPending: pending,
    batchesFailed: failed,
    batchesRolledBack: rolledBack,
    entriesTotal: allEntries.size,
    entriesReleased: plan.releasedEntryIds.length,
    percent: plan.batches.length ? Math.round((released / plan.batches.length) * 100) : 0,
  };
}

function getEntryBase(deps: CtxDeps, entryId: string): string {
  const info = deps.state.data.entries[entryId];
  if (!info?.baseUrl) throw new DomainError('UNKNOWN_ENTRY', `协调进程不知道入口 ${entryId} 的地址（请检查 ENTRY_ENDPOINTS 或等待注册）`, 400);
  return info.baseUrl;
}

async function syncRuleToExecutor(deps: CtxDeps, rule: RuleSet): Promise<{ ok: boolean; error?: string }> {
  try {
    await callJson(deps.executorUrl, 'POST', '/internal/rules/ingest', { rule }, 6000);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

async function activateEntry(deps: CtxDeps, entryId: string, version: string): Promise<void> {
  const base = getEntryBase(deps, entryId);
  const rule = deps.archive.get(version);
  await callJson(base, 'POST', '/internal/rules/activate', { version, rule }, 8000);
  deps.state.data.entries[entryId].activeVersion = version;
  deps.state.data.entries[entryId].lastSeenAt = nowIso();
}

/** 创建发布计划 */
async function createPlan(deps: CtxDeps, body: any): Promise<ReleasePlan> {
  const targetVersion = String(body?.targetVersion ?? '').trim();
  if (!targetVersion) throw new DomainError('INVALID_TARGET_VERSION', 'targetVersion 必填', 400);
  if (!deps.archive.has(targetVersion)) {
    throw new DomainError('RULE_VERSION_MISSING', `目标规则版本 ${targetVersion} 不存在，请先 POST /api/rules 发布`, 404);
  }
  const rawBatches = Array.isArray(body?.batches) ? body.batches : null;
  if (!rawBatches || rawBatches.length === 0) {
    throw new DomainError('INVALID_BATCHES', 'batches 必须是非空数组，每项含 entryIds', 400);
  }

  const batches: ReleaseBatch[] = [];
  const usedBatchIds = new Set<string>();
  const allEntryIds = new Set<string>();
  rawBatches.forEach((raw: any, idx: number) => {
    const entryIds: string[] = Array.isArray(raw?.entryIds)
      ? (raw.entryIds as unknown[]).map((x) => String(x).trim()).filter((s): s is string => s.length > 0)
      : [];
    if (entryIds.length === 0) throw new DomainError('INVALID_BATCH', `第 ${idx + 1} 个批次缺少 entryIds`, 400);
    const batchId = String(raw?.id ?? `B${idx + 1}`).trim();
    if (usedBatchIds.has(batchId)) throw new DomainError('DUPLICATE_BATCH_ID', `批次 id 重复: ${batchId}`, 400);
    usedBatchIds.add(batchId);
    entryIds.forEach((id: string) => allEntryIds.add(id));
    batches.push({
      id: batchId,
      name: raw?.name ? String(raw.name) : undefined,
      entryIds: [...new Set(entryIds)],
      status: 'pending',
      createdAt: nowIso(),
    });
  });

  // 确认入口可达且已知；实时取回各入口当前版本作为回退基线
  const baselines: Record<string, string> = {};
  for (const entryId of allEntryIds) {
    const base = getEntryBase(deps, entryId);
    let current: string | null = deps.state.data.entries[entryId]?.activeVersion ?? null;
    try {
      const st = await fetchJson(base, 'GET', '/internal/state', undefined, 2500);
      if (st.status === 200 && st.json?.activeRuleVersion) current = String(st.json.activeRuleVersion);
    } catch {
      // 入口暂时不可达时沿用注册表中的最近版本
    }
    if (!current) {
      throw new DomainError('ENTRY_STATE_UNKNOWN', `无法确定入口 ${entryId} 的当前规则版本，不能建立回退基线`, 409);
    }
    baselines[entryId] = current;
  }

  deps.state.data.seq += 1;
  const planId = `PLAN-${Date.now().toString(36)}-${deps.state.data.seq.toString(36)}`;
  const plan: ReleasePlan = {
    id: planId,
    targetVersion,
    createdBy: String(body?.createdBy ?? process.env.OPERATOR ?? 'oncall'),
    note: body?.note ? String(body.note) : undefined,
    status: 'active',
    paused: false,
    createdAt: nowIso(),
    batches,
    baselines,
    releasedEntryIds: [],
    rollback: null,
  };
  deps.state.data.plans[planId] = plan;
  deps.state.data.planOrder.push(planId);
  addEvent(deps, 'plan.created', { planId, targetVersion, batches: batches.length, entries: [...allEntryIds], baselines });
  deps.log(`创建发布计划 ${planId}: 目标 ${targetVersion}，${batches.length} 个批次，入口 ${[...allEntryIds].join(',')}`);

  // 确保执行服务归档拥有目标版本（供后续按作业版本校验）
  const rule = deps.archive.get(targetVersion);
  const sync = await syncRuleToExecutor(deps, rule);
  if (!sync.ok) deps.log(`警告: 目标规则同步到执行服务失败: ${sync.error}`);

  return plan;
}

function getPlanOrThrow(deps: CtxDeps, planId: string): ReleasePlan {
  const plan = deps.state.data.plans[planId];
  if (!plan) throw new DomainError('PLAN_NOT_FOUND', `发布计划不存在: ${planId}`, 404);
  return plan;
}

/** 放行指定批次 */
async function releaseBatch(deps: CtxDeps, planId: string, batchId: string): Promise<{ plan: ReleasePlan; batch: ReleaseBatch; replayed: boolean }> {
  const plan = getPlanOrThrow(deps, planId);
  const batch = plan.batches.find((b) => b.id === batchId);
  if (!batch) throw new DomainError('BATCH_NOT_FOUND', `计划 ${planId} 中不存在批次 ${batchId}`, 404);

  // 幂等重试优先：批次已放行时直接返回原结果（即使计划已 completed），保证调用方重试安全
  if (batch.status === 'released') {
    return { plan, batch, replayed: true };
  }
  if (batch.status === 'cancelled' || batch.status === 'rolled_back') {
    throw new DomainError('BATCH_CLOSED', `批次 ${batchId} 状态为 ${batch.status}，不能放行`, 409);
  }
  if (plan.status !== 'active') {
    throw new DomainError('PLAN_NOT_ACTIVE', `计划 ${planId} 当前状态为 ${plan.status}，不能放行批次`, 409, { status: plan.status });
  }
  if (plan.paused) {
    throw new DomainError('PLAN_PAUSED', `计划 ${planId} 处于暂停状态，请先恢复放行`, 409, { paused: true });
  }

  if (batch.status === 'failed' || batch.status === 'releasing') {
    // 上次放行可能在某入口处失败/进程中断：允许重新执行（入口激活本身幂等）
    batch.error = undefined;
  }

  batch.status = 'releasing';
  batch.error = undefined;
  deps.state.save();

  const results = [];
  for (const entryId of batch.entryIds) {
    const at = nowIso();
    try {
      await activateEntry(deps, entryId, plan.targetVersion);
      results.push({ entryId, ok: true, version: plan.targetVersion, at });
      if (!plan.releasedEntryIds.includes(entryId)) plan.releasedEntryIds.push(entryId);
      deps.log(`批次 ${batchId}: 入口 ${entryId} 已激活 ${plan.targetVersion}`);
    } catch (err) {
      const message = (err as Error).message;
      results.push({ entryId, ok: false, error: message, at });
      batch.results = results;
      batch.status = 'failed';
      batch.error = message;
      deps.state.save();
      addEvent(deps, 'batch.failed', { planId, batchId, entryId, error: message });
      throw new DomainError('BATCH_RELEASE_FAILED', `批次 ${batchId} 在入口 ${entryId} 放行失败: ${message}`, 502, {
        planId,
        batchId,
        results,
      });
    }
  }

  batch.results = results;
  batch.status = 'released';
  batch.releasedAt = nowIso();
  if (plan.batches.every((b) => b.status === 'released')) {
    plan.status = 'completed';
    plan.completedAt = nowIso();
  }
  deps.state.save();
  addEvent(deps, 'batch.released', {
    planId,
    batchId,
    targetVersion: plan.targetVersion,
    entries: batch.entryIds,
    planStatus: plan.status,
  });
  deps.log(`批次 ${batchId} 放行完成（计划 ${planId} 状态=${plan.status}，进度 ${computeProgress(plan).batchesReleased}/${plan.batches.length}）`);
  return { plan, batch, replayed: false };
}

/** 回退计划 */
async function rollbackPlan(deps: CtxDeps, planId: string, reason?: string): Promise<ReleasePlan> {
  const plan = getPlanOrThrow(deps, planId);
  if (plan.status === 'rolled_back') {
    throw new DomainError('ALREADY_ROLLED_BACK', `计划 ${planId} 已经回退过`, 409);
  }

  // 下一轮边界：存在更晚创建且仍有效（已产生放行）的计划时，不允许回退旧计划
  const myIndex = deps.state.data.planOrder.indexOf(planId);
  const laterEffective = deps.state.data.planOrder
    .slice(myIndex + 1)
    .map((id) => deps.state.data.plans[id])
    .find((p) => p && p.status !== 'rolled_back' && (p.status === 'completed' || p.releasedEntryIds.length > 0));
  if (laterEffective) {
    throw new DomainError('NEXT_ROUND_STARTED', `下一轮发布 ${laterEffective.id} 已经开始/完成，旧计划 ${planId} 不能直接回退；请回退最新计划`, 409, {
      laterPlanId: laterEffective.id,
    });
  }

  // 收集实际被本计划激活过的入口（含失败批次中已成功的入口）
  const touched = new Set<string>();
  for (const b of plan.batches) {
    if (b.status === 'released') b.entryIds.forEach((id) => touched.add(id));
    if (b.status === 'failed' && Array.isArray(b.results)) {
      b.results.filter((r) => r.ok).forEach((r) => touched.add(r.entryId));
    }
  }

  const restored: Record<string, string> = {};
  const results = [];
  for (const entryId of touched) {
    const baseline = plan.baselines[entryId];
    if (!baseline) {
      throw new DomainError('BASELINE_MISSING', `缺少入口 ${entryId} 的回退基线`, 500);
    }
    const at = nowIso();
    try {
      await activateEntry(deps, entryId, baseline);
      restored[entryId] = baseline;
      results.push({ entryId, ok: true, version: baseline, at });
      deps.log(`回退: 入口 ${entryId} 恢复本轮前版本 ${baseline}`);
    } catch (err) {
      const message = (err as Error).message;
      results.push({ entryId, ok: false, error: message, at });
      deps.state.save();
      throw new DomainError('ROLLBACK_FAILED', `回退入口 ${entryId} 失败: ${message}`, 502, { results });
    }
  }

  for (const b of plan.batches) {
    if (b.status === 'released') b.status = 'rolled_back';
    else if (b.status === 'pending') b.status = 'cancelled';
    else if (b.status === 'failed' || b.status === 'releasing') b.status = 'rolled_back';
  }
  plan.status = 'rolled_back';
  plan.paused = false;
  plan.rollback = { at: nowIso(), reason, restored, results };
  deps.state.save();
  addEvent(deps, 'plan.rolled_back', { planId, restored, reason });
  deps.log(`计划 ${planId} 已回退，恢复入口: ${Object.entries(restored).map(([k, v]) => `${k}=${v}`).join(', ') || '（无已放行入口）'}`);
  return plan;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const port = flagNumber(args.flags, 'port', 'COORDINATOR_PORT', 8090);
  const dataDir = flagString(args.flags, 'data-dir', 'COORDINATOR_DATA_DIR') ?? path.join(PROJECT_ROOT, 'data', 'coordinator');
  const seedDir = flagString(args.flags, 'rule-seed-dir', 'RULE_SEED_DIR') ?? DEFAULT_SEED_DIR;
  const executorUrl = flagString(args.flags, 'executor-url', 'EXECUTOR_URL') ?? 'http://127.0.0.1:8200';
  const entryEndpointsRaw = flagString(args.flags, 'entry-endpoints', 'ENTRY_ENDPOINTS');
  const log = createLogger('coordinator');

  const archive = new RuleArchive(path.join(dataDir, 'rules-store'));
  const seeded = archive.seedFromDir(seedDir);
  if (seeded.length) log(`从种子目录导入规则版本: ${seeded.join(', ')}`);

  const state = new JsonState<CoordinatorState>(dataDir, 'coordinator-state.json', () => ({
    seq: 0,
    entries: {},
    plans: {},
    planOrder: [],
    events: [],
  }));

  // 合并静态入口端点（ENTRY_ENDPOINTS）
  const staticEndpoints = parseEntryEndpoints(entryEndpointsRaw);
  for (const [id, baseUrl] of Object.entries(staticEndpoints)) {
    const existing = state.data.entries[id];
    if (existing) {
      existing.baseUrl = baseUrl;
      existing.source = 'config';
    } else {
      state.data.entries[id] = {
        id,
        baseUrl,
        activeVersion: null,
        source: 'config',
        registeredAt: nowIso(),
        lastSeenAt: nowIso(),
      };
    }
  }
  state.save();
  if (Object.keys(staticEndpoints).length) log(`静态入口端点: ${Object.entries(staticEndpoints).map(([k, v]) => `${k}=${v}`).join(', ')}`);

  const deps: CtxDeps = { state, archive, executorUrl, log };
  log(`协调进程状态目录=${dataDir}；恢复计划 ${state.data.planOrder.length} 个，事件 ${state.data.events.length} 条`);

  const { server, port: actualPort } = await startJsonServer(port, async (ctx) => {
    const { method, pathname } = ctx;

    if (method === 'GET' && pathname === '/health') {
      return {
        ok: true,
        service: 'coordinator',
        pid: process.pid,
        port: actualPort,
        plans: state.data.planOrder.length,
        activePlans: state.data.planOrder.map((id) => state.data.plans[id]).filter((p) => p?.status === 'active').length,
        entries: Object.values(state.data.entries),
        ruleVersions: archive.list(),
      };
    }

    // ---- 入口注册 / 心跳 ----
    if (method === 'POST' && pathname === '/api/entries/register') {
      const body = (ctx.body ?? {}) as { id?: string; baseUrl?: string; activeVersion?: string };
      const id = String(body.id ?? '').trim();
      const baseUrl = String(body.baseUrl ?? '').trim();
      if (!id || !baseUrl) throw new DomainError('INVALID_REGISTRATION', 'id 与 baseUrl 必填', 400);
      const prev = state.data.entries[id];
      state.data.entries[id] = {
        id,
        baseUrl,
        activeVersion: body.activeVersion ? String(body.activeVersion) : prev?.activeVersion ?? null,
        source: 'register',
        registeredAt: prev?.registeredAt ?? nowIso(),
        lastSeenAt: nowIso(),
      };
      state.save();
      return { ok: true, entry: state.data.entries[id] };
    }

    if (method === 'GET' && pathname === '/api/entries') {
      return { entries: Object.values(state.data.entries) };
    }

    // ---- 规则版本 ----
    if (method === 'GET' && pathname === '/api/rules') {
      return { versions: archive.list(), rules: archive.summaries() };
    }

    const ruleGetMatch = pathname.match(/^\/api\/rules\/([^/]+)$/);
    if (method === 'GET' && ruleGetMatch) {
      const version = decodeURIComponent(ruleGetMatch[1]);
      return { rule: archive.get(version) };
    }

    if (method === 'POST' && pathname === '/api/rules') {
      const incoming = (ctx.body ?? {}) as { rule?: RuleSet } | RuleSet;
      const ruleInput = (incoming as { rule?: RuleSet }).rule ?? (incoming as RuleSet);
      const rule = archive.put(validateRuleSet(ruleInput));
      addEvent(deps, 'rule.published', { version: rule.version, name: rule.name });
      const sync = await syncRuleToExecutor(deps, rule);
      log(`发布规则版本 ${rule.version}；同步执行服务: ${sync.ok ? '成功' : `失败 ${sync.error}`}`);
      ctx.res.statusCode = 201;
      return { ok: true, rule, executorSync: sync };
    }

    // ---- 发布计划 ----
    if (method === 'POST' && pathname === '/api/plans') {
      const plan = await createPlan(deps, ctx.body);
      ctx.res.statusCode = 201;
      return planView(plan);
    }

    if (method === 'GET' && pathname === '/api/plans') {
      return { plans: state.data.planOrder.map((id) => planView(state.data.plans[id])) };
    }

    const planMatch = pathname.match(/^\/api\/plans\/([^/]+)(?:\/(.*))?$/);
    if (method === 'GET' && planMatch && !planMatch[2]) {
      return planView(getPlanOrThrow(deps, planMatch[1]));
    }

    if (method === 'POST' && planMatch) {
      const planId = planMatch[1];
      const action = planMatch[2] ?? '';
      const body = (ctx.body ?? {}) as { batchId?: string; reason?: string };

      if (action === 'pause') {
        const plan = getPlanOrThrow(deps, planId);
        if (plan.status !== 'active') throw new DomainError('PLAN_NOT_ACTIVE', `计划状态 ${plan.status}，无需暂停`, 409);
        plan.paused = true;
        state.save();
        addEvent(deps, 'plan.paused', { planId });
        return planView(plan);
      }
      if (action === 'resume') {
        const plan = getPlanOrThrow(deps, planId);
        if (plan.status !== 'active') throw new DomainError('PLAN_NOT_ACTIVE', `计划状态 ${plan.status}，无法恢复`, 409);
        plan.paused = false;
        state.save();
        addEvent(deps, 'plan.resumed', { planId });
        return planView(plan);
      }
      if (action === 'rollback') {
        const plan = await rollbackPlan(deps, planId, body.reason ? String(body.reason) : undefined);
        return planView(plan);
      }
      if (action === 'advance') {
        const plan = getPlanOrThrow(deps, planId);
        const next = plan.batches.find((b) => b.status === 'pending');
        if (!next) return { ok: true, released: false, reason: 'NO_PENDING_BATCH', plan: planView(plan) };
        const r = await releaseBatch(deps, planId, next.id);
        return { ok: true, released: true, replayed: r.replayed, batch: r.batch, plan: planView(r.plan) };
      }

      const batchReleaseMatch = action.match(/^batches\/([^/]+)\/release$/);
      if (batchReleaseMatch) {
        const r = await releaseBatch(deps, planId, batchReleaseMatch[1]);
        return { ok: true, replayed: r.replayed, batch: r.batch, plan: planView(r.plan) };
      }
    }

    if (method === 'GET' && pathname === '/api/events') {
      const limit = Math.min(Number(ctx.query.get('limit') ?? 100) || 100, 500);
      return { events: state.data.events.slice(-limit).reverse() };
    }

    sendJson(ctx.res, 404, { error: 'NOT_FOUND', path: pathname });
    return undefined;
  }, log);

  log(`协调进程已启动: http://127.0.0.1:${actualPort}（默认端口 8090）`);
  log(`  创建计划: POST /api/plans {targetVersion, batches:[{id,entryIds}]} `);
  log(`  放行批次: POST /api/plans/:id/batches/:batchId/release`);
  log(`  暂停/恢复: POST /api/plans/:id/pause|resume；回退: POST /api/plans/:id/rollback`);

  const shutdown = (sig: string) => {
    log(`收到 ${sig}，协调进程退出（状态已持久化，重启可恢复）...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[coordinator] 启动失败:', err);
  process.exit(1);
});
