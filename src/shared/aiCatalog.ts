import {
  PROVIDER_CATALOG,
  findProvider,
  catalogBaseUrl,
  catalogThinkingPayloadEquals,
  findCatalogEndpointMatch,
  findCatalogProviderByEndpoint,
  findCatalogThinkingPolicy,
  type CatalogEndpoint,
  type CatalogModel,
  type CatalogProvider,
} from './providerCatalog.generated.js';
import { AI_THINKING_LEVELS } from './types.js';
import type {
  AiConfigStore,
  AiEndpoint,
  AiProtocol,
  AiThinkingLevel,
} from './types.js';

export type AiPresetGroup = 'cloud' | 'aggregator' | 'local' | 'coding';

export const AI_PRESET_GROUP_LABEL: Record<AiPresetGroup, string> = {
  cloud: '云端厂商',
  aggregator: '聚合与中转',
  local: '本机服务（免密钥）',
  coding: '订阅套餐节点',
};

export interface AiPreset {
  label: string;
  protocol: AiProtocol;
  url: string;
  base: string;
  providerKey: string;
  model: string;
  group: AiPresetGroup;
  keyOptional?: boolean;
  hidden?: boolean;
  docs?: string;
  apiKeyUrl?: string;
  allEndpoints?: readonly CatalogEndpoint[];
}

const DISPLAY_NAME: Record<string, string> = {
  siliconflow: '硅基流动',
  volcengine: '字节方舟 Coding Plan',
  alibaba: '阿里百炼 Token Plan',
  claude: 'Anthropic Claude',
};

export function isLocalHostUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|host\.docker\.internal)([:/]|$)/i.test(url.trim());
}

export function isPrivateOrLocalUrl(url: string): boolean {
  if (isLocalHostUrl(url)) return true;
  let hostname = '';
  try {
    hostname = new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!hostname) return false;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }
  if (hostname === '::1' || hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80:')) {
    return true;
  }
  if (/\.(local|lan|home\.arpa|internal)$/i.test(hostname)) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isLoopbackUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(url.trim());
}

export function toDockerHostUrl(url: string): string {
  return url.trim().replace(/^(https?:\/\/)(127\.0\.0\.1|localhost)(?=[:/]|$)/i, '$1host.docker.internal');
}

export function normUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function endpointIdentity(value: string): string | undefined {
  const officialShape = catalogBaseUrl(value);
  if (officialShape) return officialShape;
  // Saved custom gateways may be HTTP or use a query. Preserve those distinctions
  // when restoring settings; none of them grants an official provider policy.
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    return url.origin + url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, '')
      + url.search + url.hash;
  } catch {
    return undefined;
  }
}

export function sameEndpoint(a: string, b: string): boolean {
  const left = endpointIdentity(a);
  return left !== undefined && left === endpointIdentity(b);
}

export function customEndpointId(baseUrl: string): string {
  return `custom:${normUrl(baseUrl).toLowerCase()}`;
}

function isSupportedProtocol(p: string): p is AiProtocol {
  return p === 'openai' || p === 'anthropic';
}

function groupFor(provider: CatalogProvider, endpoint: CatalogEndpoint): AiPresetGroup {
  if (provider.hidden) return 'coding';
  if (isLocalHostUrl(endpoint.url)) return 'local';
  if (provider.category === 'aggregator' || (provider.key === 'llm' && !isLocalHostUrl(endpoint.url))) {
    return 'aggregator';
  }
  return 'cloud';
}

function toPreset(
  label: string,
  endpoint: CatalogEndpoint,
  provider: CatalogProvider,
  providerKey: string,
  allEndpoints?: readonly CatalogEndpoint[],
): AiPreset {
  const protocol: AiProtocol = isSupportedProtocol(provider.protocol) ? provider.protocol : 'openai';
  return {
    label: isLoopbackUrl(endpoint.url) ? `${label}（本机）` : label,
    protocol,
    url: endpoint.url,
    base: endpoint.baseUrl,
    providerKey,
    model: provider.models.length === 0 ? '' : (provider.defaultModel ?? ''),
    group: groupFor(provider, endpoint),
    ...(provider.keyOptional ? { keyOptional: true as const } : {}),
    ...(provider.hidden ? { hidden: true as const } : {}),
    ...(endpoint.docs ?? provider.docs ? { docs: endpoint.docs ?? provider.docs } : {}),
    ...(provider.apiKeyUrl ? { apiKeyUrl: provider.apiKeyUrl } : {}),
    ...(allEndpoints && allEndpoints.length > 1 ? { allEndpoints } : {}),
  };
}

const GOOGLE_KEY = 'gemini-openai';
const googleProvider = findProvider(GOOGLE_KEY);
const googlePreset = googleProvider?.protocol === 'openai' && googleProvider.endpoints[0]
  ? toPreset(googleProvider.label, googleProvider.endpoints[0], googleProvider, GOOGLE_KEY)
  : undefined;

