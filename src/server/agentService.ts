import type { DatabaseSync } from 'node:sqlite';
import {
  type AgentPatchPayload,
  type AgentReviewPayload,
  type AgentSafeSettingsUpdate,
  type LogSource,
  type RawLogItem,
  type ReviewItem,
  type TaskAction,
  type TaskItem,
  type TaskStatus,
  type TaskStepActionPayload,
} from '../shared/types.js';
import {
  completeAgentJob,
  completeOpenJobsByType,
  listOpenAgentJobs,
  readAgentSeen,
  touchAgentSeen,
} from './agentJobs.js';
import { REDUCER_SYSTEM_PROMPT, getReviewerSystemPrompt } from './ai/prompts.js';
import type { AiJobQueue } from './ai/queue.js';
import { applyReducerResult, type ApplyReducerOutcome } from './ai/reducer.js';
import { persistReviewResult } from './ai/reviewer.js';
import {
  isAiConfigured,
  readAiMode,
  readExternalAgentConfig,
  readPushConfig,
  saveAiMode,
  saveExternalAgentConfig,
} from './ai/settings.js';
import { validateCronExpr, type CronManager } from './cron.js';
import {
  allocateTaskId,
  getSetting,
  inTransaction,
  setSetting,
  wakeExpiredSnoozedTasks,
} from './db.js';
import type { EventHub } from './events.js';
import { resolvePublicBaseUrl } from './network.js';
import {
  TASK_SELECT_SQL,
  demoteExcessFocusTasks,
  getTaskById,
  hydrateTaskRow,
  parseTaskSteps,
} from './taskUtils.js';
import { addDaysToDateStr, buildLogTimeAnchors, getTimeContext } from './time.js';

