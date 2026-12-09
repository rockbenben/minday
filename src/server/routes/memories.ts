import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type { EventHub } from '../events.js';

interface MemoryRow {
  id: number;
  content: string;
  source_log_id: number | null;
  active: number;
  created_at: string;
}

/**
 * 网页端只读/归档 AI 沉淀的记忆。
 * 与 /api/agent/memories 的区别：这里属于用户自己的页面操作，不应刷新"外部 Agent 最近活跃"。
 */
export function createMemoryRoutes(db: DatabaseSync, events?: EventHub): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const includeArchived = c.req.query('include_archived') === '1';
    const rows = db
      .prepare(
        `SELECT id, content, source_log_id, active, created_at
         FROM memory_notes
         ${includeArchived ? '' : 'WHERE active = 1'}
         ORDER BY active DESC, id DESC
         LIMIT 100`,
      )
      .all() as unknown as MemoryRow[];
    return c.json({ memories: rows.map((row) => ({ ...row })) });
  });

  const setActive = (id: number, active: number) => {
    const info = db.prepare('UPDATE memory_notes SET active = ? WHERE id = ?').run(active, id);
    if (Number(info.changes ?? 0) === 0) return false;
    events?.emit('dashboard');
    return true;
  };

  app.post('/:id/archive', (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) return c.json({ error: '无效的记忆 ID' }, 400);
    if (!setActive(id, 0)) return c.json({ error: '记忆不存在' }, 404);
    return c.json({ ok: true });
  });

  app.post('/:id/restore', (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) return c.json({ error: '无效的记忆 ID' }, 400);
    if (!setActive(id, 1)) return c.json({ error: '记忆不存在' }, 404);
    return c.json({ ok: true });
  });

  return app;
}
