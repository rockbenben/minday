import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { ReviewTypeSchema } from '../../shared/types.js';
import type { AiJobQueue } from '../ai/queue.js';
import type { LlmCaller } from '../ai/reducer.js';
import { runReview } from '../ai/reviewer.js';
import { getTimeContext } from '../time.js';

export function createReviewRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  opts: { tz?: string; llmCaller?: LlmCaller; fetchFn?: typeof fetch } = {},
): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '20', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 50) : 20;
    const rows = db
      .prepare(
        `SELECT id, review_type, content, read_at, pushed, created_at
         FROM reviews
         WHERE content != 'SILENT'
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;

    return c.json({ reviews: rows.map((r) => ({ ...r })) });
  });

  app.post('/:id/read', (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) {
      return c.json({ error: '无效的简报 ID' }, 400);
    }
    const timeCtx = getTimeContext(opts.tz);
    const info = db
      .prepare('UPDATE reviews SET read_at = COALESCE(read_at, ?) WHERE id = ?')
      .run(timeCtx.iso, id);
    if (Number(info.changes ?? 0) === 0) {
      return c.json({ error: '简报不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  app.post('/trigger', async (c) => {
    let body: { type?: unknown; dry_run?: unknown } = {};
    try {
      body = (await c.req.json()) as { type?: unknown; dry_run?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const parsed = ReviewTypeSchema.safeParse(body.type);
    if (!parsed.success) {
      return c.json({ error: '回顾类型必须是 morning / evening / salvage' }, 400);
    }
    const dryRun = Boolean(body.dry_run);

    try {
      const result = await queue.enqueue(`review-${parsed.data}`, () =>
        runReview(db, parsed.data, {
          tz: opts.tz,
          dryRun,
          llmCaller: opts.llmCaller,
          fetchFn: opts.fetchFn,
        }),
      );
      if (result.skipped) {
        return c.json({ error: '请先在设置中完成 AI 服务商配置' }, 400);
      }
      return c.json(result);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return app;
}
