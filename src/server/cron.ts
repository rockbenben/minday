import type { DatabaseSync } from 'node:sqlite';
import { Cron, CronPattern } from 'croner';
import type { ReviewType } from '../shared/types.js';
import { dispatchExternalAgentWebhook, enqueueAgentJob } from './agentJobs.js';
import type { AiJobQueue } from './ai/queue.js';
import { runReview } from './ai/reviewer.js';
import { readAiMode } from './ai/settings.js';
import { DEFAULT_USER_ID, getUserSetting } from './db.js';
import type { EventHub } from './events.js';
import { resolvePublicBaseUrl } from './network.js';
import { getTimeContext, resolveTimeZone } from './time.js';

export function validateCronExpr(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) return null;
  try {
    new CronPattern(trimmed);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

export class CronManager {
  private readonly jobsByUser = new Map<number, Cron[]>();
  private readonly db: DatabaseSync;
  private readonly queue: AiJobQueue;
  private readonly tz: string;
  private readonly events?: EventHub;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn?: typeof fetch;

  constructor(
    db: DatabaseSync,
    queue: AiJobQueue,
    tz?: string,
    opts: { events?: EventHub; env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch } = {},
  ) {
    this.db = db;
    this.queue = queue;
    this.tz = resolveTimeZone(tz);
    this.events = opts.events;
    this.env = opts.env ?? process.env;
    this.fetchFn = opts.fetchFn;
  }

  reload(): void {
    this.stopAll();
    const users = this.db
      .prepare('SELECT id FROM users WHERE disabled = 0')
      .all() as Array<{ id: number }>;
    for (const user of users) {
      this.reloadUser(user.id);
    }
  }

  reloadUser(userId: number = DEFAULT_USER_ID): void {
    this.removeUser(userId);

    const userRow = this.db
      .prepare('SELECT id, disabled FROM users WHERE id = ?')
      .get(userId) as { id: number; disabled: number } | undefined;
    if (!userRow || userRow.disabled !== 0) {
      return;
    }

    const entries: Array<{ type: ReviewType; expr: string }> = [
      {
        type: 'morning',
        expr: getUserSetting(this.db, userId, 'cron_morning') ?? '0 9 * * *',
      },
      {
        type: 'evening',
        expr: getUserSetting(this.db, userId, 'cron_evening') ?? '0 21 * * *',
      },
      {
        type: 'salvage',
        expr: getUserSetting(this.db, userId, 'cron_salvage') ?? '0 20 */3 * *',
      },
    ];

    const userJobs: Cron[] = [];
    for (const entry of entries) {
      if (!entry.expr.trim()) continue;
      const err = validateCronExpr(entry.expr);
      if (err) {
        console.warn(`[cron] user=${userId} 无效的 ${entry.type} 表达式 "${entry.expr}"：${err}`);
        continue;
      }
      const job = new Cron(
        entry.expr.trim(),
        { timezone: this.tz, protect: true },
        () => {
          if (readAiMode(this.db, userId) === 'external') {
            void this.triggerExternalJob(entry.type, userId).catch((e) => {
              console.error(`[cron] user=${userId} external job ${entry.type} failed:`, e);
            });
            return;
          }
          void this.queue.enqueueForUser(userId, `review-${entry.type}`, async () => {
            await runReview(this.db, entry.type, {
              userId,
              tz: this.tz,
              fetchFn: this.fetchFn,
            });
            this.events?.emit(userId, 'reviews');
            this.events?.emit(userId, 'dashboard');
          });
        },
      );
      userJobs.push(job);
    }

    if (userJobs.length > 0) {
      this.jobsByUser.set(userId, userJobs);
    }
  }

  removeUser(userId: number): void {
    const existing = this.jobsByUser.get(userId);
    if (!existing) return;
    for (const job of existing) {
      job.stop();
    }
    this.jobsByUser.delete(userId);
  }

  async triggerExternalJob(type: ReviewType, userId: number = DEFAULT_USER_ID): Promise<void> {
    const timeCtx = getTimeContext(this.tz);
    const { job } = enqueueAgentJob(this.db, {
      userId,
      jobType: type,
      triggerSource: 'cron',
      nowIso: timeCtx.iso,
      dedupePending: true,
    });
    const pendingRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
      )
      .get(userId) as { cnt: number } | undefined;
    this.events?.emit(userId, 'jobs', { jobId: job.id, jobType: type });
    this.events?.emit(userId, 'dashboard');
    await dispatchExternalAgentWebhook(
      this.db,
      {
        event: `cron.${type}`,
        job,
        pendingLogsCount: Number(pendingRow?.cnt ?? 0),
        publicUrl: resolvePublicBaseUrl(this.db, this.env, undefined, userId),
        nowIso: timeCtx.iso,
      },
      { userId, fetchFn: this.fetchFn },
    );
  }

  stopAll(): void {
    for (const jobs of this.jobsByUser.values()) {
      for (const job of jobs) {
        job.stop();
      }
    }
    this.jobsByUser.clear();
  }
}
