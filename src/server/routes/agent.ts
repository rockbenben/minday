import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  AgentPatchPayloadSchema,
  AgentReviewPayloadSchema,
  DateStrSchema,
} from '../../shared/types.js';
import type { AiJobQueue } from '../ai/queue.js';
import { applyReducerResult } from '../ai/reducer.js';
import { persistReviewResult } from '../ai/reviewer.js';
import { readAiMode } from '../ai/settings.js';
import { getSetting, wakeExpiredSnoozedTasks } from '../db.js';
import { addDaysToDateStr, buildLogTimeAnchors, getTimeContext } from '../time.js';

const AGENT_GUIDE_MARKDOWN = `# minday · 外部 Agent 接入指南

本系统支持由外部订阅 Agent（如 Claude Code、Codex、Antigravity、OpenClaw 等）通过 \`Authorization: Bearer <api_token>\` 直接读取上下文、执行增量任务整理，并将总结/晨报/打捞建议推送到 Web 页面顶部简报卡，从而免去内置 API 额度消耗。

## 1. 认证方式
所有接口均在请求头携带：
\`Authorization: Bearer <api_token>\`

## 2. 核心接口清单
- \`GET /api/agent/context\`：获取当前上下文，支持查询参数：
  - \`from=YYYY-MM-DD\`、\`to=YYYY-MM-DD\`：按本地日期筛选历史日志，用于周报/月报/阶段回顾。
  - \`include_archived=1\`：包含已完成/已放弃的近期任务。
  - \`log_limit=50\`（最大 200）：返回日志条数上限。
- \`GET /api/logs?from=YYYY-MM-DD&to=YYYY-MM-DD&status=pending&q=...&limit=50&offset=0\`：分页/按时间区间检索不可变原始记录流（所有历史记录永不物理删除）。
- \`POST /api/agent/patch\`：提交增量操作指令（Patch Ops），在单个 SQLite 事务内原子落库并标记已整理日志：
  \`\`\`json
  {
    "ops": [
      { "op": "create", "title": "任务标题", "context": "背景", "due_date": "2026-12-10", "source_log_id": 1 },
      { "op": "update", "task_id": "t_101", "context_append": "补充进度", "source_log_id": 2 },
      { "op": "complete", "task_id": "t_101", "source_log_id": 3 },
      { "op": "snooze", "task_id": "t_102", "snooze_until": "2026-12-15", "source_log_id": 4 },
      { "op": "drop", "task_id": "t_103", "source_log_id": 5 },
      { "op": "add_memory", "content": "个人背景记忆", "source_log_id": 6 },
      { "op": "archive_memory", "memory_id": 1, "source_log_id": 7 },
      { "op": "noop", "source_log_id": 8, "reason": "纯记录归档" }
    ],
    "processed_log_ids": [1, 2, 3, 4, 5, 6, 7, 8],
    "daily_focus_ids": ["t_102"],
    "daily_brief": "今日聚焦一句话摘要"
  }
  \`\`\`
- \`POST /api/agent/review\`：向 Web 页面顶部简报卡写入主动回顾或阶段总结（\`review_type\`: \`morning | evening | salvage | summary\`）：
  \`\`\`json
  {
    "review_type": "summary",
    "silent": false,
    "message": "本周共推进 5 件事……",
    "daily_brief": "可选更新一句话摘要",
    "focus_ids": ["t_102"],
    "zombies": [{ "task_id": "t_105", "reason": "建议拆成10分钟第一步" }],
    "notify": true
  }
  \`\`\`
- \`POST /api/logs\`：外部写入一条新原始日志（\`{ "content": "..." }\`）。
- \`POST /api/tasks/:id/action\`：执行确定性双写轻交互（\`complete | snooze_3d | snooze_7d | drop | ignore | restore\`）。
`;

