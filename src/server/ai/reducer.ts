import type { DatabaseSync } from 'node:sqlite';
import {
  ReducerResponseSchema,
  type AgentPatchOp,
  type AgentPatchPayload,
  type AiEndpoint,
  type PatchOp,
  type ReducerResponse,
} from '../../shared/types.js';
import {
  MAX_ACTIVE_MEMORIES,
  allocateTaskId,
  inTransaction,
  setSetting,
  wakeExpiredSnoozedTasks,
} from '../db.js';
import { normalizeCategory, normalizeStepInputs, parseTaskSteps } from '../taskUtils.js';
import { buildLogTimeAnchors, getTimeContext } from '../time.js';
import { REDUCER_SYSTEM_PROMPT } from './prompts.js';
import {
  callLlm,
  parseJsonObjectReply,
  type CallLlmOptions,
  type ChatMessage,
} from './protocols.js';
import { configProblem, getActiveAiEndpoint, readAiMode } from './settings.js';

interface PendingLogRow {
  id: number;
  content: string;
  source: string;
  created_at: string;
}

interface TaskContextRow {
  id: string;
  title: string;
  context: string;
  category: string;
  analysis: string;
  steps_json: string;
  status: string;
  due_date: string | null;
  snooze_until: string | null;
  mention_count: number;
  is_focus: number;
  parent_task_id: string | null;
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
  if (readAiMode(db) === 'external') {
    return { skipped: true, processed: 0, failed: 0 };
  }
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
      `SELECT id, title, context, category, analysis, steps_json, status, due_date, snooze_until, mention_count, is_focus, parent_task_id
       FROM tasks
       WHERE status IN ('active', 'snoozed')
       ORDER BY is_focus DESC, updated_at DESC`,
    )
    .all() as unknown as TaskContextRow[];

  const openTaskPayload = openTasks.map((t) => {
    const trimmed = t.context.trim();
    const preview = trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed;
    const steps = parseTaskSteps(t.steps_json);
    const doneSteps = steps.filter((s) => s.done).length;
    const nextStep = steps.find((s) => !s.done)?.title;
    return {
      id: t.id,
      title: t.title,
      category: normalizeCategory(t.category),
      ...(preview ? { context: preview } : {}),
      ...(t.analysis.trim() ? { analysis: t.analysis.trim() } : {}),
      ...(steps.length > 0
        ? {
            steps_progress: `${doneSteps}/${steps.length}`,
            ...(nextStep ? { next_step: nextStep } : {}),
          }
        : {}),
      status: t.status,
      due_date: t.due_date,
      snooze_until: t.snooze_until,
      mention_count: t.mention_count,
      is_focus: t.is_focus,
      ...(t.parent_task_id ? { parent_task_id: t.parent_task_id } : {}),
    };
  });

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
       LIMIT ?`,
    )
    .all(MAX_ACTIVE_MEMORIES) as unknown as MemoryRow[];

  const anchors = buildLogTimeAnchors(pendingLogs, timeCtx.tz);
  const anchorById = new Map(anchors.map((a) => [a.id, a]));

  const userPayload = [
    timeCtx.promptLine,
    `当前活跃与已延后任务：${JSON.stringify(openTaskPayload)}`,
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

export interface ApplyReducerOutcome {
  processed_count: number;
  applied_ops: number;
  created_tasks: Array<{ op_index: number; id: string; title: string }>;
  warnings: string[];
}

function describeDirectAgentOp(op: AgentPatchOp | PatchOp): string {
  switch (op.op) {
    case 'create':
      return `[Agent 直操] 新建任务：${op.title}`;
    case 'update':
      return `[Agent 直操] 更新任务 ${op.task_id}${op.title ? `：${op.title}` : ''}`;
    case 'complete':
      return `[Agent 直操] 完成任务 ${op.task_id}`;
    case 'drop':
      return `[Agent 直操] 放弃任务 ${op.task_id}`;
    case 'snooze':
      return `[Agent 直操] 推迟任务 ${op.task_id} 至 ${op.snooze_until}`;
    case 'add_memory':
      return `[Agent 直操] 新增记忆：${op.content}`;
    case 'archive_memory':
      return `[Agent 直操] 归档记忆 #${op.memory_id}`;
    case 'noop':
      return `[Agent 直操] 纯记录归档`;
  }
}

