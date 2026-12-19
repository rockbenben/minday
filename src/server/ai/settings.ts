import type { DatabaseSync } from 'node:sqlite';
import {
  createDefaultAiConfigStore,
  findCatalogProviderByUrl,
  isPrivateOrLocalUrl,
  findMatchingPreset,
  sameEndpoint,
  reconcileThinking,
} from '../../shared/aiCatalog.js';
import { AI_THINKING_LEVELS } from '../../shared/types.js';
import type {
  AiConfigSource,
  AiConfigStore,
  AiEndpoint,
  AiMode,
  AiThinkingLevel,
  ExternalAgentConfig,
  PushConfig,
  SystemAiSummary,
} from '../../shared/types.js';
import {
  DEFAULT_EXTERNAL_AGENT_CONFIG,
  DEFAULT_PUSH_CONFIG,
  DEFAULT_USER_ID,
  getSetting,
  getUserSetting,
  setSetting,
  setUserSetting,
} from '../db.js';

export function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 8 ? '••••' : `••••${key.slice(-4)}`;
}

export function looksMasked(value: string): boolean {
  return value.startsWith('••••');
}

export function originOf(url: unknown): string {
  if (typeof url !== 'string') return '';
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return '';
  }
}

export function resolveSecretInput(
  incoming: unknown,
  stored: string,
  allowReuse: boolean,
): string {
  if (typeof incoming !== 'string') {
    return allowReuse ? stored : '';
  }
  const v = incoming.trim();
  if (v === '') return '';
  if (stored && v === maskKey(stored)) {
    return allowReuse ? stored : '';
  }
  if (looksMasked(v)) {
    return '';
  }
  return v;
}

export function configProblem(endpoint: AiEndpoint | undefined): string | null {
  if (!endpoint) return '尚未配置 AI 服务商';
  if (!endpoint.baseUrl.trim()) return '接口地址还没填';
  if (!endpoint.model.trim()) return '模型名还没填';

  const provider = findCatalogProviderByUrl(endpoint.baseUrl, endpoint.protocol);
  const keyOptional = Boolean(provider?.keyOptional) || isPrivateOrLocalUrl(endpoint.baseUrl);
  const key = endpoint.apiKey.trim();

  if (!keyOptional && !key) {
    return 'API Key 还没填';
  }
  if (key && /[^!-~]/.test(key)) {
    return '密钥里含有中文、空格或换行（粘贴时容易带入）';
  }
  return null;
}

function parseAiConfigJson(raw: string | null): AiConfigStore {
  if (!raw) return createDefaultAiConfigStore();
  try {
    const parsed = JSON.parse(raw) as Partial<AiConfigStore>;
    const defaults = createDefaultAiConfigStore();
    return {
      activeProviderId:
        typeof parsed.activeProviderId === 'string' && parsed.activeProviderId
          ? parsed.activeProviderId
          : defaults.activeProviderId,
      showCodingPlans: Boolean(parsed.showCodingPlans),
      endpoints:
        parsed.endpoints && typeof parsed.endpoints === 'object'
          ? parsed.endpoints
          : defaults.endpoints,
    };
  } catch {
    return createDefaultAiConfigStore();
  }
}

export function readSystemAiConfig(db: DatabaseSync): AiConfigStore {
  return parseAiConfigJson(getSetting(db, 'ai_config'));
}

export function saveSystemAiConfig(db: DatabaseSync, cfg: AiConfigStore): void {
  setSetting(db, 'ai_config', JSON.stringify(cfg));
}

export const readAiConfig = readSystemAiConfig;
export const saveAiConfig = saveSystemAiConfig;

export function getSystemActiveAiEndpoint(db: DatabaseSync): AiEndpoint | undefined {
  const cfg = readSystemAiConfig(db);
  return cfg.endpoints[cfg.activeProviderId];
}

export function getSystemAiSummary(db: DatabaseSync): SystemAiSummary {
  const ep = getSystemActiveAiEndpoint(db);
  const configured = configProblem(ep) === null;
  if (!ep || !ep.baseUrl.trim()) {
    return { configured: false, providerLabel: '', model: '' };
  }
  const preset = findMatchingPreset(ep.baseUrl, ep.protocol);
  const catalogProvider = findCatalogProviderByUrl(ep.baseUrl, ep.protocol);
  // Older installations persisted this spelling; keep the dashboard name only.
  // It is not a catalog wire/entitlement alias.
  const legacyLabel = ep.protocol === 'openai' && sameEndpoint(ep.baseUrl, 'https://api.deepseek.com/v1')
    ? 'DeepSeek' : undefined;
  return {
    configured,
    providerLabel: preset?.label ?? catalogProvider?.label ?? legacyLabel ?? '自定义服务商',
    model: ep.model.trim(),
  };
}