export function buildAgentGuideMarkdown(baseUrl: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `# minday · 外部 Agent 全功能托管接入指南

服务地址：\`${cleanBase}\`
鉴权请求头：\`Authorization: Bearer <api_token>\`

> 本系统支持外部订阅 Agent（Claude Code / Codex / Antigravity / OpenClaw 等）通过 **REST API** 或 **Streamable HTTP MCP（\`${cleanBase}/api/mcp\`）** 完整接管整理、回顾、任务操作、记忆与调度。

---

## 1. 核心协议与接入方式

### 方式 A：Streamable HTTP MCP（推荐，即插即用）
- Endpoint：\`POST ${cleanBase}/api/mcp\`
- Header：\`Authorization: Bearer <api_token>\`
- 暴露工具：\`minday_get_guide\`、\`minday_get_jobs\`、\`minday_claim_job\`、\`minday_complete_job\`、\`minday_fail_job\`、\`minday_get_context\`、\`minday_add_log\`、\`minday_search_logs\`、\`minday_apply_patch\`、\`minday_publish_review\`、\`minday_task_action\`、\`minday_task_step\`、\`minday_mark_review_read\`、\`minday_list_reviews\`、\`minday_list_memories\`、\`minday_manage_memory\`、\`minday_get_settings\`、\`minday_update_settings\`。

### 方式 B：REST API
1. \`GET /api/agent/jobs\`：检查是否有待处理作业（\`pending_logs_count\` 与 \`jobs\` 队列，无活可直接退出省额度）。
2. \`POST /api/agent/jobs/:id/claim\`：可选抢占租约（防止多个 Agent 并发重复整理）。
3. \`GET /api/agent/context\`：读取完整上下文（支持 \`from=YYYY-MM-DD\`、\`to=YYYY-MM-DD\`、\`include_archived=1\`、\`log_limit=1..200\`（默认 50））。
4. \`POST /api/agent/patch\`：提交 Patch Ops（支持 \`source_log_id\` 可选用于直接操作；\`create\`/\`update\` 支持 \`category\`（\`action | reference | idea\`）、\`analysis\`、\`steps\`（可勾选步骤清单）与 \`parent_task_id\` 衍生关联；\`create\` 支持 \`is_focus: true\`；\`daily_focus_ids: []\` 清空焦点；传 \`job_id\` 可同步核销作业）。
5. \`POST /api/agent/review\`：向 Web 页面顶部简报卡写入回顾（\`review_type\`: \`morning | evening | salvage | summary\`）。
6. \`POST /api/logs\` & \`GET /api/logs\`：写入新记录或分页检索不可变原始记录流（支持 \`from\`, \`to\`, \`status\`, \`q\`, \`limit\`, \`offset\`）。
7. \`POST /api/tasks/:id/action\`：执行确定性双写轻交互（\`complete | snooze_3d | snooze_7d | drop | ignore | restore | focus | unfocus\`）。
8. \`POST /api/tasks/:id/steps\`：子步骤双写操作（\`{ action: "toggle", step_id, done? }\` 勾选完成，或 \`{ action: "promote", step_id }\` 一键拎出为今日焦点子任务）；\`POST /api/tasks/:id/breakdown\` 触发单条 AI 深度拆解。
9. \`GET /api/agent/memories\` / \`POST /api/agent/memories/:id/archive|restore\`：管理个人背景记忆。
10. \`GET / PUT /api/agent/settings\`：查看与调整非密钥调度配置（\`aiMode\`, \`cronMorning\`, \`cronEvening\`, \`cronSalvage\`, \`publicUrl\`；将某项 Cron 设为空字符串 \`""\` 可关闭该定时简报）。
11. \`GET /api/agent/skill\`：导出即用 \`SKILL.md\`。

### 方式 C：Webhook 唤醒（可选）

在设置里填好「Agent 唤醒 Webhook URL」与 Secret 后，系统会在新记录待整理、定时回顾到点或手动触发时 POST 一次唤醒请求：
- 请求体：\`{ event, job, pending_logs_count, public_url, timestamp }\`；\`event\` 取 \`logs.pending\` / \`cron.morning|evening|salvage\` / \`manual.reduce\` / \`manual.<review_type>\`。
- 请求头：\`Authorization: Bearer <webhookSecret>\` 与 \`x-minday-signature: sha256=<hex>\`，其中 \`<hex> = HMAC-SHA256(webhookSecret, 原始请求体)\`。
- 收到后先校验签名，再拉取 \`GET /api/agent/jobs\`；投递只发一次、10 秒超时且不重试，没收到唤醒不影响轮询。

---

## 2. 整理与简报核心准则（与内置 AI 严格一致）

${REDUCER_SYSTEM_PROMPT}

---

## 3. 主动回顾模式规范

### morning
${getReviewerSystemPrompt('morning')}

### evening
${getReviewerSystemPrompt('evening')}

### salvage
${getReviewerSystemPrompt('salvage')}

### summary
${getReviewerSystemPrompt('summary')}
`;
}

