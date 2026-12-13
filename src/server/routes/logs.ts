import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { DateStrSchema, type LogSource } from '../../shared/types.js';
import { createLogEntry, searchLogsData } from '../agentService.js';
import type { AiJobQueue } from '../ai/queue.js';
import { getAuthUser, getAuthVia } from '../auth.js';
import type { EventHub } from '../events.js';

const VALID_STATUSES = new Set(['pending', 'processed', 'skipped', 'failed']);

export function createLogRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  _env: NodeJS.ProcessEnv,
  tz?: string,
  events?: EventHub,
): Hono {
  const app = new Hono();

  app.post('/', async (c) => {
    const user = getAuthUser(c);
    let body: { content?: unknown; source?: unknown } = {};
    try {
      body = (await c.req.json()) as { content?: unknown; source?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return c.json({ error: '记录内容不能为空' }, 400);
    }
    if (content.length > 10_000) {
      return c.json({ error: '单条记录不能超过 10,000 字符' }, 400);
    }

    const viaBearer = getAuthVia(c) === 'bearer';
    const source: LogSource =
      body.source === 'agent'
        ? 'agent'
        : body.source === 'api' || viaBearer
          ? 'api'
          : 'web';

    const log = createLogEntry(db, queue, {
      userId: user.id,
      content,
      source,
      tz,
      events,
    });

    return c.json({ log }, 201);
  });

  app.get('/', (c) => {
    const user = getAuthUser(c);
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '50', 10);
    const rawOffset = Number.parseInt(c.req.query('offset') ?? '0', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;
    const q = (c.req.query('q') ?? '').trim();
    const from = (c.req.query('from') ?? '').trim();
    const to = (c.req.query('to') ?? '').trim();
    const status = (c.req.query('status') ?? '').trim();

    if (from && !DateStrSchema.safeParse(from).success) {
      return c.json({ error: 'from 必须是 YYYY-MM-DD 格式' }, 400);
    }
    if (to && !DateStrSchema.safeParse(to).success) {
      return c.json({ error: 'to 必须是 YYYY-MM-DD 格式' }, 400);
    }
    if (status && !VALID_STATUSES.has(status)) {
      return c.json({ error: '无效的 status 筛选值' }, 400);
    }

    return c.json(
      searchLogsData(db, {
        userId: user.id,
        q,
        from,
        to,
        status,
        limit,
        offset,
      }),
    );
  });

  return app;
}
