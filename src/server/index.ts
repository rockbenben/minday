import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { assertProductionPassword } from './auth.js';
import { AiJobQueue } from './ai/queue.js';
import { runReducerBatch } from './ai/reducer.js';
import { isAiConfigured, readAiMode } from './ai/settings.js';
import { CronManager } from './cron.js';
import { ensureBootstrapSettings, openDb, resolveDbPath } from './db.js';

function main(): void {
  try {
    assertProductionPassword(process.env);
  } catch (err) {
    console.error(`[startup] ${(err as Error).message}`);
    process.exit(1);
  }

  const tz = process.env.TZ?.trim() || 'Asia/Shanghai';
  const port = Number.parseInt(process.env.PORT ?? '3000', 10) || 3000;
  const dbPath = resolveDbPath(process.env.DATA_DIR);
  const db = openDb(dbPath);
  ensureBootstrapSettings(db, process.env);

  const queue = new AiJobQueue();
  queue.setReduceHandler(async () => {
    await runReducerBatch(db, {
      tz,
      onMorePending: () => queue.scheduleReduce(),
    });
  });

  const cron = new CronManager(db, queue, tz);
  cron.reload();

  if (readAiMode(db) === 'api' && isAiConfigured(db)) {
    const pendingRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status = 'pending'`)
      .get() as { cnt: number };
    if ((pendingRow?.cnt ?? 0) > 0) {
      queue.scheduleReduce();
    }
  }

  const app = createApp({ db, queue, cron, env: process.env, tz });
  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(
      `[server] listening on http://0.0.0.0:${info.port} (db=${dbPath}, tz=${tz})`,
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down gracefully...`);
    cron.stopAll();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await queue.drain();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main();
