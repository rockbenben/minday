import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import { getSetting } from './db.js';

export const SESSION_COOKIE_NAME = 'ai_stream_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

export function isAuthRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.APP_PASSWORD?.trim());
}

export function assertProductionPassword(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === 'production' && !env.APP_PASSWORD?.trim()) {
    throw new Error(
      '生产环境（NODE_ENV=production）必须设置 APP_PASSWORD 环境变量，拒绝无鉴权启动。',
    );
  }
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function signSessionToken(secret: string, nowMs: number = Date.now()): string {
  const exp = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const payload = `v1.${exp}`;
  const sig = createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined,
  secret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Math.floor(nowMs / 1000)) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expectedSig = createHmac('sha256', secret).update(payload).digest('hex');
  return constantTimeStringEqual(parts[2] ?? '', expectedSig);
}

export function isHttpsRequest(c: Context, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.TRUST_PROXY !== '0') {
    const forwarded = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (forwarded) return forwarded === 'https';
  }
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function issueSessionCookie(
  c: Context,
  secret: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const token = signSessionToken(secret);
  setCookie(c, SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
    secure: isHttpsRequest(c, env),
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
}

export class LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly attempts = new Map<string, number[]>();

  constructor(maxAttempts = 5, windowMs = 60_000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  private prune(ip: string, now: number): number[] {
    const list = (this.attempts.get(ip) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) {
      this.attempts.delete(ip);
    } else {
      this.attempts.set(ip, list);
    }
    return list;
  }

  check(ip: string, now: number = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const list = this.prune(ip, now);
    if (list.length < this.maxAttempts) {
      return { allowed: true, retryAfterSec: 0 };
    }
    const oldest = list[0]!;
    const retryAfterSec = Math.max(1, Math.ceil((this.windowMs - (now - oldest)) / 1000));
    return { allowed: false, retryAfterSec };
  }

  recordFailure(ip: string, now: number = Date.now()): void {
    const list = this.prune(ip, now);
    list.push(now);
    this.attempts.set(ip, list);
  }

  reset(ip: string): void {
    this.attempts.delete(ip);
  }
}

export function getClientIp(c: Context, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TRUST_PROXY !== '0') {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  try {
    const addr = getConnInfo(c)?.remote?.address?.trim();
    if (addr) return addr;
  } catch {
    // Non-Node test runtime (e.g. app.request without socket)
  }
  return 'local';
}

export function getCookieSecret(db: DatabaseSync, env: NodeJS.ProcessEnv = process.env): string {
  return env.COOKIE_SECRET?.trim() || getSetting(db, 'cookie_secret') || '';
}

export function isWebAuthenticated(
  c: Context,
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isAuthRequired(env)) return true;
  const cookie = getCookie(c, SESSION_COOKIE_NAME);
  const secret = getCookieSecret(db, env);
  if (!secret) return false;
  return verifySessionToken(cookie, secret);
}

export function isBearerAuthenticated(c: Context, db: DatabaseSync): boolean {
  const auth = c.req.header('authorization')?.trim();
  if (!auth) return false;
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return false;
  const expected = getSetting(db, 'api_token');
  if (!expected) return false;
  return constantTimeStringEqual(match[1]!.trim(), expected);
}

export function createWebAuthMiddleware(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): MiddlewareHandler {
  return async (c, next) => {
    if (!isWebAuthenticated(c, db, env)) {
      return c.json({ error: '未登录或会话已过期' }, 401);
    }
    await next();
  };
}

export function createCaptureAuthMiddleware(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): MiddlewareHandler {
  return async (c, next) => {
    if (isWebAuthenticated(c, db, env) || isBearerAuthenticated(c, db)) {
      await next();
      return;
    }
    return c.json({ error: '未登录且缺少有效的 Bearer Token' }, 401);
  };
}
