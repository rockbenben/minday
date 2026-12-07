import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { isBearerAuthenticated, isWebAuthenticated } from '../auth.js';
import type { AiJobQueue } from '../ai/queue.js';
import { isAiConfigured } from '../ai/settings.js';
import { getTimeContext } from '../time.js';
import type { LogSource } from '../../shared/types.js';

export function createLogRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  env: NodeJS.ProcessEnv,
  tz?: string,
): Hono {
  const app = new Hono();

  app.post('/', async (c) => {
    let body: { content?: unknown; source?: unknown } = {};
    try {
      body = (await c.req.json()) as { content?: unknown; source?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return c.json({ error: '记录内容不能为空' }, 400);
    }
    if (content.length > 10_000) {
      return c.json({ error: '单条记录不能超过 10,000 字符' }, 400);
    }

    const viaBearer = !isWebAuthenticated(c, db, env) && isBearerAuthenticated(c, db);
    const source: LogSource =
      body.source === 'api' || viaBearer ? 'api' : 'web';

    const timeCtx = getTimeContext(tz);
    const info = db
      .prepare(
        `INSERT INTO raw_logs (content, source, process_status, ai_summary, error_detail, created_at)
         VALUES (?, ?, 'pending', NULL, NULL, ?)`,
      )
      .run(content, source, timeCtx.iso);

    const id = Number(info.lastInsertRowid);
    const row = db
      .prepare(
        'SELECT id, content, source, process_status, ai_summary, error_detail, created_at FROM raw_logs WHERE id = ?',
      )
      .get(id) as Record<string, unknown>;

    if (isAiConfigured(db)) {
      queue.scheduleReduce();
    }

    return c.json({ log: { ...row } }, 201);
  });

  app.get('/', (c) => {
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '50', 10);
    const rawOffset = Number.parseInt(c.req.query('offset') ?? '0', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;
    const q = (c.req.query('q') ?? '').trim();

    if (q) {
      const totalRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM raw_logs
           WHERE instr(lower(content), lower(?)) > 0
              OR instr(lower(coalesce(ai_summary, '')), lower(?)) > 0`,
        )
        .get(q, q) as { cnt: number };

      const rows = db
        .prepare(
          `SELECT id, content, source, process_status, ai_summary, error_detail, created_at
           FROM raw_logs
           WHERE instr(lower(content), lower(?)) > 0
              OR instr(lower(coalesce(ai_summary, '')), lower(?)) > 0
           ORDER BY id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(q, q, limit, offset) as Array<Record<string, unknown>>;

      return c.json({
        logs: rows.map((r) => ({ ...r })),
        total: totalRow.cnt,
      });
    }

    const totalRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM raw_logs')
      .get() as { cnt: number };
    const rows = db
      .prepare(
        `SELECT id, content, source, process_status, ai_summary, error_detail, created_at
         FROM raw_logs
         ORDER BY id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as Array<Record<string, unknown>>;

    return c.json({
      logs: rows.map((r) => ({ ...r })),
      total: totalRow.cnt,
    });
  });

  return app;
}