const otherPresets: AiPreset[] = PROVIDER_CATALOG.flatMap((p) => {
  if (p.key === GOOGLE_KEY) return [];
  if (!isSupportedProtocol(p.protocol) || p.endpoints.length === 0) return [];
  if (p.endpoints.length > 1 && p.endpoints.every((e) => Boolean(e.docs))) {
    return p.endpoints.map((e) => toPreset(e.label, e, p, customEndpointId(e.url)));
  }
  return [toPreset(DISPLAY_NAME[p.key] ?? p.label, p.endpoints[0]!, p, p.key, p.endpoints)];
});

export const AI_PRESETS: readonly AiPreset[] = googlePreset ? [googlePreset, ...otherPresets] : otherPresets;

/** App-owned Docker aliases are display/settings conveniences, not wire scope. */
function localCatalogMatch(url: string, protocol?: AiProtocol) {
  if ((protocol && protocol !== 'openai') || !isLocalHostUrl(url)) return undefined;
  const provider = findProvider('llm');
  const candidate = url.trim().replace(/^(https?:\/\/)(?:host\.docker\.internal|localhost)(?=[:/]|$)/i,
    (_host, scheme: string) => scheme + '127.0.0.1');
  const endpoint = provider?.endpoints.find((ep) => isLocalHostUrl(ep.url)
    && (sameEndpoint(ep.url, candidate) || sameEndpoint(ep.baseUrl, candidate)));
  return provider && endpoint ? { provider, endpoint } : undefined;
}

function resolveCatalogMatch(url: string, protocol?: AiProtocol) {
  const match = findCatalogEndpointMatch(url, protocol) ?? localCatalogMatch(url, protocol);
  return match && isSupportedProtocol(match.provider.protocol) ? match : undefined;
}

export function presetMatchesUrl(preset: AiPreset, url: string, protocol?: AiProtocol): boolean {
  if (protocol && preset.protocol !== protocol) return false;
  const match = resolveCatalogMatch(url, preset.protocol);
  if (!match) return false;
  if (match.provider.key !== 'llm') return match.provider.key === preset.providerKey;
  return match.endpoint !== undefined && sameEndpoint(match.endpoint.url, preset.url);
}

export function findMatchingPreset(url: string, protocol?: AiProtocol): AiPreset | undefined {
  const match = resolveCatalogMatch(url, protocol);
  if (!match) return undefined;
  const { provider, endpoint } = match;
  return AI_PRESETS.find((preset) => provider.key === 'llm'
    ? endpoint !== undefined && sameEndpoint(endpoint.url, preset.url)
    : provider.key === preset.providerKey);
}

export function visibleAiPresets(showHidden: boolean, currentUrl?: string, protocol?: AiProtocol): readonly AiPreset[] {
  if (showHidden) return AI_PRESETS;
  return AI_PRESETS.filter((p) => !p.hidden || (currentUrl !== undefined && presetMatchesUrl(p, currentUrl, protocol)));
}

export function commonAiPresets(
  showHidden: boolean,
  currentUrl: string | undefined,
  limit = 14,
  protocol?: AiProtocol,
): readonly AiPreset[] {
  const all = visibleAiPresets(showHidden, currentUrl, protocol);
  // 按目录固定顺序取前 limit 个；当前服务商不在其中时追加到末尾（只加一个，不重排已有芯片）
  const head = all.slice(0, limit);
  if (currentUrl && !head.some((p) => presetMatchesUrl(p, currentUrl, protocol))) {
    const current = all.find((p) => presetMatchesUrl(p, currentUrl, protocol));
    if (current) head.push(current);
  }
  return head;
}

export interface AiModelOption {
  value: string;
  label: string;
}

export function modelSuggestionsFor(url: string, protocol?: AiProtocol): readonly AiModelOption[] {
  return resolveCatalogMatch(url, protocol)?.provider.models.map((m) => ({ value: m.id, label: m.name })) ?? [];
}

export function findCatalogProviderByUrl(url: string, protocol?: AiProtocol): CatalogProvider | undefined {
  return resolveCatalogMatch(url, protocol)?.provider;
}

export function sessionHeaderFor(url: string, protocol: AiProtocol): string | undefined {
  return findCatalogProviderByEndpoint(url, protocol)?.sessionHeader;
}

export function endpointResourcesFor(url: string, protocol?: AiProtocol) {
  const match = resolveCatalogMatch(url, protocol);
  if (!match) return undefined;
  const { provider, endpoint } = match;
  return {
    docs: endpoint?.docs ?? provider.docs,
    apiKeyUrl: provider.apiKeyUrl,
    hasModels: provider.models.length > 0,
    keyOptional: provider.keyOptional,
  };
}

