import type { DatabaseSync } from 'node:sqlite';
import {
  ReducerResponseSchema,
  type AiEndpoint,
  type ReducerResponse,
} from '../../shared/types.js';
import {
  allocateTaskId,
  inTransaction,
  setSetting,
  wakeExpiredSnoozedTasks,
} from '../db.js';
import { buildLogTimeAnchors, getTimeContext } from '../time.js';
import { REDUCER_SYSTEM_PROMPT } from './prompts.js';
import {
  callLlm,
  parseJsonObjectReply,
  type CallLlmOptions,
  type ChatMessage,
} from './protocols.js';
import { configProblem, getActiveAiEndpoint } from './settings.js';

interface PendingLogRow {
  id: number;
  content: string;
  source: string;
  created_at: string;
}

interface TaskContextRow {
  id: string;
  title: string;
  status: string;
  due_date: string | null;
  snooze_until: string | null;
  mention_count: number;
  is_focus: number;
}

interface RecentClosedTaskRow {
  id: string;
  title: string;
  status: string;
  updated_at: string;
}

interface MemoryRow {
  id: number;
  content: string;
}

export type LlmCaller = (
  endpoint: AiEndpoint,
  messages: ChatMessage[],
  opts?: CallLlmOptions,
) => Promise<string>;

export interface ReducerOptions extends CallLlmOptions {
  tz?: string;
  llmCaller?: LlmCaller;
  onMorePending?: () => void;
}

export interface ReducerResult {
  skipped: boolean;
  processed: number;
  failed: number;
  error?: string;
}

