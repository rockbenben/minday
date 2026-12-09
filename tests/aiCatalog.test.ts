import { describe, expect, it } from 'vitest';
import {
  AI_PRESETS,
  commonAiPresets,
  presetMatchesUrl,
  reconcileThinking,
  resolveThinkingSpec,
  toDockerHostUrl,
  visibleAiPresets,
} from '../src/shared/aiCatalog.js';

describe('aiCatalog adapter', () => {
  it('places Google AI Studio first, exposes full catalog, and filters hidden presets by default', () => {
    expect(AI_PRESETS[0]?.providerKey).toBe('gemini-openai');
    expect(AI_PRESETS.some((p) => p.protocol === 'anthropic')).toBe(true);
    expect(AI_PRESETS.some((p) => p.providerKey === 'openrouter')).toBe(true);
    expect(AI_PRESETS.some((p) => p.providerKey === 'siliconflow')).toBe(true);
    expect(AI_PRESETS.some((p) => p.label.includes('Ollama'))).toBe(true);

    const normal = visibleAiPresets(false);
    expect(normal.length).toBeGreaterThanOrEqual(30);
    expect(normal.some((p) => p.hidden)).toBe(false);

    const all = visibleAiPresets(true);
    expect(all.some((p) => p.hidden)).toBe(true);

    const hiddenPreset = all.find((p) => p.hidden)!;
    const keptWhenSelected = visibleAiPresets(false, hiddenPreset.url);
    expect(keptWhenSelected.some((p) => p.providerKey === hiddenPreset.providerKey)).toBe(true);
  });

  it('keeps commonAiPresets chip order strictly stable when switching currentUrl and matches regional endpoints', () => {
    const first = commonAiPresets(false, 'https://generativelanguage.googleapis.com/v1beta/openai', [], 14);
    const second = commonAiPresets(false, 'https://api.deepseek.com/v1', [], 14);
    expect(first.map((p) => p.providerKey)).toEqual(second.map((p) => p.providerKey));

    const qwen = AI_PRESETS.find((p) => p.providerKey === 'qwen')!;
    expect(qwen.allEndpoints?.length).toBeGreaterThan(1);
    expect(presetMatchesUrl(qwen, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(true);
  });

  it('defaults background thinking to off when disableable, and low when cannot disable', () => {
    const qwen = reconcileThinking(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'qwen3.8-flash',
      undefined,
      true,
      'openai',
    );
    expect(qwen.thinking).toBe('off');
    expect(qwen.thinkingParams).toEqual({ enable_thinking: false });

    const gemini = reconcileThinking(
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'gemini-4-hydrogen',
      undefined,
      true,
      'openai',
    );
    expect(gemini.thinking).toBe('low');
    expect(gemini.thinkingParams).toEqual({ reasoning_effort: 'low' });

    const opusSpec = resolveThinkingSpec(
      'https://api.anthropic.com/v1',
      'claude-opus-5-5',
      'anthropic',
    );
    expect(opusSpec.canDisable).toBe(false);
    expect(opusSpec.defaultLevel).toBe('low');

    for (const mmModel of ['MiniMax-M3.1-Flash', 'MiniMax-M4']) {
      const mmSpec = resolveThinkingSpec('https://api.minimax.cn/v1', mmModel, 'openai');
      expect(mmSpec.canDisable).toBe(false);
      expect(mmSpec.defaultLevel).toBe('low');
      const mm = reconcileThinking('https://api.minimax.cn/v1', mmModel, undefined, true, 'openai');
      expect(mm.thinking).toBe('low');
      expect(mm.thinkingParams).toEqual({ thinking: { type: 'adaptive' }, reasoning_effort: 'low' });
    }
  });

  it('defaults unlisted custom models to auto without thinkingParams, and distinguishes real vs fake off', () => {
    for (const [url, model, protocol, offParams] of [
      ['https://api.openai.com/v1', 'gpt-9-custom', 'openai', { reasoning_effort: 'none' }],
      ['https://openrouter.ai/api/v1', 'vendor/new-model', 'openai', { reasoning: { enabled: false } }],
      ['https://api.anthropic.com/v1', 'claude-opus-5-20990101', 'anthropic', { thinking: { type: 'disabled' } }],
    ] as const) {
      const spec = resolveThinkingSpec(url, model, protocol);
      expect(spec.isCustomModel).toBe(true);
      expect(spec.canDisable).toBe(true);
      expect(spec.defaultLevel).toBe('auto');
      expect(spec.levels[0]).toBe('auto');
      expect(spec.levels).toContain('off');

      const autoRes = reconcileThinking(url, model, undefined, true, protocol);
      expect(autoRes.thinking).toBe('auto');
      expect(autoRes.thinkingParams).toBeUndefined();

      const offRes = reconcileThinking(url, model, 'off', true, protocol);
      expect(offRes.thinking).toBe('off');
      expect(offRes.thinkingParams).toEqual(offParams);
    }

    // MiniMax / Zhipu 等强制思考兜底服务商：手填默认 auto，且不渲染假的「关闭」选项
    for (const [url, model, lowParams] of [
      ['https://api.minimax.cn/v1', 'MiniMax-M5-preview', { thinking: { type: 'adaptive' }, reasoning_effort: 'low' }],
      ['https://open.bigmodel.cn/api/paas/v4', 'glm-5.9-custom', { thinking: { type: 'enabled' }, reasoning_effort: 'low' }],
    ] as const) {
      const spec = resolveThinkingSpec(url, model, 'openai');
      expect(spec.isCustomModel).toBe(true);
      expect(spec.canDisable).toBe(false);
      expect(spec.defaultLevel).toBe('auto');
      expect(spec.levels).not.toContain('off');
      expect(reconcileThinking(url, model, undefined, true, 'openai')).toEqual({ thinking: 'auto' });
      expect(reconcileThinking(url, model, 'off', true, 'openai')).toEqual({
        thinking: 'low',
        thinkingParams: lowParams,
      });
    }

    // 存量 'auto' 落到在册模型时归一为后台默认档
    const listedAuto = reconcileThinking(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'qwen3.8-flash',
      'auto',
      true,
      'openai',
    );
    expect(listedAuto.thinking).toBe('off');
    expect(listedAuto.thinkingParams).toEqual({ enable_thinking: false });

    // 二元思考服务商（DeepSeek）无论在册或手填均保持 binary=true
    expect(resolveThinkingSpec('https://api.deepseek.com', 'deepseek-flash', 'openai').binary).toBe(true);
    expect(resolveThinkingSpec('https://api.deepseek.com', 'deepseek-custom', 'openai').binary).toBe(true);
  });

  it('rewrites loopback URLs to host.docker.internal cleanly', () => {
    expect(toDockerHostUrl('http://127.0.0.1:11434/v1')).toBe('http://host.docker.internal:11434/v1');
    expect(toDockerHostUrl('http://localhost:1234/v1/chat/completions')).toBe(
      'http://host.docker.internal:1234/v1/chat/completions',
    );
    expect(toDockerHostUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1');
  });
});