export function createAgentRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  opts: { tz?: string; fetchFn?: typeof fetch } = {},
): Hono {
  const app = new Hono();

  app.get('/guide', (c) => {
    return c.text(AGENT_GUIDE_MARKDOWN, 200, {
      'content-type': 'text/markdown; charset=utf-8',
    });
  });

  app.get('/context', (c) => {
    const timeCtx = getTimeContext(opts.tz);
    wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);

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

    const pendingRows = db
      .prepare(
        `SELECT id, content, source, process_status, created_at
         FROM raw_logs
         WHERE process_status IN ('pending', 'failed')
         ORDER BY id ASC
         LIMIT 100`,
      )
      .all() as Array<{
      id: number;
      content: string;
      source: string;
      process_status: string;
      created_at: string;
    }>;

    const anchors = buildLogTimeAnchors(pendingRows, timeCtx.tz);
    const anchorMap = new Map(anchors.map((a) => [a.id, a]));
    const pendingLogs = pendingRows.map((log) => {
      const a = anchorMap.get(log.id);
      return {
        ...log,
        local_time: a?.local_time ?? log.created_at,
        local_date: a?.local_date ?? timeCtx.date,
        tomorrow: a?.tomorrow,
      };
    });

    const where: string[] = [];
    const params: Array<string | number> = [];
    if (fromRaw) {
      where.push('substr(created_at, 1, 10) >= ?');
      params.push(fromRaw);
    }
    if (toRaw) {
      where.push('substr(created_at, 1, 10) <= ?');
      params.push(toRaw);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const logs = db
      .prepare(
        `SELECT id, content, source, process_status, ai_summary, error_detail, created_at
         FROM raw_logs
         ${whereSql}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(...params, logLimit) as Array<Record<string, unknown>>;

    const openTasks = db
      .prepare(
        `SELECT id, title, context, status, due_date, snooze_until, mention_count, is_focus, zombie_reason, source_log_id, created_at, updated_at
         FROM tasks
         WHERE status IN ('active', 'snoozed')
         ORDER BY is_focus DESC, due_date IS NULL ASC, due_date ASC, updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const closedTasks = db
      .prepare(
        `SELECT id, title, context, status, due_date, source_log_id, created_at, updated_at
         FROM tasks
         WHERE status IN ('done', 'dropped', 'ignored')
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(includeArchived ? 100 : 20) as Array<Record<string, unknown>>;

    const stale5d = addDaysToDateStr(timeCtx.date, -5);
    const stale10d = addDaysToDateStr(timeCtx.date, -10);
    const zombieCandidates = openTasks.filter((t) => {
      if (t.status !== 'active') return false;
      const updatedDay = String(t.updated_at ?? '').slice(0, 10);
      const createdDay = String(t.created_at ?? '').slice(0, 10);
      return (Number(t.mention_count ?? 1) >= 2 && updatedDay <= stale5d) || createdDay <= stale10d;
    });

    const memories = db
      .prepare(
        `SELECT id, content, source_log_id, created_at
         FROM memory_notes
         WHERE active = 1
         ORDER BY id DESC
         LIMIT 20`,
      )
      .all() as Array<Record<string, unknown>>;

    const recentReviews = db
      .prepare(
        `SELECT id, review_type, content, read_at, created_at
         FROM reviews
         WHERE content != 'SILENT'
         ORDER BY id DESC
         LIMIT 10`,
      )
      .all() as Array<Record<string, unknown>>;

    return c.json({
      time: {
        tz: timeCtx.tz,
        today: timeCtx.date,
        date_time: timeCtx.dateTime,
        iso: timeCtx.iso,
        weekday: timeCtx.weekday,
      },
      ai_mode: readAiMode(db),
      daily_brief: getSetting(db, 'daily_brief') ?? '',
      pending_logs: pendingLogs,
      logs: logs.map((l) => ({ ...l })),
      open_tasks: openTasks.map((t) => ({ ...t })),
      closed_tasks: closedTasks.map((t) => ({ ...t })),
      zombie_candidates: zombieCandidates.map((t) => ({ ...t })),
      memories: memories.map((m) => ({ ...m })),
      recent_reviews: recentReviews.map((r) => ({ ...r })),
    });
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

    const payload = parsed.data;
    const targetIds = new Set<number>(payload.processed_log_ids ?? []);
    for (const op of payload.ops) {
      if ('source_log_id' in op && typeof op.source_log_id === 'number') {
        targetIds.add(op.source_log_id);
      }
    }

    const result = await queue.enqueue('agent-patch', async () => {
      const timeCtx = getTimeContext(opts.tz);
      wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);

      const logs: Array<{ id: number; content: string; source: string; created_at: string }> = [];
      if (targetIds.size > 0) {
        const stmt = db.prepare(
          'SELECT id, content, source, created_at FROM raw_logs WHERE id = ?',
        );
        for (const id of targetIds) {
          const row = stmt.get(id) as
            | { id: number; content: string; source: string; created_at: string }
            | undefined;
          if (row) logs.push(row);
        }
      }

      applyReducerResult(db, logs, payload, timeCtx.iso);
      return {
        processed_count: logs.length,
        applied_ops: payload.ops.length,
      };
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

    const payload = parsed.data;
    const outcome = await queue.enqueue('agent-review', async () => {
      const timeCtx = getTimeContext(opts.tz);
      wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);
      return persistReviewResult(db, payload.review_type, payload, timeCtx, {
        notify: payload.notify ?? true,
        fetchFn: opts.fetchFn,
      });
    });

    return c.json({
      ok: true,
      silent: outcome.silent,
      review: outcome.review,
      ...(outcome.pushErrors.length > 0 ? { pushErrors: outcome.pushErrors } : {}),
    });
  });

  return app;
}
