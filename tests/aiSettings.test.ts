import { describe, expect, it } from 'vitest';
import {
  configProblem,
  maskExternalAgentConfigForClient,
  maskKey,
  mergeEndpoint,
  mergeExternalAgentConfig,
} from '../src/server/ai/settings.js';

describe('AI settings masking and validation', () => {
  it('masks keys while keeping last 4 chars for recognizable keys', () => {
    expect(maskKey('')).toBe('');
    expect(maskKey('short')).toBe('••••');
    expect(maskKey('sk-1234567890abcd')).toBe('••••abcd');
  });

  it('preserves stored key when masked on same origin, and clears on origin change or orphan mask', () => {
    const stored = {
      protocol: 'openai' as const,
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-real-secret-9876',
      model: 'deepseek-chat',
    };

    const sameHost = mergeEndpoint(
      {
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com/v2',
        apiKey: '••••9876',
        model: 'deepseek-chat',
      },
      stored,
    );
    expect(sameHost.apiKey).toBe('sk-real-secret-9876');

    const changedHost = mergeEndpoint(
      {
        protocol: 'openai',
        baseUrl: 'https://evil.example.com/v1',
        apiKey: '••••9876',
        model: 'deepseek-chat',
      },
      stored,
    );
    expect(changedHost.apiKey).toBe('');

    const orphanMask = mergeEndpoint(
      {
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: '••••9876',
        model: 'deepseek-chat',
      },
      undefined,
    );
    expect(orphanMask.apiKey).toBe('');
  });

  it('rejects non-ASCII characters in API keys and allows optional key for local hosts', () => {
    expect(
      configProblem({
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-abc中文',
        model: 'deepseek-chat',
      }),
    ).toContain('中文');

    expect(
      configProblem({
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        model: 'qwen2.5:7b',
      }),
    ).toBeNull();

    expect(
      configProblem({
        protocol: 'openai',
        baseUrl: 'http://192.168.1.10:11434/v1',
        apiKey: '',
        model: 'qwen2.5:7b',
      }),
    ).toBeNull();

    expect(
      configProblem({
        protocol: 'openai',
        baseUrl: 'http://10.0.0.8:8000/v1',
        apiKey: '',
        model: 'local-model',
      }),
    ).toBeNull();

    expect(
      configProblem({
        protocol: 'openai',
        baseUrl: 'http://ollama.local:11434/v1',
        apiKey: '',
        model: 'qwen2.5:7b',
      }),
    ).toBeNull();
  });

  it('masks externalAgentConfig webhookSecret and clears secret on origin change', () => {
    const stored = {
      webhookUrl: 'http://192.168.1.50:18789/hooks/minday',
      webhookSecret: 'super-secret-token-1234',
      publicUrl: 'http://192.168.1.20:3000',
    };
    const masked = maskExternalAgentConfigForClient(stored);
    expect(masked.webhookSecret).toBe('••••1234');

    const sameOrigin = mergeExternalAgentConfig(
      {
        webhookUrl: 'http://192.168.1.50:18789/hooks/v2',
        webhookSecret: '••••1234',
        publicUrl: 'http://192.168.1.20:3000/',
      },
      stored,
    );
    expect(sameOrigin.webhookSecret).toBe('super-secret-token-1234');
    expect(sameOrigin.publicUrl).toBe('http://192.168.1.20:3000');

    const movedOrigin = mergeExternalAgentConfig(
      {
        webhookUrl: 'http://evil.example.com/hook',
        webhookSecret: '••••1234',
      },
      stored,
    );
    expect(movedOrigin.webhookSecret).toBe('');
  });
});
