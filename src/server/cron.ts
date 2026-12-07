import type { DatabaseSync } from 'node:sqlite';
import { Cron, CronPattern } from 'croner';
import type { ReviewType } from '../shared/types.js';
import { getSetting } from './db.js';
import type { AiJobQueue } from './ai/queue.js';
import { runReview } from './ai/reviewer.js';
import { readAiMode } from './ai/settings.js';
import { resolveTimeZone } from './time.js';

export function validateCronExpr(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) return 'Cron 表达式不能为空';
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

  constructor(db: DatabaseSync, queue: AiJobQueue, tz?: string) {
    this.db = db;
    this.queue = queue;
    this.tz = resolveTimeZone(tz);
  }

  reload(): void {
    this.stopAll();

    if (readAiMode(this.db) === 'external') {
      return;
    }

    const entries: Array<{ type: ReviewType; expr: string }> = [
      { type: 'morning', expr: getSetting(this.db, 'cron_morning') ?? '0 9 * * *' },
      { type: 'evening', expr: getSetting(this.db, 'cron_evening') ?? '0 21 * * *' },
      { type: 'salvage', expr: getSetting(this.db, 'cron_salvage') ?? '0 20 */3 * *' },
    ];

    for (const entry of entries) {
      const err = validateCronExpr(entry.expr);
      if (err) {
        console.warn(`[cron] 无效的 ${entry.type} 表达式 "${entry.expr}"：${err}`);
        continue;
      }
      const job = new Cron(
        entry.expr.trim(),
        { timezone: this.tz, protect: true },
        () => {
          void this.queue.enqueue(`review-${entry.type}`, async () => {
            await runReview(this.db, entry.type, { tz: this.tz });
          });
        },
      );
      this.jobs.push(job);
    }
  }

  stopAll(): void {
    for (const job of this.jobs) {
      job.stop();
    }
    this.jobs = [];
  }
}
