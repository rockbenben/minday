import {
  PROVIDER_CATALOG,
  findProvider,
  type CatalogEndpoint,
  type CatalogModel,
  type CatalogProvider,
} from './providerCatalog.generated.js';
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

export function isLoopbackUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(url.trim());
}

export function toDockerHostUrl(url: string): string {
  return url.trim().replace(/^(https?:\/\/)(127\.0\.0\.1|localhost)(?=[:/]|$)/i, '$1host.docker.internal');
}

export function normUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function stripEndpointAction(url: string): string {
  return normUrl(url).replace(/\/(chat\/completions|messages)$/i, '');
}

export function sameEndpoint(a: string, b: string): boolean {
  const sa = stripEndpointAction(a).toLowerCase();
  const sb = stripEndpointAction(b).toLowerCase();
  return sa !== '' && sa === sb;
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
  };
}

const GOOGLE_KEY = 'gemini-openai';
const googleProvider = findProvider(GOOGLE_KEY);
if (!googleProvider || googleProvider.protocol !== 'openai' || googleProvider.endpoints.length === 0) {
  throw new Error(`providerCatalog 缺少 ${GOOGLE_KEY} 兼容行，请检查上游 sync-provider-catalog.ts`);
}

const googlePreset = toPreset(googleProvider.label, googleProvider.endpoints[0]!, googleProvider, GOOGLE_KEY);

const otherPresets: AiPreset[] = PROVIDER_CATALOG.flatMap((p) => {
  if (p.key === GOOGLE_KEY) return [];
  if (!isSupportedProtocol(p.protocol) || p.endpoints.length === 0) return [];
  if (p.endpoints.length > 1 && p.endpoints.every((e) => Boolean(e.docs))) {
    return p.endpoints.map((e) => toPreset(e.label, e, p, customEndpointId(e.url)));
  }
  return [toPreset(DISPLAY_NAME[p.key] ?? p.label, p.endpoints[0]!, p, p.key)];
});

export const AI_PRESETS: readonly AiPreset[] = [googlePreset, ...otherPresets];

export function visibleAiPresets(showHidden: boolean, currentUrl?: string): readonly AiPreset[] {
  if (showHidden) return AI_PRESETS;
  return AI_PRESETS.filter((p) => !p.hidden || (currentUrl !== undefined && sameEndpoint(p.url, currentUrl)));
}

export function commonAiPresets(
  showHidden: boolean,
  currentUrl: string | undefined,
  configuredUrls: readonly string[],
  limit = 10,
): readonly AiPreset[] {
  const all = visibleAiPresets(showHidden, currentUrl);
  const rank = (p: AiPreset): number => {
    if (currentUrl && sameEndpoint(p.url, currentUrl)) return 0;
    if (configuredUrls.some((u) => sameEndpoint(p.url, u))) return 1;
    return 2;
  };
  const head = [...all].sort((a, b) => rank(a) - rank(b)).slice(0, limit);
  if (currentUrl && !head.some((p) => sameEndpoint(p.url, currentUrl))) {
    const current = all.find((p) => sameEndpoint(p.url, currentUrl));
    if (current) head.unshift(current);
  }
  return head;
}

export interface AiModelOption {
  value: string;
  label: string;
}

const MODEL_SUGGESTIONS: Map<string, readonly AiModelOption[]> = (() => {
  const map = new Map<string, readonly AiModelOption[]>();
  const register = (urls: string[], provider: CatalogProvider) => {
    const options = provider.models.map((m) => ({ value: m.id, label: m.name }));
    if (options.length === 0) return;
    for (const u of urls) {
      const k = stripEndpointAction(u).toLowerCase();
      if (!k) continue;
      if (!map.has(k)) map.set(k, options);
      const raw = normUrl(u).toLowerCase();
      if (!map.has(raw)) map.set(raw, options);
    }
  };
  for (const p of PROVIDER_CATALOG) {
    if (!isSupportedProtocol(p.protocol)) continue;
    for (const e of p.endpoints) register([e.url, e.baseUrl], p);
  }
  return map;
})();

export function modelSuggestionsFor(url: string): readonly AiModelOption[] {
  const k1 = stripEndpointAction(url).toLowerCase();
  const k2 = normUrl(url).toLowerCase();
  return MODEL_SUGGESTIONS.get(k1) ?? MODEL_SUGGESTIONS.get(k2) ?? [];
}

