import { describe, expect, it, vi } from 'vitest';
import { callLlm, testAiConnection } from '../src/server/ai/protocols.js';
import type { AiEndpoint } from '../src/shared/types.js';

function mockAnthropicFetch(reply = '好') {
  return vi.fn(async () =>
    new Response(
      JSON.stringify({ content: [{ type: 'text', text: reply }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
}

describe('Anthropic thinking max_tokens handling', () => {
  it('raises max_tokens above budget_tokens when budget-based Claude thinking is enabled', async () => {
    const fetchMock = mockAnthropicFetch('ok');
    const endpoint: AiEndpoint = {
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-6',
      thinking: 'high',
    };
    const res = await callLlm(endpoint, [{ role: 'user', content: 'hi' }], {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(res).toBe('ok');
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 12000 });
    expect(body.max_tokens).toBe(16384);
    expect(body.max_tokens).toBeGreaterThan(body.thinking.budget_tokens);
  });

  it('raises max_tokens on testAiConnection for always-on Claude models even when thinking is off', async () => {
    const fetchMock = mockAnthropicFetch('好');
    const endpoint: AiEndpoint = {
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      model: 'claude-opus-5-5',
      thinking: 'off',
    };
    const res = await testAiConnection(endpoint, { fetchFn: fetchMock as unknown as typeof fetch });
    expect(res).toEqual({ ok: true, reply: '好' });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(body.max_tokens).toBe(16384);
  });

  it('keeps explicit max_tokens for testAiConnection when Claude thinking is explicitly disabled', async () => {
    const fetchMock = mockAnthropicFetch('好');
    const endpoint: AiEndpoint = {
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      model: 'claude-haiku-5-5',
      thinking: 'off',
    };
    const res = await testAiConnection(endpoint, { fetchFn: fetchMock as unknown as typeof fetch });
    expect(res).toEqual({ ok: true, reply: '好' });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.max_tokens).toBe(32);
  });

  it('raises max_tokens and omits thinking parameters for custom Claude models on auto', async () => {
    const fetchMock = mockAnthropicFetch('ok');
    const endpoint: AiEndpoint = {
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      model: 'claude-custom-preview',
      thinking: 'auto',
    };
    await callLlm(endpoint, [{ role: 'user', content: 'hi' }], {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.thinking).toBeUndefined();
    expect(body.max_tokens).toBe(16384);
  });
});
