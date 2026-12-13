import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  AgentPatchPayloadSchema,
  AgentReviewPayloadSchema,
  AgentSafeSettingsUpdateSchema,
  DateStrSchema,
  TaskActionSchema,
  TaskCategorySchema,
  TaskStepActionSchema,
} from '../../shared/types.js';
import {
  claimAgentJob,
  completeAgentJob,
  failAgentJob,
  listOpenAgentJobs,
  touchAgentSeen,
} from '../agentJobs.js';
import {
  applyAgentPatch,
  buildAgentGuideMarkdown,
  createLogEntry,
  executeTaskAction,
  executeTaskCategoryAction,
  executeTaskStepAction,
  getAgentContextData,
  getSafeAgentSettings,
  publishAgentReview,
  searchLogsData,
  updateSafeAgentSettings,
} from '../agentService.js';
import type { AiJobQueue } from '../ai/queue.js';
import { readAiMode } from '../ai/settings.js';
import { getAuthUser } from '../auth.js';
import type { CronManager } from '../cron.js';
import { MAX_ACTIVE_MEMORIES, setMemoryActive } from '../db.js';
import type { EventHub } from '../events.js';
import { resolvePublicBaseUrl, resolveRequestOrigin } from '../network.js';
import { getTimeContext } from '../time.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'minday_get_guide',
    description: 'Read the minday external agent protocol: REST/MCP endpoints, Patch Ops rules, webhook wake-up, and anti-anxiety / SILENT rules.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'minday_get_jobs',
    description: 'Check pending capture log count and queued external agent jobs (reduce/morning/evening/salvage/summary).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'minday_claim_job',
    description: 'Claim a pending agent job with a lease to avoid duplicate work across agents.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'integer', description: 'Job ID to claim' },
        agent_name: { type: 'string', description: 'Caller agent name' },
        lease_seconds: { type: 'integer', description: 'Lease duration (30-3600s, default 300)' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'minday_complete_job',
    description: 'Mark an agent job as done and clear its error detail.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'integer', description: 'Job ID to complete' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'minday_fail_job',
    description: 'Mark an agent job as failed with a human-readable error detail.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'integer', description: 'Job ID to fail' },
        error_detail: { type: 'string', description: 'Failure reason summary' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'minday_get_context',
    description: 'Get pending logs (with per-log date anchors), open/closed tasks, zombie candidates, memories, recent reviews, and schedule.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Optional YYYY-MM-DD start date filter for logs' },
        to: { type: 'string', description: 'Optional YYYY-MM-DD end date filter for logs' },
        log_limit: { type: 'integer', description: 'Max logs returned (1-200, default 50)' },
        include_archived: { type: 'boolean', description: 'Include up to 100 closed tasks' },
      },
    },
  },
  {
    name: 'minday_add_log',
    description: 'Append a new natural-language raw log entry to minday.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Raw natural language note or task capture (1-10000 chars)' },
      },
      required: ['content'],
    },
  },
  {
    name: 'minday_search_logs',
    description: 'Search or paginate the immutable raw_logs stream.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Keyword filter on content or AI summary' },
        from: { type: 'string', description: 'YYYY-MM-DD start date' },
        to: { type: 'string', description: 'YYYY-MM-DD end date' },
        status: { type: 'string', enum: ['pending', 'processed', 'skipped', 'failed'] },
        limit: { type: 'integer', description: 'Max rows (1-200)' },
        offset: { type: 'integer', description: 'Pagination offset' },
      },
    },
  },
  {
    name: 'minday_apply_patch',
    description: 'Atomically apply incremental Patch Ops (create/update/complete/drop/snooze/add_memory/archive_memory/noop), update daily focus/brief, and mark processed logs.',
    inputSchema: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          description: 'Array of Patch Ops objects. source_log_id is optional for direct agent operations (except noop).',
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: ['create', 'update', 'complete', 'drop', 'snooze', 'add_memory', 'archive_memory', 'noop'],
              },
              source_log_id: { type: 'integer' },
              task_id: { type: 'string' },
              title: { type: 'string' },
              context: { type: 'string' },
              context_append: { type: 'string' },
              category: {
                type: 'string',
                enum: ['action', 'reference', 'idea'],
                description: 'Auto-classified item category: action (project/todo), reference (study/course/link), or idea (takeaways/reflection).',
              },
              analysis: {
                type: 'string',
                description: 'Concise 1-2 sentence task-oriented cut-in analysis (<=90 chars). Omit for trivial 1-step errands.',
              },
              steps: {
                type: 'array',
                description:
                  'Up to 10 concrete actionable checklist steps kept inside this single card (strings or { title, done }). Omit for trivial 1-step errands; do not split a single multi-point note into multiple cards.',
                items: {
                  anyOf: [
                    { type: 'string' },
                    {
                      type: 'object',
                      properties: {
                        title: { type: 'string' },
                        done: { type: 'boolean' },
                      },
                      required: ['title'],
                    },
                  ],
                },
              },
              due_date: { type: ['string', 'null'] },
              is_focus: {
                type: 'boolean',
                description:
                  'For create op only: set true ONLY if this new task is urgent / explicitly for today (max 3 focus tasks total). Omit or false for non-urgent/someday tasks.',
              },
              snooze_until: { type: 'string' },
              reopen: { type: 'boolean' },
              increment_mention: { type: 'boolean' },
              clear_zombie: { type: 'boolean' },
              zombie_reason: { type: ['string', 'null'] },
              parent_task_id: {
                type: ['string', 'null'],
                description:
                  'Legacy optional parent task ID. Keep breakdowns inside steps of a single card instead of splitting notes into child tasks.',
              },
              content: { type: 'string' },
              memory_id: { type: 'integer' },
              reason: { type: 'string' },
            },
            required: ['op'],
          },
        },
        processed_log_ids: { type: 'array', items: { type: 'integer' } },
        daily_focus_ids: { type: 'array', items: { type: 'string' }, description: 'Up to 3 active task IDs; [] clears focus' },
        daily_brief: {
          type: 'string',
          description:
            'Short summary of today\'s focus/rhythm (<=45 chars). Omit when focus did not change; never write operation changelogs like "新增 XXX 任务".',
        },
        job_id: { type: 'integer', description: 'Optional agent job ID to mark done' },
        agent_name: { type: 'string' },
      },
      required: ['ops'],
    },
  },
  {
    name: 'minday_publish_review',
    description: 'Publish a proactive review (morning/evening/salvage/summary) or silent marker to the Web banner and optional push hooks.',
    inputSchema: {
      type: 'object',
      properties: {
        review_type: { type: 'string', enum: ['morning', 'evening', 'salvage', 'summary'] },
        silent: { type: 'boolean' },
        message: { type: 'string' },
        daily_brief: { type: 'string' },
        focus_ids: { type: 'array', items: { type: 'string' } },
        zombies: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              task_id: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['task_id', 'reason'],
          },
        },
        notify: { type: 'boolean' },
        job_id: { type: 'integer' },
        agent_name: { type: 'string' },
      },
      required: ['silent', 'message'],
    },
  },
  {
    name: 'minday_task_action',
    description: 'Execute a deterministic dual-write task action (complete, snooze_3d, snooze_7d, drop, ignore, restore, focus, unfocus).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID e.g. t_101' },
        action: { type: 'string', enum: ['complete', 'snooze_3d', 'snooze_7d', 'drop', 'ignore', 'restore', 'focus', 'unfocus'] },
      },
      required: ['task_id', 'action'],
    },
  },
  {
    name: 'minday_task_category',
    description: 'Switch a task card category deterministically (action, reference, idea) with dual-write audit logging.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID e.g. t_101' },
        category: { type: 'string', enum: ['action', 'reference', 'idea'] },
      },
      required: ['task_id', 'category'],
    },
  },
  {
    name: 'minday_task_step',
    description: 'Toggle a task breakdown step checkbox (done/undone).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID e.g. t_101' },
        step_id: { type: 'string', description: 'Step ID e.g. s_1' },
        action: { type: 'string', enum: ['toggle'] },
        done: { type: 'boolean', description: 'Optional explicit done state for toggle action' },
      },
      required: ['task_id', 'step_id', 'action'],
    },
  },
  {
    name: 'minday_mark_review_read',
    description: 'Mark a published review banner as read.',
    inputSchema: {
      type: 'object',
      properties: {
        review_id: { type: 'integer' },
      },
      required: ['review_id'],
    },
  },
  {
    name: 'minday_list_reviews',
    description: 'List recent non-silent reviews (morning/evening/salvage/summary).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max items (1-50, default 20)' },
      },
    },
  },
  {
    name: 'minday_list_memories',
    description: 'List personal background memory notes.',
    inputSchema: {
      type: 'object',
      properties: {
        include_archived: { type: 'boolean', description: 'Include archived memories (active = 0)' },
      },
    },
  },
  {
    name: 'minday_manage_memory',
    description: 'Archive or restore a personal memory note.',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'integer' },
        action: { type: 'string', enum: ['archive', 'restore'] },
      },
      required: ['memory_id', 'action'],
    },
  },
  {
    name: 'minday_get_settings',
    description:
      'Read non-secret minday settings (aiMode, aiConfigSource, cron expressions, publicUrl, aiConfigured, tz).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'minday_update_settings',
    description:
      'Update non-secret minday settings (aiMode, cronMorning, cronEvening, cronSalvage, publicUrl). Pass "" for a cron field to disable that scheduled briefing.',
    inputSchema: {
      type: 'object',
      properties: {
        aiMode: { type: 'string', enum: ['api', 'external'] },
        cronMorning: { type: 'string', description: '5-field cron expression, or "" to disable.' },
        cronEvening: { type: 'string', description: '5-field cron expression, or "" to disable.' },
        cronSalvage: { type: 'string', description: '5-field cron expression, or "" to disable.' },
        publicUrl: { type: 'string' },
      },
    },
  },
];

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolOk(data: unknown) {
  return {
    content: [
      {
        type: 'text',
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function toolErr(message: string) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

export function createMcpRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  cron: CronManager,
  opts: {
    tz?: string;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    events?: EventHub;
  } = {},
): Hono {
  const env = opts.env ?? process.env;
  const app = new Hono();

  const handleCallTool = async (
    userId: number,
    name: string,
    args: Record<string, unknown>,
    reqOrigin: string | undefined,
    headerAgentName?: string,
  ) => {
    const timeCtx = getTimeContext(opts.tz);
    const agentName =
      (typeof args.agent_name === 'string' && args.agent_name.trim()) ||
      headerAgentName ||
      'mcp-client';
    touchAgentSeen(db, timeCtx.iso, agentName, userId);

    switch (name) {
      case 'minday_get_guide': {
        const baseUrl = resolvePublicBaseUrl(db, env, reqOrigin, userId);
        return toolOk(buildAgentGuideMarkdown(baseUrl));
      }

      case 'minday_get_jobs': {
        const pendingRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
          )
          .get(userId) as { cnt: number } | undefined;
        return toolOk({
          ai_mode: readAiMode(db, userId),
          pending_logs_count: Number(pendingRow?.cnt ?? 0),
          jobs: listOpenAgentJobs(db, timeCtx.iso, userId),
          time: { tz: timeCtx.tz, today: timeCtx.date, iso: timeCtx.iso },
        });
      }

      case 'minday_claim_job': {
        const jobId = Number(args.job_id);
        if (!Number.isInteger(jobId)) return toolErr('job_id 必须是整数');
        const leaseSec = typeof args.lease_seconds === 'number' ? args.lease_seconds : 300;
        const claimed = claimAgentJob(db, jobId, agentName, leaseSec, timeCtx.iso, userId);
        if (!claimed.ok) {
          return toolErr(
            claimed.reason === 'not_found'
              ? `作业 #${jobId} 不存在`
              : `作业 #${jobId} 已被占用或已完成`,
          );
        }
        opts.events?.emit(userId, 'jobs', { jobId });
        opts.events?.emit(userId, 'dashboard');
        return toolOk({ ok: true, job: claimed.job });
      }

      case 'minday_complete_job': {
        const jobId = Number(args.job_id);
        if (!Number.isInteger(jobId)) return toolErr('job_id 必须是整数');
        const job = completeAgentJob(db, jobId, timeCtx.iso, userId);
        if (!job) return toolErr(`作业 #${jobId} 不存在`);
        opts.events?.emit(userId, 'jobs', { jobId });
        opts.events?.emit(userId, 'dashboard');
        return toolOk({ ok: true, job });
      }

      case 'minday_fail_job': {
        const jobId = Number(args.job_id);
        if (!Number.isInteger(jobId)) return toolErr('job_id 必须是整数');
        const detail =
          typeof args.error_detail === 'string' && args.error_detail.trim()
            ? args.error_detail.trim()
            : '外部 Agent 处理失败';
        const job = failAgentJob(db, jobId, detail, timeCtx.iso, userId);
        if (!job) return toolErr(`作业 #${jobId} 不存在`);
        opts.events?.emit(userId, 'jobs', { jobId });
        opts.events?.emit(userId, 'dashboard');
        return toolOk({ ok: true, job });
      }

      case 'minday_get_context': {
        const from = typeof args.from === 'string' ? args.from.trim() : undefined;
        const to = typeof args.to === 'string' ? args.to.trim() : undefined;
        if (from && !DateStrSchema.safeParse(from).success) {
          return toolErr('from 必须是 YYYY-MM-DD 格式');
        }
        if (to && !DateStrSchema.safeParse(to).success) {
          return toolErr('to 必须是 YYYY-MM-DD 格式');
        }
        const logLimit = typeof args.log_limit === 'number' ? args.log_limit : 50;
        const includeArchived = Boolean(args.include_archived);
        return toolOk(
          getAgentContextData(db, {
            userId,
            tz: opts.tz,
            from: from || undefined,
            to: to || undefined,
            logLimit,
            includeArchived,
          }),
        );
      }

      case 'minday_add_log': {
        const content = typeof args.content === 'string' ? args.content.trim() : '';
        if (!content) return toolErr('content 不能为空');
        if (content.length > 10_000) return toolErr('单条记录不能超过 10,000 字符');
        const log = createLogEntry(db, queue, {
          userId,
          content,
          source: 'agent',
          tz: opts.tz,
          events: opts.events,
        });
        return toolOk({ ok: true, log });
      }

      case 'minday_search_logs': {
        const from = typeof args.from === 'string' ? args.from.trim() : undefined;
        const to = typeof args.to === 'string' ? args.to.trim() : undefined;
        if (from && !DateStrSchema.safeParse(from).success) {
          return toolErr('from 必须是 YYYY-MM-DD 格式');
        }
        if (to && !DateStrSchema.safeParse(to).success) {
          return toolErr('to 必须是 YYYY-MM-DD 格式');
        }
        const res = searchLogsData(db, {
          userId,
          q: typeof args.q === 'string' ? args.q : undefined,
          from,
          to,
          status: typeof args.status === 'string' ? args.status : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          offset: typeof args.offset === 'number' ? args.offset : undefined,
        });
        return toolOk(res);
      }

      case 'minday_apply_patch': {
        const parsed = AgentPatchPayloadSchema.safeParse(args);
        if (!parsed.success) {
          const detail = parsed.error.issues
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; ');
          return toolErr(`Patch 校验失败：${detail}`);
        }
        const res = await applyAgentPatch(db, queue, parsed.data, {
          userId,
          tz: opts.tz,
          events: opts.events,
          agentName,
        });
        return toolOk({ ok: true, ...res });
      }

      case 'minday_publish_review': {
        const parsed = AgentReviewPayloadSchema.safeParse(args);
        if (!parsed.success) {
          const detail = parsed.error.issues
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; ');
          return toolErr(`Review 校验失败：${detail}`);
        }
        const res = await publishAgentReview(db, queue, parsed.data, {
          userId,
          tz: opts.tz,
          fetchFn: opts.fetchFn,
          events: opts.events,
          agentName,
        });
        return toolOk({
          ok: true,
          silent: res.silent,
          review: res.review,
          ...(res.pushErrors.length > 0 ? { pushErrors: res.pushErrors } : {}),
        });
      }

      case 'minday_task_action': {
        const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
        if (!taskId) return toolErr('task_id 不能为空');
        const actionParsed = TaskActionSchema.safeParse(args.action);
        if (!actionParsed.success) return toolErr('不支持的任务动作');
        const res = executeTaskAction(db, taskId, actionParsed.data, {
          userId,
          tz: opts.tz,
          events: opts.events,
        });
        if (!res) return toolErr(`任务 ${taskId} 不存在`);
        return toolOk({ ok: true, ...res });
      }

      case 'minday_task_category': {
        const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
        if (!taskId) return toolErr('task_id 不能为空');
        const catParsed = TaskCategorySchema.safeParse(args.category);
        if (!catParsed.success) return toolErr('分类必须是 action / reference / idea');
        const res = executeTaskCategoryAction(db, taskId, catParsed.data, {
          userId,
          tz: opts.tz,
          events: opts.events,
        });
        if (!res) return toolErr(`任务 ${taskId} 不存在`);
        return toolOk({ ok: true, ...res });
      }

      case 'minday_task_step': {
        const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
        if (!taskId) return toolErr('task_id 不能为空');
        const stepParsed = TaskStepActionSchema.safeParse({
          action: args.action,
          step_id: args.step_id,
          ...(typeof args.done === 'boolean' ? { done: args.done } : {}),
        });
        if (!stepParsed.success) {
          return toolErr('无效的步骤操作参数');
        }
        const res = executeTaskStepAction(db, taskId, stepParsed.data, {
          userId,
          tz: opts.tz,
          events: opts.events,
        });
        if (!res.ok) return toolErr(res.error);
        return toolOk(res);
      }

      case 'minday_mark_review_read': {
        const reviewId = Number(args.review_id);
        if (!Number.isInteger(reviewId)) return toolErr('review_id 必须是整数');
        const info = db
          .prepare(
            'UPDATE reviews SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?',
          )
          .run(timeCtx.iso, reviewId, userId);
        if (Number(info.changes ?? 0) === 0) return toolErr(`简报 #${reviewId} 不存在`);
        opts.events?.emit(userId, 'reviews');
        opts.events?.emit(userId, 'dashboard');
        return toolOk({ ok: true });
      }

      case 'minday_list_reviews': {
        const rawLimit = typeof args.limit === 'number' ? Math.floor(args.limit) : 20;
        const limit = Math.min(Math.max(rawLimit, 1), 50);
        const rows = db
          .prepare(
            `SELECT id, review_type, content, read_at, pushed, created_at
             FROM reviews
             WHERE user_id = ? AND content != 'SILENT'
             ORDER BY id DESC
             LIMIT ?`,
          )
          .all(userId, limit) as Array<Record<string, unknown>>;
        return toolOk({ reviews: rows.map((r) => ({ ...r })) });
      }

      case 'minday_list_memories': {
        const includeArchived = Boolean(args.include_archived);
        const rows = db
          .prepare(
            `SELECT id, content, source_log_id, active, created_at
             FROM memory_notes
             WHERE user_id = ?${includeArchived ? '' : ' AND active = 1'}
             ORDER BY id DESC
             LIMIT 50`,
          )
          .all(userId) as Array<Record<string, unknown>>;
        return toolOk({ memories: rows.map((r) => ({ ...r })) });
      }

      case 'minday_manage_memory': {
        const memoryId = Number(args.memory_id);
        if (!Number.isInteger(memoryId) || memoryId <= 0) {
          return toolErr('memory_id 必须是正整数');
        }
        if (args.action !== 'archive' && args.action !== 'restore') {
          return toolErr('action 必须是 archive 或 restore');
        }
        const nextActive: 0 | 1 = args.action === 'restore' ? 1 : 0;
        const result = setMemoryActive(db, memoryId, nextActive, userId);
        if (!result.ok) {
          if (result.reason === 'limit_reached') {
            return toolErr(`已有 ${MAX_ACTIVE_MEMORIES} 条生效记忆，请先归档一条后再恢复`);
          }
          return toolErr(`记忆 #${memoryId} 不存在`);
        }
        opts.events?.emit(userId, 'dashboard');
        return toolOk({ ok: true, memory_id: memoryId, active: nextActive });
      }

      case 'minday_get_settings': {
        return toolOk(getSafeAgentSettings(db, env, opts.tz, userId));
      }

      case 'minday_update_settings': {
        const parsed = AgentSafeSettingsUpdateSchema.safeParse(args);
        if (!parsed.success) {
          const detail = parsed.error.issues
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; ');
          return toolErr(`设置校验失败：${detail}`);
        }
        try {
          const updated = updateSafeAgentSettings(
            db,
            queue,
            cron,
            env,
            opts.tz,
            parsed.data,
            { userId, events: opts.events, agentName },
          );
          return toolOk({ ok: true, ...updated });
        } catch (err) {
          return toolErr((err as Error).message);
        }
      }

      default:
        return null;
    }
  };

  const handleSingleRpc = async (
    userId: number,
    req: JsonRpcRequest,
    reqOrigin: string | undefined,
    headerAgentName?: string,
  ): Promise<Record<string, unknown> | null> => {
    const id = req.id !== undefined ? req.id : null;
    const method = req.method;

    if (!method || typeof method !== 'string') {
      return jsonRpcError(id, -32600, 'Invalid Request');
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      const clientVersion =
        typeof req.params?.protocolVersion === 'string'
          ? req.params.protocolVersion
          : '2025-03-26';
      const protocolVersion =
        clientVersion === '2024-11-05' || clientVersion === '2025-03-26'
          ? clientVersion
          : '2025-03-26';
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'minday',
          version: '1.0.0',
        },
      });
    }

    if (method === 'ping') {
      return jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, { tools: MCP_TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
      const toolArgs =
        req.params?.arguments && typeof req.params.arguments === 'object'
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      if (!toolName) {
        return jsonRpcError(id, -32602, 'Missing tool name');
      }
      const res = await handleCallTool(userId, toolName, toolArgs, reqOrigin, headerAgentName);
      if (!res) {
        return jsonRpcError(id, -32601, `Unknown tool: ${toolName}`);
      }
      return jsonRpcResult(id, res);
    }

    if (req.id === undefined) {
      return null;
    }
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  };

  app.get('/', (c) => {
    return c.json({
      name: 'minday',
      protocol: 'mcp-streamable-http',
      tools: MCP_TOOLS.map((t) => t.name),
    });
  });

  app.delete('/', (c) => {
    return c.json({ ok: true });
  });

  app.post('/', async (c) => {
    const user = getAuthUser(c);
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(jsonRpcError(null, -32700, 'Parse error'), 400);
    }

    const headerAgentName = c.req.header('x-agent-name')?.trim();
    const reqOrigin = resolveRequestOrigin(c, env);

    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return c.json(jsonRpcError(null, -32600, 'Invalid Request'), 400);
      }
      const responses: Array<Record<string, unknown>> = [];
      for (const item of payload) {
        if (!item || typeof item !== 'object') {
          responses.push(jsonRpcError(null, -32600, 'Invalid Request'));
          continue;
        }
        const r = await handleSingleRpc(
          user.id,
          item as JsonRpcRequest,
          reqOrigin,
          headerAgentName,
        );
        if (r) responses.push(r);
      }
      if (responses.length === 0) {
        return c.body(null, 202);
      }
      return c.json(responses);
    }

    if (!payload || typeof payload !== 'object') {
      return c.json(jsonRpcError(null, -32600, 'Invalid Request'), 400);
    }

    const resp = await handleSingleRpc(
      user.id,
      payload as JsonRpcRequest,
      reqOrigin,
      headerAgentName,
    );
    if (!resp) {
      return c.body(null, 202);
    }
    return c.json(resp);
  });

  return app;
}
