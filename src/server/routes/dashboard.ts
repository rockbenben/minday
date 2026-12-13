import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { countOpenAgentJobs, readAgentSeen } from '../agentJobs.js';
import { getSetting, wakeExpiredSnoozedTasks } from '../db.js';
import type { AiJobQueue } from '../ai/queue.js';
import { isAiConfigured, readAiMode } from '../ai/settings.js';
import { getTimeContext } from '../time.js';
import type { DashboardResponse, ReviewItem, TaskItem } from '../../shared/types.js';

const TASK_SELECT = `
  SELECT
    t.id,
    t.title,
    t.context,
    t.status,
    t.due_date,
    t.snooze_until,
    t.mention_count,
    t.is_focus,
    t.zombie_reason,
    t.parent_task_id,
    p.title AS parent_task_title,
    t.source_log_id,
    l.content AS source_log_content,
    t.created_at,
    t.updated_at
  FROM tasks t
  LEFT JOIN raw_logs l ON l.id = t.source_log_id
  LEFT JOIN tasks p ON p.id = t.parent_task_id
`;

export function buildDashboardData(
  db: DatabaseSync,
  queue: AiJobQueue,
  tz?: string,
): DashboardResponse {
  const timeCtx = getTimeContext(tz);
  wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);

  const dailyBrief = getSetting(db, 'daily_brief') ?? '';
  const dailyBriefAt = getSetting(db, 'daily_brief_at') || null;

  const unreadReviewRow = db
    .prepare(
      `SELECT id, review_type, content, read_at, pushed, created_at
       FROM reviews
       WHERE read_at IS NULL AND content != 'SILENT'
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get() as unknown as ReviewItem | undefined;

  const focusTasks = db
    .prepare(
      `${TASK_SELECT}
       WHERE t.status = 'active' AND t.is_focus = 1
       ORDER BY t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC
       LIMIT 3`,
    )
    .all() as unknown as TaskItem[];

  const zombieTasks = db
    .prepare(
      `${TASK_SELECT}
       WHERE t.status = 'active'
         AND t.is_focus = 0
         AND t.zombie_reason IS NOT NULL
         AND t.zombie_reason != ''
       ORDER BY t.updated_at ASC`,
    )
    .all() as unknown as TaskItem[];

  const activeTasks = db
    .prepare(
      `${TASK_SELECT}
       WHERE t.status = 'active'
         AND t.is_focus = 0
         AND (t.zombie_reason IS NULL OR t.zombie_reason = '')
       ORDER BY t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC`,
    )
    .all() as unknown as TaskItem[];

  const snoozedTasks = db
    .prepare(
      `${TASK_SELECT}
       WHERE t.status = 'snoozed'
       ORDER BY t.snooze_until ASC, t.updated_at DESC`,
    )
    .all() as unknown as TaskItem[];

  const archivedTasks = db
    .prepare(
      `${TASK_SELECT}
       WHERE t.status IN ('done', 'dropped', 'ignored')
       ORDER BY t.updated_at DESC
       LIMIT 20`,
    )
    .all() as unknown as TaskItem[];

  const counts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN process_status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN process_status = 'failed' THEN 1 ELSE 0 END) AS failed_count
       FROM raw_logs`,
    )
    .get() as { pending_count: number | null; failed_count: number | null };

  const lastFailedRow = db
    .prepare(
      `SELECT error_detail
       FROM raw_logs
       WHERE process_status = 'failed'
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get() as { error_detail: string | null } | undefined;

  const seen = readAgentSeen(db);
  const pendingJobsCount = countOpenAgentJobs(db, timeCtx.iso);

  return {
    today: timeCtx.date,
    daily_brief: dailyBrief,
    daily_brief_at: dailyBriefAt,
    unread_review: unreadReviewRow ? { ...unreadReviewRow } : null,
    focus_tasks: focusTasks.map((t) => ({ ...t })),
    zombie_tasks: zombieTasks.map((t) => ({ ...t })),
    active_tasks: activeTasks.map((t) => ({ ...t })),
    snoozed_tasks: snoozedTasks.map((t) => ({ ...t })),
    archived_tasks: archivedTasks.map((t) => ({ ...t })),
    sync_state: {
      pending_count: Number(counts.pending_count ?? 0),
      failed_count: Number(counts.failed_count ?? 0),
      last_error: lastFailedRow?.error_detail ?? null,
      is_processing: queue.isProcessing,
      ai_configured: isAiConfigured(db),
      ai_mode: readAiMode(db),
      pending_jobs_count: pendingJobsCount,
      last_agent_seen_at: seen.last_agent_seen_at,
      last_agent_name: seen.last_agent_name,
    },
  };
}

export function createDashboardRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  tz?: string,
): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    return c.json(buildDashboardData(db, queue, tz));
  });

  return app;
}
