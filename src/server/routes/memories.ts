import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { getAuthUser } from '../auth.js';
import { MAX_ACTIVE_MEMORIES, parsePositiveIntId, setMemoryActive } from '../db.js';
import type { EventHub } from '../events.js';

interface MemoryRow {
  id: number;
  content: string;
  source_log_id: number | null;
  active: number;
  created_at: string;
}

/**
 * 网页端查看、归档与恢复 AI 沉淀的记忆。
 * 与 /api/agent/memories 的区别：这里属于用户自己的页面操作，不应刷新"外部 Agent 最近活跃"。
 */
export function createMemoryRoutes(db: DatabaseSync, events?: EventHub): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const user = getAuthUser(c);
    const includeArchived = c.req.query('include_archived') === '1';
    const rows = db
      .prepare(
        `SELECT id, content, source_log_id, active, created_at
         FROM memory_notes
         WHERE user_id = ?${includeArchived ? '' : ' AND active = 1'}
         ORDER BY active DESC, id DESC
         LIMIT 100`,
      )
      .all(user.id) as unknown as MemoryRow[];
    return c.json({ memories: rows.map((row) => ({ ...row })) });
  });

  const handleToggle = (rawId: string, active: 0 | 1, userId: number) => {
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
    events?.emit(userId, 'dashboard');
    return { status: 200 as const, body: { ok: true } };
  };

  app.post('/:id/archive', (c) => {
    const user = getAuthUser(c);
    const res = handleToggle(c.req.param('id'), 0, user.id);
    return c.json(res.body, res.status);
  });

  app.post('/:id/restore', (c) => {
    const user = getAuthUser(c);
    const res = handleToggle(c.req.param('id'), 1, user.id);
    return c.json(res.body, res.status);
  });

  return app;
}
