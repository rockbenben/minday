import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { AuthUser, UserRole } from '../shared/types.js';
import { DEFAULT_USER_ID, getSetting } from './db.js';
import {
  constantTimeStringEqual,
  hashPassword,
  normalizeUsername,
  validatePassword,
  validateUsername,
  verifyPassword,
} from './password.js';

export {
  constantTimeStringEqual,
  hashPassword,
  normalizeUsername,
  validatePassword,
  validateUsername,
  verifyPassword,
};

export const SESSION_COOKIE_NAME = 'ai_stream_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

export type AuthVia = 'cookie' | 'bearer' | 'no_auth';

export type AppVariables = {
  user: AuthUser;
  authVia: AuthVia;
};

export interface DbUserRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  password_hash: string;
  api_token: string;
  token_version: number;
  disabled: number;
  created_at: string;
  updated_at: string;
}

export function toAuthUser(row: Pick<DbUserRow, 'id' | 'username' | 'display_name' | 'role'>): AuthUser {
  const role: UserRole = row.role === 'admin' ? 'admin' : 'user';
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role,
  };
}

export function getAuthUser(c: Context): AuthUser {
  return (c as Context<{ Variables: AppVariables }>).get('user');
}

export function getAuthVia(c: Context): AuthVia {
  return (c as Context<{ Variables: AppVariables }>).get('authVia');
}

export function isAuthRequired(
  dbOrEnv?: DatabaseSync | NodeJS.ProcessEnv,
  maybeEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!dbOrEnv) {
    return Boolean(maybeEnv.APP_PASSWORD?.trim());
  }
  if (typeof (dbOrEnv as DatabaseSync).prepare !== 'function') {
    const env = dbOrEnv as NodeJS.ProcessEnv;
    return Boolean(env.APP_PASSWORD?.trim());
  }
  const db = dbOrEnv as DatabaseSync;
  if (maybeEnv.APP_PASSWORD?.trim()) return true;
  const row = db
    .prepare("SELECT 1 AS hit FROM users WHERE password_hash != '' LIMIT 1")
    .get() as { hit: number } | undefined;
  return Boolean(row?.hit);
}

export function assertProductionPassword(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === 'production' && !env.APP_PASSWORD?.trim()) {
    if (env.ALLOW_NO_AUTH?.trim() === '1') {
      console.warn(
        '[startup] 警告：已启用 ALLOW_NO_AUTH=1，当前以无密码模式启动，请仅在可信内网或外层反向代理鉴权后使用。',
      );
      return;
    }
    throw new Error(
      '生产环境（NODE_ENV=production）必须设置 APP_PASSWORD 环境变量；若仅在可信内网免密使用，请显式设置 ALLOW_NO_AUTH=1。',
    );
  }
}

