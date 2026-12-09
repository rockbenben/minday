import { describe, expect, it } from 'vitest';
import { dispatchOptionalPush } from '../src/server/push.js';

describe('optional push hooks', () => {
  it('keeps each channel body clean and attaches an abort signal to every request', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: unknown, init: unknown) => {
      calls.push({ url: String(url), init: init as RequestInit });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const outcome = await dispatchOptionalPush(
      {
        barkUrl: 'https://bark.example/key',
        webhookUrl: 'https://hook.example/x',
        telegramBotToken: '123:abc',
        telegramChatId: '42',
      },
      'morning',
      '今天先做一件事',
      fetchFn,
    );

    expect(outcome.pushed).toBe(true);
    expect(outcome.errors).toEqual([]);
    expect(calls).toHaveLength(3);

    for (const call of calls) {
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
      expect(body.signal).toBeUndefined();
    }

    const titled = calls.filter((call) => !call.url.includes('api.telegram.org'));
    expect(titled).toHaveLength(2);
    for (const call of titled) {
      expect(JSON.parse(String(call.init.body)).title).toContain('minday');
    }

    const telegram = calls.find((call) => call.url.includes('api.telegram.org'));
    expect(telegram).toBeTruthy();
    expect(JSON.parse(String(telegram!.init.body))).toMatchObject({ chat_id: '42' });
  });

  it('reports per-channel failures without rejecting', async () => {
    const fetchFn = (async () => new Response('nope', { status: 500 })) as typeof fetch;
    const outcome = await dispatchOptionalPush(
      { barkUrl: 'https://bark.example/key', webhookUrl: '', telegramBotToken: '', telegramChatId: '' },
      'evening',
      '晚间汇总',
      fetchFn,
    );
    expect(outcome.pushed).toBe(false);
    expect(outcome.errors[0]).toContain('Bark: Bark HTTP 500');
  });
});