export function buildAgentSkillMarkdown(baseUrl: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `---
name: minday-assistant
description: Connect to minday personal assistant at ${cleanBase} to process pending capture logs, manage tasks and memories, publish morning/evening/salvage/summary reviews, and handle scheduled agent jobs.
---

# minday External Agent Skill

Target server: \`${cleanBase}\`
Auth header: \`Authorization: Bearer <YOUR_MINDAY_API_TOKEN>\`

## Connection Options

1. **MCP (Preferred)**: Configure Streamable HTTP MCP endpoint \`${cleanBase}/api/mcp\` with header \`Authorization: Bearer <YOUR_MINDAY_API_TOKEN>\`.
2. **REST API**: Call \`GET ${cleanBase}/api/agent/guide\` for the full protocol, Patch Ops rules and prompt rules.

## Standard Heartbeat / Poll Routine

1. Call \`minday_get_jobs\` (or \`GET /api/agent/jobs\`).
   - If \`pending_logs_count === 0\` and \`jobs.length === 0\`, stop immediately (zero LLM work needed).
2. If jobs exist, claim the target job with \`minday_claim_job\` (or \`POST /api/agent/jobs/:id/claim\`).
3. Call \`minday_get_context\` (or \`GET /api/agent/context\`) to inspect \`pending_logs\`, \`open_tasks\`, \`zombie_candidates\`, \`memories\`, and \`recent_reviews\`.
4. Follow the task-first breakdown, default-to-backlog & derivation rules:
   - Inputs default to the Backlog (\`create\` with \`due_date: null\`, omit \`is_focus\` / set \`false\`, and set \`category\` to \`"action"\`, \`"reference"\`, or \`"idea"\`), keeping user's raw facts and links intact in \`context\`.
   - Separate raw facts (\`context\`) from AI breakdown (\`analysis\` + \`steps\`): keep simple 1-step errands concise (\`steps: []\`), and pre-digest coarse goals, study links, or multi-point notes with a 1–2 sentence \`analysis\` and 3–5 concrete checkable \`steps\`.
   - When deriving an independent action item from an existing seed/note, use \`create\` with \`parent_task_id\` pointing to the parent task while keeping the parent intact; when adding thoughts/progress or refreshing breakdown on an existing item, use \`update\`.
   - Set \`is_focus: true\` on \`create\` (or include IDs in \`daily_focus_ids\`) ONLY for urgent / today-scoped tasks (max 3 total).
   - Use \`add_memory\` as a companion op strictly for personal context/constraints affecting scheduling (never instead of creating a task); reserve \`noop\` strictly for pure topicless emotional sighs or explicit "仅记录不建卡" requests.
   - Keep \`daily_brief\` as a concise summary of today's focus/rhythm (<=45 chars) — omit it when focus did not change and never write operation changelogs.
   - Deduplicate against \`open_tasks\` using \`update\` instead of \`create\`.
   - Resolve relative dates ("明天", "下周三") using each log's own \`local_date\` / \`tomorrow\`.
   - For reviews (\`morning\` / \`evening\` / \`salvage\` / \`summary\`), set \`silent: true\` and \`message: ""\` if nothing needs user attention (salvage targets overdue tasks or \`mention_count >= 2\` stalled >5 days).
5. Submit \`minday_apply_patch\` / \`minday_publish_review\` (passing \`job_id\` when working on a queued job).
`;
}

export interface AgentContextOpts {
  tz?: string;
  from?: string;
  to?: string;
  logLimit?: number;
  includeArchived?: boolean;
}

/** SQLite 的 LIMIT/OFFSET 只收整数，外部传入小数会直接抛 datatype mismatch。 */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(Math.max(n, min), max);
}

