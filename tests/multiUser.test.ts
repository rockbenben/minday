import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { AiJobQueue } from '../src/server/ai/queue.js';
import { runReducerBatch } from '../src/server/ai/reducer.js';
import { saveSystemAiConfig } from '../src/server/ai/settings.js';
import { createApp } from '../src/server/app.js';
import { CronManager } from '../src/server/cron.js';
import {
  DEFAULT_USER_ID,
  ensureBootstrapSettings,
  getUserApiToken,
  getUserSetting,
  openDb,
} from '../src/server/db.js';
import { EventHub } from '../src/server/events.js';
import type { AiEndpoint } from '../src/shared/types.js';

function createMultiUserApp(opts: { allowRegistrationEnv?: string } = {}) {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    APP_PASSWORD: 'admin-password',
    TZ: 'Asia/Shanghai',
    ...(opts.allowRegistrationEnv ? { ALLOW_REGISTRATION: opts.allowRegistrationEnv } : {}),
  };
  const db = openDb(':memory:');
  ensureBootstrapSettings(db, env);

  const events = new EventHub();
  const queue = new AiJobQueue({ debounceMs: 50, maxWaitMs: 100 });
  const cron = new CronManager(db, queue, 'Asia/Shanghai', { events, env });

  const llmCalls: Array<{ baseUrl: string; apiKey: string; model: string; prompt: string }> = [];
  const llmCaller = async (
    endpoint: AiEndpoint,
    messages: Array<{ role: string; content: string }>,
  ) => {
    const userMsg = messages.find((m) => m.role === 'user')?.content ?? '';
    llmCalls.push({
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
      model: endpoint.model,
      prompt: userMsg,
    });

    const idMatch = /"source_log_id"\s*:\s*(\d+)/.exec(userMsg);
    const logId = idMatch ? Number(idMatch[1]) : 1;

    if (userMsg.includes('目标条目：')) {
      return JSON.stringify({
        category: 'action',
        analysis: `由 ${endpoint.model} 拆解`,
        steps: ['步骤一', '步骤二'],
      });
    }

    if (userMsg.includes('当前活跃任务：') && !userMsg.includes('本批次待处理日志')) {
      return JSON.stringify({
        silent: false,
        message: `来自 ${endpoint.model} 的简报`,
        daily_brief: `简报(${endpoint.model})`,
      });
    }

    return JSON.stringify({
      ops: [
        {
          op: 'create',
          title: `任务-${endpoint.model}`,
          context: endpoint.baseUrl,
          source_log_id: logId,
        },
        {
          op: 'add_memory',
          content: `记忆-${endpoint.model}`,
          source_log_id: logId,
        },
      ],
      daily_brief: `摘要-${endpoint.model}`,
    });
  };

  queue.setReduceHandler(async (userId) => {
    await runReducerBatch(db, {
      userId,
      tz: 'Asia/Shanghai',
      llmCaller,
      onStart: () => events.emit(userId, 'dashboard'),
    });
    events.emit(userId, 'logs');
    events.emit(userId, 'dashboard');
  });

  const app = createApp({
    db,
    queue,
    cron,
    events,
    env,
    tz: 'Asia/Shanghai',
    llmCaller,
  });

  return { db, queue, cron, events, app, env, llmCalls };
}

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