export function readAiConfigSource(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): AiConfigSource {
  return getUserSetting(db, userId, 'ai_config_source') === 'custom' ? 'custom' : 'system';
}

export function saveAiConfigSource(
  db: DatabaseSync,
  source: AiConfigSource,
  userId: number = DEFAULT_USER_ID,
): void {
  setUserSetting(db, userId, 'ai_config_source', source);
}

export function readUserAiConfig(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): AiConfigStore {
  return parseAiConfigJson(getUserSetting(db, userId, 'ai_config'));
}

export function saveUserAiConfig(
  db: DatabaseSync,
  cfg: AiConfigStore,
  userId: number = DEFAULT_USER_ID,
): void {
  setUserSetting(db, userId, 'ai_config', JSON.stringify(cfg));
}

export function getUserPersonalAiEndpoint(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): AiEndpoint | undefined {
  const cfg = readUserAiConfig(db, userId);
  return cfg.endpoints[cfg.activeProviderId];
}

export function getActiveAiEndpoint(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): AiEndpoint | undefined {
  if (readAiConfigSource(db, userId) === 'custom') {
    return getUserPersonalAiEndpoint(db, userId);
  }
  return getSystemActiveAiEndpoint(db);
}

export function isAiConfigured(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): boolean {
  const ep = getActiveAiEndpoint(db, userId);
  return configProblem(ep) === null;
}

export function maskEndpointForClient(ep: AiEndpoint): AiEndpoint {
  return {
    ...ep,
    apiKey: maskKey(ep.apiKey),
  };
}

export function maskAiConfigForClient(cfg: AiConfigStore): AiConfigStore {
  const endpoints: Record<string, AiEndpoint> = {};
  for (const [id, ep] of Object.entries(cfg.endpoints)) {
    endpoints[id] = maskEndpointForClient(ep);
  }
  return {
    ...cfg,
    endpoints,
  };
}

const VALID_THINKING_LEVELS = new Set<AiThinkingLevel>(AI_THINKING_LEVELS);

export function mergeEndpoint(incoming: AiEndpoint, stored: AiEndpoint | undefined): AiEndpoint {
  const baseUrl = typeof incoming.baseUrl === 'string' ? incoming.baseUrl.trim() : '';
  const model = typeof incoming.model === 'string' ? incoming.model.trim() : '';
  const protocol = incoming.protocol === 'anthropic' ? 'anthropic' : 'openai';
  const sameOrigin =
    Boolean(stored) &&
    originOf(baseUrl) !== '' &&
    originOf(baseUrl) === originOf(stored!.baseUrl);

  const apiKey = resolveSecretInput(incoming.apiKey, stored?.apiKey ?? '', sameOrigin);
  const thinking =
    typeof incoming.thinking === 'string' && VALID_THINKING_LEVELS.has(incoming.thinking)
      ? incoming.thinking
      : undefined;
  const legacyParams = stored?.protocol === protocol && stored.baseUrl.trim() === baseUrl && stored.model.trim() === model
    ? stored.thinkingParams : undefined;
  const reconciled = reconcileThinking(baseUrl, model, thinking, true, protocol, legacyParams);

  return {
    protocol,
    baseUrl,
    apiKey,
    model,
    ...(reconciled.thinking ? { thinking: reconciled.thinking } : {}),
    ...(reconciled.thinkingParams ? { thinkingParams: reconciled.thinkingParams } : {}),
  };
}

/**
 * 自定义端点的 id 跟着 URL 走（custom:<url>），改个路径就会换 id。
 * 新 id 在库里查不到旧记录时，退回同源记录，避免只是补 /chat/completions
 * 就把 API Key 清空；跨源照样由 mergeEndpoint 的 sameOrigin 拦下。
 */
export function findStoredEndpointForMerge(
  stored: AiConfigStore,
  id: string,
  incoming: AiEndpoint,
): AiEndpoint | undefined {
  const direct = stored.endpoints[id];
  if (direct) return direct;
  const origin = originOf(incoming.baseUrl);
  if (!origin) return undefined;
  return Object.values(stored.endpoints).find((ep) => originOf(ep.baseUrl) === origin);
}

export function mergeAiConfig(incoming: AiConfigStore, stored: AiConfigStore): AiConfigStore {
  const hasPlainEndpoints =
    Boolean(incoming.endpoints) &&
    typeof incoming.endpoints === 'object' &&
    !Array.isArray(incoming.endpoints);
  const endpoints: Record<string, AiEndpoint> = hasPlainEndpoints ? {} : { ...stored.endpoints };
  if (hasPlainEndpoints) {
    for (const [id, ep] of Object.entries(incoming.endpoints)) {
      if (!ep || typeof ep !== 'object' || Array.isArray(ep)) continue;
      endpoints[id] = mergeEndpoint(ep, findStoredEndpointForMerge(stored, id, ep));
    }
  }
  return {
    activeProviderId:
      typeof incoming.activeProviderId === 'string' && incoming.activeProviderId
        ? incoming.activeProviderId
        : stored.activeProviderId,
    showCodingPlans:
      typeof incoming.showCodingPlans === 'boolean'
        ? incoming.showCodingPlans
        : stored.showCodingPlans,
    endpoints,
  };
}