export function findCatalogProviderByUrl(url: string, protocol?: AiProtocol): CatalogProvider | undefined {
  if (!url.trim()) return undefined;
  const candidateUrls = [url, ...(isLocalHostUrl(url) ? [url.replace(/host\.docker\.internal/i, '127.0.0.1')] : [])];
  for (const p of PROVIDER_CATALOG) {
    if (!isSupportedProtocol(p.protocol)) continue;
    if (protocol && p.protocol !== protocol) continue;
    for (const e of p.endpoints) {
      if (candidateUrls.some((u) => sameEndpoint(u, e.url) || sameEndpoint(u, e.baseUrl))) {
        return p;
      }
    }
  }
  return undefined;
}

export function endpointResourcesFor(
  url: string,
  protocol?: AiProtocol,
): { docs?: string; apiKeyUrl?: string; hasModels: boolean; keyOptional?: boolean } | undefined {
  if (!url.trim()) return undefined;
  const candidateUrls = [url, ...(isLocalHostUrl(url) ? [url.replace(/host\.docker\.internal/i, '127.0.0.1')] : [])];
  for (const p of PROVIDER_CATALOG) {
    if (!isSupportedProtocol(p.protocol)) continue;
    if (protocol && p.protocol !== protocol) continue;
    const ep = p.endpoints.find((e) =>
      candidateUrls.some((u) => sameEndpoint(u, e.url) || sameEndpoint(u, e.baseUrl)),
    );
    if (ep) {
      return {
        docs: ep.docs ?? p.docs,
        apiKeyUrl: p.apiKeyUrl,
        hasModels: p.models.length > 0,
        keyOptional: p.keyOptional,
      };
    }
  }
  return undefined;
}

export function findEndpointByBase(
  endpoints: Record<string, AiEndpoint>,
  target: { url: string; base?: string },
): { id: string; rec: AiEndpoint } | undefined {
  for (const [id, rec] of Object.entries(endpoints)) {
    if (sameEndpoint(rec.baseUrl, target.url)) return { id, rec };
    if (target.base && sameEndpoint(rec.baseUrl, target.base)) return { id, rec };
  }
  return undefined;
}

type ThinkingWire = CatalogModel['thinkingWire'];

export interface ThinkingSpec {
  supported: boolean;
  isKnownCatalog: boolean;
  binary: boolean;
  canDisable: boolean;
  levels: readonly AiThinkingLevel[];
  defaultLevel: AiThinkingLevel | undefined;
  wireFor: (level: AiThinkingLevel | undefined) => Record<string, unknown> | undefined;
}

const ALL_LEVELS: readonly AiThinkingLevel[] = ['off', 'low', 'medium', 'high'];

function isThinkingLevel(v: string): v is AiThinkingLevel {
  return v === 'off' || v === 'low' || v === 'medium' || v === 'high';
}

