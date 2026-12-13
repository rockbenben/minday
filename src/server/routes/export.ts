import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type {
  MemoryItem,
  RawLogItem,
  ReviewItem,
  ReviewType,
  TaskItem,
  TaskStatus,
} from '../../shared/types.js';
import { getSetting } from '../db.js';
import { getTimeContext } from '../time.js';

const REVIEW_LABEL: Record<ReviewType, string> = {
  morning: '晨间定调',
  evening: '晚间捡漏',
  salvage: '僵尸打捞',
  summary: '阶段总结',
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  active: '活跃',
  done: '已完成',
  dropped: '已放弃',
  snoozed: '已延后',
  ignored: '误识别',
};

function renderMarkdownBackup(payload: {
  exported_at: string;
  today: string;
  daily_brief: string;
  daily_brief_at: string | null;
  tasks: TaskItem[];
  memories: MemoryItem[];
  reviews: ReviewItem[];
  raw_logs: RawLogItem[];
}): string {
  const lines: string[] = [
    `# minday 数据备份（${payload.today}）`,
    '',
    `- 导出时间：${payload.exported_at}`,
    `- 任务总数：${payload.tasks.length}（记忆 ${payload.memories.length} · 简报 ${payload.reviews.length} · 记录 ${payload.raw_logs.length}）`,
  ];

  if (payload.daily_brief) {
    lines.push(
      `- 当前今日摘要${payload.daily_brief_at ? `（${payload.daily_brief_at.slice(0, 16).replace('T', ' ')}）` : ''}：${payload.daily_brief}`,
    );
  }

  const openTasks = payload.tasks.filter((t) => t.status === 'active' || t.status === 'snoozed');
  const closedTasks = payload.tasks.filter(
    (t) => t.status !== 'active' && t.status !== 'snoozed',
  );

  lines.push('', '## 活跃与延后任务');
  if (openTasks.length === 0) {
    lines.push('- 暂无');
  } else {
    for (const t of openTasks) {
      const meta: string[] = [STATUS_LABEL[t.status] ?? t.status];
      if (t.is_focus) meta.push('今日焦点');
      if (t.parent_task_id) meta.push(`衍生自 ${t.parent_task_title ?? t.parent_task_id}`);
      if (t.due_date) meta.push(`截止 ${t.due_date}`);
      if (t.snooze_until) meta.push(`延后至 ${t.snooze_until}`);
      lines.push(`- [${t.id}] **${t.title}**（${meta.join(' · ')}）`);
      if (t.context.trim()) {
        lines.push(`  - 上下文：${t.context.trim().replace(/\r?\n/g, ' ')}`);
      }
      if (t.zombie_reason) {
        lines.push(`  - 打捞提示：${t.zombie_reason}`);
      }
    }
  }

  lines.push('', '## 近期归档任务');
  if (closedTasks.length === 0) {
    lines.push('- 暂无');
  } else {
    for (const t of closedTasks) {
      lines.push(
        `- [${t.id}] ${t.title}（${STATUS_LABEL[t.status] ?? t.status} · ${t.updated_at.slice(0, 10)}）`,
      );
    }
  }

  lines.push('', '## AI 记忆');
  if (payload.memories.length === 0) {
    lines.push('- 暂无');
  } else {
    for (const m of payload.memories) {
      lines.push(
        `- #${m.id}（${m.active ? '生效中' : '已归档'} · ${m.created_at.slice(0, 10)}）：${m.content.replace(/\r?\n/g, ' ')}`,
      );
    }
  }

  lines.push('', '## 助理简报');
  if (payload.reviews.length === 0) {
    lines.push('- 暂无');
  } else {
    for (const r of payload.reviews) {
      const label = REVIEW_LABEL[r.review_type] ?? r.review_type;
      lines.push(
        `### ${label}（${r.created_at.slice(0, 16).replace('T', ' ')}）`,
        '',
        r.content,
        '',
      );
    }
  }

  lines.push('', '## 原始记录流');
  if (payload.raw_logs.length === 0) {
    lines.push('- 暂无');
  } else {
    for (const l of payload.raw_logs) {
      lines.push(
        `- #${l.id} [${l.created_at.slice(0, 16).replace('T', ' ')}] (${l.source}/${l.process_status})：${l.content.replace(/\r?\n/g, ' ')}`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function createExportRoutes(db: DatabaseSync, tz?: string): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const format = (c.req.query('format') ?? 'markdown').trim().toLowerCase();
    if (format !== 'json' && format !== 'markdown') {
      return c.json({ error: '导出格式仅支持 markdown 或 json' }, 400);
    }

    const timeCtx = getTimeContext(tz);
    const dailyBrief = getSetting(db, 'daily_brief') ?? '';
    const dailyBriefAt = getSetting(db, 'daily_brief_at') || null;

    const tasks = db
      .prepare(
        `SELECT t.id, t.title, t.context, t.status, t.due_date, t.snooze_until,
                t.mention_count, t.is_focus, t.zombie_reason, t.parent_task_id,
                p.title AS parent_task_title, t.source_log_id,
                l.content AS source_log_content, t.created_at, t.updated_at
         FROM tasks t
         LEFT JOIN raw_logs l ON l.id = t.source_log_id
         LEFT JOIN tasks p ON p.id = t.parent_task_id
         ORDER BY t.status ASC, t.updated_at DESC`,
      )
      .all() as unknown as TaskItem[];

    const memories = db
      .prepare(
        `SELECT id, content, source_log_id, active, created_at
         FROM memory_notes
         ORDER BY id DESC`,
      )
      .all() as unknown as MemoryItem[];

    const reviews = db
      .prepare(
        `SELECT id, review_type, content, read_at, pushed, created_at
         FROM reviews
         WHERE content != 'SILENT'
         ORDER BY id DESC`,
      )
      .all() as unknown as ReviewItem[];

    const rawLogs = db
      .prepare(
        `SELECT id, content, source, process_status, ai_summary, error_detail, created_at
         FROM raw_logs
         ORDER BY id DESC`,
      )
      .all() as unknown as RawLogItem[];

    const payload = {
      exported_at: timeCtx.iso,
      today: timeCtx.date,
      daily_brief: dailyBrief,
      daily_brief_at: dailyBriefAt,
      tasks: tasks.map((t) => ({ ...t })),
      memories: memories.map((m) => ({ ...m })),
      reviews: reviews.map((r) => ({ ...r })),
      raw_logs: rawLogs.map((l) => ({ ...l })),
    };

    if (format === 'json') {
      c.header('Content-Type', 'application/json; charset=utf-8');
      c.header(
        'Content-Disposition',
        `attachment; filename="minday-backup-${timeCtx.date}.json"`,
      );
      return c.body(JSON.stringify(payload, null, 2));
    }

    const md = renderMarkdownBackup(payload);
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header(
      'Content-Disposition',
      `attachment; filename="minday-backup-${timeCtx.date}.md"`,
    );
    return c.body(md);
  });

  return app;
}
