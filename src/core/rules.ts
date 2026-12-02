import {
  BuildLevel,
  BUILD_LEVELS,
  DomainError,
  LEVEL_RANK,
  RuleSet,
  ValidationLevel,
  VALIDATION_LEVELS,
} from './types';

/**
 * 极简 glob 匹配：仅支持 '*' 通配（匹配任意字符，包括 '/'），其余字符按字面量匹配。
 * 例：matchPattern('feature/*', 'feature/login') === true
 */
export function matchPattern(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

export function rankOf(level: string): number {
  return LEVEL_RANK[level] ?? 0;
}

/** 按规则版本与分支计算构建级别（第一条命中的分支规则优先，否则默认级别） */
export function evaluateBuild(rule: RuleSet, branch: string) {
  if (typeof branch !== 'string' || branch.trim() === '') {
    throw new DomainError('INVALID_BRANCH', 'branch 必须是非空字符串', 400);
  }
  for (const entry of rule.build.branches) {
    if (matchPattern(entry.pattern, branch)) {
      return {
        branch,
        level: entry.level as BuildLevel,
        rank: rankOf(entry.level),
        matched: entry.pattern,
      };
    }
  }
  return {
    branch,
    level: rule.build.defaultLevel,
    rank: rankOf(rule.build.defaultLevel),
    matched: '*',
  };
}

/** 按同一规则版本与制品类型计算校验级别 */
export function evaluateValidation(rule: RuleSet, artifactType: string) {
  if (typeof artifactType !== 'string' || artifactType.trim() === '') {
    throw new DomainError('INVALID_ARTIFACT_TYPE', 'artifactType 必须是非空字符串', 400);
  }
  for (const entry of rule.validation.artifactTypes) {
    if (matchPattern(entry.type, artifactType)) {
      return {
        artifactType,
        level: entry.level as ValidationLevel,
        rank: rankOf(entry.level),
        matched: entry.type,
      };
    }
  }
  return {
    artifactType,
    level: rule.validation.defaultLevel,
    rank: rankOf(rule.validation.defaultLevel),
    matched: '*',
  };
}

const VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** 校验规则快照结构，返回规范化后的 RuleSet（不做深拷贝以外的变换） */
export function validateRuleSet(input: unknown): RuleSet {
  if (!input || typeof input !== 'object') {
    throw new DomainError('INVALID_RULE', '规则必须是 JSON 对象', 400);
  }
  const r = input as Record<string, unknown>;
  if (typeof r.version !== 'string' || !VERSION_RE.test(r.version)) {
    throw new DomainError('INVALID_RULE_VERSION', 'rule.version 必须匹配 ^[A-Za-z0-9._-]{1,64}$', 400);
  }
  const build = r.build as RuleSet['build'] | undefined;
  const validation = r.validation as RuleSet['validation'] | undefined;
  if (!build || !Array.isArray(build.branches) || !isBuildLevel(build.defaultLevel)) {
    throw new DomainError('INVALID_RULE_BUILD', 'build.defaultLevel 非法或 build.branches 不是数组', 400);
  }
  if (!validation || !Array.isArray(validation.artifactTypes) || !isValidationLevel(validation.defaultLevel)) {
    throw new DomainError('INVALID_RULE_VALIDATION', 'validation.defaultLevel 非法或 artifactTypes 不是数组', 400);
  }
  for (const b of build.branches) {
    if (!b || typeof b.pattern !== 'string' || !isBuildLevel(b.level)) {
      throw new DomainError('INVALID_RULE_BUILD_ENTRY', 'build.branches 条目需要 pattern 与合法 level', 400);
    }
  }
  for (const v of validation.artifactTypes) {
    if (!v || typeof v.type !== 'string' || !isValidationLevel(v.level)) {
      throw new DomainError('INVALID_RULE_VALIDATION_ENTRY', 'validation.artifactTypes 条目需要 type 与合法 level', 400);
    }
  }
  return {
    version: r.version,
    name: typeof r.name === 'string' ? r.name : undefined,
    description: typeof r.description === 'string' ? r.description : undefined,
    publishedAt: typeof r.publishedAt === 'string' ? r.publishedAt : undefined,
    build: {
      defaultLevel: build.defaultLevel,
      branches: build.branches.map((b) => ({ pattern: b.pattern, level: b.level })),
    },
    validation: {
      defaultLevel: validation.defaultLevel,
      artifactTypes: validation.artifactTypes.map((v) => ({ type: v.type, level: v.level })),
    },
  };
}

function isBuildLevel(v: unknown): v is BuildLevel {
  return typeof v === 'string' && (BUILD_LEVELS as readonly string[]).includes(v);
}

function isValidationLevel(v: unknown): v is ValidationLevel {
  return typeof v === 'string' && (VALIDATION_LEVELS as readonly string[]).includes(v);
}
