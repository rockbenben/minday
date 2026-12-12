import type { DatabaseSync } from 'node:sqlite';
import { Cron, CronPattern } from 'croner';
import type { ReviewType } from '../shared/types.js';
import { dispatchExternalAgentWebhook, enqueueAgentJob } from './agentJobs.js';
import type { AiJobQueue } from './ai/queue.js';
import { runReview } from './ai/reviewer.js';
import { readAiMode } from './ai/settings.js';
import { getSetting } from './db.js';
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
  private jobs: Cron[] = [];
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

    const entries: Array<{ type: ReviewType; expr: string }> = [
      { type: 'morning', expr: getSetting(this.db, 'cron_morning') ?? '0 9 * * *' },
      { type: 'evening', expr: getSetting(this.db, 'cron_evening') ?? '0 21 * * *' },
      { type: 'salvage', expr: getSetting(this.db, 'cron_salvage') ?? '0 20 */3 * *' },
    ];

    for (const entry of entries) {
      if (!entry.expr.trim()) continue;
      const err = validateCronExpr(entry.expr);
      if (err) {
        console.warn(`[cron] 无效的 ${entry.type} 表达式 "${entry.expr}"：${err}`);
        continue;
      }
      const job = new Cron(
        entry.expr.trim(),
        { timezone: this.tz, protect: true },
        () => {
          if (readAiMode(this.db) === 'external') {
            void this.triggerExternalJob(entry.type).catch((e) => {
              console.error(`[cron] external job ${entry.type} failed:`, e);
            });
            return;
          }
          void this.queue.enqueue(`review-${entry.type}`, async () => {
            await runReview(this.db, entry.type, {
              tz: this.tz,
              fetchFn: this.fetchFn,
            });
            this.events?.emit('reviews');
            this.events?.emit('dashboard');
          });
        },
      );
      this.jobs.push(job);
    }
  }

  async triggerExternalJob(type: ReviewType): Promise<void> {
    const timeCtx = getTimeContext(this.tz);
    const { job } = enqueueAgentJob(this.db, {
      jobType: type,
      triggerSource: 'cron',
      nowIso: timeCtx.iso,
      dedupePending: true,
    });
    const pendingRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status IN ('pending', 'failed')`)
      .get() as { cnt: number } | undefined;
    this.events?.emit('jobs', { jobId: job.id, jobType: type });
    this.events?.emit('dashboard');
    await dispatchExternalAgentWebhook(
      this.db,
      {
        event: `cron.${type}`,
        job,
        pendingLogsCount: Number(pendingRow?.cnt ?? 0),
        publicUrl: resolvePublicBaseUrl(this.db, this.env),
        nowIso: timeCtx.iso,
      },
      { fetchFn: this.fetchFn },
    );
  }

  stopAll(): void {
    for (const job of this.jobs) {
      job.stop();
    }
    this.jobs = [];
  }
}
