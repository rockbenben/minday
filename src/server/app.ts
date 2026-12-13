import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { dispatchExternalAgentWebhook, enqueueAgentJob } from './agentJobs.js';
import {
  LoginRateLimiter,
  createAdminAuthMiddleware,
  createCaptureAuthMiddleware,
  createWebAuthMiddleware,
  getAuthUser,
} from './auth.js';
import type { AiJobQueue } from './ai/queue.js';
import type { LlmCaller } from './ai/reducer.js';
import { configProblem, getActiveAiEndpoint, readAiMode } from './ai/settings.js';
import type { CronManager } from './cron.js';
import { EventHub } from './events.js';
import { resolvePublicBaseUrl, resolveRequestOrigin } from './network.js';
import { createAdminRoutes } from './routes/admin.js';
import { createAgentRoutes } from './routes/agent.js';
import { createAuthRoutes } from './routes/auth.js';
import { createDashboardRoutes } from './routes/dashboard.js';
import { createExportRoutes } from './routes/export.js';
import { createLogRoutes } from './routes/logs.js';
import { createMcpRoutes } from './routes/mcp.js';
import { createMemoryRoutes } from './routes/memories.js';
import { createReviewRoutes } from './routes/reviews.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createTaskRoutes } from './routes/tasks.js';
import { getTimeContext } from './time.js';

