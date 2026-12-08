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
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`Bark HTTP ${res.status}`);
        })
        .catch((err) => {
          errors.push(`Bark: ${(err as Error).message}`);
        }),
    );
  }

  if (config.webhookUrl.trim()) {
    tasks.push(
      fetchFn(config.webhookUrl.trim(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type, title, message }),
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
        })
        .catch((err) => {
          errors.push(`Webhook: ${(err as Error).message}`);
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
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
        })
        .catch((err) => {
          errors.push(`Telegram: ${(err as Error).message}`);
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
