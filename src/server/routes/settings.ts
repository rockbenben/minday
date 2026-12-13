import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  AiConfigSourceSchema,
  type AiConfigStore,
  type AiEndpoint,
  type ExternalAgentConfig,
  type PushConfig,
  type SettingsResponse,
  type SettingsUpdatePayload,
} from '../../shared/types.js';
import { testExternalAgentWebhook } from '../agentJobs.js';
import { getAuthUser, isAuthRequired } from '../auth.js';
import type { CronManager } from '../cron.js';
import { validateCronExpr } from '../cron.js';
import {
  getUserApiToken,
  getUserSetting,
  inTransaction,
  setUserSetting,
} from '../db.js';
import type { EventHub } from '../events.js';
import { detectLanUrls, resolvePublicBaseUrl, resolveRequestOrigin } from '../network.js';
import { dispatchOptionalPush } from '../push.js';
import { getTimeContext } from '../time.js';
import { testAiConnection } from '../ai/protocols.js';
import type { AiJobQueue } from '../ai/queue.js';
import {
  findStoredEndpointForMerge,
  getSystemAiSummary,
  isAiConfigured,
  maskAiConfigForClient,
  maskExternalAgentConfigForClient,
  maskPushConfigForClient,
  mergeAiConfig,
  mergeEndpoint,
  mergeExternalAgentConfig,
  mergePushConfig,
  readAiConfigSource,
  readAiMode,
  readExternalAgentConfig,
  readPushConfig,
  readUserAiConfig,
  saveAiConfigSource,
  saveAiMode,
  saveExternalAgentConfig,
  savePushConfig,
  saveUserAiConfig,
} from '../ai/settings.js';

function buildSettingsResponse(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv,
  user: ReturnType<typeof getAuthUser>,
): SettingsResponse {
  const port = Number.parseInt(env.PORT ?? '3000', 10) || 3000;
  return {
    inDocker: env.IN_DOCKER === '1',
    aiMode: readAiMode(db, user.id),
    aiConfigSource: readAiConfigSource(db, user.id),
    systemAiSummary: getSystemAiSummary(db),
    aiConfig: maskAiConfigForClient(readUserAiConfig(db, user.id)),
    cronMorning: getUserSetting(db, user.id, 'cron_morning') ?? '0 9 * * *',
    cronEvening: getUserSetting(db, user.id, 'cron_evening') ?? '0 21 * * *',
    cronSalvage: getUserSetting(db, user.id, 'cron_salvage') ?? '0 20 */3 * *',
    pushConfig: maskPushConfigForClient(readPushConfig(db, user.id)),
    externalAgentConfig: maskExternalAgentConfigForClient(
      readExternalAgentConfig(db, user.id),
    ),
    lanUrls: detectLanUrls(port, { inDocker: env.IN_DOCKER === '1' }),
    apiToken: getUserApiToken(db, user.id),
    authRequired: isAuthRequired(db, env),
    user,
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
    const user = getAuthUser(c);
    return c.json(buildSettingsResponse(db, env, user));
  });

  app.put('/', async (c) => {
    const user = getAuthUser(c);
    let body: SettingsUpdatePayload = {};
    try {
      body = (await c.req.json()) as SettingsUpdatePayload;
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    if (body.aiConfigSource !== undefined) {
      const parsedSource = AiConfigSourceSchema.safeParse(body.aiConfigSource);
      if (!parsedSource.success) {
        return c.json({ error: 'aiConfigSource 必须是 system 或 custom' }, 400);
      }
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
        saveAiMode(db, body.aiMode, user.id);
      }

      if (body.aiConfigSource === 'system' || body.aiConfigSource === 'custom') {
        saveAiConfigSource(db, body.aiConfigSource, user.id);
      }

      if (body.aiConfig && typeof body.aiConfig === 'object' && !Array.isArray(body.aiConfig)) {
        const stored = readUserAiConfig(db, user.id);
        const merged = mergeAiConfig(body.aiConfig as AiConfigStore, stored);
        saveUserAiConfig(db, merged, user.id);
      }

      if (body.pushConfig && typeof body.pushConfig === 'object' && !Array.isArray(body.pushConfig)) {
        const storedPush = readPushConfig(db, user.id);
        const mergedPush = mergePushConfig(body.pushConfig, storedPush);
        savePushConfig(db, mergedPush, user.id);
      }

      if (
        body.externalAgentConfig &&
        typeof body.externalAgentConfig === 'object' &&
        !Array.isArray(body.externalAgentConfig)
      ) {
        const storedExt = readExternalAgentConfig(db, user.id);
        const mergedExt = mergeExternalAgentConfig(body.externalAgentConfig, storedExt);
        saveExternalAgentConfig(db, mergedExt, user.id);
      }

      for (const [key, expr] of cronPairs) {
        if (typeof expr === 'string') {
          setUserSetting(db, user.id, key, expr.trim());
        }
      }
    });

    if (readAiMode(db, user.id) === 'external') {
      queue.clearPendingTimers(user.id);
    }
    cron.reloadUser(user.id);

    if (readAiMode(db, user.id) === 'api' && isAiConfigured(db, user.id)) {
      const pending = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status = 'pending'`,
        )
        .get(user.id) as { cnt: number };
      if ((pending?.cnt ?? 0) > 0) {
        queue.scheduleReduce(user.id);
      }
    }

    opts.events?.emit(user.id, 'settings');
    opts.events?.emit(user.id, 'dashboard');
    return c.json(buildSettingsResponse(db, env, user));
  });

  app.post('/ai/test', async (c) => {
    const user = getAuthUser(c);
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

    const stored = readUserAiConfig(db, user.id);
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
    const user = getAuthUser(c);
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

    const storedExt = readExternalAgentConfig(db, user.id);
    const merged = mergeExternalAgentConfig(body, storedExt);
    const effectivePublicUrl =
      merged.publicUrl ||
      resolvePublicBaseUrl(db, env, resolveRequestOrigin(c, env), user.id);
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
      return c.json(
        { ok: false, error: res.error, status: res.status, latencyMs: res.latencyMs },
        400,
      );
    }
    return c.json({ ok: true, status: res.status, latencyMs: res.latencyMs });
  });

  app.post('/push/test', async (c) => {
    const user = getAuthUser(c);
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

    const merged = mergePushConfig(body, readPushConfig(db, user.id));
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
    const user = getAuthUser(c);
    const nextToken = randomBytes(32).toString('hex');
    const nowIso = getTimeContext(opts.tz).iso;
    db.prepare('UPDATE users SET api_token = ?, updated_at = ? WHERE id = ?').run(
      nextToken,
      nowIso,
      user.id,
    );
    return c.json({ apiToken: nextToken });
  });

  return app;
}
