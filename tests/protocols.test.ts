import { describe, expect, it, vi } from 'vitest';
import { callLlm, testAiConnection } from '../src/server/ai/protocols.js';
import type { AiEndpoint } from '../src/shared/types.js';
import { getSystemActiveAiEndpoint } from '../src/server/ai/settings.js';
import { openDb, setSetting, getSetting } from '../src/server/db.js';

function mockAnthropicFetch(reply = '好') {
  return vi.fn(async () =>
    new Response(
      JSON.stringify({ content: [{ type: 'text', text: reply }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
}

describe('OpenRouter Gemini model pass-through', () => {
  it.each([
    ['google/gemini-helium', 'off', { effort: 'minimal' }],
    ['google/gemini-helium', 'low', { effort: 'low' }],
    ['google/gemini-4-hydrogen', 'auto', undefined],
  ] as const)('sends %s unchanged at %s', async (model, thinking, reasoning) => {
    const fetchFn = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) =>
      Response.json({ choices: [{ message: { content: 'ok' } }] }),
    );
    await expect(callLlm({
      protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key', model, thinking,
    }, [{ role: 'user', content: 'hi' }], { fetchFn })).resolves.toBe('ok');
    const body = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body));
    expect(body.model).toBe(model);
    expect(body.reasoning).toEqual(reasoning);
  });
});

describe('Anthropic thinking max_tokens handling', () => {
  it('does not replay removed budget fields from historically stored Claude settings', async () => {
    const fetchMock = mockAnthropicFetch('ok');
    const endpoint: AiEndpoint = {
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-6',
      thinking: 'high',
      thinkingParams: { thinking: { type: 'enabled', budget_tokens: 12000 } },
    };
    const res = await callLlm(endpoint, [{ role: 'user', content: 'hi' }], {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(res).toBe('ok');
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.model).toBe('claude-sonnet-4-6');
    expect(body.thinking).toBeUndefined();
    expect(body.max_tokens).toBe(4096);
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

describe('persisted provider configuration after catalog upgrade', () => {
  it.each([
    ['https://opencode.ai/zen/go/v1', 'https://opencode.ai/zen/go/v1/chat/completions', true],
    ['https://opencode.ai/inference/go/openai/v1', 'https://opencode.ai/inference/go/openai/v1/chat/completions', true],
    ['https://opencode.ai/zen/v1', 'https://opencode.ai/zen/v1/chat/completions', false],
  ])('preserves the saved Go/Console address and selects the matching session contract: %s', async (saved, target, sendsSession) => {
    const db = openDb(':memory:');
    try {
      const model = 'deepseek-v4.1-flash';
      const inputJson = JSON.stringify({
        activeProviderId: 'saved-provider', endpoints: { 'saved-provider': {
          protocol: 'openai', baseUrl: saved, apiKey: 'test-key',
          model, thinking: 'max', thinkingParams: { thinking: { type: 'disabled' } },
        } },
      });
      setSetting(db, 'ai_config', inputJson);
      const fetchFn = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ choices: [{ message: { content: 'ok' } }] }),
      );
      await expect(callLlm(getSystemActiveAiEndpoint(db)!, [{ role: 'user', content: 'hi' }],
        { fetchFn, sessionId: 'existing-session' })).resolves.toBe('ok');
      const [url, init] = fetchFn.mock.calls[0]!;
      expect(url).toBe(target);
      expect(new Headers(init?.headers).get('x-opencode-session')).toBe(sendsSession ? 'existing-session' : null);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key');
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ model, reasoning_effort: 'max' });
      expect(body).not.toHaveProperty('thinking');
      expect(getSetting(db, 'ai_config')).toBe(inputJson);
    } finally {
      db.close();
    }
  });

  it('keeps an explicit custom gateway request free of catalog-derived or stale reasoning parameters', async () => {
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ choices: [{ message: { content: 'ok' } }] }),
    );
    await expect(callLlm({
      protocol: 'openai', baseUrl: 'https://proxy.invalid/v1', apiKey: 'test-key',
      model: 'gpt-6-luna', thinking: 'off', thinkingParams: { reasoning_effort: 'none' },
    }, [{ role: 'user', content: 'hi' }], { fetchFn })).resolves.toBe('ok');
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://proxy.invalid/v1/chat/completions');
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('reasoning_effort');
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
