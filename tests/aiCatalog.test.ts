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
  });

  it('rewrites loopback URLs to host.docker.internal cleanly', () => {
    expect(toDockerHostUrl('http://127.0.0.1:11434/v1')).toBe('http://host.docker.internal:11434/v1');
    expect(toDockerHostUrl('http://localhost:1234/v1/chat/completions')).toBe(
      'http://host.docker.internal:1234/v1/chat/completions',
    );
    expect(toDockerHostUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1');
  });
});
