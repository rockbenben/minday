import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  UserRoleSchema,
  type AdminSettingsResponse,
  type AdminSettingsUpdatePayload,
  type AdminUserItem,
  type AiConfigStore,
  type AiEndpoint,
} from '../../shared/types.js';
import type { AiJobQueue } from '../ai/queue.js';
import { testAiConnection } from '../ai/protocols.js';
import {
  findStoredEndpointForMerge,
  getSystemAiSummary,
  isAiConfigured,
  maskAiConfigForClient,
  mergeAiConfig,
  mergeEndpoint,
  readAiConfigSource,
  readAiMode,
  readSystemAiConfig,
  saveSystemAiConfig,
} from '../ai/settings.js';
import {
  getAuthUser,
  hashPassword,
  isAuthRequired,
  normalizeUsername,
  validatePassword,
  validateUsername,
  type DbUserRow,
} from '../auth.js';
import type { CronManager } from '../cron.js';
import {
  DEFAULT_USER_ID,
  ensureUserDefaultSettings,
  getSetting,
  inTransaction,
  parsePositiveIntId,
  setSetting,
} from '../db.js';
import type { EventHub } from '../events.js';
import { getTimeContext } from '../time.js';

function buildAdminSettingsResponse(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv,
): AdminSettingsResponse {
  return {
    inDocker: env.IN_DOCKER === '1',
    aiConfig: maskAiConfigForClient(readSystemAiConfig(db)),
    systemAiSummary: getSystemAiSummary(db),
    allowRegistration: getSetting(db, 'allow_registration') === '1',
  };
}

