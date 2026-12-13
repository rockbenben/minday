import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  clearSessionCookie,
  createWebAuthMiddleware,
  getAuthUser,
  getClientIp,
  getCookieSecret,
  hashPassword,
  isAuthRequired,
  issueSessionCookie,
  LoginRateLimiter,
  normalizeUsername,
  resolveWebUser,
  toAuthUser,
  validatePassword,
  validateUsername,
  verifyPassword,
  type DbUserRow,
} from '../auth.js';
import type { CronManager } from '../cron.js';
import {
  ensureUserDefaultSettings,
  getSetting,
  inTransaction,
} from '../db.js';
import { getTimeContext } from '../time.js';

export function createAuthRoutes(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv,
  limiter: LoginRateLimiter,
  opts: { cron?: CronManager; tz?: string } = {},
): Hono {
  const app = new Hono();
  const requireWebAuth = createWebAuthMiddleware(db, env);

  app.get('/me', (c) => {
    const required = isAuthRequired(db, env);
    const allowRegistration = required && getSetting(db, 'allow_registration') === '1';
    const user = resolveWebUser(c, db, env);
    return c.json({
      authenticated: user !== null,
      authRequired: required,
      allowRegistration,
      user,
    });
  });

  app.post('/login', async (c) => {
    const ip = getClientIp(c, env);
    const check = limiter.check(ip);
    if (!check.allowed) {
      c.header('Retry-After', String(check.retryAfterSec));
      return c.json(
        { error: `尝试次数过多，请在 ${check.retryAfterSec} 秒后重试` },
        429,
      );
    }

    if (!isAuthRequired(db, env)) {
      const user = resolveWebUser(c, db, env);
      return c.json({ ok: true, authRequired: false, user });
    }

    let body: { username?: unknown; password?: unknown } = {};
    try {
      body = (await c.req.json()) as { username?: unknown; password?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const rawUsername = typeof body.username === 'string' ? body.username : '';
    const username = rawUsername.trim() ? normalizeUsername(rawUsername) : 'admin';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!password) {
      limiter.recordFailure(ip);
      return c.json({ error: '用户名或访问密码错误' }, 401);
    }

    const row = db
      .prepare('SELECT * FROM users WHERE lower(username) = ?')
      .get(username) as unknown as DbUserRow | undefined;

    if (!row || !row.password_hash || !verifyPassword(password, row.password_hash)) {
      limiter.recordFailure(ip);
      return c.json({ error: '用户名或访问密码错误' }, 401);
    }

    if (row.disabled !== 0) {
      limiter.recordFailure(ip);
      return c.json({ error: '该账号已被停用，请联系管理员' }, 403);
    }

    limiter.reset(ip);
    const secret = getCookieSecret(db, env);
    issueSessionCookie(c, secret, row.id, row.token_version, env);
    return c.json({ ok: true, user: toAuthUser(row) });
  });

  app.post('/register', async (c) => {
    const ip = getClientIp(c, env);
    const check = limiter.check(ip);
    if (!check.allowed) {
      c.header('Retry-After', String(check.retryAfterSec));
      return c.json(
        { error: `尝试次数过多，请在 ${check.retryAfterSec} 秒后重试` },
        429,
      );
    }

    if (!isAuthRequired(db, env)) {
      return c.json({ error: '当前为免密模式，不支持注册新账号' }, 403);
    }
    if (getSetting(db, 'allow_registration') !== '1') {
      return c.json({ error: '当前未开放自助注册，请联系管理员创建账号' }, 403);
    }

    let body: { username?: unknown; displayName?: unknown; password?: unknown } = {};
    try {
      body = (await c.req.json()) as {
        username?: unknown;
        displayName?: unknown;
        password?: unknown;
      };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const username = normalizeUsername(typeof body.username === 'string' ? body.username : '');
    const usernameErr = validateUsername(username);
    if (usernameErr) {
      return c.json({ error: usernameErr }, 400);
    }

    const password = typeof body.password === 'string' ? body.password : '';
    const passwordErr = validatePassword(password);
    if (passwordErr) {
      return c.json({ error: passwordErr }, 400);
    }

    const rawDisplay = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const displayName = (rawDisplay || username).slice(0, 40);

    const existing = db
      .prepare('SELECT id FROM users WHERE lower(username) = ?')
      .get(username) as { id: number } | undefined;
    if (existing) {
      limiter.recordFailure(ip);
      return c.json({ error: '该用户名已被占用' }, 409);
    }

    const nowIso = getTimeContext(opts.tz).iso;
    const passwordHash = hashPassword(password);
    const apiToken = randomBytes(32).toString('hex');

    let newUser!: DbUserRow;
    inTransaction(db, () => {
      const res = db
        .prepare(
          `INSERT INTO users (
             username, display_name, role, password_hash, api_token, token_version, disabled, created_at, updated_at
           ) VALUES (?, ?, 'user', ?, ?, 1, 0, ?, ?)`,
        )
        .run(username, displayName, passwordHash, apiToken, nowIso, nowIso);
      const userId = Number(res.lastInsertRowid);
      ensureUserDefaultSettings(db, userId, env, false);
      newUser = db
        .prepare('SELECT * FROM users WHERE id = ?')
        .get(userId) as unknown as DbUserRow;
    });

    limiter.reset(ip);
    opts.cron?.reloadUser(newUser.id);

    const secret = getCookieSecret(db, env);
    issueSessionCookie(c, secret, newUser.id, newUser.token_version, env);
    return c.json({ ok: true, user: toAuthUser(newUser) }, 201);
  });

  app.post('/logout', (c) => {
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  app.post('/password', requireWebAuth, async (c) => {
    const authUser = getAuthUser(c);
    let body: { currentPassword?: unknown; newPassword?: unknown } = {};
    try {
      body = (await c.req.json()) as { currentPassword?: unknown; newPassword?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const currentPassword =
      typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    const passwordErr = validatePassword(newPassword);
    if (passwordErr) {
      return c.json({ error: passwordErr }, 400);
    }

    const row = db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(authUser.id) as unknown as DbUserRow | undefined;
    if (!row) {
      return c.json({ error: '用户不存在' }, 404);
    }

    if (row.password_hash) {
      if (!currentPassword || !verifyPassword(currentPassword, row.password_hash)) {
        return c.json({ error: '当前密码错误' }, 401);
      }
    }

    const nextHash = hashPassword(newPassword);
    const nowIso = getTimeContext(opts.tz).iso;
    db.prepare(
      `UPDATE users
       SET password_hash = ?,
           token_version = token_version + 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextHash, nowIso, authUser.id);

    const updated = db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(authUser.id) as unknown as DbUserRow;

    const secret = getCookieSecret(db, env);
    issueSessionCookie(c, secret, updated.id, updated.token_version, env);
    return c.json({ ok: true, authRequired: isAuthRequired(db, env) });
  });

  return app;
}
