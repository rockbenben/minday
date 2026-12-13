import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  AutoComplete,
  Button,
  Input,
  Radio,
  Select,
  Switch,
  Tag,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  LinkOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import {
  AI_PRESETS,
  AI_PRESET_GROUP_LABEL,
  commonAiPresets,
  customEndpointId,
  endpointResourcesFor,
  findEndpointByBase,
  isLoopbackUrl,
  isPrivateOrLocalUrl,
  modelSuggestionsFor,
  presetMatchesUrl,
  reconcileThinking,
  resolveThinkingSpec,
  sameEndpoint,
  toDockerHostUrl,
  visibleAiPresets,
  type AiPreset,
  type AiPresetGroup,
} from '../../shared/aiCatalog.js';
import type {
  AiConfigStore,
  AiEndpoint,
  AiProtocol,
  AiThinkingLevel,
} from '../../shared/types.js';
import { api } from '../api.js';
import {
  NO_AUTOFILL_DATA_ATTRS,
  NO_AUTOFILL_INPUT_PROPS,
  applyNoAutofillToElement,
} from '../utils/noAutofill.js';
import { SecretInput } from './SecretInput.js';

interface AiSettingsSectionProps {
  draft: AiConfigStore;
  stored: AiConfigStore;
  inDocker: boolean;
  title?: string;
  onChange: (next: AiConfigStore) => void;
  onTest?: (
    providerId: string,
    endpoint: AiEndpoint,
  ) => Promise<{ ok: boolean; reply?: string; error?: string }>;
}

const PRESET_GROUPS: readonly AiPresetGroup[] = ['cloud', 'aggregator', 'local', 'coding'];
const THINKING_LABEL: Record<AiThinkingLevel, string> = {
  auto: '自动',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

function originOf(url: string): string {
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return '';
  }
}

