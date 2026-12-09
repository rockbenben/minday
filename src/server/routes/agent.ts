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
import type { CronManager } from '../cron.js';
import type { EventHub } from '../events.js';
import { resolvePublicBaseUrl } from '../network.js';
import { getTimeContext } from '../time.js';

function requestOrigin(urlStr: string): string | undefined {
  try {
    return new URL(urlStr).origin;
  } catch {
    return undefined;
  }
}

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
    const baseUrl = resolvePublicBaseUrl(db, env, requestOrigin(c.req.url));
    return c.text(buildAgentGuideMarkdown(baseUrl), 200, {
      'content-type': 'text/markdown; charset=utf-8',
    });
  });

  app.get('/skill', (c) => {
    const baseUrl = resolvePublicBaseUrl(db, env, requestOrigin(c.req.url));
    return c.text(buildAgentSkillMarkdown(baseUrl), 200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-disposition': 'inline; filename="SKILL.md"',
    });
  });

  app.get('/jobs', (c) => {
    const timeCtx = getTimeContext(opts.tz);
    const agentName = c.req.header('x-agent-name')?.trim();
    if (agentName) touchAgentSeen(db, timeCtx.iso, agentName);
    else touchAgentSeen(db, timeCtx.iso);

    const pendingRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status IN ('pending', 'failed')`,
      )
      .get() as { cnt: number } | undefined;

    return c.json({
      ai_mode: readAiMode(db),
      pending_logs_count: Number(pendingRow?.cnt ?? 0),
      jobs: listOpenAgentJobs(db, timeCtx.iso),
      time: {
        tz: timeCtx.tz,
        today: timeCtx.date,
        iso: timeCtx.iso,
      },
    });
  });

  app.post('/jobs/:id/claim', async (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) {
      return c.json({ error: '无效的作业 ID' }, 400);
    }
    let body: { agent_name?: unknown; lease_seconds?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as { agent_name?: unknown; lease_seconds?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const timeCtx = getTimeContext(opts.tz);
    const agentName =
      (typeof body.agent_name === 'string' && body.agent_name.trim()) ||
      c.req.header('x-agent-name')?.trim() ||
      'external-agent';
    const leaseSec = typeof body.lease_seconds === 'number' ? body.lease_seconds : 300;
    touchAgentSeen(db, timeCtx.iso, agentName);

    const res = claimAgentJob(db, id, agentName, leaseSec, timeCtx.iso);
    if (!res.ok) {
      return c.json(
        {
          error: res.reason === 'not_found' ? '作业不存在' : '作业已被其他 Agent 抢占或已完成',
          ...(res.job ? { job: res.job } : {}),
        },
        res.reason === 'not_found' ? 404 : 409,
      );
    }
    opts.events?.emit('jobs', { jobId: id });
    opts.events?.emit('dashboard');
    return c.json({ ok: true, job: res.job });
  });

  app.post('/jobs/:id/complete', (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) {
      return c.json({ error: '无效的作业 ID' }, 400);
    }
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'));
    const job = completeAgentJob(db, id, timeCtx.iso);
    if (!job) {
      return c.json({ error: '作业不存在' }, 404);
    }
    opts.events?.emit('jobs', { jobId: id });
    opts.events?.emit('dashboard');
    return c.json({ ok: true, job });
  });

  app.post('/jobs/:id/fail', async (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) {
      return c.json({ error: '无效的作业 ID' }, 400);
    }
    let body: { error_detail?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as { error_detail?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'));
    const detail =
      typeof body.error_detail === 'string' && body.error_detail.trim()
        ? body.error_detail.trim()
        : '外部 Agent 处理失败';
    const job = failAgentJob(db, id, detail, timeCtx.iso);
    if (!job) {
      return c.json({ error: '作业不存在' }, 404);
    }
    opts.events?.emit('jobs', { jobId: id });
    opts.events?.emit('dashboard');
    return c.json({ ok: true, job });
  });

  app.get('/context', (c) => {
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
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'));

    return c.json(
      getAgentContextData(db, {
        tz: opts.tz,
        from: fromRaw || undefined,
        to: toRaw || undefined,
        logLimit,
        includeArchived,
      }),
    );
  });

  app.post('/patch', async (c) => {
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
      tz: opts.tz,
      events: opts.events,
      agentName: c.req.header('x-agent-name')?.trim(),
    });

    return c.json({ ok: true, ...result });
  });

  app.post('/review', async (c) => {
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
    const includeArchived = c.req.query('include_archived') === '1';
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'));
    const rows = db
      .prepare(
        `SELECT id, content, source_log_id, active, created_at
         FROM memory_notes
         ${includeArchived ? '' : 'WHERE active = 1'}
         ORDER BY id DESC
         LIMIT 50`,
      )
      .all() as Array<Record<string, unknown>>;
    return c.json({ memories: rows.map((r) => ({ ...r })) });
  });

  app.post('/memories/:id/archive', (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) return c.json({ error: '无效的记忆 ID' }, 400);
    const info = db.prepare('UPDATE memory_notes SET active = 0 WHERE id = ?').run(id);
    if (Number(info.changes ?? 0) === 0) return c.json({ error: '记忆不存在' }, 404);
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'));
    opts.events?.emit('dashboard');
    return c.json({ ok: true });
  });

  app.post('/memories/:id/restore', (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) return c.json({ error: '无效的记忆 ID' }, 400);
    const info = db.prepare('UPDATE memory_notes SET active = 1 WHERE id = ?').run(id);
    if (Number(info.changes ?? 0) === 0) return c.json({ error: '记忆不存在' }, 404);
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'));
    opts.events?.emit('dashboard');
    return c.json({ ok: true });
  });

  app.get('/settings', (c) => {
    const timeCtx = getTimeContext(opts.tz);
    touchAgentSeen(db, timeCtx.iso, c.req.header('x-agent-name'));
    return c.json(getSafeAgentSettings(db, env, opts.tz));
  });

  app.put('/settings', async (c) => {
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
