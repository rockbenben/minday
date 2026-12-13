import type { DatabaseSync } from 'node:sqlite';
import {
  type AgentPatchPayload,
  type AgentReviewPayload,
  type AgentSafeSettingsUpdate,
  type LogSource,
  type RawLogItem,
  type ReviewItem,
  type TaskAction,
  type TaskCategory,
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
  readAiConfigSource,
  readAiMode,
  readExternalAgentConfig,
  readPushConfig,
  saveAiMode,
  saveExternalAgentConfig,
} from './ai/settings.js';
import { validateCronExpr, type CronManager } from './cron.js';
import {
  DEFAULT_USER_ID,
  getUserSetting,
  inTransaction,
  setUserSetting,
  wakeExpiredSnoozedTasks,
} from './db.js';
import type { EventHub } from './events.js';
import { resolvePublicBaseUrl } from './network.js';
import {
  TASK_SELECT_SQL,
  demoteExcessFocusTasks,
  getTaskById,
  hydrateTaskRow,
  normalizeCategory,
  parseTaskSteps,
} from './taskUtils.js';
import { addDaysToDateStr, buildLogTimeAnchors, getTimeContext } from './time.js';

export function buildAgentGuideMarkdown(baseUrl: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `# minday · 外部 Agent 全功能托管接入指南

服务地址：\`${cleanBase}\`
鉴权请求头：\`Authorization: Bearer <api_token>\`（每位用户拥有独立 Token，仅读写该用户隔离空间内的记录、任务、记忆、简报与个人设置）

> 本系统支持外部订阅 Agent（Claude Code / Codex / Antigravity / OpenClaw 等）通过 **REST API** 或 **Streamable HTTP MCP（\`${cleanBase}/api/mcp\`）** 完整接管整理、回顾、任务操作、记忆与调度。

---

## 1. 核心协议与接入方式

### 方式 A：Streamable HTTP MCP（推荐，即插即用）
- Endpoint：\`POST ${cleanBase}/api/mcp\`
- Header：\`Authorization: Bearer <api_token>\`
- 暴露工具：\`minday_get_guide\`、\`minday_get_jobs\`、\`minday_claim_job\`、\`minday_complete_job\`、\`minday_fail_job\`、\`minday_get_context\`、\`minday_add_log\`、\`minday_search_logs\`、\`minday_apply_patch\`、\`minday_publish_review\`、\`minday_task_action\`、\`minday_task_category\`、\`minday_task_step\`、\`minday_mark_review_read\`、\`minday_list_reviews\`、\`minday_list_memories\`、\`minday_manage_memory\`、\`minday_get_settings\`、\`minday_update_settings\`。

### 方式 B：REST API
1. \`GET /api/agent/jobs\`：检查是否有待处理作业（\`pending_logs_count\` 与 \`jobs\` 队列，无活可直接退出省额度）。
2. \`POST /api/agent/jobs/:id/claim\`：可选抢占租约（防止多个 Agent 并发重复整理）。
3. \`GET /api/agent/context\`：读取完整上下文（支持 \`from=YYYY-MM-DD\`、\`to=YYYY-MM-DD\`、\`include_archived=1\`、\`log_limit=1..200\`（默认 50））。
4. \`POST /api/agent/patch\`：提交 Patch Ops（支持 \`source_log_id\` 可选用于直接操作；\`create\`/\`update\` 支持 \`category\`（\`action | reference | idea\`）、\`analysis\` 与 \`steps\`（最多 10 条卡内可勾选步骤清单）；**一主题一主卡，禁止把一条心得/多要点输入拆成多张平级任务卡**；\`create\` 支持 \`is_focus: true\`；\`daily_focus_ids: []\` 清空焦点；传 \`job_id\` 可同步核销作业）。
5. \`POST /api/agent/review\`：向 Web 页面顶部简报卡写入回顾（\`review_type\`: \`morning | evening | salvage | summary\`）。
6. \`POST /api/logs\` & \`GET /api/logs\`：写入新记录或分页检索不可变原始记录流（支持 \`from\`, \`to\`, \`status\`, \`q\`, \`limit\`, \`offset\`）。
7. \`POST /api/tasks/:id/action\`：执行确定性双写轻交互（\`complete | snooze_3d | snooze_7d | drop | ignore | restore | focus | unfocus\`）；\`POST /api/tasks/:id/category\`：双写切换任务分类（\`action | reference | idea\`）。
8. \`POST /api/tasks/:id/steps\`：子步骤双写勾选（\`{ action: "toggle", step_id, done? }\`）；\`POST /api/tasks/:id/breakdown\` 触发单条 AI 卡内深度拆解。
9. \`GET /api/agent/memories\` / \`POST /api/agent/memories/:id/archive|restore\`：管理个人背景记忆。
10. \`GET / PUT /api/agent/settings\`：查看与调整非密钥调度配置（\`aiMode\`, \`aiConfigSource\`, \`cronMorning\`, \`cronEvening\`, \`cronSalvage\`, \`publicUrl\`；将某项 Cron 设为空字符串 \`""\` 可关闭该定时简报）。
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
Auth header: \`Authorization: Bearer <YOUR_MINDAY_API_TOKEN>\` (each user has an isolated workspace and personal Bearer token)

## Connection Options

1. **MCP (Preferred)**: Configure Streamable HTTP MCP endpoint \`${cleanBase}/api/mcp\` with header \`Authorization: Bearer <YOUR_MINDAY_API_TOKEN>\`.
2. **REST API**: Call \`GET ${cleanBase}/api/agent/guide\` for the full protocol, Patch Ops rules and prompt rules.

## Standard Heartbeat / Poll Routine

1. Call \`minday_get_jobs\` (or \`GET /api/agent/jobs\`).
   - If \`pending_logs_count === 0\` and \`jobs.length === 0\`, stop immediately (zero LLM work needed).
2. If jobs exist, claim the target job with \`minday_claim_job\` (or \`POST /api/agent/jobs/:id/claim\`).
3. Call \`minday_get_context\` (or \`GET /api/agent/context\`) to inspect \`pending_logs\`, \`open_tasks\`, \`zombie_candidates\`, \`memories\`, and \`recent_reviews\`.
4. Follow the single-level in-card breakdown & default-to-backlog rules:
   - **1 topic = 1 card**: Inputs default to the Backlog (\`create\` with \`due_date: null\`, omit \`is_focus\` / set \`false\`, and set \`category\` to \`"action"\`, \`"reference"\`, or \`"idea"\`). Even if a single log contains 5–10 bullet points or multiple URLs around one event/project/note, create ONLY 1 task card and keep all raw facts/links intact in \`context\` — NEVER split one note into multiple sibling/child task cards.
   - Separate raw facts (\`context\`) from AI in-card breakdown (\`analysis\` + \`steps\`, up to 10 steps): keep simple 1-step errands concise (\`steps: []\`), and digest coarse goals, study links, or multi-point notes in-place inside that card's \`analysis\` and checkable \`steps\`. Put pure strategic insights or conclusions in \`analysis\`/\`context\` instead of fabricating fake "调研 xxx" steps.
   - Follow-ups, progress updates, and breakdown refinements MUST \`update\` the existing \`task_id\` (\`context_append\`, updated \`analysis\`/\`steps\`) instead of creating separate derived child tasks.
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
  userId?: number;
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
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const timeCtx = getTimeContext(opts.tz);
  wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso, userId);

  const logLimit = clampInt(opts.logLimit, 50, 1, 200);
  const includeArchived = Boolean(opts.includeArchived);

  const pendingTotalRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
    )
    .get(userId) as { cnt: number } | undefined;
  const pendingTotal = Number(pendingTotalRow?.cnt ?? 0);

  const pendingRows = db
    .prepare(
      `SELECT id, content, source, process_status, created_at
       FROM raw_logs
       WHERE user_id = ? AND process_status IN ('pending', 'failed')
       ORDER BY id ASC
       LIMIT 100`,
    )
    .all(userId) as Array<{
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

  const where: string[] = ['user_id = ?'];
  const params: Array<string | number> = [userId];
  if (opts.from) {
    where.push('substr(created_at, 1, 10) >= ?');
    params.push(opts.from);
  }
  if (opts.to) {
    where.push('substr(created_at, 1, 10) <= ?');
    params.push(opts.to);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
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
       WHERE t.user_id = ? AND t.status IN ('active', 'snoozed')
       ORDER BY t.is_focus DESC, t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC`,
    )
    .all(userId) as Array<Record<string, unknown>>;
  const openTasks = openTaskRows.map(hydrateTaskRow);

  const closedTaskRows = db
    .prepare(
      `${TASK_SELECT_SQL}
       WHERE t.user_id = ? AND t.status IN ('done', 'dropped', 'ignored')
       ORDER BY t.updated_at DESC
       LIMIT ?`,
    )
    .all(userId, includeArchived ? 100 : 20) as Array<Record<string, unknown>>;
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
       WHERE user_id = ? AND active = 1
       ORDER BY id DESC
       LIMIT 20`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const recentReviews = db
    .prepare(
      `SELECT id, review_type, content, read_at, created_at
       FROM reviews
       WHERE user_id = ? AND content != 'SILENT'
       ORDER BY id DESC
       LIMIT 10`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const lastReviewsRows = db
    .prepare(
      `SELECT review_type, MAX(created_at) AS last_at
       FROM reviews
       WHERE user_id = ?
       GROUP BY review_type`,
    )
    .all(userId) as Array<{ review_type: string; last_at: string }>;
  const lastReviewsByType: Record<string, string | null> = {
    morning: null,
    evening: null,
    salvage: null,
    summary: null,
  };
  for (const row of lastReviewsRows) {
    lastReviewsByType[row.review_type] = row.last_at;
  }

  const pushCfg = readPushConfig(db, userId);
  const extCfg = readExternalAgentConfig(db, userId);
  const pendingJobs = listOpenAgentJobs(db, timeCtx.iso, userId);
  const seen = readAgentSeen(db, userId);

  return {
    time: {
      tz: timeCtx.tz,
      today: timeCtx.date,
      date_time: timeCtx.dateTime,
      iso: timeCtx.iso,
      weekday: timeCtx.weekday,
    },
    ai_mode: readAiMode(db, userId),
    daily_brief: getUserSetting(db, userId, 'daily_brief') ?? '',
    daily_brief_at: getUserSetting(db, userId, 'daily_brief_at') || null,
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
      cron_morning: getUserSetting(db, userId, 'cron_morning') ?? '0 9 * * *',
      cron_evening: getUserSetting(db, userId, 'cron_evening') ?? '0 21 * * *',
      cron_salvage: getUserSetting(db, userId, 'cron_salvage') ?? '0 20 */3 * *',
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
  opts: { userId?: number; tz?: string; events?: EventHub; agentName?: string } = {},
): Promise<ApplyReducerOutcome & { remaining_pending_count: number }> {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const targetIds = new Set<number>(payload.processed_log_ids ?? []);
  for (const op of payload.ops) {
    if ('source_log_id' in op && typeof op.source_log_id === 'number') {
      targetIds.add(op.source_log_id);
    }
  }

  const outcome = await queue.enqueueForUser(userId, 'agent-patch', async () => {
    const timeCtx = getTimeContext(opts.tz);
    wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso, userId);

    const actionableLogs: Array<{
      id: number;
      content: string;
      source: string;
      created_at: string;
    }> = [];
    const alreadyProcessedIds: number[] = [];

    if (targetIds.size > 0) {
      const stmt = db.prepare(
        'SELECT id, content, source, process_status, created_at FROM raw_logs WHERE id = ? AND user_id = ?',
      );
      for (const id of targetIds) {
        const row = stmt.get(id, userId) as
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
      userId,
    });
    for (const pid of alreadyProcessedIds) {
      res.warnings.push(`log_id=${pid} 已处理过，已跳过以防重复`);
    }

    const remainRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
      )
      .get(userId) as { cnt: number } | undefined;
    const remainingPending = Number(remainRow?.cnt ?? 0);

    if (payload.job_id !== undefined) {
      completeAgentJob(db, payload.job_id, timeCtx.iso, userId);
    } else if (remainingPending === 0) {
      completeOpenJobsByType(db, 'reduce', timeCtx.iso, userId);
    }

    touchAgentSeen(db, timeCtx.iso, payload.agent_name ?? opts.agentName, userId);
    return { ...res, remaining_pending_count: remainingPending };
  });

  opts.events?.emit(userId, 'logs');
  opts.events?.emit(userId, 'jobs');
  opts.events?.emit(userId, 'dashboard');
  return outcome;
}

export async function publishAgentReview(
  db: DatabaseSync,
  queue: AiJobQueue,
  payload: AgentReviewPayload,
  opts: {
    userId?: number;
    tz?: string;
    fetchFn?: typeof fetch;
    events?: EventHub;
    agentName?: string;
  } = {},
): Promise<{ silent: boolean; review: ReviewItem; pushErrors: string[] }> {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const outcome = await queue.enqueueForUser(userId, 'agent-review', async () => {
    const timeCtx = getTimeContext(opts.tz);
    wakeExpiredSnoozedTasks(db, timeCtx.date, timeCtx.iso, userId);
    const persisted = await persistReviewResult(db, payload.review_type, payload, timeCtx, {
      userId,
      notify: payload.notify ?? true,
      fetchFn: opts.fetchFn,
    });

    if (payload.job_id !== undefined) {
      completeAgentJob(db, payload.job_id, timeCtx.iso, userId);
    } else {
      completeOpenJobsByType(db, payload.review_type, timeCtx.iso, userId);
    }

    touchAgentSeen(db, timeCtx.iso, payload.agent_name ?? opts.agentName, userId);
    return persisted;
  });

  opts.events?.emit(userId, 'reviews');
  opts.events?.emit(userId, 'jobs');
  opts.events?.emit(userId, 'dashboard');
  return outcome;
}

export function createLogEntry(
  db: DatabaseSync,
  queue: AiJobQueue,
  opts: {
    userId?: number;
    content: string;
    source: LogSource;
    tz?: string;
    events?: EventHub;
  },
): RawLogItem {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const timeCtx = getTimeContext(opts.tz);
  const info = db
    .prepare(
      `INSERT INTO raw_logs (user_id, content, source, process_status, ai_summary, error_detail, created_at)
       VALUES (?, ?, ?, 'pending', NULL, NULL, ?)`,
    )
    .run(userId, opts.content, opts.source, timeCtx.iso);

  const id = Number(info.lastInsertRowid);
  const row = db
    .prepare(
      'SELECT id, content, source, process_status, ai_summary, error_detail, created_at FROM raw_logs WHERE id = ? AND user_id = ?',
    )
    .get(id, userId) as unknown as RawLogItem;

  const mode = readAiMode(db, userId);
  if (mode === 'api' && isAiConfigured(db, userId)) {
    queue.scheduleReduce(userId);
  } else if (mode === 'external') {
    queue.scheduleExternalNotify(userId);
  }

  opts.events?.emit(userId, 'logs', { logId: id });
  opts.events?.emit(userId, 'dashboard');
  return { ...row };
}

export function searchLogsData(
  db: DatabaseSync,
  params: {
    userId?: number;
    q?: string;
    from?: string;
    to?: string;
    status?: string;
    limit?: number;
    offset?: number;
  } = {},
): { logs: RawLogItem[]; total: number } {
  const userId = params.userId ?? DEFAULT_USER_ID;
  const limit = clampInt(params.limit, 50, 1, 200);
  const offset = clampInt(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const q = (params.q ?? '').trim();
  const from = (params.from ?? '').trim();
  const to = (params.to ?? '').trim();
  const status = (params.status ?? '').trim();

  const clauses: string[] = ['user_id = ?'];
  const sqlParams: Array<string | number> = [userId];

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

  const whereSql = `WHERE ${clauses.join(' AND ')}`;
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
  opts: { userId?: number; tz?: string; events?: EventHub } = {},
): { task: TaskItem; log_id: number } | null {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const timeCtx = getTimeContext(opts.tz);
  const existing = db
    .prepare('SELECT id, title FROM tasks WHERE id = ? AND user_id = ?')
    .get(taskId, userId) as { id: string; title: string } | undefined;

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
      demoteExcessFocusTasks(db, taskId, userId);
      db.prepare(
        `UPDATE tasks
         SET status = 'active',
             snooze_until = NULL,
             is_focus = 1,
             updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(timeCtx.iso, taskId, userId);
    } else if (action === 'unfocus') {
      db.prepare(
        `UPDATE tasks
         SET is_focus = 0,
             updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(timeCtx.iso, taskId, userId);
    } else {
      db.prepare(
        `UPDATE tasks
         SET status = ?,
             snooze_until = ?,
             updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(nextStatus, snoozeUntil, timeCtx.iso, taskId, userId);
    }

    const logRes = db
      .prepare(
        `INSERT INTO raw_logs (user_id, content, source, process_status, ai_summary, error_detail, created_at)
         VALUES (?, ?, 'quick_action', 'skipped', '快捷状态双写', NULL, ?)`,
      )
      .run(userId, logContent, timeCtx.iso);
    logId = Number(logRes.lastInsertRowid);
  });

  const updated = getTaskById(db, taskId, userId)!;

  opts.events?.emit(userId, 'logs', { logId });
  opts.events?.emit(userId, 'dashboard');

  return {
    task: updated,
    log_id: logId,
  };
}

