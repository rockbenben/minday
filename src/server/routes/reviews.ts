import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { ReviewTypeSchema } from '../../shared/types.js';
import { dispatchExternalAgentWebhook, enqueueAgentJob } from '../agentJobs.js';
import type { AiJobQueue } from '../ai/queue.js';
import { LlmCallError } from '../ai/protocols.js';
import type { LlmCaller } from '../ai/reducer.js';
import { runReview } from '../ai/reviewer.js';
import { readAiMode } from '../ai/settings.js';
import { getAuthUser } from '../auth.js';
import { parsePositiveIntId } from '../db.js';
import type { EventHub } from '../events.js';
import { resolvePublicBaseUrl, resolveRequestOrigin } from '../network.js';
import { getTimeContext } from '../time.js';

export function createReviewRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  opts: {
    tz?: string;
    env?: NodeJS.ProcessEnv;
    llmCaller?: LlmCaller;
    fetchFn?: typeof fetch;
    events?: EventHub;
  } = {},
): Hono {
  const env = opts.env ?? process.env;
  const app = new Hono();

  app.get('/', (c) => {
    const user = getAuthUser(c);
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '20', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 50) : 20;
    const rows = db
      .prepare(
        `SELECT id, review_type, content, read_at, pushed, created_at
         FROM reviews
         WHERE user_id = ? AND content != 'SILENT'
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(user.id, limit) as Array<Record<string, unknown>>;

    return c.json({ reviews: rows.map((r) => ({ ...r })) });
  });

  app.post('/:id/read', (c) => {
    const user = getAuthUser(c);
    const id = parsePositiveIntId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: '无效的简报 ID' }, 400);
    }
    const timeCtx = getTimeContext(opts.tz);
    const info = db
      .prepare(
        'UPDATE reviews SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?',
      )
      .run(timeCtx.iso, id, user.id);
    if (Number(info.changes ?? 0) === 0) {
      return c.json({ error: '简报不存在' }, 404);
    }
    opts.events?.emit(user.id, 'reviews');
    opts.events?.emit(user.id, 'dashboard');
    return c.json({ ok: true });
  });

  app.post('/trigger', async (c) => {
    const user = getAuthUser(c);
    let body: { type?: unknown; dry_run?: unknown } = {};
    try {
      body = (await c.req.json()) as { type?: unknown; dry_run?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const parsed = ReviewTypeSchema.safeParse(body.type);
    if (!parsed.success) {
      return c.json({ error: '回顾类型必须是 morning / evening / salvage / summary' }, 400);
    }
    const dryRun = Boolean(body.dry_run);

    if (readAiMode(db, user.id) === 'external') {
      const timeCtx = getTimeContext(opts.tz);
      const { job } = enqueueAgentJob(db, {
        userId: user.id,
        jobType: parsed.data,
        triggerSource: 'manual',
        nowIso: timeCtx.iso,
        dedupePending: true,
      });
      const pendingRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
        )
        .get(user.id) as { cnt: number } | undefined;
      const webhook = await dispatchExternalAgentWebhook(
        db,
        {
          event: `manual.${parsed.data}`,
          job,
          pendingLogsCount: Number(pendingRow?.cnt ?? 0),
          publicUrl: resolvePublicBaseUrl(db, env, resolveRequestOrigin(c, env), user.id),
          nowIso: timeCtx.iso,
        },
        { userId: user.id, fetchFn: opts.fetchFn },
      );
      opts.events?.emit(user.id, 'jobs', { jobId: job.id, jobType: parsed.data });
      opts.events?.emit(user.id, 'dashboard');
      return c.json({
        skipped: false,
        dryRun: false,
        silent: false,
        review: null,
        dispatched: true,
        job,
        ...(webhook.error ? { webhookError: webhook.error } : {}),
      });
    }

    try {
      const result = await queue.enqueueForUser(user.id, `review-${parsed.data}`, () =>
        runReview(db, parsed.data, {
          userId: user.id,
          tz: opts.tz,
          dryRun,
          llmCaller: opts.llmCaller,
          fetchFn: opts.fetchFn,
        }),
      );
      if (result.skipped) {
        return c.json({ error: '请先在设置中完成 AI 服务商配置' }, 400);
      }
      opts.events?.emit(user.id, 'reviews');
      opts.events?.emit(user.id, 'dashboard');
      return c.json(result);
    } catch (err) {
      return c.json({ error: (err as Error).message }, err instanceof LlmCallError ? 502 : 400);
    }
  });

  return app;
}