export function applyReducerResult(
  db: DatabaseSync,
  pendingLogs: PendingLogRow[],
  result: ReducerResponse | AgentPatchPayload,
  nowIso: string,
  opts: { allowDirectAgentOps?: boolean } = {},
): ApplyReducerOutcome {
  const batchLogIds = new Set(pendingLogs.map((l) => l.id));
  const auditLogsToSummarize: number[] = [];
  const summaryMap = new Map<number, string[]>();
  const createdTasks: Array<{ op_index: number; id: string; title: string }> = [];
  const createdFocusIds: string[] = [];
  const warnings: string[] = [];
  let appliedOps = 0;

  const addSummary = (logId: number, text: string) => {
    const list = summaryMap.get(logId) ?? [];
    list.push(text);
    summaryMap.set(logId, list);
  };

  inTransaction(db, () => {
    const insertAgentAuditLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, ai_summary, error_detail, created_at)
       VALUES (?, 'agent', 'processed', NULL, NULL, ?)`,
    );
    const findParentStmt = db.prepare('SELECT id FROM tasks WHERE id = ?');

    for (let opIndex = 0; opIndex < result.ops.length; opIndex++) {
      const op = result.ops[opIndex]!;

      if (op.source_log_id !== undefined && !batchLogIds.has(op.source_log_id)) {
        const msg = `跳过不在当前批次的 source_log_id=${op.source_log_id}`;
        console.warn(`[reducer] ${msg}`);
        warnings.push(msg);
        continue;
      }

      if (op.source_log_id === undefined && (!opts.allowDirectAgentOps || op.op === 'noop')) {
        const msg = `ops[${opIndex}] (${op.op}) 缺少 source_log_id`;
        console.warn(`[reducer] ${msg}`);
        warnings.push(msg);
        continue;
      }

      const materializeSourceLogId = (): number => {
        if (op.source_log_id !== undefined) return op.source_log_id;
        const auditRes = insertAgentAuditLog.run(describeDirectAgentOp(op), nowIso);
        const id = Number(auditRes.lastInsertRowid);
        auditLogsToSummarize.push(id);
        return id;
      };

      if (op.op === 'create') {
        const sourceLogId = materializeSourceLogId();
        let validParentId: string | null = null;
        if (op.parent_task_id) {
          if (findParentStmt.get(op.parent_task_id)) {
            validParentId = op.parent_task_id;
          } else {
            const msg = `跳过不存在的 parent_task_id=${op.parent_task_id}`;
            console.warn(`[reducer] ${msg}`);
            warnings.push(msg);
          }
        }
        const id = allocateTaskId(db);
        const category = normalizeCategory(op.category);
        const analysis = op.analysis?.trim() ?? '';
        const steps = normalizeStepInputs(op.steps ?? []);
        db.prepare(
          `INSERT INTO tasks (
            id, title, context, category, analysis, steps_json,
            status, due_date, snooze_until,
            mention_count, is_focus, zombie_reason, parent_task_id, source_log_id,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL, 1, 0, NULL, ?, ?, ?, ?)`,
        ).run(
          id,
          op.title,
          op.context ?? '',
          category,
          analysis,
          JSON.stringify(steps),
          op.due_date ?? null,
          validParentId,
          sourceLogId,
          nowIso,
          nowIso,
        );
        const stepSuffix = steps.length > 0 ? `（含 ${steps.length} 步拆解）` : '';
        addSummary(
          sourceLogId,
          `${validParentId ? '衍生' : '新建'}：${op.title}${stepSuffix}`,
        );
        createdTasks.push({ op_index: opIndex, id, title: op.title });
        if (op.is_focus === true) {
          createdFocusIds.push(id);
        }
        appliedOps++;
        continue;
      }

      if (op.op === 'add_memory') {
        const sourceLogId = materializeSourceLogId();
        db.prepare(
          `INSERT INTO memory_notes (content, source_log_id, active, created_at)
           VALUES (?, ?, 1, ?)`,
        ).run(op.content, sourceLogId, nowIso);
        // 滑动窗口保留最近 MAX_ACTIVE_MEMORIES 条有效记忆
        db.prepare(
          `UPDATE memory_notes
           SET active = 0
           WHERE id IN (
             SELECT id FROM memory_notes
             WHERE active = 1
             ORDER BY id DESC
             LIMIT -1 OFFSET ?
           )`,
        ).run(MAX_ACTIVE_MEMORIES);
        const preview = op.content.length > 60 ? `${op.content.slice(0, 60)}…` : op.content;
        addSummary(sourceLogId, `沉淀记忆：${preview}`);
        appliedOps++;
        continue;
      }

      if (op.op === 'archive_memory') {
        const row = db
          .prepare('SELECT id FROM memory_notes WHERE id = ?')
          .get(op.memory_id) as { id: number } | undefined;
        if (!row) {
          const msg = `跳过不存在的 memory_id=${op.memory_id}`;
          console.warn(`[reducer] ${msg}`);
          warnings.push(msg);
          continue;
        }
        const sourceLogId = materializeSourceLogId();
        db.prepare('UPDATE memory_notes SET active = 0 WHERE id = ?').run(op.memory_id);
        addSummary(sourceLogId, '归档记忆');
        appliedOps++;
        continue;
      }

      if (op.op === 'noop') {
        const sourceLogId = materializeSourceLogId();
        addSummary(
          sourceLogId,
          op.reason?.trim() ? `纯记录（${op.reason.trim()}）` : '纯记录归档',
        );
        appliedOps++;
        continue;
      }

      // 操作现有任务：update / complete / drop / snooze
      const existing = db
        .prepare(
          'SELECT id, title, context, category, analysis, steps_json, status, due_date, snooze_until, mention_count, zombie_reason, parent_task_id FROM tasks WHERE id = ?',
        )
        .get(op.task_id) as
        | {
            id: string;
            title: string;
            context: string;
            category: string;
            analysis: string;
            steps_json: string;
            status: string;
            due_date: string | null;
            snooze_until: string | null;
            mention_count: number;
            zombie_reason: string | null;
            parent_task_id: string | null;
          }
        | undefined;

      if (!existing) {
        const msg = `跳过不存在的 task_id=${op.task_id}`;
        console.warn(`[reducer] ${msg}`);
        warnings.push(msg);
        continue;
      }

      const sourceLogId = materializeSourceLogId();

      if (op.op === 'update') {
        const nextTitle = op.title?.trim() || existing.title;
        const append = op.context_append?.trim();
        const nextContext = append
          ? existing.context
            ? `${existing.context}\n${append}`
            : append
          : existing.context;
        const nextCategory =
          op.category !== undefined
            ? normalizeCategory(op.category)
            : normalizeCategory(existing.category);
        const nextAnalysis =
          op.analysis !== undefined ? op.analysis.trim() : existing.analysis;
        const nextStepsJson =
          op.steps !== undefined
            ? JSON.stringify(
                normalizeStepInputs(op.steps, parseTaskSteps(existing.steps_json)),
              )
            : existing.steps_json;
        const nextDue = op.due_date !== undefined ? op.due_date : existing.due_date;
        const nextStatus = op.reopen ? 'active' : existing.status;
        const nextSnooze = op.reopen ? null : existing.snooze_until;
        const nextMention = existing.mention_count + (op.increment_mention ? 1 : 0);
        const nextZombieReason =
          'zombie_reason' in op && op.zombie_reason
            ? op.zombie_reason.trim() || null
            : null;
        let nextParentId = existing.parent_task_id;
        if (op.parent_task_id !== undefined) {
          if (op.parent_task_id === null) {
            nextParentId = null;
          } else if (op.parent_task_id === existing.id) {
            const msg = `跳过自引用 parent_task_id=${op.parent_task_id}`;
            console.warn(`[reducer] ${msg}`);
            warnings.push(msg);
          } else if (findParentStmt.get(op.parent_task_id)) {
            nextParentId = op.parent_task_id;
          } else {
            const msg = `跳过不存在的 parent_task_id=${op.parent_task_id}`;
            console.warn(`[reducer] ${msg}`);
            warnings.push(msg);
          }
        }

        db.prepare(
          `UPDATE tasks
           SET title = ?,
               context = ?,
               category = ?,
               analysis = ?,
               steps_json = ?,
               status = ?,
               due_date = ?,
               snooze_until = ?,
               mention_count = ?,
               zombie_reason = ?,
               parent_task_id = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          nextTitle,
          nextContext,
          nextCategory,
          nextAnalysis,
          nextStepsJson,
          nextStatus,
          nextDue ?? null,
          nextSnooze,
          nextMention,
          nextZombieReason,
          nextParentId,
          nowIso,
          existing.id,
        );
        addSummary(
          sourceLogId,
          `${op.reopen ? '重开并更新' : '更新'}：${nextTitle}`,
        );
        appliedOps++;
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
        addSummary(sourceLogId, `完成：${existing.title}`);
        appliedOps++;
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
        addSummary(sourceLogId, `放弃：${existing.title}`);
        appliedOps++;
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
        addSummary(sourceLogId, `推迟至 ${op.snooze_until}：${existing.title}`);
        appliedOps++;
      }
    }

    if (result.daily_focus_ids !== undefined) {
      if (result.daily_focus_ids.length === 0) {
        db.prepare('UPDATE tasks SET is_focus = 0 WHERE is_focus = 1').run();
        if (createdFocusIds.length > 0) {
          const markStmt = db.prepare('UPDATE tasks SET is_focus = 1 WHERE id = ?');
          for (const id of createdFocusIds.slice(0, 3)) {
            markStmt.run(id);
          }
        }
      } else {
        const candidateIds = [...new Set(result.daily_focus_ids)].slice(0, 3);
        const validIds: string[] = [];
        const checkStmt = db.prepare(
          `SELECT id FROM tasks WHERE id = ? AND status = 'active'`,
        );
        for (const id of candidateIds) {
          if (checkStmt.get(id)) {
            validIds.push(id);
          } else {
            warnings.push(`daily_focus_ids 中 ${id} 不存在或非活跃状态，已忽略`);
          }
        }
        const nextFocusIds = [...new Set([...validIds, ...createdFocusIds])].slice(0, 3);
        if (nextFocusIds.length > 0) {
          db.prepare('UPDATE tasks SET is_focus = 0 WHERE is_focus = 1').run();
          const markStmt = db.prepare('UPDATE tasks SET is_focus = 1 WHERE id = ?');
          for (const id of nextFocusIds) {
            markStmt.run(id);
          }
        }
      }
    } else if (createdFocusIds.length > 0) {
      const existingFocus = db
        .prepare(
          `SELECT id FROM tasks
           WHERE status = 'active' AND is_focus = 1
           ORDER BY due_date IS NULL ASC, due_date ASC, updated_at DESC`,
        )
        .all() as Array<{ id: string }>;
      const nextFocusIds = [
        ...new Set([...createdFocusIds, ...existingFocus.map((r) => r.id)]),
      ].slice(0, 3);
      db.prepare('UPDATE tasks SET is_focus = 0 WHERE is_focus = 1').run();
      const markStmt = db.prepare('UPDATE tasks SET is_focus = 1 WHERE id = ?');
      for (const id of nextFocusIds) {
        markStmt.run(id);
      }
    }

    if (result.daily_brief !== undefined && result.daily_brief.trim() !== '') {
      setSetting(db, 'daily_brief', result.daily_brief.trim());
      setSetting(db, 'daily_brief_at', nowIso);
    } else if (result.daily_brief === '') {
      setSetting(db, 'daily_brief', '');
      setSetting(db, 'daily_brief_at', '');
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
    for (const auditId of auditLogsToSummarize) {
      const entries = summaryMap.get(auditId);
      const summary = entries && entries.length > 0 ? entries.join('；') : 'Agent 直接操作';
      markLogStmt.run(summary, auditId);
    }
  });

  return {
    processed_count: pendingLogs.length,
    applied_ops: appliedOps,
    created_tasks: createdTasks,
    warnings,
  };
}
