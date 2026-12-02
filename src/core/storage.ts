import * as fs from 'node:fs';
import * as path from 'node:path';
import { DomainError, RuleSet } from './types';
import { validateRuleSet } from './rules';

/**
 * 本地文件持久化：
 *  - JsonState<T>：单个 JSON 状态文件，写入采用「临时文件 + rename」原子替换，
 *    进程重启后状态（计划进度、暂停标记、作业、执行记录）完整恢复；
 *  - RuleArchive：每个规则版本一个不可变 JSON 文件（rules/<version>.json），
 *    历史版本始终可查，执行服务的内存缓存只保留最多两版「完整规则」。
 */

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJsonFile<T>(file: string, fallback: T): T {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return JSON.parse(text) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw err;
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export class JsonState<T> {
  readonly file: string;
  data: T;

  constructor(dataDir: string, fileName: string, private readonly initial: () => T) {
    ensureDir(dataDir);
    this.file = path.join(dataDir, fileName);
    this.data = readJsonFile<T>(this.file, initial());
  }

  save(): void {
    writeJsonAtomic(this.file, this.data);
  }

  /** 在一次同步变更后立即落盘 */
  mutate(fn: (data: T) => void): T {
    fn(this.data);
    this.save();
    return this.data;
  }
}

export class RuleNotFoundError extends DomainError {
  constructor(version: string) {
    super('RULE_VERSION_MISSING', `规则版本不存在: ${version}`, 404, { version });
    this.name = 'RuleNotFoundError';
  }
}

function safeVersionFile(version: string): string {
  return version.replace(/[^A-Za-z0-9._-]/g, '_');
}

export class RuleArchive {
  readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'rules');
    ensureDir(this.dir);
  }

  fileFor(version: string): string {
    return path.join(this.dir, `${safeVersionFile(version)}.json`);
  }

  has(version: string): boolean {
    return fs.existsSync(this.fileFor(version));
  }

  list(): string[] {
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          const rule = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')) as RuleSet;
          return rule.version;
        } catch {
          return f.replace(/\.json$/, '');
        }
      })
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  put(rule: RuleSet): RuleSet {
    const normalized = validateRuleSet(rule);
    writeJsonAtomic(this.fileFor(normalized.version), normalized);
    return normalized;
  }

  get(version: string): RuleSet {
    const file = this.fileFor(version);
    if (!fs.existsSync(file)) throw new RuleNotFoundError(version);
    return validateRuleSet(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  /**
   * 从样例/种子目录导入规则文件。已存在的版本视为不可变，不覆盖。
   * 返回本次导入的版本列表。
   */
  seedFromDir(seedDir: string): string[] {
    if (!seedDir || !fs.existsSync(seedDir)) return [];
    const imported: string[] = [];
    for (const f of fs.readdirSync(seedDir).filter((x) => x.endsWith('.json'))) {
      const full = path.join(seedDir, f);
      try {
        const rule = validateRuleSet(JSON.parse(fs.readFileSync(full, 'utf8')));
        if (!this.has(rule.version)) {
          writeJsonAtomic(this.fileFor(rule.version), rule);
          imported.push(rule.version);
        }
      } catch (err) {
        // 种子目录里允许放非规则 JSON（如作业样例放在别的目录）；规则目录内的坏文件要暴露
        if (f.startsWith('rule-') || f.startsWith('rule_')) throw err;
      }
    }
    return imported.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  summaries(): Array<{ version: string; name?: string; description?: string }> {
    return this.list().map((v) => {
      try {
        const r = this.get(v);
        return { version: r.version, name: r.name, description: r.description };
      } catch {
        return { version: v };
      }
    });
  }
}
