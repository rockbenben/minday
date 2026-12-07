import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  LoginRateLimiter,
  createCaptureAuthMiddleware,
  createWebAuthMiddleware,
} from './auth.js';
import type { AiJobQueue } from './ai/queue.js';
import type { LlmCaller } from './ai/reducer.js';
import { configProblem, getActiveAiEndpoint } from './ai/settings.js';
import type { CronManager } from './cron.js';
import { createAgentRoutes } from './routes/agent.js';
import { createAuthRoutes } from './routes/auth.js';
import { createDashboardRoutes } from './routes/dashboard.js';
import { createLogRoutes } from './routes/logs.js';
import { createReviewRoutes } from './routes/reviews.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createTaskRoutes } from './routes/tasks.js';
import { getTimeContext } from './time.js';

export interface AppDependencies {
  db: DatabaseSync;
  queue: AiJobQueue;
  cron: CronManager;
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

function serveStaticFile(rootDir: string, reqPath: string): { body: Buffer; type: string; cache: string } | null {
  const safePath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const fullPath = resolve(rootDir, safePath);
  if (fullPath !== rootDir && !fullPath.startsWith(rootDir + sep)) {
    return null;
  }

  let target = fullPath;
  if (!existsSync(target) || statSync(target).isDirectory()) {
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
  const app = new Hono();
  const limiter = new LoginRateLimiter();

  const requireWebAuth = createWebAuthMiddleware(deps.db, env);
  const requireCaptureAuth = createCaptureAuthMiddleware(deps.db, env);

  app.get('/api/health', (c) => {
    return c.json({ ok: true, time: getTimeContext(tz).iso });
  });

  app.route('/api/auth', createAuthRoutes(deps.db, env, limiter));

  const logRoutes = createLogRoutes(deps.db, deps.queue, env, tz);
  app.use('/api/logs', requireCaptureAuth);
  app.route('/api/logs', logRoutes);

  app.use('/api/dashboard', requireCaptureAuth);
  app.route('/api/dashboard', createDashboardRoutes(deps.db, deps.queue, tz));

  app.use('/api/tasks/*', requireCaptureAuth);
  app.route('/api/tasks', createTaskRoutes(deps.db, tz));

  app.use('/api/agent/*', requireCaptureAuth);
  app.use('/api/agent', requireCaptureAuth);
  app.route(
    '/api/agent',
    createAgentRoutes(deps.db, deps.queue, { tz, fetchFn: deps.fetchFn }),
  );

  app.post('/api/sync', requireWebAuth, async (c) => {
    const problem = configProblem(getActiveAiEndpoint(deps.db));
    if (problem) {
      return c.json({ error: problem }, 400);
    }
    deps.db
      .prepare(
        `UPDATE raw_logs
         SET process_status = 'pending',
             error_detail = NULL
         WHERE process_status = 'failed'`,
      )
      .run();
    await deps.queue.triggerReduceNow();
    return c.json({ ok: true });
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
      llmCaller: deps.llmCaller,
      fetchFn: deps.fetchFn,
    }),
  );

  app.use('/api/settings/*', requireWebAuth);
  app.use('/api/settings', requireWebAuth);
  app.route(
    '/api/settings',
    createSettingsRoutes(deps.db, deps.queue, deps.cron, env, {
      fetchFn: deps.fetchFn,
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