export async function runReducerBatch(
  db: DatabaseSync,
  opts: ReducerOptions = {},
): Promise<ReducerResult> {
  const endpoint = getActiveAiEndpoint(db);
  if (configProblem(endpoint)) {
    return { skipped: true, processed: 0, failed: 0 };
  }

  const timeCtx = getTimeContext(opts.tz);
  wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);

  const pendingLogs = db
    .prepare(
      `SELECT id, content, source, created_at
       FROM raw_logs
       WHERE process_status = 'pending'
       ORDER BY id ASC
       LIMIT 20`,
    )
    .all() as unknown as PendingLogRow[];

  if (pendingLogs.length === 0) {
    return { skipped: false, processed: 0, failed: 0 };
  }

  const openTasks = db
    .prepare(
      `SELECT id, title, status, due_date, snooze_until, mention_count, is_focus
       FROM tasks
       WHERE status IN ('active', 'snoozed')
       ORDER BY is_focus DESC, updated_at DESC`,
    )
    .all() as unknown as TaskContextRow[];

  const cutoffMs = Date.now() - 48 * 3600_000;
  const recentClosedRaw = db
    .prepare(
      `SELECT id, title, status, updated_at
       FROM tasks
       WHERE status IN ('done', 'dropped')
       ORDER BY updated_at DESC
       LIMIT 16`,
    )
    .all() as unknown as RecentClosedTaskRow[];
  const recentClosed = recentClosedRaw
    .filter((t) => {
      const ms = Date.parse(t.updated_at);
      return Number.isFinite(ms) && ms >= cutoffMs;
    })
    .slice(0, 8)
    .map(({ id, title, status }) => ({ id, title, status }));

  const memories = db
    .prepare(
      `SELECT id, content
       FROM memory_notes
       WHERE active = 1
       ORDER BY id DESC
       LIMIT 15`,
    )
    .all() as unknown as MemoryRow[];

  const anchors = buildLogTimeAnchors(pendingLogs, timeCtx.tz);
  const anchorById = new Map(anchors.map((a) => [a.id, a]));

  const userPayload = [
    timeCtx.promptLine,
    `当前活跃与已延后任务：${JSON.stringify(openTasks)}`,
    `最近48小时刚完成/放弃的任务（仅用于识别重复或重开）：${JSON.stringify(recentClosed)}`,
    `当前有效个人记忆（memory_notes）：${JSON.stringify(memories)}`,
    `本批次待处理日志（每条带自身记录日期锚点）：${JSON.stringify(
      pendingLogs.map((log) => {
        const a = anchorById.get(log.id);
        return {
          source_log_id: log.id,
          source: log.source,
          content: log.content,
          local_time: a?.local_time ?? log.created_at,
          local_date: a?.local_date ?? timeCtx.date,
          tomorrow: a?.tomorrow,
        };
      }),
    )}`,
  ].join('\n\n');

  const baseMessages: ChatMessage[] = [
    { role: 'system', content: REDUCER_SYSTEM_PROMPT },
    { role: 'user', content: userPayload },
  ];

  const caller = opts.llmCaller ?? callLlm;

  let validated: ReducerResponse;
  try {
    validated = await callReducerWithRetry(endpoint!, baseMessages, caller, opts);
  } catch (err) {
    const errMsg = (err as Error).message || 'AI 整理失败';
    inTransaction(db, () => {
      const stmt = db.prepare(
        `UPDATE raw_logs
         SET process_status = 'failed',
             error_detail = ?
         WHERE id = ?`,
      );
      for (const log of pendingLogs) {
        stmt.run(errMsg.slice(0, 500), log.id);
      }
    });
    return {
      skipped: false,
      processed: 0,
      failed: pendingLogs.length,
      error: errMsg,
    };
  }

  applyReducerResult(db, pendingLogs, validated, timeCtx.iso);

  const remainRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status = 'pending'`)
    .get() as { cnt: number } | undefined;
  if ((remainRow?.cnt ?? 0) > 0 && opts.onMorePending) {
    opts.onMorePending();
  }

  return {
    skipped: false,
    processed: pendingLogs.length,
    failed: 0,
  };
}

async function callReducerWithRetry(
  endpoint: AiEndpoint,
  baseMessages: ChatMessage[],
  caller: LlmCaller,
  opts: CallLlmOptions,
): Promise<ReducerResponse> {
  let messages = [...baseMessages];
  let lastReply = '';
  let lastReason = '';

  for (let attempt = 0; attempt < 2; attempt++) {
    const rawReply = await caller(endpoint, messages, opts);
    lastReply = rawReply;
    try {
      const json = parseJsonObjectReply(rawReply);
      const parsed = ReducerResponseSchema.safeParse(json);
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
          content: `你的 JSON 输出未通过校验：${lastReason}。请严格按 Schema 仅输出修正后的纯 JSON 对象。`,
        },
      ];
    }
  }

  throw new Error(`AI 返回结构化指令校验失败（已重试 1 次）：${lastReason}`);
}

export function applyReducerResult(
  db: DatabaseSync,
  pendingLogs: PendingLogRow[],
  result: ReducerResponse,
  nowIso: string,
): void {
  const batchLogIds = new Set(pendingLogs.map((l) => l.id));
  const summaryMap = new Map<number, string[]>();
  const addSummary = (logId: number, text: string) => {
    const list = summaryMap.get(logId) ?? [];
    list.push(text);
    summaryMap.set(logId, list);
  };

  inTransaction(db, () => {
    for (const op of result.ops) {
      if (!batchLogIds.has(op.source_log_id)) {
        console.warn(`[reducer] 跳过不在当前批次的 source_log_id=${op.source_log_id}`);
        continue;
      }

      if (op.op === 'create') {
        const id = allocateTaskId(db);
        db.prepare(
          `INSERT INTO tasks (
            id, title, context, status, due_date, snooze_until,
            mention_count, is_focus, zombie_reason, source_log_id,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'active', ?, NULL, 1, 0, NULL, ?, ?, ?)`,
        ).run(
          id,
          op.title,
          op.context ?? '',
          op.due_date ?? null,
          op.source_log_id,
          nowIso,
          nowIso,
        );
        addSummary(op.source_log_id, `新建：${op.title}`);
        continue;
      }

      if (op.op === 'add_memory') {
        db.prepare(
          `INSERT INTO memory_notes (content, source_log_id, active, created_at)
           VALUES (?, ?, 1, ?)`,
        ).run(op.content, op.source_log_id, nowIso);
        // 滑动窗口保留最近 15 条有效记忆
        db.prepare(
          `UPDATE memory_notes
           SET active = 0
           WHERE id IN (
             SELECT id FROM memory_notes
             WHERE active = 1
             ORDER BY id DESC
             LIMIT -1 OFFSET 15
           )`,
        ).run();
        addSummary(op.source_log_id, '沉淀记忆');
        continue;
      }

      if (op.op === 'archive_memory') {
        const row = db
          .prepare('SELECT id FROM memory_notes WHERE id = ?')
          .get(op.memory_id) as { id: number } | undefined;
        if (!row) {
          console.warn(`[reducer] 跳过不存在的 memory_id=${op.memory_id}`);
          continue;
        }
        db.prepare('UPDATE memory_notes SET active = 0 WHERE id = ?').run(op.memory_id);
        addSummary(op.source_log_id, '归档记忆');
        continue;
      }

      if (op.op === 'noop') {
        addSummary(
          op.source_log_id,
          op.reason?.trim() ? `纯记录（${op.reason.trim()}）` : '纯记录归档',
        );
        continue;
      }

      // 操作现有任务：update / complete / drop / snooze
      const existing = db
        .prepare(
          'SELECT id, title, context, status, due_date, snooze_until, mention_count FROM tasks WHERE id = ?',
        )
        .get(op.task_id) as
        | {
            id: string;
            title: string;
            context: string;
            status: string;
            due_date: string | null;
            snooze_until: string | null;
            mention_count: number;
          }
        | undefined;

      if (!existing) {
        console.warn(`[reducer] 跳过不存在的 task_id=${op.task_id}`);
        continue;
      }

      if (op.op === 'update') {
        const nextTitle = op.title?.trim() || existing.title;
        const append = op.context_append?.trim();
        const nextContext = append
          ? existing.context
            ? `${existing.context}\n${append}`
            : append
          : existing.context;
        const nextDue = op.due_date !== undefined ? op.due_date : existing.due_date;
        const nextStatus = op.reopen ? 'active' : existing.status;
        const nextSnooze = op.reopen ? null : existing.snooze_until;
        const nextMention = existing.mention_count + (op.increment_mention ? 1 : 0);

        db.prepare(
          `UPDATE tasks
           SET title = ?,
               context = ?,
               status = ?,
               due_date = ?,
               snooze_until = ?,
               mention_count = ?,
               zombie_reason = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          nextTitle,
          nextContext,
          nextStatus,
          nextDue ?? null,
          nextSnooze,
          nextMention,
          nowIso,
          existing.id,
        );
        addSummary(
          op.source_log_id,
          `${op.reopen ? '重开并更新' : '更新'}：${nextTitle}`,
        );
        continue;
      }

      if (op.op === 'complete') {
        db.prepare(
          `UPDATE tasks
           SET status = 'done',
               is_focus = 0,
               zombie_reason = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, existing.id);
        addSummary(op.source_log_id, `完成：${existing.title}`);
        continue;
      }

      if (op.op === 'drop') {
        db.prepare(
          `UPDATE tasks
           SET status = 'dropped',
               is_focus = 0,
               zombie_reason = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, existing.id);
        addSummary(op.source_log_id, `放弃：${existing.title}`);
        continue;
      }

      if (op.op === 'snooze') {
        db.prepare(
          `UPDATE tasks
           SET status = 'snoozed',
               snooze_until = ?,
               is_focus = 0,
               zombie_reason = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(op.snooze_until, nowIso, existing.id);
        addSummary(op.source_log_id, `推迟至 ${op.snooze_until}：${existing.title}`);
      }
    }

    if (result.daily_focus_ids && result.daily_focus_ids.length > 0) {
      const candidateIds = [...new Set(result.daily_focus_ids)].slice(0, 3);
      const validIds: string[] = [];
      const checkStmt = db.prepare(
        `SELECT id FROM tasks WHERE id = ? AND status = 'active'`,
      );
      for (const id of candidateIds) {
        if (checkStmt.get(id)) {
          validIds.push(id);
        }
      }
      if (validIds.length > 0) {
        db.prepare('UPDATE tasks SET is_focus = 0 WHERE is_focus = 1').run();
        const markStmt = db.prepare('UPDATE tasks SET is_focus = 1 WHERE id = ?');
        for (const id of validIds) {
          markStmt.run(id);
        }
      }
    }

    if (result.daily_brief?.trim()) {
      setSetting(db, 'daily_brief', result.daily_brief.trim());
    }

    const markLogStmt = db.prepare(
      `UPDATE raw_logs
       SET process_status = 'processed',
           ai_summary = ?,
           error_detail = NULL
       WHERE id = ?`,
    );
    for (const log of pendingLogs) {
      const entries = summaryMap.get(log.id);
      const summary = entries && entries.length > 0 ? entries.join('；') : '纯记录归档';
      markLogStmt.run(summary, log.id);
    }
  });
}
