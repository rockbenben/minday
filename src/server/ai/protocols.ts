import { randomUUID } from 'node:crypto';
import { isLoopbackUrl, reconcileThinking, resolveThinkingSpec, sessionHeaderFor } from '../../shared/aiCatalog.js';
import type { AiEndpoint } from '../../shared/types.js';
import { configProblem } from './settings.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type FetchFn = typeof fetch;

export class LlmCallError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'LlmCallError';
    this.retryable = retryable;
  }
}

export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    for (const k of ['key', 'api_key', 'api-key', 'token']) {
      if (u.searchParams.has(k)) u.searchParams.set(k, '***');
    }
    return u.toString();
  } catch {
    return raw.replace(/([?&](?:key|api_key|api-key|token)=)[^&]*/gi, '$1***');
  }
}

export function chatUrl(baseUrl: string): string {
  const u = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(u)) return u;
  const path = u.replace(/^https?:\/\/[^/]+/i, '');
  return path === '' ? `${u}/v1/chat/completions` : `${u}/chat/completions`;
}

export function messagesUrl(baseUrl: string): string {
  const u = baseUrl.trim().replace(/\/+$/, '');
  if (/\/messages$/i.test(u)) return u;
  const path = u.replace(/^https?:\/\/[^/]+/i, '');
  return path === '' ? `${u}/v1/messages` : `${u}/messages`;
}

function resolveThinkingBody(endpoint: AiEndpoint): Record<string, unknown> {
  if (endpoint.thinking === 'auto') {
    return {};
  }
  if (endpoint.thinkingParams && Object.keys(endpoint.thinkingParams).length > 0) {
    return endpoint.thinkingParams;
  }
  const reconciled = reconcileThinking(
    endpoint.baseUrl,
    endpoint.model,
    endpoint.thinking,
    true,
    endpoint.protocol,
  );
  return reconciled.thinkingParams ?? {};
}

function anthropicMaxTokens(
  endpoint: AiEndpoint,
  thinking: Record<string, unknown>,
  requested: number,
): number {
  const thinkingObj = thinking.thinking as { type?: unknown; budget_tokens?: unknown } | undefined;
  const spec =
    thinkingObj?.type !== 'disabled'
      ? resolveThinkingSpec(endpoint.baseUrl, endpoint.model, 'anthropic')
      : undefined;
  const mayThink =
    typeof thinkingObj?.budget_tokens === 'number' ||
    thinkingObj?.type === 'adaptive' ||
    thinkingObj?.type === 'enabled' ||
    thinkingObj?.type === 'between_tools' ||
    endpoint.thinking === 'auto' ||
    Boolean(spec?.supported && !spec.canDisable);
  if (!mayThink) return requested;
  const budgetFloor =
    typeof thinkingObj?.budget_tokens === 'number' ? thinkingObj.budget_tokens + 4096 : 0;
  return Math.max(requested, 16384, budgetFloor);
}

function extractOpenAiContent(data: Record<string, unknown>): string {
  const choices = data.choices as Array<{ message?: { content?: unknown } }> | undefined;
  const content = choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

function extractAnthropicContent(data: Record<string, unknown>): string {
  const blocks = data.content as Array<{ type?: string; text?: string }> | undefined;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('');
}

export interface CallLlmOptions {
  fetchFn?: FetchFn;
  timeoutMs?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  inDocker?: boolean;
  sessionId?: string;
  retries?: number;
  retryDelayMs?: number;
}

function summarizeErrorBody(rawText: string): string {
  const collapsed = rawText.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.error === 'string' && obj.error.trim()) {
        return obj.error.trim().slice(0, 240);
      }
      if (
        obj.error &&
        typeof obj.error === 'object' &&
        !Array.isArray(obj.error) &&
        typeof (obj.error as { message?: unknown }).message === 'string' &&
        (obj.error as { message: string }).message.trim()
      ) {
        return (obj.error as { message: string }).message.trim().slice(0, 240);
      }
      const title = typeof obj.title === 'string' ? obj.title.trim() : '';
      const detail = typeof obj.detail === 'string' ? obj.detail.trim() : '';
      if (title || detail) {
        const combined =
          title && detail && !detail.includes(title) && !title.includes(detail)
            ? `${title} · ${detail}`
            : detail || title;
        return combined.slice(0, 240);
      }
      if (typeof obj.message === 'string' && obj.message.trim()) {
        return obj.message.trim().slice(0, 240);
      }
    }
  } catch {
    // 非 JSON 响应体回退为纯文本摘要
  }
  return collapsed.slice(0, 240);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function callLlm(
  endpoint: AiEndpoint,
  messages: ChatMessage[],
  opts: CallLlmOptions = {},
): Promise<string> {
  const maxRetries = Math.max(0, Math.trunc(opts.retries ?? 1));
  const retryDelayMs = opts.retryDelayMs ?? 1200;

  for (let attempt = 0; ; attempt++) {
    try {
      return await callLlmOnce(endpoint, messages, opts);
    } catch (err) {
      const shouldRetry =
        err instanceof LlmCallError &&
        err.retryable &&
        attempt < maxRetries &&
        !opts.signal?.aborted;
      if (!shouldRetry) {
        throw err;
      }
      const ok = await sleepAbortable(retryDelayMs * (attempt + 1), opts.signal);
      if (!ok) {
        throw err;
      }
    }
  }
}

