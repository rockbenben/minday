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
  return [toPreset(DISPLAY_NAME[p.key] ?? p.label, p.endpoints[0]!, p, p.key, p.endpoints)];
});

export const AI_PRESETS: readonly AiPreset[] = [googlePreset, ...otherPresets];

export function presetMatchesUrl(preset: AiPreset, url: string): boolean {
  if (!url.trim()) return false;
  const candidates = [url, ...(isLocalHostUrl(url) ? [url.replace(/host\.docker\.internal/i, '127.0.0.1')] : [])];
  if (candidates.some((u) => sameEndpoint(preset.url, u) || sameEndpoint(preset.base, u))) {
    return true;
  }
  if (preset.allEndpoints) {
    return preset.allEndpoints.some((e) =>
      candidates.some((u) => sameEndpoint(e.url, u) || sameEndpoint(e.baseUrl, u)),
    );
  }
  return false;
}

export function visibleAiPresets(showHidden: boolean, currentUrl?: string): readonly AiPreset[] {
  if (showHidden) return AI_PRESETS;
  return AI_PRESETS.filter((p) => !p.hidden || (currentUrl !== undefined && presetMatchesUrl(p, currentUrl)));
}

export function commonAiPresets(
  showHidden: boolean,
  currentUrl: string | undefined,
  _configuredUrls: readonly string[],
  limit = 14,
): readonly AiPreset[] {
  const all = visibleAiPresets(showHidden, currentUrl);
  // 按目录固定顺序取前 limit 个；当前服务商不在其中时追加到末尾（只加一个，不重排已有芯片）
  const head = all.slice(0, limit);
  if (currentUrl && !head.some((p) => presetMatchesUrl(p, currentUrl))) {
    const current = all.find((p) => presetMatchesUrl(p, currentUrl));
    if (current) head.push(current);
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

export function sessionHeaderFor(url: string, protocol?: AiProtocol): string | undefined {
  return findCatalogProviderByUrl(url, protocol)?.sessionHeader;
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
  target: { url: string; base?: string; allEndpoints?: readonly CatalogEndpoint[]; providerKey?: string },
): { id: string; rec: AiEndpoint } | undefined {
  if (target.providerKey && endpoints[target.providerKey]) {
    return { id: target.providerKey, rec: endpoints[target.providerKey]! };
  }
  for (const [id, rec] of Object.entries(endpoints)) {
    if (sameEndpoint(rec.baseUrl, target.url)) return { id, rec };
    if (target.base && sameEndpoint(rec.baseUrl, target.base)) return { id, rec };
    if (
      target.allEndpoints?.some(
        (e) => sameEndpoint(rec.baseUrl, e.url) || sameEndpoint(rec.baseUrl, e.baseUrl),
      )
    ) {
      return { id, rec };
    }
  }
  return undefined;
}

type ThinkingWire = CatalogModel['thinkingWire'];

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
const WIRE_LEVELS: readonly WireLevel[] = ['off', 'low', 'medium', 'high'];

function isWireLevel(v: string): v is WireLevel {
  return v === 'off' || v === 'low' || v === 'medium' || v === 'high';
}

function wireHasRealOff(wire: ThinkingWire | undefined): boolean {
  if (!wire?.off) return false;
  if (wire.low && JSON.stringify(wire.off) === JSON.stringify(wire.low)) return false;
  return true;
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
  const nonOff = levels.filter((l): l is Exclude<WireLevel, 'off'> => l !== 'auto' && l !== 'off');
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
  return levels.find((l) => l !== 'off' && l !== 'auto') ?? levels[0];
}

function buildCatalogSpec(
  levels: readonly AiThinkingLevel[],
  canDisable: boolean,
  wire: ThinkingWire | undefined,
  isCustomModel = false,
): ThinkingSpec {
  if (levels.length === 0) {
    return {
      supported: false,
      isKnownCatalog: true,
      isCustomModel,
      binary: false,
      canDisable: false,
      levels: [],
      defaultLevel: undefined,
      wireFor: () => undefined,
    };
  }
  const binary = isBinaryWire(canDisable, levels, wire);
  const defaultLevel =
    isCustomModel && levels.includes('auto')
      ? 'auto'
      : pickBackgroundDefaultLevel(levels, canDisable);
  return {
    supported: true,
    isKnownCatalog: true,
    isCustomModel,
    binary,
    canDisable,
    levels,
    defaultLevel,
    wireFor: (level) => (!level || level === 'auto' ? undefined : cloneWire(wire?.[level])),
  };
}

function genericSpec(): ThinkingSpec {
  return {
    supported: false,
    isKnownCatalog: false,
    isCustomModel: true,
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
      return buildCatalogSpec([], false, undefined, false);
    }
    const wire = sku.thinkingWire;
    if (sku.thinkingLevels && sku.thinkingLevels.length > 0) {
      const levels = sku.thinkingLevels.filter(isWireLevel);
      return buildCatalogSpec(levels, false, wire, false);
    }
    if (sku.effortLevels && sku.effortLevels.length > 0) {
      const levels = ['off', ...sku.effortLevels.filter((x) => x !== 'off')].filter(isWireLevel);
      return buildCatalogSpec(levels, true, wire, false);
    }
    const canDisable = wire ? wireHasRealOff(wire) : true;
    const levels = WIRE_LEVELS.filter((k) => (!wire || wire[k] !== undefined) && (k !== 'off' || canDisable));
    return buildCatalogSpec(levels, canDisable, wire, false);
  }

  const fallbackWire = wireFromProviderRules(provider, trimmedModel);
  if (fallbackWire) {
    const canDisable = wireHasRealOff(fallbackWire);
    const wireLevels = WIRE_LEVELS.filter(
      (k) => fallbackWire[k] !== undefined && (k !== 'off' || canDisable),
    );
    const levels: readonly AiThinkingLevel[] = wireLevels.length > 0 ? ['auto', ...wireLevels] : [];
    return buildCatalogSpec(levels, canDisable, fallbackWire, true);
  }

  return genericSpec();
}

function clampLevel(spec: ThinkingSpec, target: AiThinkingLevel): AiThinkingLevel {
  if (target === 'auto') {
    return spec.levels.includes('auto') ? 'auto' : (spec.defaultLevel ?? spec.levels[0]!);
  }
  if (spec.binary && target !== 'off') {
    return spec.levels.includes('medium')
      ? 'medium'
      : (spec.levels.find((l) => l !== 'off' && l !== 'auto') ?? spec.levels[0]!);
  }
  if (spec.levels.includes(target)) return target;
  if (target === 'off') return spec.levels.find((l) => l !== 'auto') ?? spec.levels[0]!;
  if (target === 'medium') {
    return spec.levels.includes('low')
      ? 'low'
      : (spec.levels.find((l) => l !== 'auto') ?? spec.levels[0]!);
  }
  if (target === 'low') {
    return spec.levels.find((l) => l !== 'off' && l !== 'auto') ?? spec.levels[0]!;
  }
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
