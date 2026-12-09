import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { AiJobQueue } from '../src/server/ai/queue.js';
import { saveAiConfig } from '../src/server/ai/settings.js';
import { CronManager } from '../src/server/cron.js';
import { ensureBootstrapSettings, getSetting, openDb } from '../src/server/db.js';
import { getTimeContext } from '../src/server/time.js';

function createTestContext(opts: { llmReply?: string } = {}) {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    APP_PASSWORD: 'secret-password',
    TZ: 'Asia/Shanghai',
  };
  const db = openDb(':memory:');
  ensureBootstrapSettings(db, env);
  saveAiConfig(db, {
    activeProviderId: 'test',
    showCodingPlans: false,
    endpoints: {
      test: {
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-123456',
        model: 'test-model',
      },
    },
  });
  const queue = new AiJobQueue({ debounceMs: 50, maxWaitMs: 100 });
  const cron = new CronManager(db, queue, 'Asia/Shanghai');
  const app = createApp({
    db,
    queue,
    cron,
    env,
    tz: 'Asia/Shanghai',
    llmCaller: async () =>
      opts.llmReply ??
      JSON.stringify({
        silent: false,
        message: '今天重点先把测试跑通。',
        daily_brief: '先把核心测试跑通',
        focus_ids: ['t_101'],
      }),
  });
  return { db, queue, cron, app, env };
}

