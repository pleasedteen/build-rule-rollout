#!/usr/bin/env node
/**
 * 值班操作 CLI（HTTP 客户端，不含服务逻辑）。
 *
 * 用法示例：
 *   npm run cli -- rules:list
 *   npm run cli -- rules:publish examples/rules/rule-v6.json
 *   npm run cli -- plan:create --target v2 \
 *     --batch b1=entry-a --batch b2=entry-b,entry-c
 *   npm run cli -- plan:show PLAN-xxx
 *   npm run cli -- batch:release PLAN-xxx b1
 *   npm run cli -- plan:pause PLAN-xxx
 *   npm run cli -- plan:resume PLAN-xxx
 *   npm run cli -- plan:rollback PLAN-xxx
 *   npm run cli -- status
 *   npm run cli -- order --entry http://127.0.0.1:8101 --job-id J1 --branch feature/x
 *   npm run cli -- artifact --entry http://127.0.0.1:8101 --job-id J1 --type jar
 *   npm run cli -- job:get --entry http://127.0.0.1:8101 --job-id J1
 *   npm run cli -- execution:get --executor http://127.0.0.1:8200 --job-id J1
 *
 * 协调地址可用 --base 或环境变量 COORDINATOR_URL（默认 http://127.0.0.1:8090）。
 */
import * as fs from 'node:fs';
import { callJson, fetchJson, HttpCallError } from './core/http';
import { parseArgs } from './core/config';

interface CliContext {
  base: string;
  entry?: string;
  executor?: string;
  flags: Record<string, string | boolean>;
  positional: string[];
}

function flag(flags: Record<string, string | boolean>, key: string, fallback?: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string' && v) return v;
  return fallback;
}

