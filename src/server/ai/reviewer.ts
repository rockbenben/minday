import type { DatabaseSync } from 'node:sqlite';
import {
  ReviewerResponseSchema,
  type AiEndpoint,
  type ReviewItem,
  type ReviewType,
  type ReviewerResponse,
} from '../../shared/types.js';
import {
  DEFAULT_USER_ID,
  MAX_ACTIVE_MEMORIES,
  inTransaction,
  setUserSetting,
  wakeExpiredSnoozedTasks,
} from '../db.js';
import { dispatchOptionalPush } from '../push.js';
import { normalizeCategory, parseTaskSteps } from '../taskUtils.js';
import { addDaysToDateStr, getTimeContext, type TimeContext } from '../time.js';
import { getReviewerSystemPrompt } from './prompts.js';
import {
  callLlm,
  parseJsonObjectReply,
  type CallLlmOptions,
  type ChatMessage,
} from './protocols.js';
import type { LlmCaller } from './reducer.js';
import { configProblem, getActiveAiEndpoint, readAiMode, readPushConfig } from './settings.js';

export interface ReviewRunOptions extends CallLlmOptions {
  userId?: number;
  tz?: string;
  dryRun?: boolean;
  llmCaller?: LlmCaller;
  fetchFn?: typeof fetch;
}

export interface ReviewRunResult {
  skipped: boolean;
  dryRun: boolean;
  silent: boolean;
  review: ReviewItem | null;
  previewMessage?: string;
  pushErrors?: string[];
}

export async function runReview(
  db: DatabaseSync,
  type: ReviewType,
  opts: ReviewRunOptions = {},
): Promise<ReviewRunResult> {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  if (readAiMode(db, userId) === 'external') {
    return { skipped: true, dryRun: Boolean(opts.dryRun), silent: true, review: null };
  }
  const endpoint = getActiveAiEndpoint(db, userId);
  const bad = configProblem(endpoint);
  if (bad) {
    if (opts.dryRun) {
      throw new Error(bad);
    }
    return { skipped: true, dryRun: false, silent: true, review: null };
  }

  const timeCtx = getTimeContext(opts.tz);
  wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso, userId);

  const activeTaskRows = db
    .prepare(
      `SELECT id, title, context, category, analysis, steps_json, due_date, mention_count, is_focus, created_at, updated_at
       FROM tasks
       WHERE user_id = ? AND status = 'active'
       ORDER BY is_focus DESC, due_date ASC, updated_at DESC`,
    )
    .all(userId) as Array<{
    id: string;
    title: string;
    context: string;
    category: string;
    analysis: string;
    steps_json: string;
    due_date: string | null;
    mention_count: number;
    is_focus: number;
    created_at: string;
    updated_at: string;
  }>;

  const activeTasks = activeTaskRows.map((t) => {
    const steps = parseTaskSteps(t.steps_json);
    const doneCount = steps.filter((s) => s.done).length;
    const nextStep = steps.find((s) => !s.done)?.title ?? null;
    return {
      id: t.id,
      title: t.title,
      category: normalizeCategory(t.category),
      context: t.context,
      ...(t.analysis.trim() ? { analysis: t.analysis.trim() } : {}),
      ...(steps.length > 0
        ? {
            steps_progress: `${doneCount}/${steps.length}`,
            next_step: nextStep,
          }
        : {}),
      due_date: t.due_date,
      mention_count: t.mention_count,
      is_focus: t.is_focus,
      created_at: t.created_at,
      updated_at: t.updated_at,
    };
  });

  const memories = db
    .prepare(
      `SELECT id, content FROM memory_notes WHERE user_id = ? AND active = 1 ORDER BY id DESC LIMIT ?`,
    )
    .all(userId, MAX_ACTIVE_MEMORIES) as Array<{ id: number; content: string }>;

  let userPrompt = `${timeCtx.promptLine}\n`;

  if (type === 'morning' || type === 'summary') {
    const recentLogs =
      type === 'summary'
        ? db
            .prepare(
              `SELECT id, content, source, ai_summary, created_at
               FROM raw_logs
               WHERE user_id = ? AND source != 'quick_action'
               ORDER BY id DESC
               LIMIT 30`,
            )
            .all(userId)
        : undefined;
    userPrompt += `\n当前活跃任务：${JSON.stringify(activeTasks)}\n有效个人记忆：${JSON.stringify(memories)}${recentLogs ? `\n近期记录：${JSON.stringify(recentLogs)}` : ''}`;
  } else if (type === 'evening') {
    const todayLogs = db
      .prepare(
        `SELECT id, content, source, ai_summary, created_at
         FROM raw_logs
         WHERE user_id = ?
           AND substr(created_at, 1, 10) = ?
           AND source != 'quick_action'
         ORDER BY id ASC`,
      )
      .all(userId, timeCtx.date);
    const todayDone = db
      .prepare(
        `SELECT id, title, updated_at
         FROM tasks
         WHERE user_id = ? AND status = 'done' AND substr(updated_at, 1, 10) = ?`,
      )
      .all(userId, timeCtx.date);
    const focusTasks = activeTasks.filter((t) => t.is_focus === 1);
    userPrompt += `\n当前今日焦点未完成任务：${JSON.stringify(focusTasks)}\n今日已完成任务：${JSON.stringify(todayDone)}\n今日原始记录：${JSON.stringify(todayLogs)}`;
  } else {
    const stale5d = addDaysToDateStr(timeCtx.date, -5);
    const zombieCandidates = activeTasks.filter((t) => {
      if (t.is_focus === 1) return false;
      const updatedDay = t.updated_at.slice(0, 10);
      const isOverdue = Boolean(t.due_date && t.due_date < timeCtx.date);
      const isStalledRepeated = t.mention_count >= 2 && updatedDay <= stale5d;
      return isOverdue || isStalledRepeated;
    });
    userPrompt += `\n长期滞留候选任务：${JSON.stringify(zombieCandidates)}\n有效个人记忆：${JSON.stringify(memories)}`;
  }

  const baseMessages: ChatMessage[] = [
    { role: 'system', content: getReviewerSystemPrompt(type) },
    { role: 'user', content: userPrompt },
  ];

  const caller = opts.llmCaller ?? callLlm;
  const parsed = await callReviewerWithRetry(endpoint!, baseMessages, caller, opts);
  const isSilent = parsed.silent || parsed.message.trim() === '';

  if (opts.dryRun) {
    return {
      skipped: false,
      dryRun: true,
      silent: isSilent,
      review: null,
      previewMessage: isSilent ? 'SILENT' : parsed.message.trim(),
    };
  }

  const persisted = await persistReviewResult(db, type, parsed, timeCtx, {
    userId,
    notify: true,
    fetchFn: opts.fetchFn,
  });

  return {
    skipped: false,
    dryRun: false,
    silent: persisted.silent,
    review: persisted.review,
    ...(persisted.pushErrors.length > 0 ? { pushErrors: persisted.pushErrors } : {}),
  };
}

