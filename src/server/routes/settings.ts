import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type {
  AiConfigStore,
  AiEndpoint,
  ExternalAgentConfig,
  PushConfig,
  SettingsResponse,
  SettingsUpdatePayload,
} from '../../shared/types.js';
import { testExternalAgentWebhook } from '../agentJobs.js';
import { isAuthRequired } from '../auth.js';
import type { CronManager } from '../cron.js';
import { validateCronExpr } from '../cron.js';
import { getSetting, inTransaction, setSetting } from '../db.js';
import type { EventHub } from '../events.js';
import { detectLanUrls, resolvePublicBaseUrl, resolveRequestOrigin } from '../network.js';
import { dispatchOptionalPush } from '../push.js';
import { getTimeContext } from '../time.js';
import { testAiConnection } from '../ai/protocols.js';
import type { AiJobQueue } from '../ai/queue.js';
import {
  findStoredEndpointForMerge,
  isAiConfigured,
  maskAiConfigForClient,
  maskExternalAgentConfigForClient,
  maskPushConfigForClient,
  mergeAiConfig,
  mergeEndpoint,
  mergeExternalAgentConfig,
  mergePushConfig,
  readAiConfig,
  readAiMode,
  readExternalAgentConfig,
  readPushConfig,
  saveAiConfig,
  saveAiMode,
  saveExternalAgentConfig,
  savePushConfig,
} from '../ai/settings.js';

function buildSettingsResponse(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv,
): SettingsResponse {
  const port = Number.parseInt(env.PORT ?? '3000', 10) || 3000;
  return {
    inDocker: env.IN_DOCKER === '1',
    aiMode: readAiMode(db),
    aiConfig: maskAiConfigForClient(readAiConfig(db)),
    cronMorning: getSetting(db, 'cron_morning') ?? '0 9 * * *',
    cronEvening: getSetting(db, 'cron_evening') ?? '0 21 * * *',
    cronSalvage: getSetting(db, 'cron_salvage') ?? '0 20 */3 * *',
    pushConfig: maskPushConfigForClient(readPushConfig(db)),
    externalAgentConfig: maskExternalAgentConfigForClient(readExternalAgentConfig(db)),
    lanUrls: detectLanUrls(port, { inDocker: env.IN_DOCKER === '1' }),
    apiToken: getSetting(db, 'api_token') ?? '',
    authRequired: isAuthRequired(env),
  };
}

