import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { TaskActionSchema, type TaskAction, type TaskItem, type TaskStatus } from '../../shared/types.js';
import { inTransaction } from '../db.js';
import { addDaysToDateStr, getTimeContext } from '../time.js';

export function createTaskRoutes(db: DatabaseSync, tz?: string): Hono {
  const app = new Hono();

  app.post('/:id/action', async (c) => {
    const taskId = c.req.param('id').trim();
    let body: { action?: unknown } = {};
    try {
      body = (await c.req.json()) as { action?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const parsed = TaskActionSchema.safeParse(body.action);
    if (!parsed.success) {
      return c.json({ error: '不支持的任务动作' }, 400);
    }
    const action: TaskAction = parsed.data;
    const timeCtx = getTimeContext(tz);

    const existing = db
      .prepare('SELECT id, title FROM tasks WHERE id = ?')
      .get(taskId) as { id: string; title: string } | undefined;

    if (!existing) {
      return c.json({ error: '任务不存在' }, 404);
    }

    let nextStatus: TaskStatus = 'active';
    let snoozeUntil: string | null = null;
    let logContent = '';

    switch (action) {
      case 'complete':
        nextStatus = 'done';
        logContent = `[快捷操作] 已完成：${existing.title}`;
        break;
      case 'snooze_3d':
        nextStatus = 'snoozed';
        snoozeUntil = addDaysToDateStr(timeCtx.date, 3);
        logContent = `[快捷操作] 推迟3天：${existing.title}`;
        break;
      case 'snooze_7d':
        nextStatus = 'snoozed';
        snoozeUntil = addDaysToDateStr(timeCtx.date, 7);
        logContent = `[快捷操作] 推迟一周：${existing.title}`;
        break;
      case 'drop':
        nextStatus = 'dropped';
        logContent = `[快捷操作] 放弃任务：${existing.title}`;
        break;
      case 'ignore':
        nextStatus = 'ignored';
        logContent = `[纠偏] 误识别为任务，已忽略：${existing.title}`;
        break;
      case 'restore':
        nextStatus = 'active';
        snoozeUntil = null;
        logContent = `[快捷操作] 恢复为活跃任务：${existing.title}`;
        break;
    }

    let logId = 0;
    inTransaction(db, () => {
      db.prepare(
        `UPDATE tasks
         SET status = ?,
             snooze_until = ?,
             is_focus = 0,
             zombie_reason = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(nextStatus, snoozeUntil, timeCtx.iso, taskId);

      const logRes = db
        .prepare(
          `INSERT INTO raw_logs (content, source, process_status, ai_summary, error_detail, created_at)
           VALUES (?, 'quick_action', 'skipped', '快捷状态双写', NULL, ?)`,
        )
        .run(logContent, timeCtx.iso);
      logId = Number(logRes.lastInsertRowid);
    });

    const updated = db
      .prepare(
        `SELECT t.*, l.content AS source_log_content
         FROM tasks t
         LEFT JOIN raw_logs l ON l.id = t.source_log_id
         WHERE t.id = ?`,
      )
      .get(taskId) as unknown as TaskItem;

    return c.json({
      task: { ...updated },
      log_id: logId,
    });
  });

  return app;
}