export function readAiMode(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): AiMode {
  return getUserSetting(db, userId, 'ai_mode') === 'external' ? 'external' : 'api';
}

export function saveAiMode(
  db: DatabaseSync,
  mode: AiMode,
  userId: number = DEFAULT_USER_ID,
): void {
  setUserSetting(db, userId, 'ai_mode', mode);
}

export function readPushConfig(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): PushConfig {
  const raw = getUserSetting(db, userId, 'push_config');
  if (!raw) return { ...DEFAULT_PUSH_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<PushConfig>;
    return {
      barkUrl: typeof parsed.barkUrl === 'string' ? parsed.barkUrl : '',
      webhookUrl: typeof parsed.webhookUrl === 'string' ? parsed.webhookUrl : '',
      telegramBotToken: typeof parsed.telegramBotToken === 'string' ? parsed.telegramBotToken : '',
      telegramChatId: typeof parsed.telegramChatId === 'string' ? parsed.telegramChatId : '',
    };
  } catch {
    return { ...DEFAULT_PUSH_CONFIG };
  }
}

export function maskPushConfigForClient(cfg: PushConfig): PushConfig {
  return {
    ...cfg,
    telegramBotToken: maskKey(cfg.telegramBotToken),
  };
}

export function mergePushConfig(incoming: Partial<PushConfig>, stored: PushConfig): PushConfig {
  return {
    barkUrl: typeof incoming.barkUrl === 'string' ? incoming.barkUrl.trim() : stored.barkUrl,
    webhookUrl:
      typeof incoming.webhookUrl === 'string' ? incoming.webhookUrl.trim() : stored.webhookUrl,
    telegramBotToken: resolveSecretInput(
      incoming.telegramBotToken,
      stored.telegramBotToken,
      true,
    ),
    telegramChatId:
      typeof incoming.telegramChatId === 'string'
        ? incoming.telegramChatId.trim()
        : stored.telegramChatId,
  };
}

export function savePushConfig(
  db: DatabaseSync,
  cfg: PushConfig,
  userId: number = DEFAULT_USER_ID,
): void {
  setUserSetting(db, userId, 'push_config', JSON.stringify(cfg));
}

export function readExternalAgentConfig(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): ExternalAgentConfig {
  const raw = getUserSetting(db, userId, 'external_agent_config');
  if (!raw) return { ...DEFAULT_EXTERNAL_AGENT_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<ExternalAgentConfig>;
    return {
      webhookUrl: typeof parsed.webhookUrl === 'string' ? parsed.webhookUrl : '',
      webhookSecret: typeof parsed.webhookSecret === 'string' ? parsed.webhookSecret : '',
      publicUrl: typeof parsed.publicUrl === 'string' ? parsed.publicUrl : '',
    };
  } catch {
    return { ...DEFAULT_EXTERNAL_AGENT_CONFIG };
  }
}

export function maskExternalAgentConfigForClient(cfg: ExternalAgentConfig): ExternalAgentConfig {
  return {
    ...cfg,
    webhookSecret: maskKey(cfg.webhookSecret),
  };
}

export function mergeExternalAgentConfig(
  incoming: Partial<ExternalAgentConfig>,
  stored: ExternalAgentConfig,
): ExternalAgentConfig {
  const webhookUrl =
    typeof incoming.webhookUrl === 'string' ? incoming.webhookUrl.trim() : stored.webhookUrl;
  const sameWebhookOrigin =
    Boolean(stored.webhookUrl) &&
    originOf(webhookUrl) !== '' &&
    originOf(webhookUrl) === originOf(stored.webhookUrl);
  const publicUrl =
    typeof incoming.publicUrl === 'string'
      ? incoming.publicUrl.trim().replace(/\/+$/, '')
      : stored.publicUrl;

  return {
    webhookUrl,
    webhookSecret: resolveSecretInput(
      incoming.webhookSecret,
      stored.webhookSecret,
      sameWebhookOrigin || webhookUrl === stored.webhookUrl,
    ),
    publicUrl,
  };
}

export function saveExternalAgentConfig(
  db: DatabaseSync,
  cfg: ExternalAgentConfig,
  userId: number = DEFAULT_USER_ID,
): void {
  setUserSetting(db, userId, 'external_agent_config', JSON.stringify(cfg));
}
