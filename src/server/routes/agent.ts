import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  AgentPatchPayloadSchema,
  AgentReviewPayloadSchema,
  AgentSafeSettingsUpdateSchema,
  DateStrSchema,
} from '../../shared/types.js';
import {
  claimAgentJob,
  completeAgentJob,
  failAgentJob,
  listOpenAgentJobs,
  touchAgentSeen,
} from '../agentJobs.js';
import {
  applyAgentPatch,
  buildAgentGuideMarkdown,
  buildAgentSkillMarkdown,
  getAgentContextData,
  getSafeAgentSettings,
  publishAgentReview,
  updateSafeAgentSettings,
} from '../agentService.js';
import type { AiJobQueue } from '../ai/queue.js';
import { readAiMode } from '../ai/settings.js';
import { getAuthUser } from '../auth.js';
import type { CronManager } from '../cron.js';
import { MAX_ACTIVE_MEMORIES, parsePositiveIntId, setMemoryActive } from '../db.js';
import type { EventHub } from '../events.js';
import { resolvePublicBaseUrl, resolveRequestOrigin } from '../network.js';
import { getTimeContext } from '../time.js';

export function createAgentRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  cron: CronManager,
  opts: {
    tz?: string;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    events?: EventHub;
  } = {},
): Hono {
  const env = opts.env ?? process.env;
  const app = new Hono();

  app.get('/guide', (c) => {
    const user = getAuthUser(c);
    const baseUrl = resolvePublicBaseUrl(
      db,
      env,
      resolveRequestOrigin(c, env),
      user.id,
    );
    return c.text(buildAgentGuideMarkdown(baseUrl), 200, {
      'content-type': 'text/markdown; charset=utf-8',
    });
  });

  app.get('/skill', (c) => {
    const user = getAuthUser(c);
    const baseUrl = resolvePublicBaseUrl(
      db,
      env,
      resolveRequestOrigin(c, env),
      user.id,
    );
    return c.text(buildAgentSkillMarkdown(baseUrl), 200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-disposition': 'inline; filename="SKILL.md"',
    });
  });

  app.get('/jobs', (c) => {
    const user = getAuthUser(c);
    const timeCtx = getTimeContext(opts.tz);
    const agentName = c.req.header('x-agent-name')?.trim();
    if (agentName) touchAgentSeen(db, timeCtx.iso, agentName, user.id);
    else touchAgentSeen(db, timeCtx.iso, undefined, user.id);

    const pendingRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
      )
      .get(user.id) as { cnt: number } | undefined;

    return c.json({
      ai_mode: readAiMode(db, user.id),
      pending_logs_count: Number(pendingRow?.cnt ?? 0),
      jobs: listOpenAgentJobs(db, timeCtx.iso, user.id),
      time: {
        tz: timeCtx.tz,
        today: timeCtx.date,
        iso: timeCtx.iso,
      },
    });
  });

  app.post('/jobs/:id/claim', async (c) => {
    const user = getAuthUser(c);
    const id = parsePositiveIntId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: '无效的作业 ID' }, 400);
    }
    let body: { agent_name?: unknown; lease_seconds?: unknown } = {};
    try {
      const text = await c.req.text();
      const parsed: unknown = text.trim() ? JSON.parse(text) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ error: '请求体必须是 JSON 对象' }, 400);
      }
      body = parsed as { agent_name?: unknown; lease_seconds?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const timeCtx = getTimeContext(opts.tz);
    const agentName =
      (typeof body.agent_name === 'string' && body.agent_name.trim()) ||
      c.req.header('x-agent-name')?.trim() ||
      'external-agent';
    const leaseSec = typeof body.lease_seconds === 'number' ? body.lease_seconds : 300;
    touchAgentSeen(db, timeCtx.iso, agentName, user.id);

    const res = claimAgentJob(db, id, agentName, leaseSec, timeCtx.iso, user.id);
    if (!res.ok) {
      return c.json(
        {
          error: res.reason === 'not_found' ? '作业不存在' : '作业已被其他 Agent 抢占或已完成',
          ...(res.job ? { job: res.job } : {}),
        },
        res.reason === 'not_found' ? 404 : 409,
      );
    }
    opts.events?.emit(user.id, 'jobs', { jobId: id });
    opts.events?.emit(user.id, 'dashboard');
    return c.json({ ok: true, job: res.job });
  });

  app.post('/jobs/:id/complete', (c) => {
    const user = getAuthUser(c);
    const id = parsePositiveIntId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: '无效的作业 ID' }, 400);
    }
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'), user.id);
    const job = completeAgentJob(db, id, timeCtx.iso, user.id);
    if (!job) {
      return c.json({ error: '作业不存在' }, 404);
    }
    opts.events?.emit(user.id, 'jobs', { jobId: id });
    opts.events?.emit(user.id, 'dashboard');
    return c.json({ ok: true, job });
  });

  app.post('/jobs/:id/fail', async (c) => {
    const user = getAuthUser(c);
    const id = parsePositiveIntId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: '无效的作业 ID' }, 400);
    }
    let body: { error_detail?: unknown } = {};
    try {
      const text = await c.req.text();
      const parsed: unknown = text.trim() ? JSON.parse(text) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ error: '请求体必须是 JSON 对象' }, 400);
      }
      body = parsed as { error_detail?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'), user.id);
    const detail =
      typeof body.error_detail === 'string' && body.error_detail.trim()
        ? body.error_detail.trim()
        : '外部 Agent 处理失败';
    const job = failAgentJob(db, id, detail, timeCtx.iso, user.id);
    if (!job) {
      return c.json({ error: '作业不存在' }, 404);
    }
    opts.events?.emit(user.id, 'jobs', { jobId: id });
    opts.events?.emit(user.id, 'dashboard');
    return c.json({ ok: true, job });
  });

  app.get('/context', (c) => {
    const user = getAuthUser(c);
    const fromRaw = c.req.query('from')?.trim();
    const toRaw = c.req.query('to')?.trim();
    if (fromRaw && !DateStrSchema.safeParse(fromRaw).success) {
      return c.json({ error: 'from 必须是 YYYY-MM-DD 格式' }, 400);
    }
    if (toRaw && !DateStrSchema.safeParse(toRaw).success) {
      return c.json({ error: 'to 必须是 YYYY-MM-DD 格式' }, 400);
    }
    const rawLimit = Number.parseInt(c.req.query('log_limit') ?? '50', 10);
    const logLimit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
    const includeArchived = c.req.query('include_archived') === '1';

    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'), user.id);

    return c.json(
      getAgentContextData(db, {
        userId: user.id,
        tz: opts.tz,
        from: fromRaw || undefined,
        to: toRaw || undefined,
        logLimit,
        includeArchived,
      }),
    );
  });

  app.post('/patch', async (c) => {
    const user = getAuthUser(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const parsed = AgentPatchPayloadSchema.safeParse(body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      return c.json({ error: `Patch 指令校验失败：${detail}` }, 400);
    }

    const result = await applyAgentPatch(db, queue, parsed.data, {
      userId: user.id,
      tz: opts.tz,
      events: opts.events,
      agentName: c.req.header('x-agent-name')?.trim(),
    });

    return c.json({ ok: true, ...result });
  });

  app.post('/review', async (c) => {
    const user = getAuthUser(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const parsed = AgentReviewPayloadSchema.safeParse(body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      return c.json({ error: `简报载荷校验失败：${detail}` }, 400);
    }

    const outcome = await publishAgentReview(db, queue, parsed.data, {
      userId: user.id,
      tz: opts.tz,
      fetchFn: opts.fetchFn,
      events: opts.events,
      agentName: c.req.header('x-agent-name')?.trim(),
    });

    return c.json({
      ok: true,
      silent: outcome.silent,
      review: outcome.review,
      ...(outcome.pushErrors.length > 0 ? { pushErrors: outcome.pushErrors } : {}),
    });
  });

  app.get('/memories', (c) => {
    const user = getAuthUser(c);
    const includeArchived = c.req.query('include_archived') === '1';
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'), user.id);
    const rows = db
      .prepare(
        `SELECT id, content, source_log_id, active, created_at
         FROM memory_notes
         WHERE user_id = ?${includeArchived ? '' : ' AND active = 1'}
         ORDER BY id DESC
         LIMIT 50`,
      )
      .all(user.id) as Array<Record<string, unknown>>;
    return c.json({ memories: rows.map((r) => ({ ...r })) });
  });

  const handleMemoryToggle = (
    rawId: string,
    active: 0 | 1,
    userId: number,
    agentName?: string,
  ) => {
    const id = parsePositiveIntId(rawId);
    if (id === null) return { status: 400 as const, body: { error: '无效的记忆 ID' } };
    const result = setMemoryActive(db, id, active, userId);
    if (!result.ok) {
      if (result.reason === 'limit_reached') {
        return {
          status: 409 as const,
          body: { error: `已有 ${MAX_ACTIVE_MEMORIES} 条生效记忆，请先归档一条后再恢复` },
        };
      }
      return { status: 404 as const, body: { error: '记忆不存在' } };
    }
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, agentName, userId);
    opts.events?.emit(userId, 'dashboard');
    return { status: 200 as const, body: { ok: true } };
  };

  app.post('/memories/:id/archive', (c) => {
    const user = getAuthUser(c);
    const res = handleMemoryToggle(c.req.param('id'), 0, user.id, c.req.header('x-agent-name'));
    return c.json(res.body, res.status);
  });

  app.post('/memories/:id/restore', (c) => {
    const user = getAuthUser(c);
    const res = handleMemoryToggle(c.req.param('id'), 1, user.id, c.req.header('x-agent-name'));
    return c.json(res.body, res.status);
  });

  app.get('/settings', (c) => {
    const user = getAuthUser(c);
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'), user.id);
    return c.json(getSafeAgentSettings(db, env, opts.tz, user.id));
  });

  app.put('/settings', async (c) => {
    const user = getAuthUser(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const parsed = AgentSafeSettingsUpdateSchema.safeParse(body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      return c.json({ error: `设置校验失败：${detail}` }, 400);
    }

    try {
      const updated = updateSafeAgentSettings(
        db,
        queue,
        cron,
        env,
        opts.tz,
        parsed.data,
        {
          userId: user.id,
          events: opts.events,
          agentName: c.req.header('x-agent-name')?.trim(),
        },
      );
      return c.json({ ok: true, ...updated });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return app;
}
