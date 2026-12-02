import { RuleSet } from './types';

export interface CacheStats {
  /** 缓存容量上限（完整规则版本数），执行实例恒为 2 */
  maxCompleteVersions: number;
  /** 当前驻留内存的完整规则版本 */
  loaded: string[];
  size: number;
  /** 历史同时驻留峰值（任何时刻都不得超过上限） */
  highWaterMark: number;
  /** 未命中后从归档加载的次数 */
  loadCount: number;
  /** LRU 淘汰次数 */
  evictionCount: number;
}

export interface CacheGetResult {
  rule: RuleSet;
  cached: boolean;
}

/**
 * 完整规则版本的 LRU 缓存。
 *
 * 关键约束：每个执行实例同时加载的「完整规则」最多 max 版（生产配置为 2）。
 * 规则正文持久化在磁盘 RuleArchive 中，因此被淘汰的历史版本（例如作业绑定的
 * 旧版本）在需要时仍可重新加载并完成校验，不受缓存上限影响。
 */
export class RuleVersionCache {
  private readonly map = new Map<string, RuleSet>();
  highWaterMark = 0;
  loadCount = 0;
  evictionCount = 0;

  constructor(
    private readonly max: number,
    private readonly loader: (version: string) => RuleSet,
  ) {
    if (!Number.isInteger(max) || max < 1) throw new Error('cache max must be a positive integer');
  }

  size(): number {
    return this.map.size;
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  get(version: string): CacheGetResult {
    const existing = this.map.get(version);
    if (existing) {
      // LRU：命中后移到最新位置（Map 迭代顺序即 LRU 顺序）
      this.map.delete(version);
      this.map.set(version, existing);
      return { rule: existing, cached: true };
    }

    const rule = this.loader(version); // 可能抛出 RuleNotFoundError
    this.map.set(version, rule);
    this.loadCount += 1;

    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.map.delete(oldest);
      this.evictionCount += 1;
    }
    this.highWaterMark = Math.max(this.highWaterMark, this.map.size);
    return { rule, cached: false };
  }

  stats(): CacheStats {
    return {
      maxCompleteVersions: this.max,
      loaded: this.keys(),
      size: this.map.size,
      highWaterMark: this.highWaterMark,
      loadCount: this.loadCount,
      evictionCount: this.evictionCount,
    };
  }
}