function cloneWire(obj: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

function isBinaryWire(
  canDisable: boolean,
  levels: readonly AiThinkingLevel[],
  wire: ThinkingWire | undefined,
): boolean {
  if (!canDisable || !wire) return false;
  const nonOff = levels.filter((l) => l !== 'off');
  if (nonOff.length < 2) return false;
  const first = wire[nonOff[0]!];
  if (!first) return false;
  const baseline = JSON.stringify(first);
  return nonOff.every((l) => wire[l] !== undefined && JSON.stringify(wire[l]) === baseline);
}

/**
 * 后台结构化抽取/简报任务以低延迟、低 Token 消耗为优先：
 * 支持关闭时默认选 'off'；无法关闭时选最低可用档位（如 'low'）。
 */
function pickBackgroundDefaultLevel(
  levels: readonly AiThinkingLevel[],
  canDisable: boolean,
): AiThinkingLevel | undefined {
  if (levels.length === 0) return undefined;
  if (canDisable && levels.includes('off')) return 'off';
  return levels.find((l) => l !== 'off') ?? levels[0];
}

function buildCatalogSpec(
  levels: readonly AiThinkingLevel[],
  canDisable: boolean,
  wire: ThinkingWire | undefined,
): ThinkingSpec {
  if (levels.length === 0) {
    return {
      supported: false,
      isKnownCatalog: true,
      binary: false,
      canDisable: false,
      levels: [],
      defaultLevel: undefined,
      wireFor: () => undefined,
    };
  }
  const binary = isBinaryWire(canDisable, levels, wire);
  return {
    supported: true,
    isKnownCatalog: true,
    binary,
    canDisable,
    levels,
    defaultLevel: pickBackgroundDefaultLevel(levels, canDisable),
    wireFor: (level) => (level ? cloneWire(wire?.[level]) : undefined),
  };
}

function genericSpec(): ThinkingSpec {
  return {
    supported: false,
    isKnownCatalog: false,
    binary: false,
    canDisable: true,
    levels: [],
    defaultLevel: undefined,
    wireFor: () => undefined,
  };
}

function wireFromProviderRules(provider: CatalogProvider, model: string): ThinkingWire | undefined {
  const trimmed = model.trim();
  if (trimmed && provider.thinkingWireIf) {
    for (const rule of provider.thinkingWireIf) {
      if (new RegExp(rule.pattern, 'i').test(trimmed)) return rule.wire;
    }
  }
  return provider.thinkingWire;
}

export function resolveThinkingSpec(
  url: string,
  model: string,
  protocol?: AiProtocol,
): ThinkingSpec {
  const provider = findCatalogProviderByUrl(url, protocol);
  if (!provider) return genericSpec();

  const trimmedModel = model.trim();
  const sku = trimmedModel ? provider.models.find((m) => m.id === trimmedModel) : undefined;
  if (sku) {
    if (!sku.thinking && !sku.thinkingWire) {
      return buildCatalogSpec([], false, undefined);
    }
    const wire = sku.thinkingWire;
    if (sku.thinkingLevels && sku.thinkingLevels.length > 0) {
      const levels = sku.thinkingLevels.filter(isThinkingLevel);
      return buildCatalogSpec(levels, false, wire);
    }
    if (sku.effortLevels && sku.effortLevels.length > 0) {
      const levels = ['off', ...sku.effortLevels.filter((x) => x !== 'off')].filter(isThinkingLevel);
      return buildCatalogSpec(levels, true, wire);
    }
    const levels = ALL_LEVELS.filter((k) => !wire || wire[k] !== undefined);
    return buildCatalogSpec(levels, levels.includes('off'), wire);
  }

  const fallbackWire = wireFromProviderRules(provider, trimmedModel);
  if (fallbackWire) {
    const levels = ALL_LEVELS.filter((k) => fallbackWire[k] !== undefined);
    return buildCatalogSpec(levels, levels.includes('off'), fallbackWire);
  }

  return genericSpec();
}

function clampLevel(spec: ThinkingSpec, target: AiThinkingLevel): AiThinkingLevel {
  if (spec.binary && target !== 'off') {
    return spec.levels.includes('medium') ? 'medium' : (spec.levels.find((l) => l !== 'off') ?? spec.levels[0]!);
  }
  if (spec.levels.includes(target)) return target;
  if (target === 'off') return spec.levels[0]!;
  if (target === 'medium') return spec.levels.includes('low') ? 'low' : spec.levels[0]!;
  if (target === 'low') return spec.levels.find((l) => l !== 'off') ?? spec.levels[0]!;
  return spec.levels[spec.levels.length - 1]!;
}

export function reconcileThinking(
  url: string,
  model: string,
  current: AiThinkingLevel | undefined,
  initDefault = true,
  protocol?: AiProtocol,
): { thinking?: AiThinkingLevel; thinkingParams?: Record<string, unknown> } {
  const spec = resolveThinkingSpec(url, model, protocol);
  if (!spec.supported || spec.levels.length === 0) return {};
  const target = current ?? (initDefault ? spec.defaultLevel : undefined);
  if (!target) return {};
  const level = clampLevel(spec, target);
  const params = spec.wireFor(level);
  return {
    thinking: level,
    ...(params ? { thinkingParams: params } : {}),
  };
}

export function createDefaultAiConfigStore(): AiConfigStore {
  return {
    activeProviderId: googlePreset.providerKey,
    showCodingPlans: false,
    endpoints: {
      [googlePreset.providerKey]: {
        protocol: googlePreset.protocol,
        baseUrl: googlePreset.base,
        apiKey: '',
        model: googlePreset.model,
        ...reconcileThinking(googlePreset.url, googlePreset.model, undefined, true, googlePreset.protocol),
      },
    },
  };
}
