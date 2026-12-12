import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  LoginRateLimiter,
  clearSessionCookie,
  constantTimeStringEqual,
  getClientIp,
  getCookieSecret,
  isAuthRequired,
  isWebAuthenticated,
  issueSessionCookie,
} from '../auth.js';

export function createAuthRoutes(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv,
  limiter: LoginRateLimiter,
): Hono {
  const app = new Hono();

  app.get('/me', (c) => {
    const required = isAuthRequired(env);
    const authenticated = isWebAuthenticated(c, db, env);
    return c.json({ authenticated, authRequired: required });
  });

  app.post('/login', async (c) => {
    if (!isAuthRequired(env)) {
      return c.json({ ok: true, authRequired: false });
    }

    const ip = getClientIp(c, env);
    const check = limiter.check(ip);
    if (!check.allowed) {
      c.header('Retry-After', String(check.retryAfterSec));
      return c.json(
        { error: `尝试次数过多，请在 ${check.retryAfterSec} 秒后重试` },
        429,
      );
    }

    let body: { password?: unknown } = {};
    try {
      body = (await c.req.json()) as { password?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const password = typeof body.password === 'string' ? body.password : '';
    const expected = env.APP_PASSWORD?.trim() ?? '';
    if (!password || !constantPasswordMatch(password, expected)) {
      limiter.recordFailure(ip);
      return c.json({ error: '访问密码错误' }, 401);
    }

    limiter.reset(ip);
    const secret = getCookieSecret(db, env);
    issueSessionCookie(c, secret, env);
    return c.json({ ok: true });
  });

  app.post('/logout', (c) => {
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  return app;
}

function constantPasswordMatch(input: string, expected: string): boolean {
  return constantTimeStringEqual(input, expected);
}
