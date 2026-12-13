import { serve } from '@hono/node-server';
import { dispatchExternalAgentWebhook, enqueueAgentJob } from './agentJobs.js';
import { AiJobQueue } from './ai/queue.js';
import { runReducerBatch } from './ai/reducer.js';
import { isAiConfigured, readAiMode } from './ai/settings.js';
import { createApp } from './app.js';
import { assertProductionPassword } from './auth.js';
import { CronManager } from './cron.js';
import {
  assertDataDirWritable,
  ensureBootstrapSettings,
  openDb,
  resolveDbPath,
} from './db.js';
import { EventHub } from './events.js';
import { detectLanUrls, resolvePublicBaseUrl } from './network.js';
import { getTimeContext } from './time.js';

function main(): void {
  try {
    assertProductionPassword(process.env);
  } catch (err) {
    console.error(`[startup] ${(err as Error).message}`);
    process.exit(1);
  }

  const tz = process.env.TZ?.trim() || 'Asia/Shanghai';
  const port = Number.parseInt(process.env.PORT ?? '3000', 10) || 3000;
  // 未设置 APP_PASSWORD 时在非生产环境仅监听回环地址，避免开发机在局域网里裸奔；
  // 生产环境未设密码需显式设置 ALLOW_NO_AUTH=1（容器场景仍绑定 0.0.0.0 供端口映射），显式 HOST 可覆盖。
  const unauthenticated = !process.env.APP_PASSWORD?.trim();
  const hostname =
    process.env.HOST?.trim() ||
    (process.env.NODE_ENV === 'production' || !unauthenticated ? '0.0.0.0' : '127.0.0.1');
  const dbPath = resolveDbPath(process.env.DATA_DIR);

  try {
    assertDataDirWritable(dbPath);
  } catch (err) {
    console.error(`[startup] ${(err as Error).message}`);
    process.exit(1);
  }

  const db = openDb(dbPath);
  ensureBootstrapSettings(db, process.env);

  const events = new EventHub();
  const queue = new AiJobQueue();

  queue.setReduceHandler(async (userId) => {
    await runReducerBatch(db, {
      userId,
      tz,
      onStart: () => events.emit(userId, 'dashboard'),
      onMorePending: () => queue.ensureReduceScheduled(userId),
    });
    events.emit(userId, 'logs');
    events.emit(userId, 'dashboard');
  });

  queue.setExternalNotifyHandler(async (userId) => {
    if (readAiMode(db, userId) !== 'external') return;
    const pendingRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
      )
      .get(userId) as { cnt: number } | undefined;
    const pendingCount = Number(pendingRow?.cnt ?? 0);
    if (pendingCount === 0) return;

    const timeCtx = getTimeContext(tz);
    const { job } = enqueueAgentJob(db, {
      userId,
      jobType: 'reduce',
      triggerSource: 'capture',
      nowIso: timeCtx.iso,
      dedupePending: true,
    });
    events.emit(userId, 'jobs', { jobId: job.id, jobType: 'reduce' });
    events.emit(userId, 'dashboard');

    await dispatchExternalAgentWebhook(
      db,
      {
        event: 'logs.pending',
        job,
        pendingLogsCount: pendingCount,
        publicUrl: resolvePublicBaseUrl(db, process.env, undefined, userId),
        nowIso: timeCtx.iso,
      },
      { userId },
    );
  });

  const cron = new CronManager(db, queue, tz, { events, env: process.env });
  cron.reload();

  const activeUsers = db
    .prepare('SELECT id FROM users WHERE disabled = 0')
    .all() as Array<{ id: number }>;
  const pendingStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status = 'pending'`,
  );
  for (const u of activeUsers) {
    if (readAiMode(db, u.id) === 'api' && isAiConfigured(db, u.id)) {
      const pendingRow = pendingStmt.get(u.id) as { cnt: number } | undefined;
      if ((pendingRow?.cnt ?? 0) > 0) {
        queue.scheduleReduce(u.id);
      }
    }
  }

  const app = createApp({ db, queue, cron, events, env: process.env, tz });
  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    const lanUrls = detectLanUrls(info.port, { inDocker: process.env.IN_DOCKER === '1' });
    console.log(
      `[server] listening on http://${hostname}:${info.port} (db=${dbPath}, tz=${tz}, mode=${readAiMode(db)})`,
    );
    const wildcardBind = hostname === '0.0.0.0' || hostname === '::';
    if (wildcardBind && lanUrls.length > 0) {
      console.log(`[server] LAN URLs: ${lanUrls.join(', ')}`);
    }
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down gracefully...`);
    cron.stopAll();
    events.closeAll();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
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
