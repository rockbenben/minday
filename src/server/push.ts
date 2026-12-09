import type { PushConfig, ReviewType } from '../shared/types.js';

const REVIEW_LABEL: Record<ReviewType, string> = {
  morning: '晨间定调',
  evening: '晚间捡漏',
  salvage: '僵尸打捞',
  summary: '阶段总结',
};

export interface PushOutcome {
  pushed: boolean;
  errors: string[];
}

/** 外部推送是可选旁路：必须快速失败，不能把 AI 队列堵在别人的 webhook 上。 */
const PUSH_TIMEOUT_MS = 10_000;

function pushErrorMessage(err: unknown): string {
  const e = err as Error;
  return e?.name === 'TimeoutError' ? `推送超时（${PUSH_TIMEOUT_MS / 1000} 秒未响应）` : (e?.message ?? '推送失败');
}

export async function dispatchOptionalPush(
  config: PushConfig,
  type: ReviewType,
  message: string,
  fetchFn: typeof fetch = fetch,
): Promise<PushOutcome> {
  const title = `minday · ${REVIEW_LABEL[type]}`;
  const tasks: Array<Promise<void>> = [];
  const errors: string[] = [];

  if (config.barkUrl.trim()) {
    const base = config.barkUrl.trim().replace(/\/+$/, '');
    tasks.push(
      fetchFn(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, body: message }),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`Bark HTTP ${res.status}`);
        })
        .catch((err) => {
          errors.push(`Bark: ${pushErrorMessage(err)}`);
        }),
    );
  }

  if (config.webhookUrl.trim()) {
    tasks.push(
      fetchFn(config.webhookUrl.trim(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type, title, message }),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
        })
        .catch((err) => {
          errors.push(`Webhook: ${pushErrorMessage(err)}`);
        }),
    );
  }

  if (config.telegramBotToken.trim() && config.telegramChatId.trim()) {
    const url = `https://api.telegram.org/bot${encodeURIComponent(config.telegramBotToken.trim())}/sendMessage`;
    tasks.push(
      fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: config.telegramChatId.trim(),
          text: `${title}\n\n${message}`,
        }),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
        })
        .catch((err) => {
          errors.push(`Telegram: ${pushErrorMessage(err)}`);
        }),
    );
  }

  if (tasks.length === 0) {
    return { pushed: false, errors: [] };
  }

  await Promise.all(tasks);
  return {
    pushed: errors.length < tasks.length,
    errors,
  };
}
