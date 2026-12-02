import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { DomainError } from './types';

export interface ApiContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  query: URLSearchParams;
  body: unknown;
}

export type ApiHandler = (ctx: ApiContext) => Promise<unknown> | unknown;

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof DomainError) {
    sendJson(res, err.httpStatus, { error: err.code, message: err.message, ...(err.extra ?? {}) });
    return;
  }
  const e = err as Error & { statusCode?: number };
  const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
  sendJson(res, status, { error: 'INTERNAL_ERROR', message: e?.message ?? String(err) });
}

export function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new DomainError('PAYLOAD_TOO_LARGE', '请求体超过 2MB 上限', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve(undefined);
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new DomainError('INVALID_JSON', '请求体不是合法 JSON', 400));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 启动一个 JSON API 服务。handler 抛出的 DomainError 会被映射为对应状态码，
 * 其余异常为 500。监听失败（端口占用等）直接向上抛出。
 */
export async function startJsonServer(
  port: number,
  handler: ApiHandler,
  log?: (msg: string) => void,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(req) : undefined;
      const result = await handler({
        req,
        res,
        method,
        pathname: url.pathname,
        query: url.searchParams,
        body,
      });
      if (res.writableEnded) return;
      if (result === undefined) {
        sendJson(res, 204, null);
        return;
      }
      sendJson(res, res.statusCode === 200 ? 200 : res.statusCode || 200, result);
    } catch (err) {
      if (!res.writableEnded) sendError(res, err);
      else log?.(`请求处理异常: ${(err as Error)?.stack ?? err}`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const actualPort = (server.address() as AddressInfo).port;
  return { server, port: actualPort };
}

export function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

export interface FetchResult {
  status: number;
  json: any;
  text: string;
}

/** 带超时的 JSON HTTP 客户端（Node 18+ 内置 fetch） */
export async function fetchJson(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
  timeoutMs = 10000,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}${pathname}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await resp.text();
    let json: any = null;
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

export class HttpCallError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly json?: any,
  ) {
    super(message);
    this.name = 'HttpCallError';
  }
}

/** 调用成功（2xx）返回 json，否则抛 HttpCallError */
export async function callJson(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
  timeoutMs = 10000,
): Promise<any> {
  const r = await fetchJson(baseUrl, method, pathname, body, timeoutMs);
  if (r.status >= 200 && r.status < 300) return r.json;
  const code = r.json?.error ?? 'HTTP_ERROR';
  throw new HttpCallError(r.status, code, r.json?.message ?? `HTTP ${r.status}`, r.json);
}