export function findEndpointByBase(
  endpoints: Record<string, AiEndpoint>,
  target: { url: string; protocol?: AiProtocol; providerKey?: string },
): { id: string; rec: AiEndpoint } | undefined {
  if (target.providerKey && endpoints[target.providerKey]) {
    return { id: target.providerKey, rec: endpoints[target.providerKey]! };
  }
  const preset = target.providerKey ? findMatchingPreset(target.url, target.protocol) : undefined;
  for (const [id, rec] of Object.entries(endpoints)) {
    if (target.protocol && rec.protocol !== target.protocol) continue;
    if (sameEndpoint(rec.baseUrl, target.url) || (preset && presetMatchesUrl(preset, rec.baseUrl, rec.protocol))) {
      return { id, rec };
    }
  }
  return undefined;
}

type ThinkingWire = NonNullable<CatalogModel['thinkingWire']>;

export interface ThinkingSpec {
  supported: boolean;
  isKnownCatalog: boolean;
  isCustomModel: boolean;
  binary: boolean;
  canDisable: boolean;
  levels: readonly AiThinkingLevel[];
  defaultLevel: AiThinkingLevel | undefined;
  wireFor: (level: AiThinkingLevel | undefined) => Record<string, unknown> | undefined;
}

type WireLevel = Exclude<AiThinkingLevel, 'auto'>;
const WIRE_LEVELS = AI_THINKING_LEVELS.filter((level): level is WireLevel => level !== 'auto');

function wireSkipsUpFrontThinking(wire: ThinkingWire): boolean {
  return (wire.off?.thinking as { type?: unknown } | undefined)?.type === 'between_tools';
}

export function resolveThinkingSpec(
  url: string,
  model: string,
  protocol?: AiProtocol,
): ThinkingSpec {
  const provider = findCatalogProviderByEndpoint(url, protocol);
  const id = model.trim();
  const isCustomModel = !provider?.models.some((m) => m.id === id);
  const policy = findCatalogThinkingPolicy(provider, id, url);
  const wire = policy?.thinkingWire;
  if (!wire) return {
    supported: false, isKnownCatalog: Boolean(provider), isCustomModel, binary: false,
    canDisable: false, levels: [], defaultLevel: undefined, wireFor: () => undefined,
  };

  const eff = WIRE_LEVELS.filter((level) => level !== 'off' && wire[level] !== undefined);
  const canDisable = Boolean(wire.off && !wireSkipsUpFrontThinking(wire)
    && !eff.some((level) => catalogThinkingPayloadEquals(wire.off, wire[level])));
  const selectable = (canDisable || wireSkipsUpFrontThinking(wire)) ? ['off', ...eff] as const : eff;
  const levels: AiThinkingLevel[] = isCustomModel ? ['auto', ...selectable] : [...selectable];
  return {
    supported: levels.length > 0,
    isKnownCatalog: true,
    isCustomModel,
    binary: eff.length === 1 && eff[0] === 'on',
    canDisable,
    levels,
    defaultLevel: levels[0],
    wireFor: (level) => {
      if (!level || level === 'auto' || !wire[level]) return undefined;
      return JSON.parse(JSON.stringify(wire[level])) as Record<string, unknown>;
    },
  };
}

function clampLevel(spec: ThinkingSpec, target: AiThinkingLevel, legacyParams?: Record<string, unknown>): AiThinkingLevel {
  if (spec.levels.includes(target)) return target;

  // Older two-state controls persisted the On value as medium.
  if (spec.binary && target !== 'auto' && target !== 'off') return 'on';

  // Older settings persisted a derived request object. Use it only to identify
  // an exact currently allowed option; never send that stored object itself.
  const matchingLevel = target !== 'auto' && legacyParams &&
    spec.levels.find((level) => catalogThinkingPayloadEquals(spec.wireFor(level), legacyParams));
  return matchingLevel || spec.defaultLevel || 'auto';
}

export function reconcileThinking(
  url: string,
  model: string,
  current: AiThinkingLevel | undefined,
  initDefault = true,
  protocol?: AiProtocol,
  legacyParams?: Record<string, unknown>,
): { thinking?: AiThinkingLevel; thinkingParams?: Record<string, unknown> } {
  const spec = resolveThinkingSpec(url, model, protocol);
  if (!spec.supported) return {};
  const target = current ?? (initDefault ? spec.defaultLevel : undefined);
  if (!target) return {};
  const level = clampLevel(spec, target, legacyParams);
  const params = spec.wireFor(level);
  return { thinking: level, ...(params ? { thinkingParams: params } : {}) };
}

export function defaultAiPreset(): AiPreset | undefined {
  return googlePreset ?? otherPresets.find((p) => !p.hidden);
}

export function createDefaultAiConfigStore(): AiConfigStore {
  const preset = defaultAiPreset();
  if (!preset) return { activeProviderId: '', showCodingPlans: false, endpoints: {} };
  return {
    activeProviderId: preset.providerKey,
    showCodingPlans: false,
    endpoints: {
      [preset.providerKey]: {
        protocol: preset.protocol,
        baseUrl: preset.base,
        apiKey: '',
        model: preset.model,
        ...reconcileThinking(preset.url, preset.model, undefined, true, preset.protocol),
      },
    },
  };
}