export function getAgentContextData(db: DatabaseSync, opts: AgentContextOpts = {}) {
  const timeCtx = getTimeContext(opts.tz);
  wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);

  const logLimit = clampInt(opts.logLimit, 50, 1, 200);
  const includeArchived = Boolean(opts.includeArchived);

  const pendingTotalRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status IN ('pending', 'failed')`,
    )
    .get() as { cnt: number } | undefined;
  const pendingTotal = Number(pendingTotalRow?.cnt ?? 0);

  const pendingRows = db
    .prepare(
      `SELECT id, content, source, process_status, created_at
       FROM raw_logs
       WHERE process_status IN ('pending', 'failed')
       ORDER BY id ASC
       LIMIT 100`,
    )
    .all() as Array<{
    id: number;
    content: string;
    source: string;
    process_status: string;
    created_at: string;
  }>;

  const anchors = buildLogTimeAnchors(pendingRows, timeCtx.tz);
  const anchorMap = new Map(anchors.map((a) => [a.id, a]));
  const pendingLogs = pendingRows.map((log) => {
    const a = anchorMap.get(log.id);
    return {
      ...log,
      local_time: a?.local_time ?? log.created_at,
      local_date: a?.local_date ?? timeCtx.date,
      tomorrow: a?.tomorrow,
    };
  });

  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.from) {
    where.push('substr(created_at, 1, 10) >= ?');
    params.push(opts.from);
  }
  if (opts.to) {
    where.push('substr(created_at, 1, 10) <= ?');
    params.push(opts.to);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const logs = db
    .prepare(
      `SELECT id, content, source, process_status, ai_summary, error_detail, created_at
       FROM raw_logs
       ${whereSql}
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(...params, logLimit) as Array<Record<string, unknown>>;

  const openTaskRows = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.status IN ('active', 'snoozed')
       ORDER BY t.is_focus DESC, t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC`,
    )
    .all() as Array<Record<string, unknown>>;
  const openTasks = openTaskRows.map(hydrateTaskRow);

  const closedTaskRows = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.status IN ('done', 'dropped', 'ignored')
       ORDER BY t.updated_at DESC
       LIMIT ?`,
    )
    .all(includeArchived ? 100 : 20) as Array<Record<string, unknown>>;
  const closedTasks = closedTaskRows.map(hydrateTaskRow);

  const stale5d = addDaysToDateStr(timeCtx.date, -5);
  const zombieCandidates = openTasks.filter((t) => {
    if (t.status !== 'active' || t.is_focus === 1) return false;
    const updatedDay = t.updated_at.slice(0, 10);
    const isOverdue = Boolean(t.due_date && t.due_date < timeCtx.date);
    const isStalledRepeated = t.mention_count >= 2 && updatedDay <= stale5d;
    return isOverdue || isStalledRepeated;
  });

  const memories = db
    .prepare(
      `SELECT id, content, source_log_id, created_at
       FROM memory_notes
       WHERE active = 1
       ORDER BY id DESC
       LIMIT 20`,
    )
    .all() as Array<Record<string, unknown>>;

  const recentReviews = db
    .prepare(
      `SELECT id, review_type, content, read_at, created_at
       FROM reviews
       WHERE content != 'SILENT'
       ORDER BY id DESC
       LIMIT 10`,
    )
    .all() as Array<Record<string, unknown>>;

  const lastReviewsRows = db
    .prepare(
      `SELECT review_type, MAX(created_at) AS last_at
       FROM reviews
       GROUP BY review_type`,
    )
    .all() as Array<{ review_type: string; last_at: string }>;
  const lastReviewsByType: Record<string, string | null> = {
    morning: null,
    evening: null,
    salvage: null,
    summary: null,
  };
  for (const row of lastReviewsRows) {
    lastReviewsByType[row.review_type] = row.last_at;
  }

  const pushCfg = readPushConfig(db);
  const extCfg = readExternalAgentConfig(db);
  const pendingJobs = listOpenAgentJobs(db, timeCtx.iso);
  const seen = readAgentSeen(db);

  return {
    time: {
      tz: timeCtx.tz,
      today: timeCtx.date,
      date_time: timeCtx.dateTime,
      iso: timeCtx.iso,
      weekday: timeCtx.weekday,
    },
    ai_mode: readAiMode(db),
    daily_brief: getSetting(db, 'daily_brief') ?? '',
    daily_brief_at: getSetting(db, 'daily_brief_at') || null,
    pending_total: pendingTotal,
    has_more_pending: pendingTotal > pendingLogs.length,
    pending_logs: pendingLogs,
    pending_jobs: pendingJobs,
    logs: logs.map((l) => ({ ...l })),
    open_tasks: openTasks,
    closed_tasks: closedTasks,
    zombie_candidates: zombieCandidates,
    memories: memories.map((m) => ({ ...m })),
    recent_reviews: recentReviews.map((r) => ({ ...r })),
    last_reviews_by_type: lastReviewsByType,
    schedule: {
      cron_morning: getSetting(db, 'cron_morning') ?? '0 9 * * *',
      cron_evening: getSetting(db, 'cron_evening') ?? '0 21 * * *',
      cron_salvage: getSetting(db, 'cron_salvage') ?? '0 20 */3 * *',
    },
    push_configured: {
      bark: Boolean(pushCfg.barkUrl.trim()),
      webhook: Boolean(pushCfg.webhookUrl.trim()),
      telegram: Boolean(pushCfg.telegramBotToken.trim() && pushCfg.telegramChatId.trim()),
      agent_webhook: Boolean(extCfg.webhookUrl.trim()),
    },
    last_agent_seen_at: seen.last_agent_seen_at,
    last_agent_name: seen.last_agent_name,
  };
}