export async function persistReviewResult(
  db: DatabaseSync,
  type: ReviewType,
  parsed: ReviewerResponse,
  timeCtx: TimeContext,
  opts: { userId?: number; notify?: boolean; fetchFn?: typeof fetch } = {},
): Promise<{ silent: boolean; review: ReviewItem; pushErrors: string[] }> {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const isSilent = parsed.silent || parsed.message.trim() === '';
  const content = isSilent ? 'SILENT' : parsed.message.trim();
  let insertedId = 0;

  inTransaction(db, () => {
    if (!isSilent) {
      if (parsed.daily_brief?.trim()) {
        setUserSetting(db, userId, 'daily_brief', parsed.daily_brief.trim());
        setUserSetting(db, userId, 'daily_brief_at', timeCtx.iso);
      }
      if (parsed.focus_ids && parsed.focus_ids.length > 0) {
        const validIds: string[] = [];
        const checkStmt = db.prepare(
          `SELECT id FROM tasks WHERE id = ? AND user_id = ? AND status = 'active'`,
        );
        for (const id of [...new Set(parsed.focus_ids)].slice(0, 3)) {
          if (checkStmt.get(id, userId)) validIds.push(id);
        }
        if (validIds.length > 0) {
          db.prepare('UPDATE tasks SET is_focus = 0 WHERE user_id = ? AND is_focus = 1').run(
            userId,
          );
          const markStmt = db.prepare(
            'UPDATE tasks SET is_focus = 1 WHERE id = ? AND user_id = ?',
          );
          for (const id of validIds) markStmt.run(id, userId);
        }
      }
      if (parsed.zombies && parsed.zombies.length > 0) {
        const updateZombie = db.prepare(
          `UPDATE tasks SET zombie_reason = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'active'`,
        );
        for (const z of parsed.zombies) {
          updateZombie.run(z.reason, timeCtx.iso, z.task_id, userId);
        }
      }
    }

    const res = db
      .prepare(
        `INSERT INTO reviews (user_id, review_type, content, read_at, pushed, created_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
      )
      .run(userId, type, content, isSilent ? timeCtx.iso : null, timeCtx.iso);
    insertedId = Number(res.lastInsertRowid);
  });

  let pushErrors: string[] = [];
  if (!isSilent && opts.notify !== false) {
    const pushConfig = readPushConfig(db, userId);
    const outcome = await dispatchOptionalPush(pushConfig, type, content, opts.fetchFn);
    pushErrors = outcome.errors;
    if (outcome.pushed) {
      db.prepare('UPDATE reviews SET pushed = 1 WHERE id = ? AND user_id = ?').run(
        insertedId,
        userId,
      );
    }
  }

  const row = db
    .prepare(
      'SELECT id, review_type, content, read_at, pushed, created_at FROM reviews WHERE id = ? AND user_id = ?',
    )
    .get(insertedId, userId) as unknown as ReviewItem;

  return {
    silent: isSilent,
    review: { ...row },
    pushErrors,
  };
}

async function callReviewerWithRetry(
  endpoint: AiEndpoint,
  baseMessages: ChatMessage[],
  caller: LlmCaller,
  opts: CallLlmOptions,
): Promise<ReviewerResponse> {
  let messages = [...baseMessages];
  let lastReply = '';
  let lastReason = '';

  for (let attempt = 0; attempt < 2; attempt++) {
    const rawReply = await caller(endpoint, messages, opts);
    lastReply = rawReply;
    try {
      const json = parseJsonObjectReply(rawReply);
      const parsed = ReviewerResponseSchema.safeParse(json);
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

  throw new Error(`简报生成结构化校验失败（已重试 1 次）：${lastReason}`);
}