const CATEGORY_ZH_LABEL: Record<TaskCategory, string> = {
  action: '行动与项目',
  reference: '学习与资料',
  idea: '想法与心得',
};

export function executeTaskCategoryAction(
  db: DatabaseSync,
  taskId: string,
  category: TaskCategory,
  opts: { userId?: number; tz?: string; events?: EventHub } = {},
): { task: TaskItem; log_id: number; changed: boolean } | null {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const existing = db
    .prepare('SELECT id, title, category FROM tasks WHERE id = ? AND user_id = ?')
    .get(taskId, userId) as { id: string; title: string; category: string } | undefined;

  if (!existing) return null;

  const prevCategory = normalizeCategory(existing.category);
  if (prevCategory === category) {
    return {
      task: getTaskById(db, taskId, userId)!,
      log_id: 0,
      changed: false,
    };
  }

  const timeCtx = getTimeContext(opts.tz);
  const logContent = `[纠偏] 调整分类（${existing.title}）：${CATEGORY_ZH_LABEL[prevCategory]} → ${CATEGORY_ZH_LABEL[category]}`;
  let logId = 0;

  inTransaction(db, () => {
    db.prepare(
      `UPDATE tasks
       SET category = ?,
           updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).run(category, timeCtx.iso, taskId, userId);

    const logRes = db
      .prepare(
        `INSERT INTO raw_logs (user_id, content, source, process_status, ai_summary, error_detail, created_at)
         VALUES (?, ?, 'quick_action', 'skipped', '分类纠偏双写', NULL, ?)`,
      )
      .run(userId, logContent, timeCtx.iso);
    logId = Number(logRes.lastInsertRowid);
  });

  const updated = getTaskById(db, taskId, userId)!;
  opts.events?.emit(userId, 'logs', { logId });
  opts.events?.emit(userId, 'dashboard');

  return {
    task: updated,
    log_id: logId,
    changed: true,
  };
}

export function executeTaskStepAction(
  db: DatabaseSync,
  taskId: string,
  payload: TaskStepActionPayload,
  opts: { userId?: number; tz?: string; events?: EventHub } = {},
):
  | { ok: true; task: TaskItem; log_id: number }
  | { ok: false; status: 404; error: string } {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const timeCtx = getTimeContext(opts.tz);
  const existing = db
    .prepare('SELECT id, title, steps_json FROM tasks WHERE id = ? AND user_id = ?')
    .get(taskId, userId) as { id: string; title: string; steps_json: string } | undefined;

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

  const nextDone = payload.done !== undefined ? payload.done : !targetStep.done;
  steps[idx] = { ...targetStep, done: nextDone };
  const logContent = `[快捷操作] ${nextDone ? '完成步骤' : '取消完成步骤'}（${existing.title}）：${targetStep.title}`;

  inTransaction(db, () => {
    db.prepare(
      `UPDATE tasks
       SET steps_json = ?,
           updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).run(JSON.stringify(steps), timeCtx.iso, taskId, userId);

    const logRes = db
      .prepare(
        `INSERT INTO raw_logs (user_id, content, source, process_status, ai_summary, error_detail, created_at)
         VALUES (?, ?, 'quick_action', 'skipped', '步骤勾选双写', NULL, ?)`,
      )
      .run(userId, logContent, timeCtx.iso);
    logId = Number(logRes.lastInsertRowid);
  });

  const updatedParent = getTaskById(db, taskId, userId)!;

  opts.events?.emit(userId, 'logs', { logId });
  opts.events?.emit(userId, 'dashboard');

  return {
    ok: true,
    task: updatedParent,
    log_id: logId,
  };
}