describe('Multi-user support, data isolation, and dual-layer AI config', () => {
  it('migrates a v4 database cleanly to v5 assigning legacy data and token to admin', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE raw_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        source TEXT NOT NULL,
        process_status TEXT NOT NULL DEFAULT 'pending',
        ai_summary TEXT,
        error_detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        context TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        due_date TEXT,
        snooze_until TEXT,
        mention_count INTEGER NOT NULL DEFAULT 1,
        is_focus INTEGER NOT NULL DEFAULT 0,
        zombie_reason TEXT,
        source_log_id INTEGER REFERENCES raw_logs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        category TEXT NOT NULL DEFAULT 'action',
        analysis TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE memory_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        source_log_id INTEGER REFERENCES raw_logs(id) ON DELETE SET NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE TABLE reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review_type TEXT NOT NULL,
        content TEXT NOT NULL,
        read_at TEXT,
        pushed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE agent_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_type TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        payload_json TEXT,
        claimed_by TEXT,
        claimed_until TEXT,
        error_detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      PRAGMA user_version = 4;
    `);

    db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, ai_summary, created_at)
       VALUES ('旧数据任务', 'web', 'processed', '新建：旧任务', '2026-12-01T10:00:00+08:00')`,
    ).run();
    db.prepare(
      `INSERT INTO tasks (id, title, status, source_log_id, created_at, updated_at)
       VALUES ('t_101', '旧任务', 'active', 1, '2026-12-01T10:00:00+08:00', '2026-12-01T10:00:00+08:00')`,
    ).run();
    db.prepare(
      `INSERT INTO settings (key, value) VALUES ('api_token', 'legacy-token-abc')`,
    ).run();
    db.prepare(
      `INSERT INTO settings (key, value) VALUES ('daily_brief', '旧版摘要')`,
    ).run();
    db.prepare(
      `INSERT INTO settings (key, value) VALUES ('ai_config', ?)`,
    ).run(
      JSON.stringify({
        activeProviderId: 'test',
        showCodingPlans: false,
        endpoints: {
          test: {
            protocol: 'openai',
            baseUrl: 'https://system.example.com/v1',
            apiKey: 'sk-system-key-9999',
            model: 'system-gpt',
          },
        },
      }),
    );

    // Run openDb migration logic by copying v4 into a fileless db via attach or running migrations:
    // Re-open via temp file so openDb() runs Migration #5 directly.
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minday-mig-'));
    const tmpPath = path.join(tmpDir, 'v4.db');
    db.exec(`VACUUM INTO '${tmpPath.replace(/'/g, "''")}'`);
    db.close();

    const migrated = openDb(tmpPath);
    const env = { NODE_ENV: 'production', APP_PASSWORD: 'secret-password' };
    ensureBootstrapSettings(migrated, env);

    expect(getUserApiToken(migrated, DEFAULT_USER_ID)).toBe('legacy-token-abc');
    expect(getUserSetting(migrated, DEFAULT_USER_ID, 'daily_brief')).toBe('旧版摘要');
    expect(getUserSetting(migrated, DEFAULT_USER_ID, 'ai_config_source')).toBe('system');

    const taskRow = migrated.prepare('SELECT user_id FROM tasks WHERE id = ?').get('t_101') as {
      user_id: number;
    };
    expect(taskRow.user_id).toBe(DEFAULT_USER_ID);

    const queue = new AiJobQueue();
    const cron = new CronManager(migrated, queue, 'Asia/Shanghai');
    const app = createApp({ db: migrated, queue, cron, env, tz: 'Asia/Shanghai' });

    // Legacy Bearer token still accesses migrated dashboard
    const dash = await app.request('http://127.0.0.1:3000/api/dashboard', {
      headers: { authorization: 'Bearer legacy-token-abc' },
    });
    expect(dash.status).toBe(200);
    const dashJson = (await dash.json()) as {
      daily_brief: string;
      active_tasks: Array<{ id: string }>;
    };
    expect(dashJson.daily_brief).toBe('旧版摘要');
    expect(dashJson.active_tasks.map((t) => t.id)).toContain('t_101');

    // Legacy password-only login defaults to admin
    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { user: { username: string; role: string } };
    expect(loginJson.user.username).toBe('admin');
    expect(loginJson.user.role).toBe('admin');

    migrated.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports admin user lifecycle, registration toggle, role guards, and session invalidation', async () => {
    const ctx = createMultiUserApp();

    // Admin logs in
    const adminLogin = await ctx.app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password' }),
    });
    expect(adminLogin.status).toBe(200);
    const adminCookie = extractCookie(adminLogin);

    // Registration is off by default
    const regDenied = await ctx.app.request('http://127.0.0.1:3000/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'password123' }),
    });
    expect(regDenied.status).toBe(403);

    // Admin creates alice
    const createAlice = await ctx.app.request('http://127.0.0.1:3000/api/admin/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        username: 'Alice',
        displayName: 'Alice Wang',
        password: 'alice-password',
        role: 'user',
      }),
    });
    expect(createAlice.status).toBe(201);
    const aliceCreated = (await createAlice.json()) as {
      user: { id: number; username: string; displayName: string; role: string };
    };
    expect(aliceCreated.user.username).toBe('alice');
    expect(aliceCreated.user.role).toBe('user');

    // Duplicate username rejected
    const dupRes = await ctx.app.request('http://127.0.0.1:3000/api/admin/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'alice-password' }),
    });
    expect(dupRes.status).toBe(409);

    // Alice logs in
    const aliceLogin = await ctx.app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password' }),
    });
    expect(aliceLogin.status).toBe(200);
    const aliceCookie = extractCookie(aliceLogin);

    // Non-admin cannot access /api/admin/*
    const aliceAdminSettings = await ctx.app.request('http://127.0.0.1:3000/api/admin/settings', {
      headers: { cookie: aliceCookie },
    });
    expect(aliceAdminSettings.status).toBe(403);
    const aliceAdminUsers = await ctx.app.request('http://127.0.0.1:3000/api/admin/users', {
      headers: { cookie: aliceCookie },
    });
    expect(aliceAdminUsers.status).toBe(403);

    // Admin cannot disable or demote self
    const selfDisable = await ctx.app.request('http://127.0.0.1:3000/api/admin/users/1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ disabled: true }),
    });
    expect(selfDisable.status).toBe(400);
    const selfDemote = await ctx.app.request('http://127.0.0.1:3000/api/admin/users/1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect(selfDemote.status).toBe(400);

    // Admin enables self-registration -> Bob registers
    const enableReg = await ctx.app.request('http://127.0.0.1:3000/api/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ allowRegistration: true }),
    });
    expect(enableReg.status).toBe(200);

    const bobReg = await ctx.app.request('http://127.0.0.1:3000/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'bob-password' }),
    });
    expect(bobReg.status).toBe(201);
    const bobCookie = extractCookie(bobReg);
    const bobJson = (await bobReg.json()) as { user: { id: number; role: string } };
    expect(bobJson.user.role).toBe('user');

    // Bob's Bearer token works until disabled
    const bobToken = getUserApiToken(ctx.db, bobJson.user.id);
    const bobDashOk = await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobDashOk.status).toBe(200);

    // Admin disables Bob -> Bob's cookie and Bearer token are immediately rejected
    const disableBob = await ctx.app.request(
      `http://127.0.0.1:3000/api/admin/users/${bobJson.user.id}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ disabled: true }),
      },
    );
    expect(disableBob.status).toBe(200);

    const bobCookieAfter = await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
      headers: { cookie: bobCookie },
    });
    expect(bobCookieAfter.status).toBe(401);
    const bobBearerAfter = await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobBearerAfter.status).toBe(401);

    // Admin deletes Bob -> all of Bob's data rows are removed while Admin's data remains intact
    const adminLogBeforeDelete = await ctx.app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ content: '删除 Bob 前管理员的记录' }),
    });
    expect(adminLogBeforeDelete.status).toBe(201);

    const bobAttempt = await ctx.app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ content: 'Bob 被删前的记录' }),
    });
    expect(bobAttempt.status).toBe(401);
    // Insert a task/log/review directly for Bob before deletion to verify full cleanup
    ctx.db
      .prepare(
        `INSERT INTO raw_logs (user_id, content, source, process_status, created_at)
         VALUES (?, 'Bob log', 'web', 'pending', '2026-12-14T00:00:00+08:00')`,
      )
      .run(bobJson.user.id);
    ctx.db
      .prepare(
        `INSERT INTO tasks (id, user_id, title, status, created_at, updated_at)
         VALUES ('t_bob_del', ?, 'Bob task', 'active', '2026-12-14T00:00:00+08:00', '2026-12-14T00:00:00+08:00')`,
      )
      .run(bobJson.user.id);
    ctx.db
      .prepare(
        `INSERT INTO memory_notes (user_id, content, active, created_at)
         VALUES (?, 'Bob mem', 1, '2026-12-14T00:00:00+08:00')`,
      )
      .run(bobJson.user.id);
    ctx.db
      .prepare(
        `INSERT INTO reviews (user_id, review_type, content, created_at)
         VALUES (?, 'summary', 'Bob review', '2026-12-14T00:00:00+08:00')`,
      )
      .run(bobJson.user.id);
    ctx.db
      .prepare(
        `INSERT INTO agent_jobs (user_id, job_type, trigger_source, status, created_at, updated_at)
         VALUES (?, 'reduce', 'manual', 'pending', '2026-12-14T00:00:00+08:00', '2026-12-14T00:00:00+08:00')`,
      )
      .run(bobJson.user.id);

    const deleteBob = await ctx.app.request(
      `http://127.0.0.1:3000/api/admin/users/${bobJson.user.id}`,
      {
        method: 'DELETE',
        headers: { cookie: adminCookie },
      },
    );
    expect(deleteBob.status).toBe(200);

    for (const table of ['raw_logs', 'tasks', 'memory_notes', 'reviews', 'agent_jobs', 'user_settings']) {
      const cntRow = ctx.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE user_id = ?`)
        .get(bobJson.user.id) as { cnt: number };
      expect(cntRow.cnt, `${table} should have 0 rows for deleted user`).toBe(0);
    }
    const adminLogsAfterDelete = ctx.db
      .prepare('SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = 1')
      .get() as { cnt: number };
    expect(adminLogsAfterDelete.cnt).toBeGreaterThanOrEqual(1);

    // Alice changes her own password -> old cookie invalidated, new cookie works
    const pwdChange = await ctx.app.request('http://127.0.0.1:3000/api/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({
        currentPassword: 'alice-password',
        newPassword: 'alice-new-password',
      }),
    });
    expect(pwdChange.status).toBe(200);
    const aliceNewCookie = extractCookie(pwdChange);
    expect(
      (
        await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
          headers: { cookie: aliceCookie },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
          headers: { cookie: aliceNewCookie },
        })
      ).status,
    ).toBe(200);

    ctx.db.close();
  });

  it('strictly isolates logs, tasks, memories, reviews, exports, agent/MCP, and SSE per user', async () => {
    const ctx = createMultiUserApp({ allowRegistrationEnv: '1' });

    // Login as admin
    const adminLogin = await ctx.app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password' }),
    });
    const adminCookie = extractCookie(adminLogin);
    const adminToken = getUserApiToken(ctx.db, 1);

    // Register user Alice
    const aliceReg = await ctx.app.request('http://127.0.0.1:3000/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password' }),
    });
    const aliceCookie = extractCookie(aliceReg);
    const aliceId = ((await aliceReg.json()) as { user: { id: number } }).user.id;
    const aliceToken = getUserApiToken(ctx.db, aliceId);
    expect(aliceToken).not.toBe(adminToken);

    // Configure system AI so both users can process logs
    saveSystemAiConfig(ctx.db, {
      activeProviderId: 'sys',
      showCodingPlans: false,
      endpoints: {
        sys: {
          protocol: 'openai',
          baseUrl: 'https://system-ai.example.com/v1',
          apiKey: 'sk-system-secret-1111',
          model: 'sys-model',
        },
      },
    });

    // Subscribe SSE for Alice before emitting admin events
    const ac = new AbortController();
    const sseRes = await ctx.app.request('http://127.0.0.1:3000/api/events', {
      headers: { cookie: aliceCookie },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const chunk1 = decoder.decode((await reader.read()).value);
    expect(chunk1).toContain('event: connected');

    // Admin creates log, runs sync + review
    const adminLogRes = await ctx.app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ content: '管理员私密待办：准备季度审计' }),
    });
    expect(adminLogRes.status).toBe(201);

    const adminSync = await ctx.app.request('http://127.0.0.1:3000/api/sync', {
      method: 'POST',
      headers: { cookie: adminCookie },
    });
    expect(adminSync.status).toBe(200);

    const adminReview = await ctx.app.request('http://127.0.0.1:3000/api/reviews/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ type: 'morning' }),
    });
    expect(adminReview.status).toBe(200);

    // Verify Alice's SSE did NOT receive Admin's events; emitting for Alice DOES arrive
    ctx.events.emit(aliceId, 'reviews', { test: true });
    const chunk2 = decoder.decode((await reader.read()).value);
    expect(chunk2).toContain('event: reviews');
    expect(chunk2).not.toContain('event: logs');
    ac.abort();

    // Admin dashboard has t_101, memory #1, review #1
    const adminDash = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
        headers: { cookie: adminCookie },
      })
    ).json()) as {
      active_tasks: Array<{ id: string }>;
      unread_review: { id: number } | null;
      daily_brief: string;
    };
    expect(adminDash.active_tasks.length).toBe(1);
    const adminTaskId = adminDash.active_tasks[0]!.id;
    const adminReviewId = adminDash.unread_review!.id;

    // Alice's dashboard, logs, memories, reviews, export, agent context, and MCP are completely empty
    const aliceDash = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
        headers: { cookie: aliceCookie },
      })
    ).json()) as {
      active_tasks: unknown[];
      unread_review: unknown;
      daily_brief: string;
    };
    expect(aliceDash.active_tasks).toHaveLength(0);
    expect(aliceDash.unread_review).toBeNull();
    expect(aliceDash.daily_brief).toBe('');

    const aliceLogs = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/logs', {
        headers: { cookie: aliceCookie },
      })
    ).json()) as { logs: unknown[]; total: number };
    expect(aliceLogs.total).toBe(0);

    const aliceMemories = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/memories', {
        headers: { cookie: aliceCookie },
      })
    ).json()) as { memories: unknown[] };
    expect(aliceMemories.memories).toHaveLength(0);

    const aliceExport = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/export?format=json', {
        headers: { cookie: aliceCookie },
      })
    ).json()) as { tasks: unknown[]; raw_logs: unknown[]; reviews: unknown[]; memories: unknown[] };
    expect(aliceExport.tasks).toHaveLength(0);
    expect(aliceExport.raw_logs).toHaveLength(0);
    expect(aliceExport.reviews).toHaveLength(0);
    expect(aliceExport.memories).toHaveLength(0);

    // Cross-user mutation attempts by Alice on Admin's IDs must return 404
    expect(
      (
        await ctx.app.request(`http://127.0.0.1:3000/api/tasks/${adminTaskId}/action`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: aliceCookie },
          body: JSON.stringify({ action: 'complete' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await ctx.app.request(`http://127.0.0.1:3000/api/tasks/${adminTaskId}/category`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: aliceCookie },
          body: JSON.stringify({ category: 'idea' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await ctx.app.request(`http://127.0.0.1:3000/api/tasks/${adminTaskId}/breakdown`, {
          method: 'POST',
          headers: { cookie: aliceCookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await ctx.app.request(`http://127.0.0.1:3000/api/reviews/${adminReviewId}/read`, {
          method: 'POST',
          headers: { cookie: aliceCookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await ctx.app.request('http://127.0.0.1:3000/api/memories/1/archive', {
          method: 'POST',
          headers: { cookie: aliceCookie },
        })
      ).status,
    ).toBe(404);

    // Alice's Bearer token via /api/agent/context and /api/mcp sees zero admin data and cannot mutate admin task
    const aliceCtx = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/agent/context', {
        headers: { authorization: `Bearer ${aliceToken}` },
      })
    ).json()) as { open_tasks: unknown[]; logs: unknown[] };
    expect(aliceCtx.open_tasks).toHaveLength(0);
    expect(aliceCtx.logs).toHaveLength(0);

    const mcpAttempt = await ctx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'minday_task_action',
          arguments: { task_id: adminTaskId, action: 'complete' },
        },
      }),
    });
    const mcpResult = (await mcpAttempt.json()) as { result: { isError?: boolean } };
    expect(mcpResult.result.isError).toBe(true);

    // Admin's task is untouched
    const adminDashAfter = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/dashboard', {
        headers: { cookie: adminCookie },
      })
    ).json()) as { active_tasks: Array<{ id: string; status: string; category: string }> };
    expect(adminDashAfter.active_tasks).toHaveLength(1);
    expect(adminDashAfter.active_tasks[0]!.id).toBe(adminTaskId);

    // Admin can switch category with dual-write audit log + idempotent same-category no-op + MCP tool
    const badCat = await ctx.app.request(
      `http://127.0.0.1:3000/api/tasks/${adminTaskId}/category`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ category: 'bogus' }),
      },
    );
    expect(badCat.status).toBe(400);

    const catSwitch = await ctx.app.request(
      `http://127.0.0.1:3000/api/tasks/${adminTaskId}/category`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ category: 'reference' }),
      },
    );
    expect(catSwitch.status).toBe(200);
    const catSwitchJson = (await catSwitch.json()) as {
      task: { category: string };
      log_id: number;
      changed: boolean;
    };
    expect(catSwitchJson.changed).toBe(true);
    expect(catSwitchJson.task.category).toBe('reference');
    expect(catSwitchJson.log_id).toBeGreaterThan(0);

    const auditLog = ctx.db
      .prepare('SELECT content, source, process_status FROM raw_logs WHERE id = ?')
      .get(catSwitchJson.log_id) as {
      content: string;
      source: string;
      process_status: string;
    };
    expect(auditLog.source).toBe('quick_action');
    expect(auditLog.process_status).toBe('skipped');
    expect(auditLog.content).toContain('调整分类');
    expect(auditLog.content).toContain('行动与项目 → 学习与资料');

    // Repeating same category is a no-op without writing extra audit log
    const sameCat = await ctx.app.request(
      `http://127.0.0.1:3000/api/tasks/${adminTaskId}/category`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ category: 'reference' }),
      },
    );
    expect(sameCat.status).toBe(200);
    const sameCatJson = (await sameCat.json()) as { changed: boolean; log_id: number };
    expect(sameCatJson.changed).toBe(false);
    expect(sameCatJson.log_id).toBe(0);

    // MCP minday_task_category switches it back to 'action'
    const mcpCat = await ctx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'minday_task_category',
          arguments: { task_id: adminTaskId, category: 'action' },
        },
      }),
    });
    expect(mcpCat.status).toBe(200);
    const mcpCatJson = (await mcpCat.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(mcpCatJson.result.isError).not.toBe(true);
    expect(JSON.parse(mcpCatJson.result.content[0]!.text).task.category).toBe('action');

    ctx.db.close();
  });

  it('supports admin unified AI vs user custom AI without leaking admin secrets', async () => {
    const ctx = createMultiUserApp({ allowRegistrationEnv: '1' });

    const adminLogin = await ctx.app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password' }),
    });
    const adminCookie = extractCookie(adminLogin);

    const aliceReg = await ctx.app.request('http://127.0.0.1:3000/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password' }),
    });
    const aliceCookie = extractCookie(aliceReg);

    // Alice records a log while system AI is not yet configured -> stays pending
    await ctx.app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({ content: '等管理员配好 AI 后帮我整理' }),
    });

    // Admin configures unified system AI
    const adminCfgRes = await ctx.app.request('http://127.0.0.1:3000/api/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        aiConfig: {
          activeProviderId: 'deepseek',
          showCodingPlans: false,
          endpoints: {
            deepseek: {
              protocol: 'openai',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKey: 'sk-admin-unified-secret-5678',
              model: 'deepseek-chat',
            },
          },
        },
      }),
    });
    expect(adminCfgRes.status).toBe(200);

    // Wait briefly for auto-scheduled reduce triggered by admin saving unified AI
    await new Promise((r) => setTimeout(r, 150));

    // Alice's GET /api/settings shows systemAiSummary ONLY, never admin's key or baseUrl
    const aliceSettings = (await (
      await ctx.app.request('http://127.0.0.1:3000/api/settings', {
        headers: { cookie: aliceCookie },
      })
    ).json()) as {
      aiConfigSource: string;
      systemAiSummary: { configured: boolean; providerLabel: string; model: string };
      aiConfig: { endpoints: Record<string, { apiKey: string; baseUrl: string }> };
    };
    expect(aliceSettings.aiConfigSource).toBe('system');
    expect(aliceSettings.systemAiSummary).toEqual({
      configured: true,
      providerLabel: 'DeepSeek',
      model: 'deepseek-chat',
    });
    const serialized = JSON.stringify(aliceSettings);
    expect(serialized).not.toContain('sk-admin-unified-secret-5678');
    expect(serialized).not.toContain('5678');
    expect(serialized).not.toContain('api.deepseek.com');

    // Alice cannot hijack admin's stored key via /api/settings/ai/test with masked key
    const sneakyTest = await ctx.app.request('http://127.0.0.1:3000/api/settings/ai/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({
        providerId: 'deepseek',
        endpoint: {
          protocol: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: '••••5678',
          model: 'deepseek-chat',
        },
      }),
    });
    expect(sneakyTest.status).toBe(400);

    // Wait for auto-scheduled reduce triggered by admin saving unified AI without closing the queue
    const deadline = Date.now() + 1000;
    while (
      Date.now() < deadline &&
      (!ctx.llmCalls.some((c) => c.apiKey === 'sk-admin-unified-secret-5678') ||
        ctx.queue.isProcessing)
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // Verify Alice's pending log was processed using admin's unified AI endpoint
    expect(ctx.llmCalls.some((c) => c.apiKey === 'sk-admin-unified-secret-5678')).toBe(true);

    // Now Alice switches to custom AI with her own key and model
    const aliceCustomRes = await ctx.app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({
        aiConfigSource: 'custom',
        aiConfig: {
          activeProviderId: 'custom:https://alice-proxy.example.com/v1',
          showCodingPlans: false,
          endpoints: {
            'custom:https://alice-proxy.example.com/v1': {
              protocol: 'openai',
              baseUrl: 'https://alice-proxy.example.com/v1',
              apiKey: 'sk-alice-personal-9999',
              model: 'alice-custom-model',
            },
          },
        },
      }),
    });
    expect(aliceCustomRes.status).toBe(200);

    // Alice submits a log and syncs -> uses Alice's custom AI endpoint
    await ctx.app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({ content: '用我自己的模型整理一条任务' }),
    });
    await ctx.app.request('http://127.0.0.1:3000/api/sync', {
      method: 'POST',
      headers: { cookie: aliceCookie },
    });

    // Admin submits a log and syncs -> still uses admin's unified system AI
    await ctx.app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ content: '管理员用系统统一模型整理' }),
    });
    await ctx.app.request('http://127.0.0.1:3000/api/sync', {
      method: 'POST',
      headers: { cookie: adminCookie },
    });

    const aliceCustomCall = ctx.llmCalls.find(
      (c) =>
        c.prompt.includes('用我自己的模型整理一条任务') &&
        c.apiKey === 'sk-alice-personal-9999' &&
        c.model === 'alice-custom-model',
    );
    expect(aliceCustomCall).toBeDefined();

    const adminSystemCall = ctx.llmCalls.find(
      (c) =>
        c.prompt.includes('管理员用系统统一模型整理') &&
        c.apiKey === 'sk-admin-unified-secret-5678' &&
        c.model === 'deepseek-chat',
    );
    expect(adminSystemCall).toBeDefined();

    // Alice switches back to 'system' -> resumes using admin's unified AI
    await ctx.app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({ aiConfigSource: 'system' }),
    });
    await ctx.app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({ content: '切回系统统一 AI 整理' }),
    });
    await ctx.app.request('http://127.0.0.1:3000/api/sync', {
      method: 'POST',
      headers: { cookie: aliceCookie },
    });

    const aliceBackToSys = ctx.llmCalls.find(
      (c) =>
        c.prompt.includes('切回系统统一 AI 整理') &&
        c.apiKey === 'sk-admin-unified-secret-5678',
    );
    expect(aliceBackToSys).toBeDefined();

    ctx.db.close();
  });
});
