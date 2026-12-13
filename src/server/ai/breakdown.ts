import type { DatabaseSync } from 'node:sqlite';
import {
  TaskBreakdownResponseSchema,
  type AiEndpoint,
  type TaskBreakdownResponse,
  type TaskItem,
} from '../../shared/types.js';
import { DEFAULT_USER_ID, MAX_ACTIVE_MEMORIES, inTransaction } from '../db.js';
import { getTaskById, normalizeCategory, normalizeStepInputs } from '../taskUtils.js';
import { getTimeContext } from '../time.js';
import { TASK_BREAKDOWN_SYSTEM_PROMPT } from './prompts.js';
import {
  callLlm,
  parseJsonObjectReply,
  type CallLlmOptions,
  type ChatMessage,
} from './protocols.js';
import type { LlmCaller } from './reducer.js';
import { configProblem, getActiveAiEndpoint } from './settings.js';

export interface BreakdownRunOptions extends CallLlmOptions {
  userId?: number;
  tz?: string;
  llmCaller?: LlmCaller;
}

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`任务 ${taskId} 不存在`);
    this.name = 'TaskNotFoundError';
  }
}

export async function runTaskBreakdown(
  db: DatabaseSync,
  taskId: string,
  opts: BreakdownRunOptions = {},
): Promise<TaskItem> {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const endpoint = getActiveAiEndpoint(db, userId);
  const bad = configProblem(endpoint);
  if (bad) {
    throw new Error(bad);
  }

  const existing = getTaskById(db, taskId, userId);
  if (!existing) {
    throw new TaskNotFoundError(taskId);
  }

  const timeCtx = getTimeContext(opts.tz);
  const memories = db
    .prepare(
      `SELECT id, content FROM memory_notes WHERE user_id = ? AND active = 1 ORDER BY id DESC LIMIT ?`,
    )
    .all(userId, MAX_ACTIVE_MEMORIES) as Array<{ id: number; content: string }>;

  const userPayload = [
    timeCtx.promptLine,
    `目标条目：${JSON.stringify({
      id: existing.id,
      title: existing.title,
      category: existing.category,
      due_date: existing.due_date,
      context: existing.context,
      source_log_content: existing.source_log_content,
      existing_analysis: existing.analysis,
      existing_steps: existing.steps,
    })}`,
    `个人背景记忆：${JSON.stringify(memories)}`,
  ].join('\n\n');

  const baseMessages: ChatMessage[] = [
    { role: 'system', content: TASK_BREAKDOWN_SYSTEM_PROMPT },
    { role: 'user', content: userPayload },
  ];

  const caller = opts.llmCaller ?? callLlm;
  const parsed = await callBreakdownWithRetry(endpoint!, baseMessages, caller, opts);

  const nextCategory = parsed.category
    ? normalizeCategory(parsed.category)
    : existing.category;
  const nextAnalysis = parsed.analysis.trim();
  const nextSteps = normalizeStepInputs(parsed.steps, existing.steps);

  inTransaction(db, () => {
    db.prepare(
      `UPDATE tasks
       SET category = ?,
           analysis = ?,
           steps_json = ?,
           updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).run(
      nextCategory,
      nextAnalysis,
      JSON.stringify(nextSteps),
      timeCtx.iso,
      existing.id,
      userId,
    );

    db.prepare(
      `INSERT INTO raw_logs (user_id, content, source, process_status, ai_summary, error_detail, created_at)
       VALUES (?, ?, 'agent', 'processed', ?, NULL, ?)`,
    ).run(
      userId,
      `[AI 拆解] ${existing.title}`,
      `AI 拆解：${existing.title}（${nextSteps.length} 步）`,
      timeCtx.iso,
    );
  });

  const updated = getTaskById(db, existing.id, userId);
  if (!updated) {
    throw new TaskNotFoundError(existing.id);
  }
  return updated;
}

async function callBreakdownWithRetry(
  endpoint: AiEndpoint,
  baseMessages: ChatMessage[],
  caller: LlmCaller,
  opts: CallLlmOptions,
): Promise<TaskBreakdownResponse> {
  let messages = [...baseMessages];
  let lastReply = '';
  let lastReason = '';

  for (let attempt = 0; attempt < 2; attempt++) {
    const rawReply = await caller(endpoint, messages, opts);
    lastReply = rawReply;
    try {
      const json = parseJsonObjectReply(rawReply);
      const parsed = TaskBreakdownResponseSchema.safeParse(json);
      if (parsed.success) {
        return parsed.data;
      }
      lastReason = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
    } catch (err) {
      lastReason = (err as Error).message;
    }

    if (attempt === 0) {
      messages = [
        ...baseMessages,
        { role: 'assistant', content: lastReply },
        {
          role: 'user',
          content: `你的 JSON 输出未通过校验：${lastReason}。请严格仅输出修正后的纯 JSON 对象。`,
        },
      ];
    }
  }

  throw new Error(`AI 拆解结构化校验失败（已重试 1 次）：${lastReason}`);
}