export function signSessionToken(
  secret: string,
  userId: number = DEFAULT_USER_ID,
  tokenVersion: number = 1,
  nowMs: number = Date.now(),
): string {
  const exp = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const payload = `v2.${userId}.${tokenVersion}.${exp}`;
  const sig = createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined,
  secret: string,
  nowMs: number = Date.now(),
): { userId: number; tokenVersion: number } | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== 'v2') return null;
  const userId = Number(parts[1]);
  const tokenVersion = Number(parts[2]);
  const exp = Number(parts[3]);
  if (
    !Number.isInteger(userId) ||
    userId <= 0 ||
    !Number.isInteger(tokenVersion) ||
    tokenVersion < 1 ||
    !Number.isFinite(exp) ||
    exp < Math.floor(nowMs / 1000)
  ) {
    return null;
  }
  const payload = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3]}`;
  const expectedSig = createHmac('sha256', secret).update(payload).digest('hex');
  if (!constantTimeStringEqual(parts[4] ?? '', expectedSig)) {
    return null;
  }
  return { userId, tokenVersion };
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
  userId: number = DEFAULT_USER_ID,
  tokenVersion: number = 1,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const token = signSessionToken(secret, userId, tokenVersion);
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

const MAX_TRACKED_IPS = 512;
// 换头/换源 IP 也换不掉的总量闸门：即便调用方能自选限流键，整个窗口内的失败总数仍然封顶。
const GLOBAL_MAX_FAILURES = 20;

export class LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly attempts = new Map<string, number[]>();
  private readonly globalFailures: number[] = [];

  constructor(maxAttempts = 5, windowMs = 60_000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  /** 防爆破的键来自请求头，被刷时不能让 Map 无界增长：超过阈值就清掉整张过期的表 */
  private sweep(now: number): void {
    for (const [key, list] of this.attempts) {
      if (list.every((t) => now - t >= this.windowMs)) {
        this.attempts.delete(key);
      }
    }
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
    if (this.attempts.size > MAX_TRACKED_IPS) {
      this.sweep(now);
    }
    while (this.globalFailures.length > 0 && now - this.globalFailures[0]! >= this.windowMs) {
      this.globalFailures.shift();
    }
    if (this.globalFailures.length >= GLOBAL_MAX_FAILURES) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((this.windowMs - (now - this.globalFailures[0]!)) / 1000),
      );
      return { allowed: false, retryAfterSec };
    }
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
    this.globalFailures.push(now);
  }

  reset(ip: string): void {
    this.attempts.delete(ip);
  }
}

export function getClientIp(c: Context, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TRUST_PROXY !== '0') {
    // 只信最近一跳：反向代理会把真实来源追加到 X-Forwarded-For 末尾，取最左一跳
    // 等于把限流键交给调用方自己填，5 次/分钟的防爆破可以被随意换头绕过。
    const hops = c.req
      .header('x-forwarded-for')
      ?.split(',')
      .map((hop) => hop.trim())
      .filter(Boolean);
    const nearest = hops?.[hops.length - 1];
    if (nearest) return nearest;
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

export function resolveWebUser(
  c: Context,
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): AuthUser | null {
  if (!isAuthRequired(db, env)) {
    const adminRow = db
      .prepare('SELECT id, username, display_name, role, disabled FROM users WHERE id = ?')
      .get(DEFAULT_USER_ID) as
      | Pick<DbUserRow, 'id' | 'username' | 'display_name' | 'role' | 'disabled'>
      | undefined;
    if (!adminRow || adminRow.disabled !== 0) return null;
    return toAuthUser(adminRow);
  }

  const cookie = getCookie(c, SESSION_COOKIE_NAME);
  const secret = getCookieSecret(db, env);
  const verified = verifySessionToken(cookie, secret);
  if (!verified) return null;

  const row = db
    .prepare(
      'SELECT id, username, display_name, role, token_version, disabled FROM users WHERE id = ?',
    )
    .get(verified.userId) as
    | Pick<DbUserRow, 'id' | 'username' | 'display_name' | 'role' | 'token_version' | 'disabled'>
    | undefined;
  if (!row || row.disabled !== 0 || row.token_version !== verified.tokenVersion) {
    return null;
  }
  return toAuthUser(row);
}

export function resolveBearerUser(c: Context, db: DatabaseSync): AuthUser | null {
  const auth = c.req.header('authorization')?.trim();
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return null;
  const token = match[1]!.trim();
  if (!token) return null;

  const row = db
    .prepare(
      'SELECT id, username, display_name, role, api_token, disabled FROM users WHERE api_token = ? AND disabled = 0',
    )
    .get(token) as
    | Pick<DbUserRow, 'id' | 'username' | 'display_name' | 'role' | 'api_token' | 'disabled'>
    | undefined;
  if (!row || !constantTimeStringEqual(token, row.api_token)) {
    return null;
  }
  return toAuthUser(row);
}

export function isWebAuthenticated(
  c: Context,
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveWebUser(c, db, env) !== null;
}

export function isBearerAuthenticated(c: Context, db: DatabaseSync): boolean {
  return resolveBearerUser(c, db) !== null;
}

export function createWebAuthMiddleware(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): MiddlewareHandler {
  return async (c, next) => {
    const user = resolveWebUser(c, db, env);
    if (!user) {
      return c.json({ error: '未登录或会话已过期' }, 401);
    }
    (c as Context<{ Variables: AppVariables }>).set('user', user);
    (c as Context<{ Variables: AppVariables }>).set(
      'authVia',
      isAuthRequired(db, env) ? 'cookie' : 'no_auth',
    );
    await next();
  };
}

export function createCaptureAuthMiddleware(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): MiddlewareHandler {
  return async (c, next) => {
    const webUser = resolveWebUser(c, db, env);
    if (webUser) {
      (c as Context<{ Variables: AppVariables }>).set('user', webUser);
      (c as Context<{ Variables: AppVariables }>).set(
        'authVia',
        isAuthRequired(db, env) ? 'cookie' : 'no_auth',
      );
      await next();
      return;
    }
    const bearerUser = resolveBearerUser(c, db);
    if (bearerUser) {
      (c as Context<{ Variables: AppVariables }>).set('user', bearerUser);
      (c as Context<{ Variables: AppVariables }>).set('authVia', 'bearer');
      await next();
      return;
    }
    return c.json({ error: '未登录且缺少有效的 Bearer Token' }, 401);
  };
}

export function createAdminAuthMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const user = getAuthUser(c);
    if (!user || user.role !== 'admin') {
      return c.json({ error: '需要管理员权限' }, 403);
    }
    await next();
  };
}
