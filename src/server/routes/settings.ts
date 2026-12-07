import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type {
  AiConfigStore,
  AiEndpoint,
  SettingsResponse,
  SettingsUpdatePayload,
} from '../../shared/types.js';
import { isAuthRequired } from '../auth.js';
import type { CronManager } from '../cron.js';
import { validateCronExpr } from '../cron.js';
import { getSetting, inTransaction, setSetting } from '../db.js';
import { testAiConnection } from '../ai/protocols.js';
import type { AiJobQueue } from '../ai/queue.js';
import {
  isAiConfigured,
  maskAiConfigForClient,
  maskPushConfigForClient,
  mergeAiConfig,
  mergeEndpoint,
  mergePushConfig,
  readAiConfig,
  readAiMode,
  readPushConfig,
  saveAiConfig,
  saveAiMode,
  savePushConfig,
} from '../ai/settings.js';

export function createSettingsRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  cron: CronManager,
  env: NodeJS.ProcessEnv,
  opts: { fetchFn?: typeof fetch } = {},
): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const res: SettingsResponse = {
      inDocker: env.IN_DOCKER === '1',
      aiMode: readAiMode(db),
      aiConfig: maskAiConfigForClient(readAiConfig(db)),
      cronMorning: getSetting(db, 'cron_morning') ?? '0 9 * * *',
      cronEvening: getSetting(db, 'cron_evening') ?? '0 21 * * *',
      cronSalvage: getSetting(db, 'cron_salvage') ?? '0 20 */3 * *',
      pushConfig: maskPushConfigForClient(readPushConfig(db)),
      apiToken: getSetting(db, 'api_token') ?? '',
      authRequired: isAuthRequired(env),
    };
    return c.json(res);
  });

  app.put('/', async (c) => {
    let body: SettingsUpdatePayload = {};
    try {
      body = (await c.req.json()) as SettingsUpdatePayload;
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    const cronPairs: Array<[string, string | undefined, string]> = [
      ['cron_morning', body.cronMorning, '晨间简报 Cron'],
      ['cron_evening', body.cronEvening, '晚间捡漏 Cron'],
      ['cron_salvage', body.cronSalvage, '周期打捞 Cron'],
    ];
    for (const [, expr, label] of cronPairs) {
      if (expr !== undefined) {
        const err = validateCronExpr(expr);
        if (err) {
          return c.json({ error: `${label} 表达式无效：${err}` }, 400);
        }
      }
    }

    inTransaction(db, () => {
      if (body.aiMode === 'api' || body.aiMode === 'external') {
        saveAiMode(db, body.aiMode);
      }

      if (body.aiConfig && typeof body.aiConfig === 'object') {
        const stored = readAiConfig(db);
        const merged = mergeAiConfig(body.aiConfig as AiConfigStore, stored);
        saveAiConfig(db, merged);
      }

      if (body.pushConfig && typeof body.pushConfig === 'object') {
        const storedPush = readPushConfig(db);
        const mergedPush = mergePushConfig(body.pushConfig, storedPush);
        savePushConfig(db, mergedPush);
      }

      for (const [key, expr] of cronPairs) {
        if (expr !== undefined) {
          setSetting(db, key, expr.trim());
        }
      }
    });

    cron.reload();

    if (readAiMode(db) === 'api' && isAiConfigured(db)) {
      const pending = db
        .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status = 'pending'`)
        .get() as { cnt: number };
      if ((pending?.cnt ?? 0) > 0) {
        queue.scheduleReduce();
      }
    }

    const updated: SettingsResponse = {
      inDocker: env.IN_DOCKER === '1',
      aiMode: readAiMode(db),
      aiConfig: maskAiConfigForClient(readAiConfig(db)),
      cronMorning: getSetting(db, 'cron_morning') ?? '0 9 * * *',
      cronEvening: getSetting(db, 'cron_evening') ?? '0 21 * * *',
      cronSalvage: getSetting(db, 'cron_salvage') ?? '0 20 */3 * *',
      pushConfig: maskPushConfigForClient(readPushConfig(db)),
      apiToken: getSetting(db, 'api_token') ?? '',
      authRequired: isAuthRequired(env),
    };
    return c.json(updated);
  });

  app.post('/ai/test', async (c) => {
    let body: { providerId?: unknown; endpoint?: unknown } = {};
    try {
      body = (await c.req.json()) as { providerId?: unknown; endpoint?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    if (!body.endpoint || typeof body.endpoint !== 'object') {
      return c.json({ error: '缺少 endpoint 参数' }, 400);
    }

    const stored = readAiConfig(db);
    const pid = typeof body.providerId === 'string' ? body.providerId : stored.activeProviderId;
    const candidate = mergeEndpoint(body.endpoint as AiEndpoint, stored.endpoints[pid]);
    const res = await testAiConnection(candidate, {
      fetchFn: opts.fetchFn,
      inDocker: env.IN_DOCKER === '1',
    });

    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, reply: res.reply });
  });

  app.post('/token/rotate', (c) => {
    const nextToken = randomBytes(32).toString('hex');
    setSetting(db, 'api_token', nextToken);
    return c.json({ apiToken: nextToken });
  });

  return app;
}