export function createSettingsRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  cron: CronManager,
  env: NodeJS.ProcessEnv,
  opts: { tz?: string; fetchFn?: typeof fetch; events?: EventHub } = {},
): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    return c.json(buildSettingsResponse(db, env));
  });

  app.put('/', async (c) => {
    let body: SettingsUpdatePayload = {};
    try {
      body = (await c.req.json()) as SettingsUpdatePayload;
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const cronPairs: Array<[string, unknown, string]> = [
      ['cron_morning', body.cronMorning, '晨间简报 Cron'],
      ['cron_evening', body.cronEvening, '晚间捡漏 Cron'],
      ['cron_salvage', body.cronSalvage, '周期打捞 Cron'],
    ];
    for (const [, expr, label] of cronPairs) {
      if (expr !== undefined) {
        if (typeof expr !== 'string') {
          return c.json({ error: `${label} 必须是字符串` }, 400);
        }
        const err = validateCronExpr(expr);
        if (err) {
          return c.json({ error: `${label} 表达式无效：${err}` }, 400);
        }
      }
    }

    if (body.aiConfig !== undefined) {
      if (!body.aiConfig || typeof body.aiConfig !== 'object' || Array.isArray(body.aiConfig)) {
        return c.json({ error: 'aiConfig 必须是 JSON 对象' }, 400);
      }
      const rawEndpoints = (body.aiConfig as { endpoints?: unknown }).endpoints;
      if (
        rawEndpoints !== undefined &&
        (!rawEndpoints || typeof rawEndpoints !== 'object' || Array.isArray(rawEndpoints))
      ) {
        return c.json({ error: 'aiConfig.endpoints 必须是 JSON 对象' }, 400);
      }
    }

    inTransaction(db, () => {
      if (body.aiMode === 'api' || body.aiMode === 'external') {
        saveAiMode(db, body.aiMode);
      }

      if (body.aiConfig && typeof body.aiConfig === 'object' && !Array.isArray(body.aiConfig)) {
        const stored = readAiConfig(db);
        const merged = mergeAiConfig(body.aiConfig as AiConfigStore, stored);
        saveAiConfig(db, merged);
      }

      if (body.pushConfig && typeof body.pushConfig === 'object' && !Array.isArray(body.pushConfig)) {
        const storedPush = readPushConfig(db);
        const mergedPush = mergePushConfig(body.pushConfig, storedPush);
        savePushConfig(db, mergedPush);
      }

      if (
        body.externalAgentConfig &&
        typeof body.externalAgentConfig === 'object' &&
        !Array.isArray(body.externalAgentConfig)
      ) {
        const storedExt = readExternalAgentConfig(db);
        const mergedExt = mergeExternalAgentConfig(body.externalAgentConfig, storedExt);
        saveExternalAgentConfig(db, mergedExt);
      }

      for (const [key, expr] of cronPairs) {
        if (typeof expr === 'string') {
          setSetting(db, key, expr.trim());
        }
      }
    });

    if (readAiMode(db) === 'external') {
      queue.clearPendingTimers();
    }
    cron.reload();

    if (readAiMode(db) === 'api' && isAiConfigured(db)) {
      const pending = db
        .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status = 'pending'`)
        .get() as { cnt: number };
      if ((pending?.cnt ?? 0) > 0) {
        queue.scheduleReduce();
      }
    }

    opts.events?.emit('settings');
    opts.events?.emit('dashboard');
    return c.json(buildSettingsResponse(db, env));
  });

  app.post('/ai/test', async (c) => {
    let body: { providerId?: unknown; endpoint?: unknown } = {};
    try {
      body = (await c.req.json()) as { providerId?: unknown; endpoint?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    if (!body.endpoint || typeof body.endpoint !== 'object' || Array.isArray(body.endpoint)) {
      return c.json({ error: '缺少 endpoint 参数' }, 400);
    }

    const stored = readAiConfig(db);
    const pid = typeof body.providerId === 'string' ? body.providerId : stored.activeProviderId;
    const candidateEndpoint = body.endpoint as AiEndpoint;
    const candidate = mergeEndpoint(
      candidateEndpoint,
      findStoredEndpointForMerge(stored, pid, candidateEndpoint),
    );
    const res = await testAiConnection(candidate, {
      fetchFn: opts.fetchFn,
      inDocker: env.IN_DOCKER === '1',
    });

    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, reply: res.reply });
  });

  app.post('/agent-webhook/test', async (c) => {
    let body: Partial<ExternalAgentConfig> = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as Partial<ExternalAgentConfig>;
      }
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const storedExt = readExternalAgentConfig(db);
    const merged = mergeExternalAgentConfig(body, storedExt);
    const effectivePublicUrl =
      merged.publicUrl || resolvePublicBaseUrl(db, env, resolveRequestOrigin(c, env));
    const timeCtx = getTimeContext(opts.tz);

    const res = await testExternalAgentWebhook(
      {
        webhookUrl: merged.webhookUrl,
        webhookSecret: merged.webhookSecret,
        publicUrl: effectivePublicUrl,
      },
      {
        nowIso: timeCtx.iso,
        fetchFn: opts.fetchFn,
      },
    );

    if (!res.ok) {
      return c.json({ ok: false, error: res.error, status: res.status, latencyMs: res.latencyMs }, 400);
    }
    return c.json({ ok: true, status: res.status, latencyMs: res.latencyMs });
  });

  app.post('/push/test', async (c) => {
    let body: Partial<PushConfig> = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as Partial<PushConfig>;
      }
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const merged = mergePushConfig(body, readPushConfig(db));
    const hasTgToken = Boolean(merged.telegramBotToken.trim());
    const hasTgChat = Boolean(merged.telegramChatId.trim());
    if (hasTgToken !== hasTgChat) {
      return c.json(
        { ok: false, error: 'Telegram 推送需同时填写 Bot Token 和 Chat ID' },
        400,
      );
    }

    const channels = [
      merged.barkUrl.trim() ? 'Bark' : '',
      merged.webhookUrl.trim() ? 'Webhook' : '',
      hasTgToken && hasTgChat ? 'Telegram' : '',
    ].filter(Boolean);

    if (channels.length === 0) {
      return c.json(
        { ok: false, error: '请先填写至少一种推送渠道（Bark / Webhook / Telegram）' },
        400,
      );
    }

    const res = await dispatchOptionalPush(
      merged,
      'summary',
      '这是一条来自 minday 的测试推送，说明你的消息推送渠道已接通。',
      opts.fetchFn,
    );

    if (res.errors.length > 0) {
      return c.json({ ok: false, error: res.errors.join('；'), errors: res.errors }, 400);
    }
    return c.json({ ok: true, channels });
  });

  app.post('/token/rotate', (c) => {
    const nextToken = randomBytes(32).toString('hex');
    setSetting(db, 'api_token', nextToken);
    return c.json({ apiToken: nextToken });
  });

  return app;
}