export function getSafeAgentSettings(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
  tz?: string,
  userId: number = DEFAULT_USER_ID,
) {
  const timeCtx = getTimeContext(tz);
  const ext = readExternalAgentConfig(db, userId);
  return {
    aiMode: readAiMode(db, userId),
    aiConfigSource: readAiConfigSource(db, userId),
    cronMorning: getUserSetting(db, userId, 'cron_morning') ?? '0 9 * * *',
    cronEvening: getUserSetting(db, userId, 'cron_evening') ?? '0 21 * * *',
    cronSalvage: getUserSetting(db, userId, 'cron_salvage') ?? '0 20 */3 * *',
    publicUrl: ext.publicUrl || resolvePublicBaseUrl(db, env, undefined, userId),
    aiConfigured: isAiConfigured(db, userId),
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
  opts: { userId?: number; events?: EventHub; agentName?: string } = {},
) {
  const userId = opts.userId ?? DEFAULT_USER_ID;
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
      saveAiMode(db, payload.aiMode, userId);
    }
    for (const [key, expr] of cronPairs) {
      if (expr !== undefined) {
        setUserSetting(db, userId, key, expr.trim());
      }
    }
    if (payload.publicUrl !== undefined) {
      const ext = readExternalAgentConfig(db, userId);
      saveExternalAgentConfig(
        db,
        {
          ...ext,
          publicUrl: payload.publicUrl.trim().replace(/\/+$/, ''),
        },
        userId,
      );
    }
    touchAgentSeen(db, timeCtx.iso, opts.agentName, userId);
  });

  if (readAiMode(db, userId) === 'external') {
    queue.clearPendingTimers(userId);
  }
  cron.reloadUser(userId);

  if (readAiMode(db, userId) === 'api' && isAiConfigured(db, userId)) {
    const pending = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status = 'pending'`,
      )
      .get(userId) as { cnt: number };
    if ((pending?.cnt ?? 0) > 0) {
      queue.scheduleReduce(userId);
    }
  }

  opts.events?.emit(userId, 'settings');
  opts.events?.emit(userId, 'dashboard');
  return getSafeAgentSettings(db, env, tz, userId);
}
