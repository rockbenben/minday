import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  TaskActionSchema,
  TaskCategoryUpdateSchema,
  TaskStepActionSchema,
} from '../../shared/types.js';
import { dispatchExternalAgentWebhook, enqueueAgentJob } from '../agentJobs.js';
import {
  executeTaskAction,
  executeTaskCategoryAction,
  executeTaskStepAction,
} from '../agentService.js';
import { TaskNotFoundError, runTaskBreakdown } from '../ai/breakdown.js';
import type { AiJobQueue } from '../ai/queue.js';
import type { LlmCaller } from '../ai/reducer.js';
import { configProblem, getActiveAiEndpoint, readAiMode } from '../ai/settings.js';
import { getAuthUser } from '../auth.js';
import type { EventHub } from '../events.js';
import { resolvePublicBaseUrl, resolveRequestOrigin } from '../network.js';
import { getTaskById } from '../taskUtils.js';
import { getTimeContext } from '../time.js';

export interface TaskRouteOptions {
  tz?: string;
  env?: NodeJS.ProcessEnv;
  llmCaller?: LlmCaller;
  fetchFn?: typeof fetch;
  events?: EventHub;
}

export function createTaskRoutes(
  db: DatabaseSync,
  queue: AiJobQueue,
  opts: TaskRouteOptions = {},
): Hono {
  const env = opts.env ?? process.env;
  const app = new Hono();

  app.post('/:id/action', async (c) => {
    const user = getAuthUser(c);
    const taskId = c.req.param('id').trim();
    let body: { action?: unknown } = {};
    try {
      body = (await c.req.json()) as { action?: unknown };
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const parsed = TaskActionSchema.safeParse(body.action);
    if (!parsed.success) {
      return c.json({ error: '不支持的任务动作' }, 400);
    }

    const result = executeTaskAction(db, taskId, parsed.data, {
      userId: user.id,
      tz: opts.tz,
      events: opts.events,
    });
    if (!result) {
      return c.json({ error: '任务不存在' }, 404);
    }

    return c.json(result);
  });

  app.post('/:id/category', async (c) => {
    const user = getAuthUser(c);
    const taskId = c.req.param('id').trim();
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const parsed = TaskCategoryUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '分类必须是 action / reference / idea' }, 400);
    }

    const result = executeTaskCategoryAction(db, taskId, parsed.data.category, {
      userId: user.id,
      tz: opts.tz,
      events: opts.events,
    });
    if (!result) {
      return c.json({ error: '任务不存在' }, 404);
    }

    return c.json(result);
  });

  app.post('/:id/steps', async (c) => {
    const user = getAuthUser(c);
    const taskId = c.req.param('id').trim();
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }

    const parsed = TaskStepActionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '无效的步骤操作参数' }, 400);
    }

    const result = executeTaskStepAction(db, taskId, parsed.data, {
      userId: user.id,
      tz: opts.tz,
      events: opts.events,
    });
    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }

    return c.json({
      task: result.task,
      log_id: result.log_id,
    });
  });

  app.post('/:id/breakdown', async (c) => {
    const user = getAuthUser(c);
    const taskId = c.req.param('id').trim();
    const existing = getTaskById(db, taskId, user.id);
    if (!existing) {
      return c.json({ error: '任务不存在' }, 404);
    }

    if (readAiMode(db, user.id) === 'external') {
      const timeCtx = getTimeContext(opts.tz);
      db.prepare(
        `INSERT INTO raw_logs (user_id, content, source, process_status, ai_summary, error_detail, created_at)
         VALUES (?, ?, 'web', 'pending', NULL, NULL, ?)`,
      ).run(
        user.id,
        `请对任务「${existing.title}」（${existing.id}）按任务执行视角做切入分析，并拆解出 3~6 条可执行步骤清单（通过 update 写回 analysis 与 steps）。`,
        timeCtx.iso,
      );
      const { job } = enqueueAgentJob(db, {
        userId: user.id,
        jobType: 'reduce',
        triggerSource: 'manual',
        nowIso: timeCtx.iso,
        dedupePending: true,
      });
      const pendingRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM raw_logs WHERE user_id = ? AND process_status IN ('pending', 'failed')`,
        )
        .get(user.id) as { cnt: number } | undefined;
      const webhook = await dispatchExternalAgentWebhook(
        db,
        {
          event: 'manual.reduce',
          job,
          pendingLogsCount: Number(pendingRow?.cnt ?? 0),
          publicUrl: resolvePublicBaseUrl(db, env, resolveRequestOrigin(c, env), user.id),
          nowIso: timeCtx.iso,
        },
        { userId: user.id, fetchFn: opts.fetchFn },
      );
      opts.events?.emit(user.id, 'logs');
      opts.events?.emit(user.id, 'jobs', { jobId: job.id, jobType: 'reduce' });
      opts.events?.emit(user.id, 'dashboard');
      return c.json({
        ok: true,
        mode: 'external',
        dispatched: true,
        job,
        ...(webhook.error ? { webhookError: webhook.error } : {}),
      });
    }

    const problem = configProblem(getActiveAiEndpoint(db, user.id));
    if (problem) {
      return c.json({ error: problem }, 400);
    }

    try {
      const updated = await queue.enqueueForUser(user.id, 'task-breakdown', () =>
        runTaskBreakdown(db, taskId, {
          userId: user.id,
          tz: opts.tz,
          llmCaller: opts.llmCaller,
        }),
      );
      opts.events?.emit(user.id, 'logs');
      opts.events?.emit(user.id, 'dashboard');
      return c.json({
        ok: true,
        mode: 'api',
        task: updated,
      });
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        return c.json({ error: err.message }, 404);
      }
      return c.json({ error: (err as Error).message || 'AI 拆解失败' }, 502);
    }
  });

  return app;
}