describe('REST API integration', () => {
  it('enforces auth, rate-limits login, and sets Secure cookie only on HTTPS', async () => {
    const { db, app } = createTestContext();

    const unauth = await app.request('http://192.168.1.20:3000/api/dashboard');
    expect(unauth.status).toBe(401);

    // Unknown /api route still returns JSON 404
    const notFound = await app.request('http://192.168.1.20:3000/api/does-not-exist');
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get('content-type')).toContain('application/json');

    // Rate limit after 5 failed attempts
    for (let i = 0; i < 5; i++) {
      const bad = await app.request('http://192.168.1.20:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.5' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      expect(bad.status).toBe(401);
    }
    const blocked = await app.request('http://192.168.1.20:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.5' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(blocked.status).toBe(429);

    // LAN HTTP login must NOT include Secure attribute
    const lanLogin = await app.request('http://192.168.1.20:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(lanLogin.status).toBe(200);
    const lanCookie = lanLogin.headers.get('set-cookie') ?? '';
    expect(lanCookie).toContain('HttpOnly');
    expect(lanCookie.toLowerCase()).not.toContain('; secure');

    // HTTPS proxy login MUST include Secure attribute
    const httpsLogin = await app.request('http://192.168.1.20:3000/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '10.0.0.10',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(httpsLogin.status).toBe(200);
    expect((httpsLogin.headers.get('set-cookie') ?? '').toLowerCase()).toContain('secure');

    db.close();
  });

  it('supports Bearer token capture, lazy snooze wakeup, dual-write quick actions, and review lifecycle', async () => {
    const { db, app } = createTestContext();
    const apiToken = getSetting(db, 'api_token')!;

    // Capture with Bearer token
    const capRes = await app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({ content: '外部快捷录入一条记录' }),
    });
    expect(capRes.status).toBe(201);
    const capJson = (await capRes.json()) as { log: { source: string } };
    expect(capJson.log.source).toBe('api');

    // Login for web routes
    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Seed an expired snoozed task and verify /api/dashboard wakes it up
    const today = getTimeContext('Asia/Shanghai').date;
    db.prepare(
      `INSERT INTO tasks (id, title, context, status, snooze_until, created_at, updated_at)
       VALUES ('t_101', '已到期的延后任务', '', 'snoozed', ?, '2026-12-01T09:00:00+08:00', '2026-12-01T09:00:00+08:00')`,
    ).run(today);

    const dashRes = await app.request('http://127.0.0.1:3000/api/dashboard', {
      headers: { cookie },
    });
    expect(dashRes.status).toBe(200);
    const dash = (await dashRes.json()) as { active_tasks: Array<{ id: string }> };
    expect(dash.active_tasks.some((t) => t.id === 't_101')).toBe(true);

    // Trigger review -> shows as unread_review -> mark read
    const revRes = await app.request('http://127.0.0.1:3000/api/reviews/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'morning', dry_run: false }),
    });
    expect(revRes.status).toBe(200);

    const dashAfterRev = (await (
      await app.request('http://127.0.0.1:3000/api/dashboard', { headers: { cookie } })
    ).json()) as { unread_review: { id: number } | null; focus_tasks: Array<{ id: string }> };
    expect(dashAfterRev.unread_review?.id).toBeTruthy();
    expect(dashAfterRev.focus_tasks.some((t) => t.id === 't_101')).toBe(true);

    await app.request(
      `http://127.0.0.1:3000/api/reviews/${dashAfterRev.unread_review!.id}/read`,
      { method: 'POST', headers: { cookie } },
    );

    // Dual-write complete & restore
    const actRes = await app.request('http://127.0.0.1:3000/api/tasks/t_101/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'complete' }),
    });
    expect(actRes.status).toBe(200);
    const actJson = (await actRes.json()) as { task: { status: string; is_focus: number } };
    expect(actJson.task.status).toBe('done');
    expect(actJson.task.is_focus).toBe(0);

    const restoreRes = await app.request('http://127.0.0.1:3000/api/tasks/t_101/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'restore' }),
    });
    expect(restoreRes.status).toBe(200);

    const quickLogs = db
      .prepare(`SELECT content, process_status FROM raw_logs WHERE source = 'quick_action' ORDER BY id ASC`)
      .all() as Array<{ content: string; process_status: string }>;
    expect(quickLogs).toHaveLength(2);
    expect(quickLogs[0]?.process_status).toBe('skipped');
    expect(quickLogs[0]?.content).toContain('已完成');
    expect(quickLogs[1]?.content).toContain('恢复为活跃任务');

    db.close();
  });

  it('lets the web UI list, archive, and restore AI memories without marking agent activity', async () => {
    const { db, app } = createTestContext();

    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    db.prepare(
      `INSERT INTO memory_notes (content, source_log_id, active, created_at)
       VALUES ('最近在准备认证考试', NULL, 1, '2026-12-08T09:00:00+08:00')`,
    ).run();

    // Bearer token is for external agents only; the web memory routes require a session.
    const bearer = getSetting(db, 'api_token')!;
    const bearerDenied = await app.request('http://127.0.0.1:3000/api/memories', {
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(bearerDenied.status).toBe(401);

    const listRes = await app.request('http://127.0.0.1:3000/api/memories?include_archived=1', {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      memories: Array<{ id: number; content: string; active: number }>;
    };
    expect(listed.memories).toHaveLength(1);
    expect(listed.memories[0]).toMatchObject({ content: '最近在准备认证考试', active: 1 });

    const memoryId = listed.memories[0]!.id;
    const archiveRes = await app.request(
      `http://127.0.0.1:3000/api/memories/${memoryId}/archive`,
      { method: 'POST', headers: { cookie } },
    );
    expect(archiveRes.status).toBe(200);
    const activeOnly = (await (
      await app.request('http://127.0.0.1:3000/api/memories', { headers: { cookie } })
    ).json()) as { memories: unknown[] };
    expect(activeOnly.memories).toHaveLength(0);

    const restoreRes = await app.request(
      `http://127.0.0.1:3000/api/memories/${memoryId}/restore`,
      { method: 'POST', headers: { cookie } },
    );
    expect(restoreRes.status).toBe(200);

    // 网页端操作不应刷新"外部 Agent 最近活跃"时间。
    expect(getSetting(db, 'last_agent_seen_at')).toBeNull();

    db.close();
  });

  it('supports external agent guide/context/patch/review, log date filtering, and external mode boundaries', async () => {
    const { db, app } = createTestContext();
    const apiToken = getSetting(db, 'api_token')!;
    const bearer = { authorization: `Bearer ${apiToken}` };

    // Security boundary: Bearer token cannot access /api/settings
    const secRes = await app.request('http://127.0.0.1:3000/api/settings', { headers: bearer });
    expect(secRes.status).toBe(401);

    // Login via web to switch aiMode = 'external'
    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const setRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ aiMode: 'external' }),
    });
    expect(setRes.status).toBe(200);
    const setJson = (await setRes.json()) as { aiMode: string };
    expect(setJson.aiMode).toBe('external');

    // Seed historical & today logs
    db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, ai_summary, created_at)
       VALUES ('上周五的旧记录', 'web', 'processed', '纯记录归档', '2026-12-01T10:00:00+08:00')`,
    ).run();

    const postRes = await app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ content: '明天下午给小王发设计稿' }),
    });
    expect(postRes.status).toBe(201);
    const createdLog = ((await postRes.json()) as { log: { id: number } }).log;

    // Guide & Context with date filter
    const guideRes = await app.request('http://127.0.0.1:3000/api/agent/guide', { headers: bearer });
    expect(guideRes.status).toBe(200);
    expect(await guideRes.text()).toContain('/api/agent/patch');

    const ctxFiltered = await app.request(
      'http://127.0.0.1:3000/api/agent/context?from=2026-12-01&to=2026-12-02',
      { headers: bearer },
    );
    expect(ctxFiltered.status).toBe(200);
    const ctxData = (await ctxFiltered.json()) as {
      ai_mode: string;
      pending_logs: Array<{ id: number }>;
      logs: Array<{ content: string }>;
    };
    expect(ctxData.ai_mode).toBe('external');
    expect(ctxData.pending_logs.some((l) => l.id === createdLog.id)).toBe(true);
    expect(ctxData.logs).toHaveLength(1);
    expect(ctxData.logs[0]?.content).toBe('上周五的旧记录');

    // External agent posts Patch Ops
    const patchRes = await app.request('http://127.0.0.1:3000/api/agent/patch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        ops: [
          {
            op: 'create',
            title: '给小王发设计稿',
            context: '由外部 Agent 整理',
            due_date: '2026-12-09',
            source_log_id: createdLog.id,
          },
        ],
        processed_log_ids: [createdLog.id],
        daily_focus_ids: ['t_101'],
        daily_brief: '外部订阅 Agent 已完成今日梳理。',
      }),
    });
    expect(patchRes.status).toBe(200);

    // External agent posts summary review
    const revRes = await app.request('http://127.0.0.1:3000/api/agent/review', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        review_type: 'summary',
        silent: false,
        message: '本周已记录 2 条内容，重点关注明天下午给小王发设计稿。',
        notify: false,
      }),
    });
    expect(revRes.status).toBe(200);

    const dashRes = await app.request('http://127.0.0.1:3000/api/dashboard', { headers: bearer });
    expect(dashRes.status).toBe(200);
    const dash = (await dashRes.json()) as {
      daily_brief: string;
      unread_review: { review_type: string; content: string } | null;
      focus_tasks: Array<{ title: string }>;
      sync_state: { ai_mode: string; pending_count: number };
    };
    expect(dash.sync_state.ai_mode).toBe('external');
    expect(dash.sync_state.pending_count).toBe(0);
    expect(dash.daily_brief).toBe('外部订阅 Agent 已完成今日梳理。');
    expect(dash.focus_tasks[0]?.title).toBe('给小王发设计稿');
    expect(dash.unread_review?.review_type).toBe('summary');

    // /api/logs retrospective date filtering
    const logsFiltered = await app.request(
      'http://127.0.0.1:3000/api/logs?from=2026-12-01&to=2026-12-02&status=processed',
      { headers: bearer },
    );
    expect(logsFiltered.status).toBe(200);
    const logsJson = (await logsFiltered.json()) as { total: number; logs: Array<{ content: string }> };
    expect(logsJson.total).toBe(1);
    expect(logsJson.logs[0]?.content).toBe('上周五的旧记录');

    db.close();
  });

  it('supports TRUST_PROXY=0 hardening and Bearer-only CORS headers without credentials', async () => {
    const { db, queue, cron } = createTestContext();
    const apiToken = getSetting(db, 'api_token')!;
    const strictEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      APP_PASSWORD: 'secret-password',
      TZ: 'Asia/Shanghai',
      TRUST_PROXY: '0',
    };
    const strictApp = createApp({ db, queue, cron, env: strictEnv, tz: 'Asia/Shanghai' });

    // Spoofed x-forwarded-proto=https is ignored when TRUST_PROXY=0
    const loginRes = await strictApp.request('http://192.168.1.20:3000/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '203.0.113.1',
      },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(loginRes.status).toBe(200);
    expect((loginRes.headers.get('set-cookie') ?? '').toLowerCase()).not.toContain('; secure');

    // CORS preflight & Bearer response on /api/mcp
    const preflight = await strictApp.request('http://192.168.1.20:3000/api/mcp', {
      method: 'OPTIONS',
      headers: { origin: 'http://192.168.1.99:5173' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Mcp-Session-Id');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('MCP-Protocol-Version');
    expect(preflight.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');
    expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();

    const bearerCors = await strictApp.request('http://192.168.1.20:3000/api/agent/jobs', {
      headers: {
        origin: 'http://192.168.1.99:5173',
        authorization: `Bearer ${apiToken}`,
      },
    });
    expect(bearerCors.status).toBe(200);
    expect(bearerCors.headers.get('access-control-allow-origin')).toBe('*');
    expect(bearerCors.headers.get('access-control-allow-credentials')).toBeNull();

    db.close();
  });
});