async function callLlmOnce(
  endpoint: AiEndpoint,
  messages: ChatMessage[],
  opts: CallLlmOptions = {},
): Promise<string> {
  const bad = configProblem(endpoint);
  if (bad) {
    throw new LlmCallError(bad, false);
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const maxTokens = opts.maxTokens ?? 4096;
  const inDocker = opts.inDocker ?? process.env.IN_DOCKER === '1';

  const ac = new AbortController();
  const onAbort = () => ac.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) ac.abort();
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  let url = '';
  try {
    const thinking = resolveThinkingBody(endpoint);
    let headers: Record<string, string>;
    let body: Record<string, unknown>;

    if (endpoint.protocol === 'anthropic') {
      url = messagesUrl(endpoint.baseUrl);
      headers = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(endpoint.apiKey.trim() ? { 'x-api-key': endpoint.apiKey.trim() } : {}),
      };
      const system = messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n');
      const turns = messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role, content: m.content }));
      body = {
        ...thinking,
        model: endpoint.model.trim(),
        max_tokens: anthropicMaxTokens(endpoint, thinking, maxTokens),
        ...(system ? { system } : {}),
        messages: turns,
      };
    } else {
      url = chatUrl(endpoint.baseUrl);
      headers = {
        'content-type': 'application/json',
        ...(endpoint.apiKey.trim() ? { authorization: `Bearer ${endpoint.apiKey.trim()}` } : {}),
      };
      body = {
        ...thinking,
        model: endpoint.model.trim(),
        messages,
        stream: false,
      };
    }

    headers['user-agent'] = 'minday/1.0';
    const sessionHeader = sessionHeaderFor(endpoint.baseUrl, endpoint.protocol);
    if (sessionHeader) {
      headers[sessionHeader] = opts.sessionId?.trim() || randomUUID();
    }

    let res: Response;
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      const dockerHint =
        inDocker && isLoopbackUrl(url)
          ? '（当前运行在 Docker 容器内，请点击设置里的“替换为 host.docker.internal”以访问宿主机服务）'
          : '';
      if (e.name === 'AbortError' || e.name === 'TimeoutError') {
        throw new LlmCallError(`请求 ${redactUrl(url)} 超时（>${Math.round(timeoutMs / 1000)}s）${dockerHint}`, true);
      }
      throw new LlmCallError(
        `连不上 ${redactUrl(url)}（${e.message}）${dockerHint || '，请检查接口地址或本地服务是否已启动'}`,
        true,
      );
    }

    const retryableStatus = res.status === 408 || res.status === 429 || res.status >= 500;
    let rawText = '';
    try {
      rawText = await res.text();
    } catch (err) {
      throw new LlmCallError(`读取 AI 响应失败：${(err as Error).message}`, retryableStatus || res.ok);
    }

    if (!res.ok) {
      const prefix =
        res.status === 401 || res.status === 403
          ? '密钥被拒绝'
          : res.status === 404
            ? '接口路径不对'
            : res.status === 429
              ? '请求太频繁或额度不足'
              : res.status >= 500
                ? '服务商暂时故障'
                : '请求被拒绝';
      const summary = summarizeErrorBody(rawText);
      throw new LlmCallError(
        summary
          ? `${prefix}（HTTP ${res.status}）：${summary}`
          : `${prefix}（HTTP ${res.status}）`,
        retryableStatus,
      );
    }

    let data: Record<string, unknown>;
    try {
      data = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      throw new LlmCallError(
        `接口返回的不是 JSON（地址可能指向了网页首页）：${rawText.slice(0, 200)}`,
        false,
      );
    }

    const errObj = data.error as { message?: unknown } | undefined;
    if (typeof errObj?.message === 'string') {
      throw new LlmCallError(`接口返回错误：${errObj.message}`, false);
    }

    const content =
      endpoint.protocol === 'anthropic'
        ? extractAnthropicContent(data)
        : extractOpenAiContent(data);

    if (!content.trim()) {
      throw new LlmCallError('AI 返回内容为空（可能被安全策略拦截或模型参数不兼容）', true);
    }

    return content;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export function parseJsonObjectReply(text: string): unknown {
  const noThink = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(noThink);
  const candidate = (fenced ? fenced[1]! : noThink).trim();

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error('AI 回复中未能提取到有效 JSON 对象');
  }
}

export async function testAiConnection(
  endpoint: AiEndpoint,
  opts: CallLlmOptions = {},
): Promise<{ ok: true; reply: string } | { ok: false; error: string }> {
  try {
    const reply = await callLlm(
      endpoint,
      [{ role: 'user', content: '只回复一个字：好' }],
      { ...opts, maxTokens: 32, timeoutMs: 25_000, retries: 0 },
    );
    return { ok: true, reply: reply.trim().slice(0, 80) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