export function AiSettingsSection({
  draft,
  stored,
  inDocker,
  title = 'AI 服务商',
  onChange,
  onTest,
}: AiSettingsSectionProps) {
  const [testing, setTesting] = useState(false);
  const [showAllChips, setShowAllChips] = useState(false);
  const providerSelectWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    applyNoAutofillToElement(
      providerSelectWrapRef.current?.querySelector('input') ?? null,
      'minday-ai-provider-search',
    );
  }, []);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);

  const rec: AiEndpoint = draft.endpoints[draft.activeProviderId] ?? {
    protocol: 'openai',
    baseUrl: '',
    apiKey: '',
    model: '',
  };

  const allVisible = visibleAiPresets(draft.showCodingPlans, rec.baseUrl || undefined);
  const shownPresets = showAllChips
    ? allVisible
    : commonAiPresets(draft.showCodingPlans, rec.baseUrl || undefined, [], 8);

  const activePreset = rec.baseUrl
    ? allVisible.find((p) => presetMatchesUrl(p, rec.baseUrl))
    : undefined;
  const resources = endpointResourcesFor(rec.baseUrl, rec.protocol);
  const modelOptions = modelSuggestionsFor(rec.baseUrl);
  const thinkingSpec = resolveThinkingSpec(rec.baseUrl, rec.model, rec.protocol);

  const updateCurrentEndpoint = (nextEndpoint: AiEndpoint) => {
    onChange({
      ...draft,
      endpoints: {
        ...draft.endpoints,
        [draft.activeProviderId]: nextEndpoint,
      },
    });
    setTestResult(null);
  };

  const pickPreset = (p: AiPreset) => {
    const hit = findEndpointByBase(draft.endpoints, p);
    const id = hit?.id ?? p.providerKey;
    const synced = reconcileThinking(p.url, p.model, undefined, true, p.protocol);
    const nextEp: AiEndpoint = hit?.rec ?? {
      protocol: p.protocol,
      baseUrl: p.base,
      apiKey: '',
      model: p.model,
      ...synced,
    };
    onChange({
      ...draft,
      activeProviderId: id,
      endpoints: {
        ...draft.endpoints,
        [id]: nextEp,
      },
    });
    setTestResult(null);
  };

  const pickCustomBlank = () => {
    const id = 'custom:';
    onChange({
      ...draft,
      activeProviderId: id,
      endpoints: {
        ...draft.endpoints,
        [id]: { protocol: 'openai', baseUrl: '', apiKey: '', model: '' },
      },
    });
    setTestResult(null);
  };

  const handleBaseUrlChange = (val: string) => {
    const trimmed = val;
    const matchedPreset = trimmed.trim()
      ? allVisible.find((p) => presetMatchesUrl(p, trimmed))
      : undefined;

    if (!matchedPreset) {
      const hit = findEndpointByBase(draft.endpoints, { url: trimmed, base: trimmed });
      if (hit && hit.id !== draft.activeProviderId) {
        onChange({ ...draft, activeProviderId: hit.id });
        setTestResult(null);
        return;
      }
    }

    const synced = reconcileThinking(trimmed, rec.model, rec.thinking, true, rec.protocol);
    const nextEp: AiEndpoint = {
      protocol: rec.protocol,
      baseUrl: trimmed,
      apiKey: rec.apiKey,
      model: rec.model,
      ...synced,
    };

    if (draft.activeProviderId.startsWith('custom:') && !matchedPreset) {
      const nextId = trimmed.trim() ? customEndpointId(trimmed) : 'custom:';
      const rest = { ...draft.endpoints };
      delete rest[draft.activeProviderId];
      onChange({
        ...draft,
        activeProviderId: nextId,
        endpoints: { ...rest, [nextId]: nextEp },
      });
      setTestResult(null);
      return;
    }

    updateCurrentEndpoint(nextEp);
  };

  const handleModelChange = (model: string) => {
    const nextSpec = resolveThinkingSpec(rec.baseUrl, model, rec.protocol);
    // 在册模型与手填模型的默认策略不同（在册默认关闭/最低，手填默认自动）：跨界切换时重置为新目标的默认值
    const nextInput = thinkingSpec.isCustomModel !== nextSpec.isCustomModel ? undefined : rec.thinking;
    const synced = reconcileThinking(rec.baseUrl, model, nextInput, true, rec.protocol);
    updateCurrentEndpoint({
      ...rec,
      model,
      ...synced,
    });
  };

  const handleProtocolChange = (protocol: AiProtocol) => {
    const synced = reconcileThinking(rec.baseUrl, rec.model, rec.thinking, true, protocol);
    updateCurrentEndpoint({
      ...rec,
      protocol,
      ...synced,
    });
  };

  const handleThinkingChange = (level: AiThinkingLevel) => {
    const wire = thinkingSpec.wireFor(level);
    updateCurrentEndpoint({
      ...rec,
      thinking: level,
      ...(wire ? { thinkingParams: wire } : { thinkingParams: undefined }),
    });
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    const t0 = performance.now();
    try {
      const res = await (onTest ?? api.testAi)(draft.activeProviderId, rec);
      const latencyMs = Math.round(performance.now() - t0);
      if (res.ok) {
        setTestResult({
          ok: true,
          message: `连接成功（模型回复：${res.reply ?? '好'}）`,
          latencyMs,
        });
      } else {
        setTestResult({ ok: false, message: res.error ?? '测试失败' });
      }
    } catch (err) {
      setTestResult({ ok: false, message: (err as Error).message });
    } finally {
      setTesting(false);
    }
  };

  const movedOriginWithMask = (() => {
    if (!rec.baseUrl || !rec.apiKey.startsWith('••••')) return false;
    const nextOrigin = originOf(rec.baseUrl);
    if (!nextOrigin) return false;
    const prevUrl = stored.endpoints[draft.activeProviderId]?.baseUrl;
    const prevOrigin = prevUrl ? originOf(prevUrl) : '';
    if (prevOrigin) return prevOrigin !== nextOrigin;
    // 自定义端点改地址会换 id：没有任何已存端点与新地址同源时，保存会清空密钥
    return !Object.values(stored.endpoints).some((ep) => originOf(ep.baseUrl) === nextOrigin);
  })();

  const selectorGroups = PRESET_GROUPS.map((g) => ({
    label: AI_PRESET_GROUP_LABEL[g],
    options: allVisible
      .filter((p) => p.group === g)
      .map((p) => ({
        value: p.providerKey,
        label: p.label,
      })),
  })).filter((g) => g.options.length > 0);

  const isCustomActive =
    draft.activeProviderId.startsWith('custom:') &&
    !AI_PRESETS.some((p) => presetMatchesUrl(p, rec.baseUrl));

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium text-zinc-200">{title}</div>
        {resources && (
          <div className="flex items-center gap-3 text-xs">
            {resources.docs && (
              <a
                href={resources.docs}
                target="_blank"
                rel="noreferrer"
                className="text-zinc-400 hover:text-zinc-200 inline-flex items-center gap-1"
              >
                <LinkOutlined /> 文档
              </a>
            )}
            {resources.apiKeyUrl && (
              <a
                href={resources.apiKeyUrl}
                target="_blank"
                rel="noreferrer"
                className="text-emerald-400 hover:text-emerald-300 inline-flex items-center gap-1"
              >
                <LinkOutlined /> 获取 Key
              </a>
            )}
          </div>
        )}
      </div>

      <div ref={providerSelectWrapRef} className="flex items-center gap-2">
        <Select
          id="minday-ai-provider-search"
          showSearch
          autoComplete="off"
          {...NO_AUTOFILL_DATA_ATTRS}
          placeholder={`搜索或选择全部服务商（共 ${allVisible.length} 家）`}
          className="flex-1 min-w-0"
          value={activePreset?.providerKey}
          options={selectorGroups}
          optionFilterProp="label"
          onChange={(key) => {
            const found = allVisible.find((p) => p.providerKey === key);
            if (found) pickPreset(found);
          }}
        />
        <Button type={isCustomActive ? 'primary' : 'dashed'} onClick={pickCustomBlank}>
          自定义
        </Button>
      </div>

      {/* 固定顺序的服务商芯片：点击不重排、不跳动 */}
      <div className="flex flex-wrap items-center gap-1.5">
        {shownPresets.map((p) => {
          const isPicked = Boolean(rec.baseUrl && presetMatchesUrl(p, rec.baseUrl));
          const hasStored = Boolean(findEndpointByBase(draft.endpoints, p)?.rec.apiKey);
          return (
            <Tag.CheckableTag
              key={p.providerKey}
              checked={isPicked}
              onChange={() => pickPreset(p)}
              className="!m-0 !px-2.5 !py-1 !rounded-lg !text-xs border border-zinc-800"
            >
              {p.label}
              {hasStored && !isPicked ? ' · 已配' : ''}
            </Tag.CheckableTag>
          );
        })}
        {allVisible.length > 8 && (
          <Button
            size="small"
            type="link"
            className="!px-1.5 !text-xs"
            onClick={() => setShowAllChips((v) => !v)}
          >
            {showAllChips ? '收起' : `展开全部（${allVisible.length} 家）`}
          </Button>
        )}
      </div>

      <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/35 p-3.5 space-y-3">
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="flex-1 min-w-0">
            <div className="mb-1 text-xs text-zinc-400">接口地址（Base URL 或完整端点）</div>
            <Input
              name="minday-ai-endpoint-url"
              inputMode="url"
              {...NO_AUTOFILL_INPUT_PROPS}
              placeholder="https://api.openai.com/v1"
              value={rec.baseUrl}
              onChange={(e) => handleBaseUrlChange(e.target.value)}
            />
          </div>
          <div className="shrink-0">
            <div className="mb-1 text-xs text-zinc-400">接口协议</div>
            <Radio.Group
              value={rec.protocol}
              onChange={(e) => handleProtocolChange(e.target.value as AiProtocol)}
              optionType="button"
              options={[
                { label: 'OpenAI 兼容', value: 'openai' },
                { label: 'Anthropic', value: 'anthropic' },
              ]}
            />
          </div>
        </div>

        {activePreset?.allEndpoints && activePreset.allEndpoints.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-500">区域/线路：</span>
            {activePreset.allEndpoints.map((ep) => {
              const activeRegion =
                sameEndpoint(rec.baseUrl, ep.url) || sameEndpoint(rec.baseUrl, ep.baseUrl);
              return (
                <Tag.CheckableTag
                  key={ep.url}
                  checked={activeRegion}
                  onChange={() => handleBaseUrlChange(ep.baseUrl)}
                  className="!m-0 !text-[11px] border border-zinc-800"
                >
                  {ep.label}
                </Tag.CheckableTag>
              );
            })}
          </div>
        )}

        {inDocker && isLoopbackUrl(rec.baseUrl) && (
          <Alert
            type="warning"
            showIcon
            title="检测到容器内使用本机回环地址"
            description={
              <div className="flex flex-wrap items-center justify-between gap-2 mt-1">
                <span className="text-xs">
                  Docker 容器内的 127.0.0.1 指向容器自身，请替换为宿主机网关地址。
                </span>
                <Button
                  size="small"
                  icon={<SwapOutlined />}
                  onClick={() => handleBaseUrlChange(toDockerHostUrl(rec.baseUrl))}
                >
                  替换为 host.docker.internal
                </Button>
              </div>
            }
          />
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <div className="mb-1 text-xs text-zinc-400">
              API Key{' '}
              {resources?.keyOptional || (rec.baseUrl && isPrivateOrLocalUrl(rec.baseUrl))
                ? '（该服务免密钥/可选）'
                : ''}
            </div>
            <SecretInput
              key={draft.activeProviderId}
              name="minday-ai-cfg"
              placeholder={
                resources?.keyOptional ? '本机服务可留空' : 'sk-...（未改动打码串将保留原密钥）'
              }
              value={rec.apiKey}
              onChange={(e) => updateCurrentEndpoint({ ...rec, apiKey: e.target.value })}
            />
          </div>
          <div>
            <div className="mb-1 text-xs text-zinc-400">模型 ID</div>
            <AutoComplete
              className="w-full"
              autoComplete="off"
              value={rec.model}
              options={modelOptions.map((m) => ({
                value: m.value,
                label: `${m.label} (${m.value})`,
              }))}
              filterOption={(input, option) => {
                const q = input.trim().toLowerCase();
                if (!q) return true;
                // 若当前输入框正好等于某项预置模型 ID，展开下拉时保留全部候选方便用户切换
                if (modelOptions.some((m) => m.value.toLowerCase() === q)) {
                  return true;
                }
                return (
                  String(option?.value ?? '').toLowerCase().includes(q) ||
                  String(option?.label ?? '').toLowerCase().includes(q)
                );
              }}
              onChange={handleModelChange}
            >
              <Input
                name="minday-ai-model"
                {...NO_AUTOFILL_INPUT_PROPS}
                placeholder="选择推荐模型或手填模型 ID"
              />
            </AutoComplete>
          </div>
        </div>

        {movedOriginWithMask && (
          <Alert
            type="info"
            showIcon
            title="接口域名已变更，请重新输入新接口的 API Key（旧密钥不会跨主机沿用）"
          />
        )}

        {thinkingSpec.supported && thinkingSpec.levels.length > 0 && (() => {
          const thinkingOptions = thinkingSpec.binary
            ? thinkingSpec.levels.reduce<Array<{ label: string; value: AiThinkingLevel }>>((acc, l) => {
                if (l === 'auto' || l === 'off') {
                  acc.push({ label: THINKING_LABEL[l], value: l });
                } else if (!acc.some((o) => o.value === 'medium')) {
                  acc.push({ label: '开启', value: 'medium' });
                }
                return acc;
              }, [])
            : thinkingSpec.levels.map((l) => ({
                label: THINKING_LABEL[l],
                value: l,
              }));
          const rawThinking = rec.thinking ?? thinkingSpec.defaultLevel;
          const selectedThinking =
            thinkingSpec.binary && rawThinking && rawThinking !== 'auto' && rawThinking !== 'off'
              ? 'medium'
              : rawThinking;
          return (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2">
              <div>
                <div className="text-xs text-zinc-300">推理思考强度</div>
                <div className="text-[11px] text-zinc-500">
                  {thinkingSpec.isCustomModel
                    ? '自定义模型默认「自动」（不传思考参数，跟随模型默认）；可按需手动切换'
                    : '后台整理默认优先关闭或最低档以保障响应速度'}
                </div>
              </div>
              <Radio.Group
                size="small"
                value={selectedThinking}
                onChange={(e) => handleThinkingChange(e.target.value as AiThinkingLevel)}
                optionType="button"
                options={thinkingOptions}
              />
            </div>
          );
        })()}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center gap-2">
            <Switch
              size="small"
              checked={draft.showCodingPlans}
              onChange={(checked) => onChange({ ...draft, showCodingPlans: checked })}
            />
            <span className="text-xs text-zinc-400">
              显示订阅套餐节点（部分厂商禁止非编码工具调用套餐端点）
            </span>
          </div>

          <Button
            size="small"
            icon={<ApiOutlined />}
            loading={testing}
            onClick={() => void handleTest()}
          >
            测试连接
          </Button>
        </div>

        {testResult && (
          <Alert
            type={testResult.ok ? 'success' : 'error'}
            showIcon
            icon={testResult.ok ? <CheckCircleOutlined /> : undefined}
            title={
              testResult.ok
                ? `${testResult.message}（${testResult.latencyMs} ms）`
                : testResult.message
            }
          />
        )}
      </div>
    </div>
  );
}
