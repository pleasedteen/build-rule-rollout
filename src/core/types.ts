/**
 * 平台领域类型定义。
 *
 * 核心不变量：
 *  - RuleSet（规则版本）不可变，版本号全局唯一，归档到磁盘；
 *  - 作业（Job）在入口接单时绑定 ruleVersion，之后规则发布/回退都不改变该绑定；
 *  - 执行服务始终按作业绑定的 ruleVersion 取得完整规则快照进行校验。
 */

export const BUILD_LEVELS = ['BUILD_LEVEL_1', 'BUILD_LEVEL_2', 'BUILD_LEVEL_3', 'BUILD_LEVEL_4'] as const;
export type BuildLevel = (typeof BUILD_LEVELS)[number];

export const VALIDATION_LEVELS = [
  'VALIDATE_LEVEL_1',
  'VALIDATE_LEVEL_2',
  'VALIDATE_LEVEL_3',
  'VALIDATE_LEVEL_4',
] as const;
export type ValidationLevel = (typeof VALIDATION_LEVELS)[number];

export const LEVEL_RANK: Record<string, number> = {
  BUILD_LEVEL_1: 1,
  BUILD_LEVEL_2: 2,
  BUILD_LEVEL_3: 3,
  BUILD_LEVEL_4: 4,
  VALIDATE_LEVEL_1: 1,
  VALIDATE_LEVEL_2: 2,
  VALIDATE_LEVEL_3: 3,
  VALIDATE_LEVEL_4: 4,
};

export interface BuildRuleEntry {
  /** 分支匹配模式，支持 * 通配，例如 feature/*、release/* */
  pattern: string;
  level: BuildLevel;
}

export interface ValidationRuleEntry {
  /** 制品类型匹配模式，支持 * 通配，例如 docker-image、java-* */
  type: string;
  level: ValidationLevel;
}

/** 一个不可变的完整规则版本 */
export interface RuleSet {
  version: string;
  name?: string;
  description?: string;
  publishedAt?: string;
  build: {
    defaultLevel: BuildLevel;
    branches: BuildRuleEntry[];
  };
  validation: {
    defaultLevel: ValidationLevel;
    artifactTypes: ValidationRuleEntry[];
  };
}

export interface BuildResult {
  branch: string;
  level: BuildLevel;
  rank: number;
  /** 命中的模式；走默认规则时为 '*' */
  matched: string;
}

export interface ValidationResult {
  artifactType: string;
  level: ValidationLevel;
  rank: number;
  matched: string;
}

/** 入口作业生命周期阶段 */
export type JobPhase = 'awaiting_artifact' | 'artifact_submitted' | 'validated';

export interface JobHistoryEvent {
  at: string;
  event: string;
  detail?: Record<string, unknown>;
}

export interface HandoffState {
  status: 'pending' | 'sending' | 'done' | 'failed';
  attempts: number;
  lastError?: string;
  updatedAt: string;
}

/** 入口侧持久化的作业记录 */
export interface Job {
  id: string;
  entryId: string;
  branch: string;
  note?: string;
  phase: JobPhase;
  /** 接单时绑定的规则版本 —— 永不改变 */
  ruleVersion: string;
  build: BuildResult;
  artifact: { type: string; submittedAt: string } | null;
  validation: ValidationResult | null;
  handoff: HandoffState | null;
  createdAt: string;
  updatedAt: string;
  history: JobHistoryEvent[];
}

/** 执行服务侧持久化的校验记录 */
export interface ExecutionRecord {
  jobId: string;
  entryId?: string;
  ruleVersion: string;
  artifactType: string;
  result: ValidationResult;
  replay?: boolean;
  createdAt: string;
  validatedAt: string;
}

export type BatchStatus = 'pending' | 'releasing' | 'released' | 'failed' | 'cancelled' | 'rolled_back';
export type PlanStatus = 'active' | 'completed' | 'rolled_back';

export interface BatchReleaseResult {
  entryId: string;
  ok: boolean;
  version?: string;
  error?: string;
  at: string;
}

export interface ReleaseBatch {
  id: string;
  name?: string;
  entryIds: string[];
  status: BatchStatus;
  createdAt: string;
  releasedAt?: string;
  error?: string;
  results?: BatchReleaseResult[];
}

export interface RollbackInfo {
  at: string;
  reason?: string;
  /** 每个入口本轮开始前启用的版本 */
  restored: Record<string, string>;
  results: BatchReleaseResult[];
}

/** 协调进程持久化的发布计划 */
export interface ReleasePlan {
  id: string;
  targetVersion: string;
  createdBy: string;
  note?: string;
  status: PlanStatus;
  paused: boolean;
  createdAt: string;
  completedAt?: string;
  batches: ReleaseBatch[];
  /** 计划创建时各入口当前启用版本（回退基线） */
  baselines: Record<string, string>;
  /** 已成功放行（实际激活过目标版本）的入口 */
  releasedEntryIds: string[];
  rollback?: RollbackInfo | null;
}

export interface EntryRegistryInfo {
  id: string;
  baseUrl: string;
  activeVersion: string | null;
  source: 'config' | 'register';
  registeredAt: string;
  lastSeenAt: string;
}

export interface AuditEvent {
  at: string;
  type: string;
  detail?: Record<string, unknown>;
}

export interface CoordinatorState {
  seq: number;
  entries: Record<string, EntryRegistryInfo>;
  plans: Record<string, ReleasePlan>;
  planOrder: string[];
  events: AuditEvent[];
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}
