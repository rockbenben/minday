import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { countOpenAgentJobs, readAgentSeen } from '../agentJobs.js';
import { getAuthUser } from '../auth.js';
import { DEFAULT_USER_ID, getUserSetting, wakeExpiredSnoozedTasks } from '../db.js';
import type { AiJobQueue } from '../ai/queue.js';
import { isAiConfigured, readAiMode } from '../ai/settings.js';
import { TASK_SELECT_SQL, hydrateTaskRow } from '../taskUtils.js';
import { getTimeContext } from '../time.js';
import type { DashboardResponse, ReviewItem } from '../../shared/types.js';

export function buildDashboardData(
  db: DatabaseSync,
  queue: AiJobQueue,
  tz?: string,
  userId: number = DEFAULT_USER_ID,
): DashboardResponse {
  const timeCtx = getTimeContext(tz);
  wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso, userId);

  const dailyBrief = getUserSetting(db, userId, 'daily_brief') ?? '';
  const dailyBriefAt = getUserSetting(db, userId, 'daily_brief_at') || null;

  const unreadReviewRow = db
    .prepare(
      `SELECT id, review_type, content, read_at, pushed, created_at
       FROM reviews
       WHERE user_id = ? AND read_at IS NULL AND content != 'SILENT'
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(userId) as unknown as ReviewItem | undefined;

  const focusTasks = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.user_id = ? AND t.status = 'active' AND t.is_focus = 1
       ORDER BY t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC
       LIMIT 3`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const zombieTasks = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.user_id = ?
         AND t.status = 'active'
         AND t.is_focus = 0
         AND t.zombie_reason IS NOT NULL
         AND t.zombie_reason != ''
       ORDER BY t.updated_at ASC`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const activeTasks = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.user_id = ?
         AND t.status = 'active'
         AND t.is_focus = 0
         AND (t.zombie_reason IS NULL OR t.zombie_reason = '')
       ORDER BY t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const snoozedTasks = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.user_id = ? AND t.status = 'snoozed'
       ORDER BY t.snooze_until ASC, t.updated_at DESC`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const archivedTasks = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.user_id = ? AND t.status IN ('done', 'dropped', 'ignored')
       ORDER BY t.updated_at DESC
       LIMIT 20`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const counts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN process_status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN process_status = 'failed' THEN 1 ELSE 0 END) AS failed_count
       FROM raw_logs
       WHERE user_id = ?`,
    )
    .get(userId) as { pending_count: number | null; failed_count: number | null };

  const lastFailedRow = db
    .prepare(
      `SELECT error_detail
       FROM raw_logs
       WHERE user_id = ? AND process_status = 'failed'
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(userId) as { error_detail: string | null } | undefined;

  const seen = readAgentSeen(db, userId);
  const pendingJobsCount = countOpenAgentJobs(db, timeCtx.iso, userId);

  return {
    today: timeCtx.date,
    daily_brief: dailyBrief,
    daily_brief_at: dailyBriefAt,
    unread_review: unreadReviewRow ? { ...unreadReviewRow } : null,
    focus_tasks: focusTasks.map(hydrateTaskRow),
    zombie_tasks: zombieTasks.map(hydrateTaskRow),
    active_tasks: activeTasks.map(hydrateTaskRow),
    snoozed_tasks: snoozedTasks.map(hydrateTaskRow),
    archived_tasks: archivedTasks.map(hydrateTaskRow),
    sync_state: {
      pending_count: Number(counts.pending_count ?? 0),
      failed_count: Number(counts.failed_count ?? 0),
      last_error: lastFailedRow?.error_detail ?? null,
      is_processing: queue.isProcessingForUser(userId),
      ai_configured: isAiConfigured(db, userId),
      ai_mode: readAiMode(db, userId),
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
    const user = getAuthUser(c);
    return c.json(buildDashboardData(db, queue, tz, user.id));
  });

  return app;
}