export interface AppDependencies {
  db: DatabaseSync;
  queue: AiJobQueue;
  cron: CronManager;
  events?: EventHub;
  env?: NodeJS.ProcessEnv;
  tz?: string;
  llmCaller?: LlmCaller;
  fetchFn?: typeof fetch;
  staticDir?: string;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const BEARER_CORS_PREFIXES = [
  '/api/agent',
  '/api/mcp',
  '/api/logs',
  '/api/tasks',
  '/api/dashboard',
  '/api/reviews',
  '/api/events',
];

function isBearerCorsPath(path: string): boolean {
  return BEARER_CORS_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

function serveStaticFile(
  rootDir: string,
  reqPath: string,
): { body: Buffer; type: string; cache: string } | null {
  const safePath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const fullPath = resolve(rootDir, safePath);
  if (fullPath !== rootDir && !fullPath.startsWith(rootDir + sep)) {
    return null;
  }

  let target = fullPath;
  if (!existsSync(target) || statSync(target).isDirectory()) {
    const reqExt = extname(safePath).toLowerCase();
    const isAssetRequest =
      safePath.toLowerCase().startsWith('assets/') || (reqExt !== '' && reqExt !== '.html');
    if (isAssetRequest) return null;
    target = resolve(rootDir, 'index.html');
    if (!existsSync(target)) return null;
  }

  const ext = extname(target).toLowerCase();
  const type = MIME_TYPES[ext] ?? 'application/octet-stream';
  const cache =
    target.includes(`${sep}assets${sep}`) && ext !== '.html'
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';

  return { body: readFileSync(target), type, cache };
}

export function createApp(deps: AppDependencies): Hono {
  const env = deps.env ?? process.env;
  const tz = deps.tz ?? env.TZ;
  const events = deps.events ?? new EventHub();
  const app = new Hono();
  const limiter = new LoginRateLimiter();

  const requireWebAuth = createWebAuthMiddleware(deps.db, env);
  const requireCaptureAuth = createCaptureAuthMiddleware(deps.db, env);
  const requireAdminAuth = createAdminAuthMiddleware();

  const allowedOrigins = (env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.use('/api/*', async (c, next) => {
    const origin = c.req.header('origin')?.trim();
    const path = c.req.path;
    const isPreflight = c.req.method === 'OPTIONS';
    const hasBearer = /^Bearer\s+/i.test(c.req.header('authorization')?.trim() ?? '');

    if (origin) {
      const explicitAllow =
        allowedOrigins.includes(origin) || allowedOrigins.includes('*');
      if (explicitAllow) {
        c.header('Access-Control-Allow-Origin', allowedOrigins.includes('*') ? '*' : origin);
        if (!allowedOrigins.includes('*')) {
          c.header('Access-Control-Allow-Credentials', 'true');
          c.header('Vary', 'Origin');
        }
        c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        c.header(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, Accept, X-Agent-Name, Mcp-Session-Id, MCP-Protocol-Version',
        );
        c.header('Access-Control-Expose-Headers', 'Mcp-Session-Id');
        c.header('Access-Control-Max-Age', '86400');
      } else if (isBearerCorsPath(path) && (isPreflight || hasBearer)) {
        // Bearer-only cross-origin access without cookies/credentials
        c.header('Access-Control-Allow-Origin', '*');
        c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        c.header(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, Accept, X-Agent-Name, Mcp-Session-Id, MCP-Protocol-Version',
        );
        c.header('Access-Control-Expose-Headers', 'Mcp-Session-Id');
        c.header('Access-Control-Max-Age', '86400');
      }
    }

    if (isPreflight) {
      return c.body(null, 204);
    }

    await next();
  });

  app.get('/api/health', (c) => {
    return c.json({ ok: true, time: getTimeContext(tz).iso });
  });

  app.route('/api/auth', createAuthRoutes(deps.db, env, limiter, { cron: deps.cron, tz }));

  app.use('/api/admin/*', requireWebAuth, requireAdminAuth);
  app.use('/api/admin', requireWebAuth, requireAdminAuth);
  app.route(
    '/api/admin',
    createAdminRoutes(deps.db, deps.queue, deps.cron, env, {
      tz,
      fetchFn: deps.fetchFn,
      events,
    }),
  );

  const logRoutes = createLogRoutes(deps.db, deps.queue, env, tz, events);
  app.use('/api/logs', requireCaptureAuth);
  app.route('/api/logs', logRoutes);

  app.use('/api/dashboard', requireCaptureAuth);
  app.route('/api/dashboard', createDashboardRoutes(deps.db, deps.queue, tz));

  app.use('/api/tasks/*', requireCaptureAuth);
  app.route(
    '/api/tasks',
    createTaskRoutes(deps.db, deps.queue, {
      tz,
      env,
      llmCaller: deps.llmCaller,
      fetchFn: deps.fetchFn,
      events,
    }),
  );

  app.use('/api/agent/*', requireCaptureAuth);
  app.use('/api/agent', requireCaptureAuth);
  app.route(
    '/api/agent',
    createAgentRoutes(deps.db, deps.queue, deps.cron, {
      tz,
      env,
      fetchFn: deps.fetchFn,
      events,
    }),
  );

  app.use('/api/mcp', requireCaptureAuth);
  app.use('/api/mcp/*', requireCaptureAuth);
  app.route(
    '/api/mcp',
    createMcpRoutes(deps.db, deps.queue, deps.cron, {
      tz,
      env,
      fetchFn: deps.fetchFn,
      events,
    }),
  );

  app.get('/api/events', requireCaptureAuth, (c) => {
    const user = getAuthUser(c);
    c.header('X-Accel-Buffering', 'no');
    c.header('Cache-Control', 'no-cache, no-transform');
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: 'connected',
        data: JSON.stringify({ time: getTimeContext(tz).iso, userId: user.id }),
      });

      await new Promise<void>((resolve) => {
        let closed = false;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
        let unsub: (() => void) | null = null;
        let unhook: (() => void) | null = null;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
          }
          unsub?.();
          unsub = null;
          unhook?.();
          unhook = null;
          void stream.close().catch(() => undefined);
          resolve();
        };

        unsub = events.subscribe(user.id, (evt) => {
          if (closed) return;
          void stream
            .writeSSE({
              event: evt.type,
              id: String(evt.id),
              data: JSON.stringify(evt),
            })
            .catch(() => {
              cleanup();
            });
        });

        pingTimer = setInterval(() => {
          if (closed) return;
          void stream.writeSSE({ event: 'ping', data: '' }).catch(() => {
            cleanup();
          });
        }, 25_000);

        unhook = events.registerCloseHook(cleanup);
        stream.onAbort(cleanup);
      });
    });
  });

  app.post('/api/sync', requireWebAuth, async (c) => {
    const user = getAuthUser(c);
    deps.db
      .prepare(
        `UPDATE raw_logs
         SET process_status = 'pending',
             error_detail = NULL
         WHERE user_id = ? AND process_status = 'failed'`,
      )
      .run(user.id);

    if (readAiMode(deps.db, user.id) === 'external') {
      const timeCtx = getTimeContext(tz);
      const { job } = enqueueAgentJob(deps.db, {
        userId: user.id,
        jobType: 'reduce',
        triggerSource: 'manual',
        nowIso: timeCtx.iso,
        dedupePending: true,
      });
      const pendingRow = deps.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
        )
        .get(user.id) as { cnt: number } | undefined;
      const webhook = await dispatchExternalAgentWebhook(
        deps.db,
        {
          event: 'manual.reduce',
          job,
          pendingLogsCount: Number(pendingRow?.cnt ?? 0),
          publicUrl: resolvePublicBaseUrl(
            deps.db,
            env,
            resolveRequestOrigin(c, env),
            user.id,
          ),
          nowIso: timeCtx.iso,
        },
        { userId: user.id, fetchFn: deps.fetchFn },
      );
      events.emit(user.id, 'jobs', { jobId: job.id, jobType: 'reduce' });
      events.emit(user.id, 'dashboard');
      return c.json({
        ok: true,
        mode: 'external',
        dispatched: true,
        job,
        ...(webhook.error ? { webhookError: webhook.error } : {}),
      });
    }

    const problem = configProblem(getActiveAiEndpoint(deps.db, user.id));
    if (problem) {
      return c.json({ error: problem }, 400);
    }

    const beforeRow = deps.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status = 'processed'`,
      )
      .get(user.id) as { cnt: number } | undefined;
    const processedBefore = Number(beforeRow?.cnt ?? 0);

    events.emit(user.id, 'logs');
    events.emit(user.id, 'dashboard');

    await deps.queue.triggerReduceNow(user.id);
    events.emit(user.id, 'logs');
    events.emit(user.id, 'dashboard');

    const statusCounts = deps.db
      .prepare(
        `SELECT
           SUM(CASE WHEN process_status = 'processed' THEN 1 ELSE 0 END) AS processed_count,
           SUM(CASE WHEN process_status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
           SUM(CASE WHEN process_status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
           (SELECT error_detail
            FROM raw_logs
            WHERE user_id = ? AND process_status = 'failed'
            ORDER BY id DESC
            LIMIT 1) AS last_error
         FROM raw_logs
         WHERE user_id = ?`,
      )
      .get(user.id, user.id) as
      | {
          processed_count: number | null;
          pending_count: number | null;
          failed_count: number | null;
          last_error: string | null;
        }
      | undefined;

    const failedCount = Number(statusCounts?.failed_count ?? 0);
    if (failedCount > 0) {
      return c.json(
        {
          ok: false,
          failed_count: failedCount,
          error: statusCounts?.last_error || 'AI 整理失败',
        },
        502,
      );
    }

    const processedCount = Math.max(
      0,
      Number(statusCounts?.processed_count ?? 0) - processedBefore,
    );
    const remainingPending = Number(statusCounts?.pending_count ?? 0);
    return c.json({
      ok: true,
      processed_count: processedCount,
      remaining_pending_count: remainingPending,
    });
  });

  app.use('/api/reviews/*', async (c, next) => {
    if (c.req.path === '/api/reviews/trigger') {
      return requireWebAuth(c, next);
    }
    return requireCaptureAuth(c, next);
  });
  app.use('/api/reviews', requireCaptureAuth);
  app.route(
    '/api/reviews',
    createReviewRoutes(deps.db, deps.queue, {
      tz,
      env,
      llmCaller: deps.llmCaller,
      fetchFn: deps.fetchFn,
      events,
    }),
  );

  app.use('/api/memories', requireWebAuth);
  app.use('/api/memories/*', requireWebAuth);
  app.route('/api/memories', createMemoryRoutes(deps.db, events));

  app.use('/api/export', requireWebAuth);
  app.route('/api/export', createExportRoutes(deps.db, tz));

  app.use('/api/settings/*', requireWebAuth);
  app.use('/api/settings', requireWebAuth);
  app.route(
    '/api/settings',
    createSettingsRoutes(deps.db, deps.queue, deps.cron, env, {
      tz,
      fetchFn: deps.fetchFn,
      events,
    }),
  );

  app.all('/api/*', (c) => {
    return c.json({ error: 'API 路由不存在' }, 404);
  });

  const staticDir = deps.staticDir
    ? resolve(deps.staticDir)
    : env.NODE_ENV === 'production'
      ? resolve(process.cwd(), 'dist/client')
      : null;

  if (staticDir && existsSync(staticDir)) {
    app.get('*', (c) => {
      const hit = serveStaticFile(staticDir, c.req.path);
      if (!hit) {
        return c.text('Not Found', 404);
      }
      c.header('Content-Type', hit.type);
      c.header('Cache-Control', hit.cache);
      return c.body(new Uint8Array(hit.body));
    });
  }

  return app;
}
