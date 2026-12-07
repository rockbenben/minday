import { useState } from 'react';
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
  modelSuggestionsFor,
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

interface AiSettingsSectionProps {
  draft: AiConfigStore;
  stored: AiConfigStore;
  inDocker: boolean;
  onChange: (next: AiConfigStore) => void;
}

const PRESET_GROUPS: readonly AiPresetGroup[] = ['cloud', 'aggregator', 'local', 'coding'];
const THINKING_LABEL: Record<AiThinkingLevel, string> = {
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
  onChange,
}: AiSettingsSectionProps) {
  const [testing, setTesting] = useState(false);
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

  const configuredUrls = Object.values(draft.endpoints)
    .map((e) => e.baseUrl)
    .filter(Boolean);

  const topPresets = commonAiPresets(
    draft.showCodingPlans,
    rec.baseUrl || undefined,
    configuredUrls,
    10,
  );
  const allVisible = visibleAiPresets(draft.showCodingPlans, rec.baseUrl || undefined);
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
    const hit = findEndpointByBase(draft.endpoints, { url: trimmed, base: trimmed });
    if (hit && hit.id !== draft.activeProviderId) {
      onChange({ ...draft, activeProviderId: hit.id });
      setTestResult(null);
      return;
    }

    const synced = reconcileThinking(trimmed, rec.model, rec.thinking, true, rec.protocol);
    const nextEp: AiEndpoint = {
      protocol: rec.protocol,
      baseUrl: trimmed,
      apiKey: rec.apiKey,
      model: rec.model,
      ...synced,
    };

    if (draft.activeProviderId.startsWith('custom:')) {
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
    const synced = reconcileThinking(rec.baseUrl, model, rec.thinking, true, rec.protocol);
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
      const res = await api.testAi(draft.activeProviderId, rec);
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
    const prevUrl = stored.endpoints[draft.activeProviderId]?.baseUrl;
    if (!prevUrl || !rec.baseUrl) return false;
    const o1 = originOf(prevUrl);
    const o2 = originOf(rec.baseUrl);
    return Boolean(o1 && o2 && o1 !== o2 && rec.apiKey.startsWith('••••'));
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

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium text-zinc-200">
          AI 服务商（同步自 web-tools-by-ai 目录）
        </div>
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

      {/* 常用厂商芯片 */}
      <div className="flex flex-wrap gap-1.5">
        {topPresets.map((p) => {
          const isPicked = Boolean(rec.baseUrl && sameEndpoint(rec.baseUrl, p.url));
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
        <Tag.CheckableTag
          checked={draft.activeProviderId.startsWith('custom:') && !AI_PRESETS.some((p) => sameEndpoint(p.url, rec.baseUrl))}
          onChange={pickCustomBlank}
          className="!m-0 !px-2.5 !py-1 !rounded-lg !text-xs border border-zinc-800"
        >
          自定义端点
        </Tag.CheckableTag>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <div className="mb-1 text-xs text-zinc-400">更多厂商目录</div>
          <Select
            showSearch
            placeholder="从全量目录快速切换..."
            className="w-full"
            value={
              allVisible.find((p) => sameEndpoint(p.url, rec.baseUrl))?.providerKey
            }
            options={selectorGroups}
            optionFilterProp="label"
            onChange={(key) => {
              const found = allVisible.find((p) => p.providerKey === key);
              if (found) pickPreset(found);
            }}
          />
        </div>
        <div>
          <div className="mb-1 text-xs text-zinc-400">接口协议</div>
          <Radio.Group
            className="w-full"
            value={rec.protocol}
            onChange={(e) => handleProtocolChange(e.target.value as AiProtocol)}
            optionType="button"
            options={[
              { label: 'OpenAI 兼容', value: 'openai' },
              { label: 'Anthropic 原生', value: 'anthropic' },
            ]}
          />
        </div>
      </div>

      <div>
        <div className="mb-1 text-xs text-zinc-400">接口地址（Base URL 或完整端点）</div>
        <Input
          placeholder="https://api.openai.com/v1"
          value={rec.baseUrl}
          onChange={(e) => handleBaseUrlChange(e.target.value)}
        />
      </div>

      {inDocker && isLoopbackUrl(rec.baseUrl) && (
        <Alert
          type="warning"
          showIcon
          message="检测到容器内使用本机回环地址"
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
            API Key {resources?.keyOptional || (rec.baseUrl && isLoopbackUrl(rec.baseUrl)) ? '（该服务免密钥/可选）' : ''}
          </div>
          <Input.Password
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
            value={rec.model}
            options={modelOptions.map((m) => ({
              value: m.value,
              label: `${m.label} (${m.value})`,
            }))}
            filterOption={(input, option) =>
              String(option?.value ?? '').toLowerCase().includes(input.toLowerCase()) ||
              String(option?.label ?? '').toLowerCase().includes(input.toLowerCase())
            }
            onChange={handleModelChange}
            placeholder="选择目录推荐模型或手填模型 ID"
          />
        </div>
      </div>

      {movedOriginWithMask && (
        <Alert
          type="info"
          showIcon
          message="接口域名已变更，请重新输入新接口的 API Key（旧密钥不会跨主机沿用）"
        />
      )}

      {thinkingSpec.supported && thinkingSpec.levels.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2">
          <div>
            <div className="text-xs text-zinc-300">推理思考强度</div>
            <div className="text-[11px] text-zinc-500">
              后台整理默认优先关闭或最低档以保障响应速度
            </div>
          </div>
          <Radio.Group
            size="small"
            value={rec.thinking ?? thinkingSpec.defaultLevel}
            onChange={(e) => handleThinkingChange(e.target.value as AiThinkingLevel)}
            optionType="button"
            options={thinkingSpec.levels.map((l) => ({
              label: THINKING_LABEL[l],
              value: l,
            }))}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Switch
            size="small"
            checked={draft.showCodingPlans}
            onChange={(checked) => onChange({ ...draft, showCodingPlans: checked })}
          />
          <span className="text-xs text-zinc-400">
            显示订阅套餐节点（注意：部分厂商禁止非编码工具调用套餐端点）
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
          message={
            testResult.ok
              ? `${testResult.message}（${testResult.latencyMs} ms）`
              : testResult.message
          }
        />
      )}
    </div>
  );
}