function listAdminUsers(db: DatabaseSync): AdminUserItem[] {
  const rows = db
    .prepare(
      `SELECT
         u.id,
         u.username,
         u.display_name,
         u.role,
         u.disabled,
         u.created_at,
         u.updated_at,
         (SELECT COUNT(*) FROM tasks t WHERE t.user_id = u.id) AS task_count,
         (SELECT COUNT(*) FROM raw_logs l WHERE l.user_id = u.id) AS log_count
       FROM users u
       ORDER BY u.id ASC`,
    )
    .all() as Array<{
    id: number;
    username: string;
    display_name: string;
    role: string;
    disabled: number;
    created_at: string;
    updated_at: string;
    task_count: number;
    log_count: number;
  }>;

  return rows.map((row) => ({
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role: row.role === 'admin' ? 'admin' : 'user',
    disabled: row.disabled !== 0,
    aiMode: readAiMode(db, row.id),
    aiConfigSource: readAiConfigSource(db, row.id),
    taskCount: Number(row.task_count ?? 0),
    logCount: Number(row.log_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

function countOtherActiveAdmins(db: DatabaseSync, excludeUserId: number): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM users
       WHERE role = 'admin' AND disabled = 0 AND id != ?`,
    )
    .get(excludeUserId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function createAdminRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  cron: CronManager,
  env: NodeJS.ProcessEnv,
  opts: { tz?: string; fetchFn?: typeof fetch; events?: EventHub } = {},
): Hono {
  const app = new Hono();

  app.get('/settings', (c) => {
    return c.json(buildAdminSettingsResponse(db, env));
  });

  app.put('/settings', async (c) => {
    let body: AdminSettingsUpdatePayload = {};
    try {
      body = (await c.req.json()) as AdminSettingsUpdatePayload;
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    if (body.allowRegistration !== undefined && typeof body.allowRegistration !== 'boolean') {
      return c.json({ error: 'allowRegistration 必须是布尔值' }, 400);
    }

    if (body.allowRegistration === true && !isAuthRequired(db, env)) {
      return c.json(
        { error: '当前为免密模式，无法开启自助注册；请先设置访问密码或配置 APP_PASSWORD' },
        400,
      );
    }

    if (body.aiConfig !== undefined) {
      if (!body.aiConfig || typeof body.aiConfig !== 'object' || Array.isArray(body.aiConfig)) {
        return c.json({ error: 'aiConfig 必须是 JSON 对象' }, 400);
      }
      const rawEndpoints = (body.aiConfig as { endpoints?: unknown }).endpoints;
      if (
        rawEndpoints !== undefined &&
        (!rawEndpoints || typeof rawEndpoints !== 'object' || Array.isArray(rawEndpoints))
      ) {
        return c.json({ error: 'aiConfig.endpoints 必须是 JSON 对象' }, 400);
      }
    }

    inTransaction(db, () => {
      if (body.aiConfig && typeof body.aiConfig === 'object' && !Array.isArray(body.aiConfig)) {
        const stored = readSystemAiConfig(db);
        const merged = mergeAiConfig(body.aiConfig as AiConfigStore, stored);
        saveSystemAiConfig(db, merged);
      }
      if (typeof body.allowRegistration === 'boolean') {
        setSetting(db, 'allow_registration', body.allowRegistration ? '1' : '0');
      }
    });

    const summary = getSystemAiSummary(db);
    if (summary.configured) {
      const users = db
        .prepare('SELECT id FROM users WHERE disabled = 0')
        .all() as Array<{ id: number }>;
      const pendingStmt = db.prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status = 'pending'`,
      );
      for (const u of users) {
        if (
          readAiMode(db, u.id) === 'api' &&
          readAiConfigSource(db, u.id) === 'system' &&
          isAiConfigured(db, u.id)
        ) {
          const pending = pendingStmt.get(u.id) as { cnt: number } | undefined;
          if (Number(pending?.cnt ?? 0) > 0) {
            queue.scheduleReduce(u.id);
          }
        }
      }
    }

    opts.events?.emitAll('settings');
    opts.events?.emitAll('dashboard');
    return c.json(buildAdminSettingsResponse(db, env));
  });

  app.post('/ai/test', async (c) => {
    let body: { providerId?: unknown; endpoint?: unknown } = {};
    try {
      body = (await c.req.json()) as { providerId?: unknown; endpoint?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    if (!body.endpoint || typeof body.endpoint !== 'object' || Array.isArray(body.endpoint)) {
      return c.json({ error: '缺少 endpoint 参数' }, 400);
    }

    const stored = readSystemAiConfig(db);
    const pid = typeof body.providerId === 'string' ? body.providerId : stored.activeProviderId;
    const candidateEndpoint = body.endpoint as AiEndpoint;
    const candidate = mergeEndpoint(
      candidateEndpoint,
      findStoredEndpointForMerge(stored, pid, candidateEndpoint),
    );
    const res = await testAiConnection(candidate, {
      fetchFn: opts.fetchFn,
      inDocker: env.IN_DOCKER === '1',
    });

    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, reply: res.reply });
  });

  app.get('/users', (c) => {
    return c.json({ users: listAdminUsers(db) });
  });

  app.post('/users', async (c) => {
    if (!isAuthRequired(db, env)) {
      return c.json(
        { error: '当前为免密模式，请先配置访问密码后再创建多用户账号' },
        400,
      );
    }

    let body: {
      username?: unknown;
      displayName?: unknown;
      password?: unknown;
      role?: unknown;
    } = {};
    try {
      body = (await c.req.json()) as typeof body;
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

    let role: 'admin' | 'user' = 'user';
    if (body.role !== undefined) {
      const parsedRole = UserRoleSchema.safeParse(body.role);
      if (!parsedRole.success) {
        return c.json({ error: 'role 必须是 admin 或 user' }, 400);
      }
      role = parsedRole.data;
    }

    const rawDisplay = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const displayName = (rawDisplay || username).slice(0, 40);

    const dup = db
      .prepare('SELECT id FROM users WHERE lower(username) = ?')
      .get(username) as { id: number } | undefined;
    if (dup) {
      return c.json({ error: '用户名已存在' }, 409);
    }

    const nowIso = getTimeContext(opts.tz).iso;
    const passwordHash = hashPassword(password);
    const apiToken = randomBytes(32).toString('hex');

    let createdId = 0;
    inTransaction(db, () => {
      const res = db
        .prepare(
          `INSERT INTO users (
             username, display_name, role, password_hash, api_token, token_version, disabled, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)`,
        )
        .run(username, displayName, role, passwordHash, apiToken, nowIso, nowIso);
      createdId = Number(res.lastInsertRowid);
      ensureUserDefaultSettings(db, createdId, env, false);
    });

    cron.reloadUser(createdId);
    const created = listAdminUsers(db).find((u) => u.id === createdId)!;
    return c.json({ user: created }, 201);
  });

  app.put('/users/:id', async (c) => {
    const id = parsePositiveIntId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }

    const existing = db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(id) as unknown as DbUserRow | undefined;
    if (!existing) {
      return c.json({ error: '用户不存在' }, 404);
    }

    let body: {
      displayName?: unknown;
      role?: unknown;
      disabled?: unknown;
      password?: unknown;
    } = {};
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const actor = getAuthUser(c);
    let nextRole = existing.role === 'admin' ? 'admin' : 'user';
    if (body.role !== undefined) {
      const parsedRole = UserRoleSchema.safeParse(body.role);
      if (!parsedRole.success) {
        return c.json({ error: 'role 必须是 admin 或 user' }, 400);
      }
      nextRole = parsedRole.data;
    }

    let nextDisabled = existing.disabled !== 0;
    if (body.disabled !== undefined) {
      if (typeof body.disabled !== 'boolean') {
        return c.json({ error: 'disabled 必须是布尔值' }, 400);
      }
      nextDisabled = body.disabled;
    }

    if (id === actor.id && nextDisabled) {
      return c.json({ error: '不能停用当前登录的管理员账号' }, 400);
    }
    if (id === actor.id && nextRole !== 'admin') {
      return c.json({ error: '不能取消当前登录账号的管理员角色' }, 400);
    }
    if (existing.role === 'admin' && (nextRole !== 'admin' || nextDisabled)) {
      if (countOtherActiveAdmins(db, id) === 0) {
        return c.json({ error: '至少保留一位正常可用的管理员' }, 400);
      }
    }

    let nextPasswordHash = existing.password_hash;
    let bumpTokenVersion = nextDisabled && existing.disabled === 0;
    if (body.password !== undefined) {
      const pwd = typeof body.password === 'string' ? body.password : '';
      const pwdErr = validatePassword(pwd);
      if (pwdErr) {
        return c.json({ error: pwdErr }, 400);
      }
      nextPasswordHash = hashPassword(pwd);
      bumpTokenVersion = true;
    }

    const nextDisplayName =
      typeof body.displayName === 'string'
        ? (body.displayName.trim() || existing.username).slice(0, 40)
        : existing.display_name;
    const nowIso = getTimeContext(opts.tz).iso;

    db.prepare(
      `UPDATE users
       SET display_name = ?,
           role = ?,
           disabled = ?,
           password_hash = ?,
           token_version = token_version + ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextDisplayName,
      nextRole,
      nextDisabled ? 1 : 0,
      nextPasswordHash,
      bumpTokenVersion ? 1 : 0,
      nowIso,
      id,
    );

    if (nextDisabled) {
      queue.clearPendingTimers(id);
      cron.removeUser(id);
    } else {
      cron.reloadUser(id);
    }

    const updated = listAdminUsers(db).find((u) => u.id === id)!;
    return c.json({ user: updated });
  });

  app.delete('/users/:id', (c) => {
    const id = parsePositiveIntId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    const actor = getAuthUser(c);
    if (id === actor.id) {
      return c.json({ error: '不能删除当前登录账号' }, 400);
    }
    if (id === DEFAULT_USER_ID) {
      return c.json({ error: '不能删除初始主管理员账号' }, 400);
    }

    const existing = db
      .prepare('SELECT id, role FROM users WHERE id = ?')
      .get(id) as { id: number; role: string } | undefined;
    if (!existing) {
      return c.json({ error: '用户不存在' }, 404);
    }
    if (existing.role === 'admin' && countOtherActiveAdmins(db, id) === 0) {
      return c.json({ error: '不能删除最后一位管理员' }, 400);
    }

    queue.clearPendingTimers(id);
    cron.removeUser(id);
    inTransaction(db, () => {
      db.prepare('DELETE FROM agent_jobs WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM reviews WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM memory_notes WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM tasks WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM raw_logs WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    });
    return c.json({ ok: true });
  });

  return app;
}
