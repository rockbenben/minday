import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type {
  MemoryItem,
  RawLogItem,
  ReviewItem,
  ReviewType,
  TaskCategory,
  TaskItem,
  TaskStatus,
} from '../../shared/types.js';
import { getAuthUser } from '../auth.js';
import { getUserSetting } from '../db.js';
import { TASK_SELECT_SQL, hydrateTaskRow } from '../taskUtils.js';
import { getTimeContext } from '../time.js';

const CATEGORY_LABEL: Record<TaskCategory, string> = {
  action: '行动与项目',
  reference: '学习与资料',
  idea: '想法与心得',
};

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
      const meta: string[] = [
        STATUS_LABEL[t.status] ?? t.status,
        CATEGORY_LABEL[t.category] ?? t.category,
      ];
      if (t.is_focus) meta.push('今日焦点');
      if (t.parent_task_id) meta.push(`衍生自 ${t.parent_task_title ?? t.parent_task_id}`);
      if (t.due_date) meta.push(`截止 ${t.due_date}`);
      if (t.snooze_until) meta.push(`延后至 ${t.snooze_until}`);
      lines.push(`- [${t.id}] **${t.title}**（${meta.join(' · ')}）`);
      if (t.analysis.trim()) {
        lines.push(`  - AI 切入分析：${t.analysis.trim().replace(/\r?\n/g, ' ')}`);
      }
      if (t.steps.length > 0) {
        for (const step of t.steps) {
          lines.push(`  - [${step.done ? 'x' : ' '}] ${step.title}`);
        }
      }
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
    const user = getAuthUser(c);
    const format = (c.req.query('format') ?? 'markdown').trim().toLowerCase();
    if (format !== 'json' && format !== 'markdown') {
      return c.json({ error: '导出格式仅支持 markdown 或 json' }, 400);
    }

    const timeCtx = getTimeContext(tz);
    const dailyBrief = getUserSetting(db, user.id, 'daily_brief') ?? '';
    const dailyBriefAt = getUserSetting(db, user.id, 'daily_brief_at') || null;

    const taskRows = db
      .prepare(
        `${TASK_SELECT_SQL}
         WHERE t.user_id = ?
         ORDER BY t.status ASC, t.updated_at DESC`,
      )
      .all(user.id) as Array<Record<string, unknown>>;
    const tasks = taskRows.map(hydrateTaskRow);

    const memories = db
      .prepare(
        `SELECT id, content, source_log_id, active, created_at
         FROM memory_notes
         WHERE user_id = ?
         ORDER BY id DESC`,
      )
      .all(user.id) as unknown as MemoryItem[];

    const reviews = db
      .prepare(
        `SELECT id, review_type, content, read_at, pushed, created_at
         FROM reviews
         WHERE user_id = ? AND content != 'SILENT'
         ORDER BY id DESC`,
      )
      .all(user.id) as unknown as ReviewItem[];

    const rawLogs = db
      .prepare(
        `SELECT id, content, source, process_status, ai_summary, error_detail, created_at
         FROM raw_logs
         WHERE user_id = ?
         ORDER BY id DESC`,
      )
      .all(user.id) as unknown as RawLogItem[];

    const payload = {
      exported_at: timeCtx.iso,
      today: timeCtx.date,
      daily_brief: dailyBrief,
      daily_brief_at: dailyBriefAt,
      tasks,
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
