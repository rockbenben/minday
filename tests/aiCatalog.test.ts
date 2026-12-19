import { describe, expect, it } from 'vitest';
import {
  AI_PRESETS,
  commonAiPresets,
  endpointResourcesFor,
  findEndpointByBase,
  findMatchingPreset,
  modelSuggestionsFor,
  sameEndpoint,
  toDockerHostUrl,
  visibleAiPresets,
} from '../src/shared/aiCatalog.js';

describe('aiCatalog adapter', () => {
  it('hides opt-in presets except an active saved one; custom URLs do not reorder chips', () => {
    expect(visibleAiPresets(false)).toEqual(AI_PRESETS.filter((p) => !p.hidden));
    for (const hidden of AI_PRESETS.filter((p) => p.hidden)) {
      expect(visibleAiPresets(false, hidden.url, hidden.protocol)).toContain(hidden);
    }
    expect(commonAiPresets(false, 'https://custom.invalid/v1', 5))
      .toEqual(commonAiPresets(false, undefined, 5));
  });

  it('matches resources, models and saved legacy endpoints through the same scoped lookup', () => {
    const legacy = 'https://opencode.ai/zen/go/v1';
    const go = findMatchingPreset(legacy, 'openai')!;
    expect(go.providerKey).toBe('opencodeGo');
    expect(findMatchingPreset(legacy, 'anthropic')).toBeUndefined();
    expect(modelSuggestionsFor(legacy, 'anthropic')).toEqual([]);
    expect(findMatchingPreset('https://opencode.ai/zen/GO/v1', 'openai')).toBeUndefined();
    const saved = { protocol: 'openai', baseUrl: legacy, apiKey: 'stored-key', model: 'manual-id' } as const;
    expect(findEndpointByBase({ 'historical-id': saved }, go)).toEqual({ id: 'historical-id', rec: saved });
    expect(findEndpointByBase({ 'historical-id': saved }, { url: legacy, protocol: 'anthropic' })).toBeUndefined();
  });

  it('fits Docker shorthand to local presets but does not change a custom path or query', () => {
    const url = 'http://host.docker.internal:11434/v1/chat/completions';
    expect(findMatchingPreset(url, 'openai')?.label).toContain('Ollama');
    expect(endpointResourcesFor(url, 'openai')?.docs).toBeTruthy();
    expect(endpointResourcesFor(url, 'anthropic')).toBeUndefined();
    expect(sameEndpoint('https://gateway.invalid/Team/v1', 'https://gateway.invalid/team/v1')).toBe(false);
    expect(sameEndpoint('https://gateway.invalid/v1?project=one', 'https://gateway.invalid/v1?project=two')).toBe(false);
    expect(sameEndpoint('https://GATEWAY.invalid/Team/v1/', 'https://gateway.invalid/Team/v1/chat/completions')).toBe(true);
  });

  it('rewrites loopback URLs to host.docker.internal cleanly', () => {
    expect(toDockerHostUrl('http://127.0.0.1:11434/v1')).toBe('http://host.docker.internal:11434/v1');
    expect(toDockerHostUrl('http://localhost:1234/v1/chat/completions')).toBe(
      'http://host.docker.internal:1234/v1/chat/completions',
    );
    expect(toDockerHostUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1');
  });
});
