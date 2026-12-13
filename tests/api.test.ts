import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { AiJobQueue } from '../src/server/ai/queue.js';
import { runReducerBatch } from '../src/server/ai/reducer.js';
import { persistReviewResult } from '../src/server/ai/reviewer.js';
import { saveAiConfig } from '../src/server/ai/settings.js';
import { assertProductionPassword } from '../src/server/auth.js';
import { CronManager } from '../src/server/cron.js';
import {
  DEFAULT_USER_ID,
  ensureBootstrapSettings,
  getUserApiToken,
  getUserSetting,
  openDb,
} from '../src/server/db.js';
import { getTimeContext } from '../src/server/time.js';

function createTestContext(opts: { llmReply?: string; fetchFn?: typeof fetch } = {}) {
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
    fetchFn: opts.fetchFn,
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
    const apiToken = getUserApiToken(db, DEFAULT_USER_ID);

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

    // 焦点任务即使同时带有 zombie_reason，也不应在「长期滞留打捞」区重复渲染；
    // 两条任务各自完成并撤销时，应原样恢复各自所属分区标记。
    db.prepare(`UPDATE tasks SET zombie_reason = '不应在打捞区重复' WHERE id = 't_101'`).run();
    db.prepare(
      `INSERT INTO tasks (id, title, context, status, is_focus, zombie_reason, created_at, updated_at)
       VALUES ('t_102', '长期搁置的打捞任务', '', 'active', 0, '搁置太久', '2026-12-01T09:00:00+08:00', '2026-12-01T09:00:00+08:00')`,
    ).run();

    const dedupDash = (await (
      await app.request('http://127.0.0.1:3000/api/dashboard', { headers: { cookie } })
    ).json()) as {
      focus_tasks: Array<{ id: string }>;
      zombie_tasks: Array<{ id: string }>;
    };
    expect(dedupDash.focus_tasks.map((t) => t.id)).toEqual(['t_101']);
    expect(dedupDash.zombie_tasks.map((t) => t.id)).toEqual(['t_102']);

    const actFocusRes = await app.request('http://127.0.0.1:3000/api/tasks/t_101/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'complete' }),
    });
    expect(actFocusRes.status).toBe(200);
    const actFocusJson = (await actFocusRes.json()) as {
      task: { status: string; is_focus: number };
    };
    expect(actFocusJson.task.status).toBe('done');
    expect(actFocusJson.task.is_focus).toBe(1);

    const restoreFocusRes = await app.request('http://127.0.0.1:3000/api/tasks/t_101/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'restore' }),
    });
    expect(restoreFocusRes.status).toBe(200);

    const actZombieRes = await app.request('http://127.0.0.1:3000/api/tasks/t_102/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'complete' }),
    });
    expect(actZombieRes.status).toBe(200);
    const actZombieJson = (await actZombieRes.json()) as {
      task: { status: string; zombie_reason: string | null };
    };
    expect(actZombieJson.task.status).toBe('done');
    expect(actZombieJson.task.zombie_reason).toBe('搁置太久');

    const restoreZombieRes = await app.request('http://127.0.0.1:3000/api/tasks/t_102/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'restore' }),
    });
    expect(restoreZombieRes.status).toBe(200);

    const restoredDash = (await (
      await app.request('http://127.0.0.1:3000/api/dashboard', { headers: { cookie } })
    ).json()) as {
      focus_tasks: Array<{ id: string }>;
      zombie_tasks: Array<{ id: string; zombie_reason: string | null }>;
    };
    expect(restoredDash.focus_tasks.some((t) => t.id === 't_101')).toBe(true);
    expect(restoredDash.zombie_tasks.map((t) => t.id)).toEqual(['t_102']);
    expect(restoredDash.zombie_tasks[0]?.zombie_reason).toBe('搁置太久');

    const quickLogs = db
      .prepare(`SELECT content, process_status FROM raw_logs WHERE source = 'quick_action' ORDER BY id ASC`)
      .all() as Array<{ content: string; process_status: string }>;
    expect(quickLogs).toHaveLength(4);
    expect(quickLogs.every((l) => l.process_status === 'skipped')).toBe(true);
    expect(quickLogs[0]?.content).toContain('已完成');
    expect(quickLogs[1]?.content).toContain('恢复为活跃任务');
    expect(quickLogs[2]?.content).toContain('已完成');
    expect(quickLogs[3]?.content).toContain('恢复为活跃任务');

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
    const bearer = getUserApiToken(db, DEFAULT_USER_ID);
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

    // Malformed / non-positive / missing memory IDs
    for (const badId of ['12abc', '0', '-1']) {
      const badRes = await app.request(
        `http://127.0.0.1:3000/api/memories/${badId}/archive`,
        { method: 'POST', headers: { cookie } },
      );
      expect(badRes.status).toBe(400);
    }
    const missingRes = await app.request(
      'http://127.0.0.1:3000/api/memories/99999/restore',
      { method: 'POST', headers: { cookie } },
    );
    expect(missingRes.status).toBe(404);

    // Enforce MAX_ACTIVE_MEMORIES=15 on restore while allowing idempotent restore of active items
    const archivedInsert = db
      .prepare(
        `INSERT INTO memory_notes (content, source_log_id, active, created_at)
         VALUES ('更早的归档记忆', NULL, 0, '2026-12-07T09:00:00+08:00')`,
      )
      .run();
    const archivedId = Number(archivedInsert.lastInsertRowid);
    const activeInsert = db.prepare(
      `INSERT INTO memory_notes (content, source_log_id, active, created_at)
       VALUES (?, NULL, 1, '2026-12-08T10:00:00+08:00')`,
    );
    for (let i = 2; i <= 15; i++) {
      activeInsert.run(`记忆 ${i}`);
    }

    const activeRestoreRes = await app.request(
      `http://127.0.0.1:3000/api/memories/${memoryId}/restore`,
      { method: 'POST', headers: { cookie } },
    );
    expect(activeRestoreRes.status).toBe(200);

    const limitRes = await app.request(
      `http://127.0.0.1:3000/api/memories/${archivedId}/restore`,
      { method: 'POST', headers: { cookie } },
    );
    expect(limitRes.status).toBe(409);
    const activeCountAfterLimit = db
      .prepare('SELECT COUNT(*) AS cnt FROM memory_notes WHERE active = 1')
      .get() as { cnt: number };
    expect(activeCountAfterLimit.cnt).toBe(15);

    // Archiving one active memory frees a slot to restore the archived one
    const archiveSlotRes = await app.request(
      `http://127.0.0.1:3000/api/memories/${memoryId}/archive`,
      { method: 'POST', headers: { cookie } },
    );
    expect(archiveSlotRes.status).toBe(200);
    const restoreAfterFreeRes = await app.request(
      `http://127.0.0.1:3000/api/memories/${archivedId}/restore`,
      { method: 'POST', headers: { cookie } },
    );
    expect(restoreAfterFreeRes.status).toBe(200);

    // 网页端操作不应刷新"外部 Agent 最近活跃"时间。
    expect(getUserSetting(db, DEFAULT_USER_ID, 'last_agent_seen_at')).toBeNull();

    db.close();
  });

  it('normalizes cleared daily_brief_at to null on dashboard and populates it on review', async () => {
    const { db, app } = createTestContext();
    const apiToken = getUserApiToken(db, DEFAULT_USER_ID);
    const bearer = { authorization: `Bearer ${apiToken}` };

    const timeCtx = getTimeContext('Asia/Shanghai');
    await persistReviewResult(
      db,
      'morning',
      {
        silent: false,
        message: '早安回顾内容',
        daily_brief: '今日先处理核心评审项',
      },
      timeCtx,
      { notify: false },
    );

    const afterReview = (await (
      await app.request('http://127.0.0.1:3000/api/dashboard', { headers: bearer })
    ).json()) as { daily_brief: string; daily_brief_at: string | null };
    expect(afterReview.daily_brief).toBe('今日先处理核心评审项');
    expect(afterReview.daily_brief_at).toBe(timeCtx.iso);

    // 清空 daily_brief 时 settings 写 '' 并把 daily_brief_at 清空；dashboard 需原样反映（brief 为 ''、时间戳为 null）
    const clearRes = await app.request('http://127.0.0.1:3000/api/agent/patch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        ops: [],
        daily_brief: '',
      }),
    });
    expect(clearRes.status).toBe(200);

    const afterClear = (await (
      await app.request('http://127.0.0.1:3000/api/dashboard', { headers: bearer })
    ).json()) as { daily_brief: string; daily_brief_at: string | null };
    expect(afterClear.daily_brief).toBe('');
    expect(afterClear.daily_brief_at).toBeNull();

    db.close();
  });

  it('returns 404 for missing static assets instead of SPA index.html fallback', async () => {
    const staticDir = mkdtempSync(join(tmpdir(), 'minday-static-'));
    try {
      mkdirSync(join(staticDir, 'assets'), { recursive: true });
      writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>minday</body></html>');
      writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log("ok");');

      const db = openDb(':memory:');
      ensureBootstrapSettings(db, { APP_PASSWORD: 'secret-password' });
      const queue = new AiJobQueue({ debounceMs: 50, maxWaitMs: 100 });
      const cron = new CronManager(db, queue, 'Asia/Shanghai');
      const app = createApp({
        db,
        queue,
        cron,
        env: { NODE_ENV: 'production', APP_PASSWORD: 'secret-password' },
        staticDir,
      });

      const rootRes = await app.request('http://127.0.0.1:3000/');
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');

      const spaRes = await app.request('http://127.0.0.1:3000/any-spa-path');
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get('content-type')).toContain('text/html');

      const existingJs = await app.request('http://127.0.0.1:3000/assets/app.js');
      expect(existingJs.status).toBe(200);
      expect(existingJs.headers.get('content-type')).toContain('application/javascript');

      const missingJs = await app.request('http://127.0.0.1:3000/assets/missing.js');
      expect(missingJs.status).toBe(404);

      const missingPng = await app.request('http://127.0.0.1:3000/missing.png');
      expect(missingPng.status).toBe(404);

      db.close();
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  it('supports external agent guide/context/patch/review, log date filtering, and external mode boundaries', async () => {
    const { db, app } = createTestContext();
    const apiToken = getUserApiToken(db, DEFAULT_USER_ID);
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
    const apiToken = getUserApiToken(db, DEFAULT_USER_ID);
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

    // CORS preflight on /api/mcp 与 /api/agent/jobs 的 Bearer 响应都不带 credentials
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

  it('keys login throttling to the nearest proxy hop and answers JSON null bodies with 400', async () => {
    // 代理会把自己的来源追加到 X-Forwarded-For 末尾：客户端自带的左侧值不该决定限流键。
    {
      const { db, app } = createTestContext();
      for (let i = 0; i < 5; i++) {
        const bad = await app.request('http://192.168.1.30:3000/api/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `1.1.1.${i}, 203.0.113.5`,
          },
          body: JSON.stringify({ password: 'wrong' }),
        });
        expect(bad.status).toBe(401);
      }
      const spoofed = await app.request('http://192.168.1.30:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '9.9.9.9, 203.0.113.5' },
        body: JSON.stringify({ password: 'secret-password' }),
      });
      expect(spoofed.status).toBe(429);
      db.close();
    }

    // 每一发都换一个新来源头，窗口内的失败总数仍然封顶。
    {
      const { db, app } = createTestContext();
      for (let i = 0; i < 20; i++) {
        const bad = await app.request('http://192.168.1.30:3000/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${i}` },
          body: JSON.stringify({ password: `wrong-${i}` }),
        });
        expect(bad.status).toBe(401);
      }
      const burst = await app.request('http://192.168.1.30:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.200' },
        body: JSON.stringify({ password: 'secret-password' }),
      });
      expect(burst.status).toBe(429);
      db.close();
    }

    // 合法 JSON `null` 曾让 body.xxx 抛 TypeError 变成 500，应回到 400。
    {
      const { db, app } = createTestContext();
      const apiToken = getUserApiToken(db, DEFAULT_USER_ID);
      const nullCapture = await app.request('http://127.0.0.1:3000/api/logs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiToken}` },
        body: 'null',
      });
      expect(nullCapture.status).toBe(400);

      const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
        body: JSON.stringify({ password: 'secret-password' }),
      });
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const cases: Array<[string, string]> = [
        ['/api/settings', 'PUT'],
        ['/api/tasks/t_missing/action', 'POST'],
        ['/api/reviews/trigger', 'POST'],
      ];
      for (const [path, method] of cases) {
        const res = await app.request(`http://127.0.0.1:3000${path}`, {
          method,
          headers: { 'content-type': 'application/json', cookie },
          body: 'null',
        });
        expect(res.status).toBe(400);
      }
      db.close();
    }
  });

  it('enforces production password guard unless ALLOW_NO_AUTH=1', async () => {
    expect(() => assertProductionPassword({ NODE_ENV: 'production' })).toThrow();
    expect(() => assertProductionPassword({ NODE_ENV: 'production', ALLOW_NO_AUTH: '0' })).toThrow();
    expect(() => assertProductionPassword({ NODE_ENV: 'production', ALLOW_NO_AUTH: 'true' })).toThrow();
    expect(() => assertProductionPassword({ NODE_ENV: 'production', ALLOW_NO_AUTH: '1' })).not.toThrow();
    expect(() => assertProductionPassword({ NODE_ENV: 'production', APP_PASSWORD: 'pw' })).not.toThrow();
    expect(() => assertProductionPassword({ NODE_ENV: 'development' })).not.toThrow();

    const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', ALLOW_NO_AUTH: '1', TZ: 'Asia/Shanghai' };
    const db = openDb(':memory:');
    ensureBootstrapSettings(db, env);
    const queue = new AiJobQueue({ debounceMs: 50, maxWaitMs: 100 });
    const cron = new CronManager(db, queue, 'Asia/Shanghai');
    const noAuthApp = createApp({ db, queue, cron, env, tz: 'Asia/Shanghai' });

    const dashRes = await noAuthApp.request('http://127.0.0.1:3000/api/dashboard');
    expect(dashRes.status).toBe(200);
    db.close();
  });

  it('reuses same-origin custom keys on /api/settings/ai/test, rejects malformed settings payloads, and validates positive review IDs', async () => {
    const llmRequests: Array<{ url: string; auth?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      llmRequests.push({
        url: typeof input === 'string' ? input : input.toString(),
        auth: headers?.authorization,
      });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '好' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const { db, app, env } = createTestContext({ fetchFn: mockFetch });
    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Save a custom endpoint with a real key
    const saveRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        aiConfig: {
          activeProviderId: 'custom:https://proxy.example.com/v1',
          showCodingPlans: false,
          endpoints: {
            'custom:https://proxy.example.com/v1': {
              protocol: 'openai',
              baseUrl: 'https://proxy.example.com/v1',
              apiKey: 'sk-proxy-secret-8888',
              model: 'my-model',
            },
          },
        },
      }),
    });
    expect(saveRes.status).toBe(200);

    // Changing only the path on the same origin changes custom:<url> id; ai/test must still find the stored key
    const testRes = await app.request('http://127.0.0.1:3000/api/settings/ai/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        providerId: 'custom:https://proxy.example.com/v1/chat/completions',
        endpoint: {
          protocol: 'openai',
          baseUrl: 'https://proxy.example.com/v1/chat/completions',
          apiKey: '••••8888',
          model: 'my-model',
        },
      }),
    });
    expect(testRes.status).toBe(200);
    expect(llmRequests).toHaveLength(1);
    expect(llmRequests[0]?.auth).toBe('Bearer sk-proxy-secret-8888');

    // Partial aiConfig without endpoints preserves stored endpoints & keys
    const toggleCodingRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ aiConfig: { showCodingPlans: true } }),
    });
    expect(toggleCodingRes.status).toBe(200);

    // Malformed payloads return 400 (never 500 TypeError) and preserve stored endpoints
    const badEndpointsRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ aiConfig: { endpoints: [] } }),
    });
    expect(badEndpointsRes.status).toBe(400);

    const nullCronRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ cronMorning: null }),
    });
    expect(nullCronRes.status).toBe(400);

    const numCronRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ cronEvening: 123 }),
    });
    expect(numCronRes.status).toBe(400);

    // Stored key is still intact after partial update and rejected updates
    const testAfterPartial = await app.request('http://127.0.0.1:3000/api/settings/ai/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        providerId: 'custom:https://proxy.example.com/v1/chat/completions',
        endpoint: {
          protocol: 'openai',
          baseUrl: 'https://proxy.example.com/v1/chat/completions',
          apiKey: '••••8888',
          model: 'my-model',
        },
      }),
    });
    expect(testAfterPartial.status).toBe(200);

    const emptyEpTest = await app.request('http://127.0.0.1:3000/api/settings/ai/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ endpoint: {} }),
    });
    expect(emptyEpTest.status).toBe(400);

    const arraySettings = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: '[]',
    });
    expect(arraySettings.status).toBe(400);

    const partialSettings = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ aiConfig: { endpoints: { x: {} } } }),
    });
    expect(partialSettings.status).toBe(200);

    const arrayWebhookTest = await app.request('http://127.0.0.1:3000/api/settings/agent-webhook/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: '[]',
    });
    expect(arrayWebhookTest.status).toBe(400);

    const arrayLogin = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    });
    expect(arrayLogin.status).toBe(400);

    // Malformed review ID returns 400 instead of truncating "12abc" to 12
    const badReviewRead = await app.request('http://127.0.0.1:3000/api/reviews/12abc/read', {
      method: 'POST',
      headers: { cookie },
    });
    expect(badReviewRead.status).toBe(400);

    // Empty cron strings disable individual scheduled briefings and survive bootstrap restart checks
    const disableCronRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        cronMorning: '',
        cronEvening: '30 21 * * 1-5',
        cronSalvage: '',
      }),
    });
    expect(disableCronRes.status).toBe(200);
    const disabledBody = (await disableCronRes.json()) as {
      cronMorning: string;
      cronEvening: string;
      cronSalvage: string;
    };
    expect(disabledBody.cronMorning).toBe('');
    expect(disabledBody.cronEvening).toBe('30 21 * * 1-5');
    expect(disabledBody.cronSalvage).toBe('');

    const { ensureBootstrapSettings } = await import('../src/server/db.js');
    ensureBootstrapSettings(db, env);
    const afterBootstrapRes = await app.request('http://127.0.0.1:3000/api/settings', {
      headers: { cookie },
    });
    const afterBootstrap = (await afterBootstrapRes.json()) as {
      cronMorning: string;
      cronEvening: string;
      cronSalvage: string;
    };
    expect(afterBootstrap.cronMorning).toBe('');
    expect(afterBootstrap.cronEvening).toBe('30 21 * * 1-5');
    expect(afterBootstrap.cronSalvage).toBe('');

    const invalidCronRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ cronMorning: 'not a cron' }),
    });
    expect(invalidCronRes.status).toBe(400);

    db.close();
  });

  it('supports POST /api/settings/push/test with masked secrets and validation', async () => {
    const pushRequests: Array<{ url: string; body: string }> = [];
    let forceFail = false;
    const mockFetch: typeof fetch = async (input, init) => {
      pushRequests.push({
        url: typeof input === 'string' ? input : input.toString(),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (forceFail) {
        return new Response('bad gateway', { status: 502 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const { db, app } = createTestContext({ fetchFn: mockFetch });
    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Empty push config returns 400
    const emptyTestRes = await app.request('http://127.0.0.1:3000/api/settings/push/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({}),
    });
    expect(emptyTestRes.status).toBe(400);

    // Partial Telegram config returns 400
    const halfTgRes = await app.request('http://127.0.0.1:3000/api/settings/push/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ telegramBotToken: '123:abc', telegramChatId: '' }),
    });
    expect(halfTgRes.status).toBe(400);

    // Save real Telegram token, then test using masked token + unsaved Bark URL
    const saveRes = await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        pushConfig: {
          telegramBotToken: '999:secret-tg-token',
          telegramChatId: '424242',
        },
      }),
    });
    expect(saveRes.status).toBe(200);

    const okTestRes = await app.request('http://127.0.0.1:3000/api/settings/push/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        barkUrl: 'https://api.day.app/test-key/',
        webhookUrl: '',
        telegramBotToken: '••••oken',
        telegramChatId: '424242',
      }),
    });
    expect(okTestRes.status).toBe(200);
    const okBody = (await okTestRes.json()) as { ok: boolean; channels: string[] };
    expect(okBody.ok).toBe(true);
    expect(okBody.channels).toEqual(['Bark', 'Telegram']);
    expect(pushRequests.some((r) => r.url === 'https://api.day.app/test-key')).toBe(true);
    expect(
      pushRequests.some((r) => r.url.includes('999%3Asecret-tg-token/sendMessage')),
    ).toBe(true);

    // Upstream failure returns 400
    forceFail = true;
    const failTestRes = await app.request('http://127.0.0.1:3000/api/settings/push/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ barkUrl: 'https://api.day.app/test-key/' }),
    });
    expect(failTestRes.status).toBe(400);

    db.close();
  });

  it('supports GET /api/export in JSON and Markdown while excluding secrets', async () => {
    const { db, app } = createTestContext();

    // Unauthenticated request is rejected
    const unauthRes = await app.request('http://127.0.0.1:3000/api/export?format=json');
    expect(unauthRes.status).toBe(401);

    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Seed secret settings + user content
    await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        aiConfig: {
          activeProviderId: 'custom:https://api.example.com/v1',
          showCodingPlans: false,
          endpoints: {
            'custom:https://api.example.com/v1': {
              protocol: 'openai',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-super-secret-export-check',
              model: 'gpt-4o-mini',
            },
          },
        },
      }),
    });

    await app.request('http://127.0.0.1:3000/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ content: '记得备份 NAS 数据' }),
    });
    db.prepare(
      `INSERT INTO tasks (id, title, context, status, due_date, snooze_until, mention_count, is_focus, zombie_reason, source_log_id, created_at, updated_at)
       VALUES ('t_501', '备份 NAS 数据', '每周日检查一次', 'active', '2026-12-20', NULL, 1, 1, NULL, 1, '2026-12-13T07:00:00+08:00', '2026-12-13T07:00:00+08:00')`,
    ).run();
    db.prepare(
      `INSERT INTO memory_notes (content, source_log_id, active, created_at)
       VALUES ('家里 NAS 放在客厅机柜', 1, 1, '2026-12-13T07:00:00+08:00')`,
    ).run();

    const jsonRes = await app.request('http://127.0.0.1:3000/api/export?format=json', {
      headers: { cookie },
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('content-disposition')).toContain('attachment;');
    expect(jsonRes.headers.get('content-disposition')).toContain('.json');
    const jsonText = await jsonRes.text();
    expect(jsonText).not.toContain('sk-super-secret-export-check');
    expect(jsonText).not.toContain('cookie_secret');
    const exported = JSON.parse(jsonText) as {
      tasks: Array<{ title: string }>;
      memories: Array<{ content: string }>;
      raw_logs: Array<{ content: string }>;
    };
    expect(exported.tasks.some((t) => t.title === '备份 NAS 数据')).toBe(true);
    expect(exported.memories.some((m) => m.content.includes('客厅机柜'))).toBe(true);
    expect(exported.raw_logs.some((l) => l.content === '记得备份 NAS 数据')).toBe(true);

    const mdRes = await app.request('http://127.0.0.1:3000/api/export?format=markdown', {
      headers: { cookie },
    });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get('content-disposition')).toContain('.md');
    const mdText = await mdRes.text();
    expect(mdText).toContain('# minday 数据备份');
    expect(mdText).toContain('备份 NAS 数据');
    expect(mdText).toContain('家里 NAS 放在客厅机柜');
    expect(mdText).not.toContain('sk-super-secret-export-check');

    const badFormatRes = await app.request('http://127.0.0.1:3000/api/export?format=xml', {
      headers: { cookie },
    });
    expect(badFormatRes.status).toBe(400);

    db.close();
  });

  it('supports focus/unfocus quick actions with 3-focus cap and exposes parent_task_title on dashboard', async () => {
    const { db, app } = createTestContext();
    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    db.prepare(
      `INSERT INTO tasks (id, title, context, status, is_focus, parent_task_id, created_at, updated_at)
       VALUES
         ('t_201', '母项：AIE 2026 心得', '核心要点', 'active', 1, NULL, '2026-12-13T09:00:00+08:00', '2026-12-13T09:00:00+08:00'),
         ('t_202', '焦点二', '', 'active', 1, NULL, '2026-12-13T09:01:00+08:00', '2026-12-13T09:01:00+08:00'),
         ('t_203', '焦点三', '', 'active', 1, NULL, '2026-12-13T09:02:00+08:00', '2026-12-13T09:02:00+08:00'),
         ('t_204', '加入 waytoagi 社群', '', 'active', 0, 't_201', '2026-12-13T09:03:00+08:00', '2026-12-13T09:03:00+08:00')`,
    ).run();

    // Pinning a 4th task enforces the 3-focus cap without dropping any task from active_tasks/focus_tasks
    const focusRes = await app.request('http://127.0.0.1:3000/api/tasks/t_204/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'focus' }),
    });
    expect(focusRes.status).toBe(200);
    const focusJson = (await focusRes.json()) as {
      task: { is_focus: number; parent_task_id: string | null; parent_task_title: string | null };
    };
    expect(focusJson.task.is_focus).toBe(1);
    expect(focusJson.task.parent_task_id).toBe('t_201');
    expect(focusJson.task.parent_task_title).toBe('母项：AIE 2026 心得');

    const dash1 = (await (
      await app.request('http://127.0.0.1:3000/api/dashboard', { headers: { cookie } })
    ).json()) as {
      focus_tasks: Array<{ id: string; parent_task_title: string | null }>;
      active_tasks: Array<{ id: string }>;
    };
    expect(dash1.focus_tasks).toHaveLength(3);
    expect(dash1.focus_tasks.some((t) => t.id === 't_204')).toBe(true);
    expect(dash1.active_tasks.some((t) => t.id === 't_201')).toBe(true);

    const unfocusRes = await app.request('http://127.0.0.1:3000/api/tasks/t_204/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'unfocus' }),
    });
    expect(unfocusRes.status).toBe(200);

    const dash2 = (await (
      await app.request('http://127.0.0.1:3000/api/dashboard', { headers: { cookie } })
    ).json()) as {
      focus_tasks: Array<{ id: string }>;
      active_tasks: Array<{ id: string; parent_task_id: string | null; parent_task_title: string | null }>;
    };
    expect(dash2.focus_tasks.some((t) => t.id === 't_204')).toBe(false);
    const childOnBacklog = dash2.active_tasks.find((t) => t.id === 't_204');
    expect(childOnBacklog?.parent_task_id).toBe('t_201');
    expect(childOnBacklog?.parent_task_title).toBe('母项：AIE 2026 心得');

    db.close();
  });

  it('supports AI task breakdown, step toggle, rejects legacy step promote, and renders step checklist export', async () => {
    const breakdownReply = JSON.stringify({
      category: 'idea',
      analysis: '核心抓手：优先做面向普通人的轻量小应用原型，先入群收集真实反馈。',
      steps: [
        '加入 waytoagi 与 42 章经社群',
        '列出 3 个普通人高频痛点小场景',
        '选 1 个场景周末做出最小可用 Demo',
      ],
    });
    const { db, app } = createTestContext({ llmReply: breakdownReply });
    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    db.prepare(
      `INSERT INTO tasks (id, title, context, category, analysis, steps_json, status, is_focus, created_at, updated_at)
       VALUES ('t_301', '利用 AIE 2026 心得', '- waytoagi 加入社群\n- 小应用化?', 'action', '', '[]', 'active', 0, '2026-12-13T10:00:00+08:00', '2026-12-13T10:00:00+08:00')`,
    ).run();

    // 1. Run on-demand AI breakdown in api mode
    const bdRes = await app.request('http://127.0.0.1:3000/api/tasks/t_301/breakdown', {
      method: 'POST',
      headers: { cookie },
    });
    expect(bdRes.status).toBe(200);
    const bdJson = (await bdRes.json()) as { ok: boolean; mode: string; task: { category: string; analysis: string; steps: Array<{ id: string; title: string; done: boolean }> } };
    expect(bdJson.ok).toBe(true);
    expect(bdJson.mode).toBe('api');
    expect(bdJson.task.category).toBe('idea');
    expect(bdJson.task.analysis).toContain('轻量小应用原型');
    expect(bdJson.task.steps).toHaveLength(3);
    expect(bdJson.task.steps[0]).toMatchObject({ id: 's_1', title: '加入 waytoagi 与 42 章经社群', done: false });

    // 2. Toggle step s_2 done
    const toggleRes = await app.request('http://127.0.0.1:3000/api/tasks/t_301/steps', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'toggle', step_id: 's_2' }),
    });
    expect(toggleRes.status).toBe(200);
    const toggleJson = (await toggleRes.json()) as { task: { steps: Array<{ id: string; done: boolean }> } };
    expect(toggleJson.task.steps.find((s) => s.id === 's_2')?.done).toBe(true);

    // 3. Legacy promote action is rejected (single-level breakdown keeps steps inside the card)
    const promRejected = await app.request('http://127.0.0.1:3000/api/tasks/t_301/steps', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'promote', step_id: 's_1' }),
    });
    expect(promRejected.status).toBe(400);

    // 4. Re-running breakdown preserves done on matching step titles
    const bdAgain = await app.request('http://127.0.0.1:3000/api/tasks/t_301/breakdown', {
      method: 'POST',
      headers: { cookie },
    });
    expect(bdAgain.status).toBe(200);
    const bdAgainJson = (await bdAgain.json()) as {
      task: { steps: Array<{ id: string; title: string; done: boolean }> };
    };
    expect(bdAgainJson.task.steps[1]?.done).toBe(true);

    // 5. Markdown export renders analysis and checked/unchecked steps
    const mdRes = await app.request('http://127.0.0.1:3000/api/export?format=markdown', {
      headers: { cookie },
    });
    expect(mdRes.status).toBe(200);
    const mdText = await mdRes.text();
    expect(mdText).toContain('AI 切入分析：核心抓手');
    expect(mdText).toContain('- [ ] 加入 waytoagi 与 42 章经社群');
    expect(mdText).toContain('- [x] 列出 3 个普通人高频痛点小场景');

    // 6. External mode breakdown enqueues pending log + reduce job
    await app.request('http://127.0.0.1:3000/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ aiMode: 'external' }),
    });
    const extBdRes = await app.request('http://127.0.0.1:3000/api/tasks/t_301/breakdown', {
      method: 'POST',
      headers: { cookie },
    });
    expect(extBdRes.status).toBe(200);
    const extBdJson = (await extBdRes.json()) as { ok: boolean; mode: string; dispatched: boolean };
    expect(extBdJson).toMatchObject({ ok: true, mode: 'external', dispatched: true });

    db.close();
  });

  it('surfaces upstream 502 error from POST /api/sync and returns processed_count on retry', async () => {
    const { db, queue, app } = createTestContext();
    let shouldFail = true;

    queue.setReduceHandler(async () => {
      await runReducerBatch(db, {
        tz: 'Asia/Shanghai',
        llmCaller: async () => {
          if (shouldFail) {
            throw new Error(
              '服务商暂时故障（HTTP 502）：{"type":"about:blank","title":"Bad Gateway","status":502,"detail":"Upstream request failed."}',
            );
          }
          const rows = db
            .prepare(`SELECT id, content FROM raw_logs WHERE process_status = 'pending' ORDER BY id ASC`)
            .all() as Array<{ id: number; content: string }>;
          return JSON.stringify({
            ops: rows.map((r) => ({
              op: 'create',
              title: r.content,
              source_log_id: r.id,
            })),
          });
        },
      });
    });

    const loginRes = await app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-14T05:40:00+08:00')`,
    );
    insertLog.run('检查上游网关状态');
    insertLog.run('补充重试反馈测试');

    // 1. First sync fails with HTTP 502 -> /api/sync returns 502 with error message
    const failRes = await app.request('http://127.0.0.1:3000/api/sync', {
      method: 'POST',
      headers: { cookie },
    });
    expect(failRes.status).toBe(502);
    const failJson = (await failRes.json()) as {
      ok: boolean;
      failed_count: number;
      error: string;
    };
    expect(failJson.ok).toBe(false);
    expect(failJson.failed_count).toBe(2);
    expect(failJson.error).toContain('HTTP 502');

    const failedRows = db
      .prepare(`SELECT process_status FROM raw_logs ORDER BY id ASC`)
      .all() as Array<{ process_status: string }>;
    expect(failedRows.map((r) => r.process_status)).toEqual(['failed', 'failed']);

    // 2. Retry succeeds -> /api/sync returns 200 with processed_count: 2
    shouldFail = false;
    const retryRes = await app.request('http://127.0.0.1:3000/api/sync', {
      method: 'POST',
      headers: { cookie },
    });
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as {
      ok: boolean;
      processed_count: number;
      remaining_pending_count: number;
    };
    expect(retryJson).toEqual({
      ok: true,
      processed_count: 2,
      remaining_pending_count: 0,
    });

    const processedRows = db
      .prepare(`SELECT process_status FROM raw_logs ORDER BY id ASC`)
      .all() as Array<{ process_status: string }>;
    expect(processedRows.map((r) => r.process_status)).toEqual(['processed', 'processed']);
    const taskCount = db.prepare(`SELECT COUNT(*) AS cnt FROM tasks`).get() as { cnt: number };
    expect(taskCount.cnt).toBe(2);

    await queue.drain();
    db.close();
  });
});
