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

describe('OpenCode Go sessionHeader handling', () => {
  it('sends x-opencode-session and user-agent for callLlm and testAiConnection, and omits for other providers', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: '好' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const goEndpoint: AiEndpoint = {
      protocol: 'openai',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'sk-go-test',
      model: 'mimo-v2.6-flash',
    };

    await callLlm(goEndpoint, [{ role: 'user', content: 'hi' }], {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await testAiConnection(
      { ...goEndpoint, baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions' },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    await callLlm(goEndpoint, [{ role: 'user', content: 'hi' }], {
      fetchFn: fetchMock as unknown as typeof fetch,
      sessionId: 'sess-explicit-1',
    });
    await callLlm(
      { ...goEndpoint, baseUrl: 'https://opencode.ai/zen/v1' },
      [{ role: 'user', content: 'hi' }],
      { fetchFn: fetchMock as unknown as typeof fetch },
    );

    const headersAt = (i: number) =>
      (fetchMock.mock.calls[i] as unknown as [string, RequestInit])[1].headers as Record<string, string>;

    expect(headersAt(0)['x-opencode-session']).toBeTruthy();
    expect(headersAt(0)['user-agent']).toBe('minday/1.0');
    expect(headersAt(1)['x-opencode-session']).toBeTruthy();
    expect(headersAt(1)['user-agent']).toBe('minday/1.0');
    expect(headersAt(0)['x-opencode-session']).not.toBe(headersAt(1)['x-opencode-session']);
    expect(headersAt(2)['x-opencode-session']).toBe('sess-explicit-1');
    expect(headersAt(3)['x-opencode-session']).toBeUndefined();
    expect(headersAt(3)['user-agent']).toBe('minday/1.0');
  });
});

describe('callLlm transient retry and error formatting', () => {
  const endpoint: AiEndpoint = {
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-123',
    model: 'gpt-4o-mini',
  };

  it('automatically retries once on transient HTTP 502 and succeeds on attempt 2', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            type: 'about:blank',
            title: 'Bad Gateway',
            status: 502,
            detail: 'Upstream request failed.',
          }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'retry ok' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const reply = await callLlm(endpoint, [{ role: 'user', content: 'hi' }], {
      fetchFn: fetchMock as unknown as typeof fetch,
      retryDelayMs: 5,
    });
    expect(reply).toBe('retry ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('formats RFC 7807 error JSON cleanly after exhausting retries', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          type: 'about:blank',
          title: 'Bad Gateway',
          status: 502,
          detail: 'Upstream request failed.',
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      ),
    );

    await expect(
      callLlm(endpoint, [{ role: 'user', content: 'hi' }], {
        fetchFn: fetchMock as unknown as typeof fetch,
        retryDelayMs: 5,
      }),
    ).rejects.toThrow('服务商暂时故障（HTTP 502）：Bad Gateway · Upstream request failed.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry non-retryable HTTP 401 errors', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: { message: 'Invalid API key' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    );

    await expect(
      callLlm(endpoint, [{ role: 'user', content: 'hi' }], {
        fetchFn: fetchMock as unknown as typeof fetch,
        retryDelayMs: 5,
      }),
    ).rejects.toThrow('密钥被拒绝（HTTP 401）：Invalid API key');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps testAiConnection single-attempt without auto-retry on 502', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ title: 'Bad Gateway', detail: 'Upstream request failed.' }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      ),
    );

    const res = await testAiConnection(endpoint, {
      fetchFn: fetchMock as unknown as typeof fetch,
      retryDelayMs: 5,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe('服务商暂时故障（HTTP 502）：Bad Gateway · Upstream request failed.');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
