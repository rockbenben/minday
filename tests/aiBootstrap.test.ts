import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogProvider } from '../src/shared/providerCatalog.generated.js';
import type { AiConfigStore } from '../src/shared/types.js';

function product(key: string, protocol: string, hidden = false): CatalogProvider {
  const baseUrl = 'https://' + key + '.invalid/v1';
  return {
    key, label: key, category: 'llm', protocol, hidden: hidden || undefined,
    canDisableThinking: true, directBlocked: false, defaultModel: 'fixture-model',
    endpoints: [{ label: key, baseUrl, url: baseUrl + '/chat/completions' }],
    models: [{ id: 'fixture-model', name: 'Fixture' }],
  };
}

async function bootstrap(catalog: readonly CatalogProvider[], env: NodeJS.ProcessEnv = {}) {
  vi.resetModules();
  vi.doMock('../src/shared/providerCatalog.generated.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/shared/providerCatalog.generated.js')>()),
    PROVIDER_CATALOG: catalog,
    findProvider: (key: string) => catalog.find((p) => p.key === key),
  }));
  const { ensureBootstrapSettings, getSetting, openDb } = await import('../src/server/db.js');
  const db = openDb(':memory:');
  try {
    ensureBootstrapSettings(db, env);
    return JSON.parse(getSetting(db, 'ai_config') ?? 'null') as AiConfigStore;
  } finally {
    db.close();
  }
}

afterEach(() => {
  vi.doUnmock('../src/shared/providerCatalog.generated.js');
  vi.resetModules();
});

describe('AI startup with an optional Google compatibility preset', () => {
  it('keeps Google first when that row is usable', async () => {
    const store = await bootstrap([product('other', 'anthropic'), product('gemini-openai', 'openai')]);
    expect(store.activeProviderId).toBe('gemini-openai');
    expect(store.endpoints['gemini-openai']?.protocol).toBe('openai');
  });

  it('falls back to the first visible supported provider when Google is missing', async () => {
    const store = await bootstrap([product('opt-in', 'openai', true), product('native-gemini', 'gemini'), product('other', 'anthropic')], {
      AI_MODEL: 'saved-model', AI_API_KEY: 'fixture-key',
    });
    expect(store.activeProviderId).toBe('other');
    expect(store.endpoints.other).toMatchObject({ protocol: 'anthropic', model: 'saved-model', apiKey: 'fixture-key' });
  });

  it('does not seed an opt-in or incompatible provider when no default exists', async () => {
    const store = await bootstrap([product('gemini-openai', 'gemini'), product('opt-in', 'openai', true)], { AI_API_KEY: 'fixture-key' });
    expect(store).toEqual({ activeProviderId: '', showCodingPlans: false, endpoints: {} });
  });

  it('keeps an explicitly configured gateway usable even with an empty catalog', async () => {
    const store = await bootstrap([], {
      AI_BASE_URL: 'https://private.example.test/V1', AI_MODEL: 'saved-model', AI_API_KEY: 'fixture-key',
    });
    expect(store.endpoints[store.activeProviderId]).toEqual({
      protocol: 'openai', baseUrl: 'https://private.example.test/V1', model: 'saved-model', apiKey: 'fixture-key',
    });
  });
});

it('rebuilds a saved binary selection from the current contract rather than replaying cached JSON', async () => {
  vi.resetModules();
  const provider = product('test-binary', 'openai');
  vi.doMock('../src/shared/providerCatalog.generated.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/shared/providerCatalog.generated.js')>()),
    findCatalogProviderByEndpoint: () => provider,
    findCatalogThinkingPolicy: () => ({ thinkingWire: {
      off: { enable_thinking: false }, on: { enable_thinking: true },
    } }),
  }));
  const { callLlm } = await import('../src/server/ai/protocols.js');
  const fetchFn = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ choices: [{ message: { content: 'ok' } }] }));
  await expect(callLlm({
    protocol: 'openai', baseUrl: provider.endpoints[0]!.baseUrl, model: 'fixture-model', apiKey: 'fixture-key',
    thinking: 'medium', thinkingParams: { reasoning_effort: 'old-value' },
  }, [{ role: 'user', content: 'hi' }], { fetchFn })).resolves.toBe('ok');
  expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({
    enable_thinking: true,
    model: 'fixture-model',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
});