function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function usage(): void {
  console.log(`
内部构建平台 - 值班 CLI

协调面（默认 $COORDINATOR_URL 或 http://127.0.0.1:8090）:
  rules:list                         列出已归档规则版本
  rules:publish <rule.json>          发布（归档）一个新规则版本并同步执行服务
  entries:list                       列出注册入口
  plan:create --target <version> [--note <text>]
             [--batch <id>=<entry1,entry2>]...   创建分批发布计划
             [--batches-file <file.json>]         从文件读取 batches 数组
  plan:list                          列出全部计划与进度
  plan:show <planId>                 查看计划详情/进度/暂停状态
  batch:release <planId> <batchId>   逐批放行
  plan:advance <planId>              放行下一个待处理批次（暂停时拒绝）
  plan:pause <planId>                暂停
  plan:resume <planId>               恢复
  plan:rollback <planId> [--reason]  回退
  events [--limit N]                 查看审计事件
  status                             入口与计划总览（可读文本）

入口/执行面:
  order --entry <url> --job-id <id> --branch <branch> [--artifact-type <t>]
  artifact --entry <url> --job-id <id> --type <artifactType>
  job:get --entry <url> --job-id <id>
  execution:get --executor <url> --job-id <id>

通用:
  --base <coordinatorUrl>   覆盖协调地址
  -h, --help                显示本帮助
`);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const command = parsed.positional[0] ?? 'help';
  const rest = parsed.positional.slice(1);
  const ctx: CliContext = {
    base: flag(parsed.flags, 'base', process.env.COORDINATOR_URL) ?? 'http://127.0.0.1:8090',
    entry: flag(parsed.flags, 'entry', process.env.ENTRY_URL),
    executor: flag(parsed.flags, 'executor', process.env.EXECUTOR_URL ?? 'http://127.0.0.1:8200'),
    flags: parsed.flags,
    positional: rest,
  };

  if (command === 'help' || command === '--help' || parsed.flags.help || parsed.flags.h) {
    usage();
    return;
  }

  switch (command) {
    case 'rules:list': {
      printJson(await callJson(ctx.base, 'GET', '/api/rules'));
      return;
    }
    case 'rules:publish': {
      const file = rest[0];
      if (!file) throw new Error('用法: rules:publish <rule.json>');
      const rule = JSON.parse(fs.readFileSync(file, 'utf8'));
      printJson(await callJson(ctx.base, 'POST', '/api/rules', rule));
      return;
    }
    case 'entries:list': {
      printJson(await callJson(ctx.base, 'GET', '/api/entries'));
      return;
    }
    case 'events': {
      const limit = flag(ctx.flags, 'limit') ?? '100';
      printJson(await callJson(ctx.base, 'GET', `/api/events?limit=${encodeURIComponent(limit)}`));
      return;
    }
    case 'plan:create': {
      const target = flag(ctx.flags, 'target');
      if (!target) throw new Error('缺少 --target <ruleVersion>');
      let batches: Array<{ id?: string; name?: string; entryIds: string[] }>;
      const batchesFile = flag(ctx.flags, 'batches-file');
      if (batchesFile) {
        const raw = JSON.parse(fs.readFileSync(batchesFile, 'utf8'));
        batches = Array.isArray(raw) ? raw : raw.batches;
      } else {
        const batchArgs = collectRepeatable(ctx.flags, 'batch');
        if (batchArgs.length === 0) throw new Error('请至少提供一个 --batch <id>=<entry1,entry2> 或 --batches-file');
        batches = batchArgs.map((spec) => {
          const eq = spec.indexOf('=');
          if (eq <= 0) throw new Error(`--batch 格式应为 <id>=<entry1,entry2>，收到: ${spec}`);
          return { id: spec.slice(0, eq), entryIds: spec.slice(eq + 1).split(',').map((s) => s.trim()).filter(Boolean) };
        });
      }
      const payload: Record<string, unknown> = { targetVersion: target, batches };
      const note = flag(ctx.flags, 'note');
      if (note) payload.note = note;
      const createdBy = flag(ctx.flags, 'created-by');
      if (createdBy) payload.createdBy = createdBy;
      const plan = await callJson(ctx.base, 'POST', '/api/plans', payload);
      console.log(`已创建计划 ${plan.id}（目标 ${plan.targetVersion}，${plan.batches.length} 个批次，暂停=${plan.paused}）`);
      printJson(plan);
      return;
    }
    case 'plan:list': {
      const data = await callJson(ctx.base, 'GET', '/api/plans');
      printJson(data);
      return;
    }
    case 'plan:show': {
      const id = rest[0];
      if (!id) throw new Error('用法: plan:show <planId>');
      printJson(await callJson(ctx.base, 'GET', `/api/plans/${encodeURIComponent(id)}`));
      return;
    }
    case 'batch:release': {
      const [planId, batchId] = rest;
      if (!planId || !batchId) throw new Error('用法: batch:release <planId> <batchId>');
      printJson(await callJson(ctx.base, 'POST', `/api/plans/${encodeURIComponent(planId)}/batches/${encodeURIComponent(batchId)}/release`));
      return;
    }
    case 'plan:advance': {
      const id = rest[0];
      if (!id) throw new Error('用法: plan:advance <planId>');
      printJson(await callJson(ctx.base, 'POST', `/api/plans/${encodeURIComponent(id)}/advance`));
      return;
    }
    case 'plan:pause': {
      const id = rest[0];
      if (!id) throw new Error('用法: plan:pause <planId>');
      printJson(await callJson(ctx.base, 'POST', `/api/plans/${encodeURIComponent(id)}/pause`));
      return;
    }
    case 'plan:resume': {
      const id = rest[0];
      if (!id) throw new Error('用法: plan:resume <planId>');
      printJson(await callJson(ctx.base, 'POST', `/api/plans/${encodeURIComponent(id)}/resume`));
      return;
    }
    case 'plan:rollback': {
      const id = rest[0];
      if (!id) throw new Error('用法: plan:rollback <planId>');
      const reason = flag(ctx.flags, 'reason');
      printJson(await callJson(ctx.base, 'POST', `/api/plans/${encodeURIComponent(id)}/rollback`, reason ? { reason } : {}));
      return;
    }
    case 'status': {
      const [entries, plansData, health] = await Promise.all([
        callJson(ctx.base, 'GET', '/api/entries').catch(() => null),
        callJson(ctx.base, 'GET', '/api/plans').catch(() => null),
        fetchJson(ctx.base, 'GET', '/health').catch(() => null),
      ]);
      if (!health || health.status !== 200) {
        console.log(`协调进程不可达: ${ctx.base}（入口与执行服务仍可独立运行）`);
        process.exitCode = 1;
        return;
      }
      console.log(`协调进程 ${ctx.base}  pid=${health.json.pid}  规则版本: ${health.json.ruleVersions.join(', ')}`);
      console.log('\n入口:');
      for (const e of entries?.entries ?? []) {
        console.log(`  - ${e.id.padEnd(10)} ${e.baseUrl.padEnd(28)} 启用版本=${e.activeVersion ?? '?'}  来源=${e.source}`);
      }
      console.log('\n发布计划:');
      for (const p of plansData?.plans ?? []) {
        const pg = p.progress;
        const pause = p.paused ? ' [已暂停]' : '';
        console.log(
          `  - ${p.id} 目标=${p.targetVersion} 状态=${p.status}${pause} 进度=${pg.batchesReleased}/${pg.batchesTotal} 批次 (${pg.percent}%) 入口=${pg.entriesReleased}/${pg.entriesTotal}`,
        );
        for (const b of p.batches) {
          console.log(`      · 批次 ${b.id.padEnd(6)} ${b.status.padEnd(10)} [${b.entryIds.join(', ')}]${b.error ? ` 错误=${b.error}` : ''}`);
        }
      }
      return;
    }
    case 'order': {
      if (!ctx.entry) throw new Error('缺少 --entry <entryUrl>（或 ENTRY_URL）');
      const jobId = flag(ctx.flags, 'job-id');
      const branch = flag(ctx.flags, 'branch');
      if (!jobId || !branch) throw new Error('order 需要 --job-id 与 --branch');
      const payload: Record<string, unknown> = { jobId, branch };
      const artifactType = flag(ctx.flags, 'artifact-type');
      if (artifactType) payload.artifactType = artifactType;
      const r = await fetchJson(ctx.entry, 'POST', '/api/orders', payload, 15000);
      console.log(`HTTP ${r.status}`);
      printJson(r.json ?? r.text);
      if (r.status >= 400) process.exitCode = 1;
      return;
    }
    case 'artifact': {
      if (!ctx.entry) throw new Error('缺少 --entry <entryUrl>（或 ENTRY_URL）');
      const jobId = flag(ctx.flags, 'job-id');
      const type = flag(ctx.flags, 'type');
      if (!jobId || !type) throw new Error('artifact 需要 --job-id 与 --type');
      const r = await fetchJson(ctx.entry, 'POST', `/api/jobs/${encodeURIComponent(jobId)}/artifact`, { artifactType: type }, 15000);
      console.log(`HTTP ${r.status}`);
      printJson(r.json ?? r.text);
      if (r.status >= 400) process.exitCode = 1;
      return;
    }
    case 'job:get': {
      if (!ctx.entry) throw new Error('缺少 --entry <entryUrl>（或 ENTRY_URL）');
      const jobId = flag(ctx.flags, 'job-id') ?? rest[0];
      if (!jobId) throw new Error('job:get 需要 --job-id');
      printJson(await callJson(ctx.entry, 'GET', `/api/jobs/${encodeURIComponent(jobId)}`));
      return;
    }
    case 'execution:get': {
      if (!ctx.executor) throw new Error('缺少 --executor <executorUrl>');
      const jobId = flag(ctx.flags, 'job-id') ?? rest[0];
      if (!jobId) throw new Error('execution:get 需要 --job-id');
      printJson(await callJson(ctx.executor, 'GET', `/api/executions/${encodeURIComponent(jobId)}`));
      return;
    }
    default:
      console.error(`未知命令: ${command}\n`);
      usage();
      process.exitCode = 2;
  }
}

/** 收集可重复的 --batch a=b 形式参数（parseArgs 只保留最后一个同名 flag，故直接扫 argv） */
function collectRepeatable(flags: Record<string, string | boolean>, key: string): string[] {
  void flags;
  const out: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${key}` && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out.push(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith(`--${key}=`)) {
      out.push(argv[i].slice(key.length + 3));
    }
  }
  return out;
}

main().catch((err) => {
  if (err instanceof HttpCallError) {
    console.error(`CLI 错误: [${err.code} / HTTP ${err.status}] ${err.message}`);
  } else {
    console.error(`CLI 错误: ${err?.message ?? err}`);
  }
  process.exit(1);
});