export async function applyAgentPatch(
  db: DatabaseSync,
  queue: AiJobQueue,
  payload: AgentPatchPayload,
  opts: { tz?: string; events?: EventHub; agentName?: string } = {},
): Promise<ApplyReducerOutcome & { remaining_pending_count: number }> {
  const targetIds = new Set<number>(payload.processed_log_ids ?? []);
  for (const op of payload.ops) {
    if ('source_log_id' in op && typeof op.source_log_id === 'number') {
      targetIds.add(op.source_log_id);
    }
  }

  const outcome = await queue.enqueue('agent-patch', async () => {
    const timeCtx = getTimeContext(opts.tz);
    wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);

    const actionableLogs: Array<{
      id: number;
      content: string;
      source: string;
      created_at: string;
    }> = [];
    const alreadyProcessedIds: number[] = [];

    if (targetIds.size > 0) {
      const stmt = db.prepare(
        'SELECT id, content, source, process_status, created_at FROM raw_logs WHERE id = ?',
      );
      for (const id of targetIds) {
        const row = stmt.get(id) as
          | {
              id: number;
              content: string;
              source: string;
              process_status: string;
              created_at: string;
            }
          | undefined;
        if (!row) continue;
        if (row.process_status === 'processed') {
          alreadyProcessedIds.push(row.id);
        } else {
          actionableLogs.push({
            id: row.id,
            content: row.content,
            source: row.source,
            created_at: row.created_at,
          });
        }
      }
    }

    const res = applyReducerResult(db, actionableLogs, payload, timeCtx.iso, {
      allowDirectAgentOps: true,
    });
    for (const pid of alreadyProcessedIds) {
      res.warnings.push(`log_id=${pid} 已处理过，已跳过以防重复`);
    }

    const remainRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status IN ('pending', 'failed')`,
      )
      .get() as { cnt: number } | undefined;
    const remainingPending = Number(remainRow?.cnt ?? 0);

    if (payload.job_id !== undefined) {
      completeAgentJob(db, payload.job_id, timeCtx.iso);
    } else if (remainingPending === 0) {
      completeOpenJobsByType(db, 'reduce', timeCtx.iso);
    }

    touchAgentSeen(db, timeCtx.iso, payload.agent_name ?? opts.agentName);
    return { ...res, remaining_pending_count: remainingPending };
  });

  opts.events?.emit('logs');
  opts.events?.emit('jobs');
  opts.events?.emit('dashboard');
  return outcome;
}

export async function publishAgentReview(
  db: DatabaseSync,
  queue: AiJobQueue,
  payload: AgentReviewPayload,
  opts: { tz?: string; fetchFn?: typeof fetch; events?: EventHub; agentName?: string } = {},
): Promise<{ silent: boolean; review: ReviewItem; pushErrors: string[] }> {
  const outcome = await queue.enqueue('agent-review', async () => {
    const timeCtx = getTimeContext(opts.tz);
    wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso);
    const persisted = await persistReviewResult(db, payload.review_type, payload, timeCtx, {
      notify: payload.notify ?? true,
      fetchFn: opts.fetchFn,
    });

    if (payload.job_id !== undefined) {
      completeAgentJob(db, payload.job_id, timeCtx.iso);
    } else {
      completeOpenJobsByType(db, payload.review_type, timeCtx.iso);
    }

    touchAgentSeen(db, timeCtx.iso, payload.agent_name ?? opts.agentName);
    return persisted;
  });

  opts.events?.emit('reviews');
  opts.events?.emit('jobs');
  opts.events?.emit('dashboard');
  return outcome;
}

export function createLogEntry(
  db: DatabaseSync,
  queue: AiJobQueue,
  opts: {
    content: string;
    source: LogSource;
    tz?: string;
    events?: EventHub;
  },
): RawLogItem {
  const timeCtx = getTimeContext(opts.tz);
  const info = db
    .prepare(
      `INSERT INTO raw_logs (content, source, process_status, ai_summary, error_detail, created_at)
       VALUES (?, ?, 'pending', NULL, NULL, ?)`,
    )
    .run(opts.content, opts.source, timeCtx.iso);

  const id = Number(info.lastInsertRowid);
  const row = db
    .prepare(
      'SELECT id, content, source, process_status, ai_summary, error_detail, created_at FROM raw_logs WHERE id = ?',
    )
    .get(id) as unknown as RawLogItem;

  const mode = readAiMode(db);
  if (mode === 'api' && isAiConfigured(db)) {
    queue.scheduleReduce();
  } else if (mode === 'external') {
    queue.scheduleExternalNotify();
  }

  opts.events?.emit('logs', { logId: id });
  opts.events?.emit('dashboard');
  return { ...row };
}

export function searchLogsData(
  db: DatabaseSync,
  params: {
    q?: string;
    from?: string;
    to?: string;
    status?: string;
    limit?: number;
    offset?: number;
  } = {},
): { logs: RawLogItem[]; total: number } {
  const limit = clampInt(params.limit, 50, 1, 200);
  const offset = clampInt(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const q = (params.q ?? '').trim();
  const from = (params.from ?? '').trim();
  const to = (params.to ?? '').trim();
  const status = (params.status ?? '').trim();

  const clauses: string[] = [];
  const sqlParams: Array<string | number> = [];

  if (q) {
    clauses.push(
      "(instr(lower(content), lower(?)) > 0 OR instr(lower(coalesce(ai_summary, '')), lower(?)) > 0)",
    );
    sqlParams.push(q, q);
  }
  if (from) {
    clauses.push('substr(created_at, 1, 10) >= ?');
    sqlParams.push(from);
  }
  if (to) {
    clauses.push('substr(created_at, 1, 10) <= ?');
    sqlParams.push(to);
  }
  if (status) {
    clauses.push('process_status = ?');
    sqlParams.push(status);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs ${whereSql}`)
    .get(...sqlParams) as { cnt: number };

  const rows = db
    .prepare(
      `SELECT id, content, source, process_status, ai_summary, error_detail, created_at
       FROM raw_logs
       ${whereSql}
       ORDER BY id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...sqlParams, limit, offset) as unknown as RawLogItem[];

  return {
    logs: rows.map((r) => ({ ...r })),
    total: totalRow.cnt,
  };
}

export function executeTaskAction(
  db: DatabaseSync,
  taskId: string,
  action: TaskAction,
  opts: { tz?: string; events?: EventHub } = {},
): { task: TaskItem; log_id: number } | null {
  const timeCtx = getTimeContext(opts.tz);
  const existing = db
    .prepare('SELECT id, title FROM tasks WHERE id = ?')
    .get(taskId) as { id: string; title: string } | undefined;

  if (!existing) return null;

  let nextStatus: TaskStatus = 'active';
  let snoozeUntil: string | null = null;
  let logContent = '';

  switch (action) {
    case 'complete':
      nextStatus = 'done';
      logContent = `[快捷操作] 已完成：${existing.title}`;
      break;
    case 'snooze_3d':
      nextStatus = 'snoozed';
      snoozeUntil = addDaysToDateStr(timeCtx.date, 3);
      logContent = `[快捷操作] 推迟3天：${existing.title}`;
      break;
    case 'snooze_7d':
      nextStatus = 'snoozed';
      snoozeUntil = addDaysToDateStr(timeCtx.date, 7);
      logContent = `[快捷操作] 推迟一周：${existing.title}`;
      break;
    case 'drop':
      nextStatus = 'dropped';
      logContent = `[快捷操作] 放弃任务：${existing.title}`;
      break;
    case 'ignore':
      nextStatus = 'ignored';
      logContent = `[纠偏] 误识别为任务，已忽略：${existing.title}`;
      break;
    case 'restore':
      nextStatus = 'active';
      snoozeUntil = null;
      logContent = `[快捷操作] 恢复为活跃任务：${existing.title}`;
      break;
    case 'focus':
      nextStatus = 'active';
      snoozeUntil = null;
      logContent = `[快捷操作] 设为今日焦点：${existing.title}`;
      break;
    case 'unfocus':
      nextStatus = 'active';
      snoozeUntil = null;
      logContent = `[快捷操作] 移出今日焦点：${existing.title}`;
      break;
  }

  let logId = 0;
  inTransaction(db, () => {
    if (action === 'focus') {
      demoteExcessFocusTasks(db, taskId);
      db.prepare(
        `UPDATE tasks
         SET status = 'active',
             snooze_until = NULL,
             is_focus = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(timeCtx.iso, taskId);
    } else if (action === 'unfocus') {
      db.prepare(
        `UPDATE tasks
         SET is_focus = 0,
             updated_at = ?
         WHERE id = ?`,
      ).run(timeCtx.iso, taskId);
    } else {
      // 关闭任务时不抹掉 is_focus / zombie_reason：这两个标记决定任务出现在
      // 「今日焦点」还是「长期滞留打捞」，5 秒内撤销要原样带回。看板的焦点/
      // 打捞/活跃三条查询都带 status='active'，完成、搁置与归档查询不看这两个标记，
      // 所以留在关闭态上的标记不会让任务重新露出来。
      db.prepare(
        `UPDATE tasks
         SET status = ?,
             snooze_until = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(nextStatus, snoozeUntil, timeCtx.iso, taskId);
    }

    const logRes = db
      .prepare(
        `INSERT INTO raw_logs (content, source, process_status, ai_summary, error_detail, created_at)
         VALUES (?, 'quick_action', 'skipped', '快捷状态双写', NULL, ?)`,
      )
      .run(logContent, timeCtx.iso);
    logId = Number(logRes.lastInsertRowid);
  });

  const updated = getTaskById(db, taskId)!;

  opts.events?.emit('logs', { logId });
  opts.events?.emit('dashboard');

  return {
    task: updated,
    log_id: logId,
  };
}

export function executeTaskStepAction(
  db: DatabaseSync,
  taskId: string,
  payload: TaskStepActionPayload,
  opts: { tz?: string; events?: EventHub } = {},
):
  | { ok: true; task: TaskItem; promoted_task?: TaskItem; log_id: number }
  | { ok: false; status: 404; error: string } {
  const timeCtx = getTimeContext(opts.tz);
  const existing = db
    .prepare('SELECT id, title, steps_json FROM tasks WHERE id = ?')
    .get(taskId) as { id: string; title: string; steps_json: string } | undefined;

  if (!existing) {
    return { ok: false, status: 404, error: `任务 ${taskId} 不存在` };
  }

  const steps = parseTaskSteps(existing.steps_json);
  const idx = steps.findIndex((s) => s.id === payload.step_id);
  if (idx < 0) {
    return { ok: false, status: 404, error: `步骤 ${payload.step_id} 不存在` };
  }

  const targetStep = steps[idx]!;
  let logId = 0;
  let promotedTaskId: string | null = null;

  if (payload.action === 'toggle') {
    const nextDone = payload.done !== undefined ? payload.done : !targetStep.done;
    steps[idx] = { ...targetStep, done: nextDone };
    const logContent = `[快捷操作] ${nextDone ? '完成步骤' : '取消完成步骤'}（${existing.title}）：${targetStep.title}`;

    inTransaction(db, () => {
      db.prepare(
        `UPDATE tasks
         SET steps_json = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(JSON.stringify(steps), timeCtx.iso, taskId);

      const logRes = db
        .prepare(
          `INSERT INTO raw_logs (content, source, process_status, ai_summary, error_detail, created_at)
           VALUES (?, 'quick_action', 'skipped', '步骤勾选双写', NULL, ?)`,
        )
        .run(logContent, timeCtx.iso);
      logId = Number(logRes.lastInsertRowid);
    });
  } else {
    inTransaction(db, () => {
      const logContent = `[快捷操作] 从「${existing.title}」拎出今日焦点：${targetStep.title}`;
      const logRes = db
        .prepare(
          `INSERT INTO raw_logs (content, source, process_status, ai_summary, error_detail, created_at)
           VALUES (?, 'quick_action', 'skipped', '步骤拎出今日焦点', NULL, ?)`,
        )
        .run(logContent, timeCtx.iso);
      logId = Number(logRes.lastInsertRowid);

      const prevPromoted = targetStep.promoted_task_id
        ? (db
            .prepare('SELECT id FROM tasks WHERE id = ?')
            .get(targetStep.promoted_task_id) as { id: string } | undefined)
        : undefined;

      if (prevPromoted) {
        promotedTaskId = prevPromoted.id;
        demoteExcessFocusTasks(db, promotedTaskId);
        db.prepare(
          `UPDATE tasks
           SET status = 'active',
               snooze_until = NULL,
               is_focus = 1,
               updated_at = ?
           WHERE id = ?`,
        ).run(timeCtx.iso, promotedTaskId);
      } else {
        const newChildId = allocateTaskId(db);
        promotedTaskId = newChildId;
        demoteExcessFocusTasks(db, newChildId);
        db.prepare(
          `INSERT INTO tasks (
             id, title, context, category, analysis, steps_json,
             status, due_date, snooze_until,
             mention_count, is_focus, zombie_reason, parent_task_id, source_log_id,
             created_at, updated_at
           ) VALUES (?, ?, ?, 'action', '', '[]', 'active', NULL, NULL, 1, 1, NULL, ?, ?, ?, ?)`,
        ).run(
          newChildId,
          targetStep.title,
          `来自「${existing.title}」的拆解步骤`,
          existing.id,
          logId,
          timeCtx.iso,
          timeCtx.iso,
        );

        steps[idx] = { ...targetStep, promoted_task_id: newChildId };
        db.prepare(
          `UPDATE tasks
           SET steps_json = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(JSON.stringify(steps), timeCtx.iso, taskId);
      }
    });
  }

  const updatedParent = getTaskById(db, taskId)!;
  const promotedTask = promotedTaskId ? getTaskById(db, promotedTaskId) ?? undefined : undefined;

  opts.events?.emit('logs', { logId });
  opts.events?.emit('dashboard');

  return {
    ok: true,
    task: updatedParent,
    ...(promotedTask ? { promoted_task: promotedTask } : {}),
    log_id: logId,
  };
}

export function getSafeAgentSettings(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
  tz?: string,
) {
  const timeCtx = getTimeContext(tz);
  const ext = readExternalAgentConfig(db);
  return {
    aiMode: readAiMode(db),
    cronMorning: getSetting(db, 'cron_morning') ?? '0 9 * * *',
    cronEvening: getSetting(db, 'cron_evening') ?? '0 21 * * *',
    cronSalvage: getSetting(db, 'cron_salvage') ?? '0 20 */3 * *',
    publicUrl: ext.publicUrl || resolvePublicBaseUrl(db, env),
    aiConfigured: isAiConfigured(db),
    tz: timeCtx.tz,
  };
}

export function updateSafeAgentSettings(
  db: DatabaseSync,
  queue: AiJobQueue,
  cron: CronManager,
  env: NodeJS.ProcessEnv,
  tz: string | undefined,
  payload: AgentSafeSettingsUpdate,
  opts: { events?: EventHub; agentName?: string } = {},
) {
  const cronPairs: Array<[string, string | undefined, string]> = [
    ['cron_morning', payload.cronMorning, '晨间简报 Cron'],
    ['cron_evening', payload.cronEvening, '晚间捡漏 Cron'],
    ['cron_salvage', payload.cronSalvage, '周期打捞 Cron'],
  ];
  for (const [, expr, label] of cronPairs) {
    if (expr !== undefined) {
      const err = validateCronExpr(expr);
      if (err) {
        throw new Error(`${label} 表达式无效：${err}`);
      }
    }
  }

  const timeCtx = getTimeContext(tz);
  inTransaction(db, () => {
    if (payload.aiMode === 'api' || payload.aiMode === 'external') {
      saveAiMode(db, payload.aiMode);
    }
    for (const [key, expr] of cronPairs) {
      if (expr !== undefined) {
        setSetting(db, key, expr.trim());
      }
    }
    if (payload.publicUrl !== undefined) {
      const ext = readExternalAgentConfig(db);
      saveExternalAgentConfig(db, {
        ...ext,
        publicUrl: payload.publicUrl.trim().replace(/\/+$/, ''),
      });
    }
    touchAgentSeen(db, timeCtx.iso, opts.agentName);
  });

  if (readAiMode(db) === 'external') {
    queue.clearPendingTimers();
  }
  cron.reload();

  if (readAiMode(db) === 'api' && isAiConfigured(db)) {
    const pending = db
      .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status = 'pending'`)
      .get() as { cnt: number };
    if ((pending?.cnt ?? 0) > 0) {
      queue.scheduleReduce();
    }
  }

  opts.events?.emit('settings');
  opts.events?.emit('dashboard');
  return getSafeAgentSettings(db, env, tz);
}
