import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { TaskActionSchema } from '../../shared/types.js';
import { executeTaskAction } from '../agentService.js';
import type { EventHub } from '../events.js';

export function createTaskRoutes(
  db: DatabaseSync,
  tz?: string,
  events?: EventHub,
): Hono {
  const app = new Hono();

  app.post('/:id/action', async (c) => {
    const taskId = c.req.param('id').trim();
    let body: { action?: unknown } = {};
    try {
      body = (await c.req.json()) as { action?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const parsed = TaskActionSchema.safeParse(body.action);
    if (!parsed.success) {
      return c.json({ error: '不支持的任务动作' }, 400);
    }

    const result = executeTaskAction(db, taskId, parsed.data, { tz, events });
    if (!result) {
      return c.json({ error: '任务不存在' }, 404);
    }

    return c.json(result);
  });

  return app;
}
