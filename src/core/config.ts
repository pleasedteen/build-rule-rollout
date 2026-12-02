import * as path from 'node:path';

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

/** 解析 --key value / --key=value / --boolean 形式的命令行参数 */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function flagString(flags: Record<string, string | boolean>, key: string, env?: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string' && v !== '') return v;
  if (env && process.env[env]) return process.env[env];
  return undefined;
}

export function flagNumber(
  flags: Record<string, string | boolean>,
  key: string,
  env: string | undefined,
  fallback: number,
): number {
  const raw = flagString(flags, key, env);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 项目根目录（dist/core/config.js -> 上两级） */
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
export const DEFAULT_SEED_DIR = path.join(PROJECT_ROOT, 'examples', 'rules');

export function nowIso(): string {
  return new Date().toISOString();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

let counter = 0;
export function newId(prefix: string): string {
  counter = (counter + 1) % 100000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}-${rand}`;
}

export function createLogger(service: string) {
  return (msg: string): void => {
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 23);
    console.log(`[${ts}] [${service}] ${msg}`);
  };
}

/**
 * 解析 ENTRY_ENDPOINTS："entry-a=http://127.0.0.1:8101,entry-b=http://..."
 * 用于协调进程在入口动态注册之前就知道入口地址。
 */
export function parseEntryEndpoints(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const [id, url] = part.split('=');
    if (id && url) out[id.trim()] = url.trim();
  }
  return out;
}
