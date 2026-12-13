import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  claimAgentJob,
  completeAgentJob,
  enqueueAgentJob,
  pruneOldAgentJobs,
} from '../src/server/agentJobs.js';
import { AiJobQueue } from '../src/server/ai/queue.js';
import { runReducerBatch } from '../src/server/ai/reducer.js';
import { runReview } from '../src/server/ai/reviewer.js';
import { saveAiConfig, saveAiMode } from '../src/server/ai/settings.js';
import { createApp } from '../src/server/app.js';
import { CronManager } from '../src/server/cron.js';
import {
  DEFAULT_USER_ID,
  ensureBootstrapSettings,
  getUserApiToken,
  openDb,
} from '../src/server/db.js';
import { EventHub } from '../src/server/events.js';
import { detectLanUrls, isDockerBridgeIp } from '../src/server/network.js';

function setupExternalApp(opts: {
  webhookUrl?: string;
  webhookSecret?: string;
  publicUrl?: string;
  fetchFn?: typeof fetch;
} = {}) {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    APP_PASSWORD: 'secret-password',
    TZ: 'Asia/Shanghai',
    AI_MODE: 'external',
    PUBLIC_URL: opts.publicUrl ?? 'http://192.168.1.50:3000',
    AGENT_WEBHOOK_URL: opts.webhookUrl ?? '',
    AGENT_WEBHOOK_SECRET: opts.webhookSecret ?? '',
  };
  const db = openDb(':memory:');
  ensureBootstrapSettings(db, env);
  saveAiConfig(db, {
    activeProviderId: 'test',
    showCodingPlans: false,
    endpoints: {
      test: {
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-should-never-be-called',
        model: 'test-model',
      },
    },
  });

  let llmCalls = 0;
  const events = new EventHub();
  const queue = new AiJobQueue({ debounceMs: 50, maxWaitMs: 100 });
  const cron = new CronManager(db, queue, 'Asia/Shanghai', {
    events,
    env,
    fetchFn: opts.fetchFn,
  });
  const app = createApp({
    db,
    queue,
    cron,
    events,
    env,
    tz: 'Asia/Shanghai',
    fetchFn: opts.fetchFn,
    llmCaller: async () => {
      llmCalls++;
      throw new Error('Built-in LLM must never be called in external mode');
    },
  });

  const apiToken = getUserApiToken(db, DEFAULT_USER_ID);
  return {
    db,
    queue,
    cron,
    events,
    app,
    env,
    apiToken,
    getLlmCalls: () => llmCalls,
  };
}

describe('External agent hosting parity, MCP, and webhook', () => {
  it('blocks built-in LLM in external mode, queues jobs, and dispatches signed webhooks', async () => {
    const webhookRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers: Record<string, string> = {};
      if (init?.headers && !(init.headers instanceof Headers)) {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      webhookRequests.push({ url, headers, body: String(init?.body ?? '') });
      return new Response('ok', { status: 200 });
    };

    const ctx = setupExternalApp({
      webhookUrl: 'http://192.168.1.99:18789/hooks/minday',
      webhookSecret: 'hook-secret-xyz',
      publicUrl: 'http://192.168.1.50:3000',
      fetchFn: mockFetch,
    });

    // Direct reducer / reviewer guard
    ctx.db
      .prepare(`INSERT INTO raw_logs (content, source, process_status, created_at) VALUES ('测试记录', 'web', 'pending', '2026-12-09T10:00:00+08:00')`)
      .run();
    const redRes = await runReducerBatch(ctx.db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () => {
        throw new Error('should not run');
      },
    });
    expect(redRes.skipped).toBe(true);
    const revRes = await runReview(ctx.db, 'morning', {
      tz: 'Asia/Shanghai',
      llmCaller: async () => {
        throw new Error('should not run');
      },
    });
    expect(revRes.skipped).toBe(true);

    // Login web session
    const loginRes = await ctx.app.request('http://192.168.1.50:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // POST /api/sync dispatches reduce job & webhook instead of running built-in LLM
    const syncRes = await ctx.app.request('http://192.168.1.50:3000/api/sync', {
      method: 'POST',
      headers: { cookie },
    });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      ok: boolean;
      mode: string;
      dispatched: boolean;
      job: { id: number; job_type: string };
    };
    expect(syncJson.mode).toBe('external');
    expect(syncJson.dispatched).toBe(true);
    expect(syncJson.job.job_type).toBe('reduce');

    // POST /api/reviews/trigger dispatches morning job & webhook
    const trigRes = await ctx.app.request('http://192.168.1.50:3000/api/reviews/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'morning' }),
    });
    expect(trigRes.status).toBe(200);
    const trigJson = (await trigRes.json()) as {
      dispatched: boolean;
      job: { id: number; job_type: string };
    };
    expect(trigJson.dispatched).toBe(true);
    expect(trigJson.job.job_type).toBe('morning');
    expect(ctx.getLlmCalls()).toBe(0);

    // Verify signed webhook payload
    expect(webhookRequests).toHaveLength(2);
    const firstHook = webhookRequests[0]!;
    expect(firstHook.url).toBe('http://192.168.1.99:18789/hooks/minday');
    expect(firstHook.headers['authorization']).toBe('Bearer hook-secret-xyz');
    const expectedSig = createHmac('sha256', 'hook-secret-xyz')
      .update(firstHook.body, 'utf8')
      .digest('hex');
    expect(firstHook.headers['x-minday-signature']).toBe(`sha256=${expectedSig}`);
    expect(JSON.parse(firstHook.body)).toMatchObject({
      event: 'manual.reduce',
      pending_logs_count: 1,
      public_url: 'http://192.168.1.50:3000',
    });

    // Cron triggerExternalJob works in external mode too
    await ctx.cron.triggerExternalJob('evening');
    expect(webhookRequests).toHaveLength(3);

    ctx.db.close();
  });

  it('supports job deduplication, claim conflict/expiry, direct agent ops, duplicate-log guard, and safe agent settings', async () => {
    const ctx = setupExternalApp();
    const bearer = { authorization: `Bearer ${ctx.apiToken}`, 'x-agent-name': 'claude-code' };

    // Deduplicate pending reduce jobs
    const j1 = enqueueAgentJob(ctx.db, {
      jobType: 'reduce',
      triggerSource: 'capture',
      nowIso: '2026-12-09T10:00:00+08:00',
    });
    const j2 = enqueueAgentJob(ctx.db, {
      jobType: 'reduce',
      triggerSource: 'manual',
      nowIso: '2026-12-09T10:01:00+08:00',
    });
    expect(j1.deduplicated).toBe(false);
    expect(j2.deduplicated).toBe(true);
    expect(j2.job.id).toBe(j1.job.id);

    // Claim via API, conflict on second claim, expire & reclaim
    const claim1 = await ctx.app.request(`http://192.168.1.50:3000/api/agent/jobs/${j1.job.id}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ agent_name: 'agent-a', lease_seconds: 60 }),
    });
    expect(claim1.status).toBe(200);

    const claimConflict = await ctx.app.request(
      `http://192.168.1.50:3000/api/agent/jobs/${j1.job.id}/claim`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer },
        body: JSON.stringify({ agent_name: 'agent-b' }),
      },
    );
    expect(claimConflict.status).toBe(409);

    // Simulate expired lease
    ctx.db
      .prepare(`UPDATE agent_jobs SET claimed_until = '2020-01-01T00:00:00Z' WHERE id = ?`)
      .run(j1.job.id);
    const reclaimed = claimAgentJob(
      ctx.db,
      j1.job.id,
      'agent-b',
      120,
      '2026-12-09T10:05:00+08:00',
    );
    expect(reclaimed.ok).toBe(true);
    if (reclaimed.ok) {
      expect(reclaimed.job.claimed_by).toBe('agent-b');
    }

    // Direct agent patch WITHOUT source_log_id creates audit log & returns created_tasks
    const directPatch = await ctx.app.request('http://192.168.1.50:3000/api/agent/patch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        ops: [
          { op: 'create', title: 'NAS 备份演练', context: '每周一次' },
          { op: 'add_memory', content: '主机在群晖局域网内' },
          { op: 'complete', task_id: 't_missing' },
        ],
        daily_focus_ids: ['t_101'],
        daily_brief: '先完成 NAS 备份演练',
        job_id: j1.job.id,
      }),
    });
    expect(directPatch.status).toBe(200);
    const patchJson = (await directPatch.json()) as {
      created_tasks: Array<{ id: string; title: string }>;
      warnings: string[];
      applied_ops: number;
    };
    expect(patchJson.created_tasks).toEqual([{ op_index: 0, id: 't_101', title: 'NAS 备份演练' }]);
    expect(patchJson.applied_ops).toBe(2);
    expect(patchJson.warnings.some((w) => w.includes('t_missing'))).toBe(true);

    // Job is auto-completed and agent audit logs exist
    const jobsAfter = (await (
      await ctx.app.request('http://192.168.1.50:3000/api/agent/jobs', { headers: bearer })
    ).json()) as { jobs: unknown[] };
    expect(jobsAfter.jobs).toHaveLength(0);

    const agentLogs = ctx.db
      .prepare(`SELECT source, process_status FROM raw_logs WHERE source = 'agent'`)
      .all() as Array<{ source: string; process_status: string }>;
    expect(agentLogs).toHaveLength(2);
    expect(agentLogs.every((l) => l.process_status === 'processed')).toBe(true);

    // Duplicate patch referencing already-processed log should warn & skip re-creation
    const procLogId = Number(
      (
        ctx.db
          .prepare(`INSERT INTO raw_logs (content, source, process_status, created_at) VALUES ('已整理日志', 'web', 'processed', '2026-12-09T09:00:00+08:00')`)
          .run()
      ).lastInsertRowid,
    );
    const dupRes = await ctx.app.request('http://192.168.1.50:3000/api/agent/patch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        ops: [{ op: 'create', title: '不应重复创建的任务', source_log_id: procLogId }],
        processed_log_ids: [procLogId],
        daily_focus_ids: [],
      }),
    });
    const dupJson = (await dupRes.json()) as {
      created_tasks: unknown[];
      warnings: string[];
    };
    expect(dupJson.created_tasks).toHaveLength(0);
    expect(dupJson.warnings.some((w) => w.includes('防重复'))).toBe(true);

    // Focus was cleared by daily_focus_ids: []
    const focusCnt = ctx.db
      .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE is_focus = 1`)
      .get() as { cnt: number };
    expect(focusCnt.cnt).toBe(0);

    // Guide & Skill endpoints expose PUBLIC_URL and core rules
    const guideText = await (
      await ctx.app.request('http://192.168.1.50:3000/api/agent/guide', { headers: bearer })
    ).text();
    expect(guideText).toContain('http://192.168.1.50:3000/api/mcp');
    expect(guideText).toContain('noop');
    expect(guideText).toContain('"silent": true');

    const skillText = await (
      await ctx.app.request('http://192.168.1.50:3000/api/agent/skill', { headers: bearer })
    ).text();
    expect(skillText).toContain('name: minday-assistant');
    expect(skillText).toContain('http://192.168.1.50:3000');

    // Safe agent settings read & update (without exposing /api/settings secrets)
    const secForbidden = await ctx.app.request('http://192.168.1.50:3000/api/settings', {
      headers: bearer,
    });
    expect(secForbidden.status).toBe(401);

    const agentSetPut = await ctx.app.request('http://192.168.1.50:3000/api/agent/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        cronMorning: '30 8 * * *',
        publicUrl: 'http://nas.local:3000/',
      }),
    });
    expect(agentSetPut.status).toBe(200);
    const agentSetJson = (await agentSetPut.json()) as {
      cronMorning: string;
      publicUrl: string;
      apiKey?: string;
    };
    expect(agentSetJson.cronMorning).toBe('30 8 * * *');
    expect(agentSetJson.publicUrl).toBe('http://nas.local:3000');
    expect(agentSetJson.apiKey).toBeUndefined();

    // Dashboard reflects last_agent_seen_at & last_agent_name
    const dash = (await (
      await ctx.app.request('http://192.168.1.50:3000/api/dashboard', { headers: bearer })
    ).json()) as {
      sync_state: { last_agent_seen_at: string | null; last_agent_name: string | null };
    };
    expect(dash.sync_state.last_agent_seen_at).toBeTruthy();
    expect(dash.sync_state.last_agent_name).toBe('claude-code');

    // Memories endpoint archive & restore
    const mems = (await (
      await ctx.app.request('http://192.168.1.50:3000/api/agent/memories', { headers: bearer })
    ).json()) as { memories: Array<{ id: number }> };
    expect(mems.memories).toHaveLength(1);
    const memId = mems.memories[0]!.id;
    await ctx.app.request(`http://192.168.1.50:3000/api/agent/memories/${memId}/archive`, {
      method: 'POST',
      headers: bearer,
    });
    const activeAfterArch = (await (
      await ctx.app.request('http://192.168.1.50:3000/api/agent/memories', { headers: bearer })
    ).json()) as { memories: Array<{ id: number }> };
    expect(activeAfterArch.memories).toHaveLength(0);
    await ctx.app.request(`http://192.168.1.50:3000/api/agent/memories/${memId}/restore`, {
      method: 'POST',
      headers: bearer,
    });
    const activeAfterRest = (await (
      await ctx.app.request('http://192.168.1.50:3000/api/agent/memories', { headers: bearer })
    ).json()) as { memories: Array<{ id: number }> };
    expect(activeAfterRest.memories).toHaveLength(1);

    // Verify malformed ID and 15-active-memory cap parity on /api/agent/memories and /api/agent/context daily_brief_at
    const badAgentMem = await ctx.app.request(
      'http://192.168.1.50:3000/api/agent/memories/12abc/restore',
      { method: 'POST', headers: bearer },
    );
    expect(badAgentMem.status).toBe(400);

    const ctxJson = (await (
      await ctx.app.request('http://192.168.1.50:3000/api/agent/context', { headers: bearer })
    ).json()) as { daily_brief: string; daily_brief_at: string | null };
    expect(ctxJson.daily_brief).toBe('先完成 NAS 备份演练');
    expect(ctxJson.daily_brief_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const archivedAgentId = Number(
      ctx.db
        .prepare(
          `INSERT INTO memory_notes (content, active, created_at) VALUES ('旧背景', 0, '2026-12-01T10:00:00+08:00')`,
        )
        .run().lastInsertRowid,
    );
    for (let i = 2; i <= 15; i++) {
      ctx.db
        .prepare(
          `INSERT INTO memory_notes (content, active, created_at) VALUES (?, 1, '2026-12-09T10:00:00+08:00')`,
        )
        .run(`背景 ${i}`);
    }
    const cappedAgentRestore = await ctx.app.request(
      `http://192.168.1.50:3000/api/agent/memories/${archivedAgentId}/restore`,
      { method: 'POST', headers: bearer },
    );
    expect(cappedAgentRestore.status).toBe(409);

    // Explicit completeAgentJob helper smoke check
    const j3 = enqueueAgentJob(ctx.db, {
      jobType: 'summary',
      triggerSource: 'manual',
      nowIso: '2026-12-09T11:00:00+08:00',
    });
    const done3 = completeAgentJob(ctx.db, j3.job.id, '2026-12-09T11:01:00+08:00');
    expect(done3?.status).toBe('done');

    ctx.db.close();
  });

  it('creates a fresh reduce job while the previous one is claimed, and rejects non-object claim bodies', async () => {
    const ctx = setupExternalApp();
    const bearer = { authorization: `Bearer ${ctx.apiToken}`, 'x-agent-name': 'claude-code' };

    const first = enqueueAgentJob(ctx.db, {
      jobType: 'reduce',
      triggerSource: 'capture',
      nowIso: '2026-12-09T10:00:00+08:00',
    });
    const claim = await ctx.app.request(
      `http://192.168.1.50:3000/api/agent/jobs/${first.job.id}/claim`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer },
        body: JSON.stringify({ agent_name: 'agent-a', lease_seconds: 120 }),
      },
    );
    expect(claim.status).toBe(200);

    // 认领中的作业正在被处理，新记录必须另起一个 pending 作业，
    // 否则 webhook 只会把一个无法再认领的作业推给 Agent（409）。
    const second = enqueueAgentJob(ctx.db, {
      jobType: 'reduce',
      triggerSource: 'capture',
      nowIso: '2026-12-09T10:01:00+08:00',
    });
    expect(second.deduplicated).toBe(false);
    expect(second.job.id).not.toBe(first.job.id);
    expect(second.job.status).toBe('pending');

    const nullBody = await ctx.app.request(
      `http://192.168.1.50:3000/api/agent/jobs/${second.job.id}/claim`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer },
        body: 'null',
      },
    );
    expect(nullBody.status).toBe(400);

    ctx.db.close();
  });

  it('exposes Streamable HTTP MCP (/api/mcp) covering full workflow', async () => {
    const ctx = setupExternalApp();
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${ctx.apiToken}`,
      'x-agent-name': 'openclaw-mcp',
    };

    const mcpCall = async (body: unknown) => {
      return ctx.app.request('http://192.168.1.50:3000/api/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    };

    // 1. initialize
    const initRes = await mcpCall({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(initJson.result.protocolVersion).toBe('2025-03-26');
    expect(initJson.result.serverInfo.name).toBe('minday');

    // 2. notifications/initialized -> 202
    const notifRes = await mcpCall({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifRes.status).toBe(202);

    // 3. tools/list
    const listRes = await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain('minday_get_context');
    expect(toolNames).toContain('minday_apply_patch');
    expect(toolNames).toContain('minday_publish_review');
    expect(toolNames).toContain('minday_task_action');
    expect(toolNames).toContain('minday_update_settings');

    // 4. minday_add_log -> minday_get_context -> minday_apply_patch -> minday_task_action -> minday_publish_review
    const addRes = await mcpCall({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'minday_add_log', arguments: { content: '明天检查 NAS 硬盘 SMART 状态' } },
    });
    const addData = JSON.parse(
      ((await addRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { log: { id: number } };

    const ctxRes = await mcpCall({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'minday_get_context', arguments: {} },
    });
    const ctxData = JSON.parse(
      ((await ctxRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { pending_logs: Array<{ id: number }> };
    expect(ctxData.pending_logs.some((l) => l.id === addData.log.id)).toBe(true);

    // 小数 limit 不应让整个 JSON-RPC 请求崩成 500（SQLite 的 LIMIT 只收整数）
    const floatLimitRes = await mcpCall({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'minday_get_context', arguments: { log_limit: 1.5 } },
    });
    expect(floatLimitRes.status).toBe(200);
    const floatSearchRes = await mcpCall({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'minday_search_logs', arguments: { limit: 2.5, offset: 0.5 } },
    });
    expect(floatSearchRes.status).toBe(200);

    const patchRes = await mcpCall({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'minday_apply_patch',
        arguments: {
          ops: [
            {
              op: 'create',
              title: '检查 NAS 硬盘 SMART 状态',
              due_date: '2026-12-10',
              source_log_id: addData.log.id,
            },
          ],
          processed_log_ids: [addData.log.id],
          daily_focus_ids: ['t_101'],
        },
      },
    });
    const patchData = JSON.parse(
      ((await patchRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { created_tasks: Array<{ id: string }> };
    const createdId = patchData.created_tasks[0]!.id;

    const revRes = await mcpCall({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'minday_publish_review',
        arguments: {
          review_type: 'morning',
          silent: false,
          message: '早安，今天记得检查 NAS 硬盘。',
          focus_ids: [createdId],
          notify: false,
        },
      },
    });
    const revData = JSON.parse(
      ((await revRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { review: { id: number } };
    expect(revData.review.id).toBeGreaterThan(0);

    const actRes = await mcpCall({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'minday_task_action',
        arguments: { task_id: createdId, action: 'complete' },
      },
    });
    const actData = JSON.parse(
      ((await actRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { task: { status: string } };
    expect(actData.task.status).toBe('done');

    const updSetRes = await mcpCall({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'minday_update_settings',
        arguments: { cronEvening: '30 21 * * *' },
      },
    });
    const updSetData = JSON.parse(
      ((await updSetRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { cronEvening: string };
    expect(updSetData.cronEvening).toBe('30 21 * * *');

    saveAiMode(ctx.db, 'api');
    ctx.db.close();
  });

  it('streams SSE events with anti-buffering headers and closes cleanly on shutdown', async () => {
    const ctx = setupExternalApp();
    const ac = new AbortController();
    const res = await ctx.app.request('http://192.168.1.50:3000/api/events', {
      headers: { authorization: `Bearer ${ctx.apiToken}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('cache-control')).toContain('no-cache');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    const text1 = decoder.decode(firstChunk.value);
    expect(text1).toContain('event: connected');

    ctx.events.emit(DEFAULT_USER_ID, 'dashboard', { source: 'test' });
    const secondChunk = await reader.read();
    const text2 = decoder.decode(secondChunk.value);
    expect(text2).toContain('event: dashboard');

    // Server shutdown closes SSE stream cleanly without waiting for client abort
    ctx.events.closeAll();
    const endChunk = await reader.read();
    expect(endChunk.done).toBe(true);

    ac.abort();
    ctx.db.close();
  });

  it('supports new MCP tools (fail_job, list_reviews, list_memories, manage_memory), job pruning, Docker LAN filtering, and webhook test', async () => {
    const webhookHits: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers: Record<string, string> = {};
      if (init?.headers && !(init.headers instanceof Headers)) {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      webhookHits.push({ url, headers, body: String(init?.body ?? '') });
      if (url.includes('fail-endpoint')) {
        return new Response('err', { status: 502 });
      }
      return new Response('ok', { status: 200 });
    };

    const ctx = setupExternalApp({
      webhookUrl: 'http://192.168.1.99:18789/hooks/minday',
      webhookSecret: 'secret-keep-1234',
      publicUrl: '',
      fetchFn: mockFetch,
    });
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${ctx.apiToken}`,
    };

    // 1. Docker bridge IP filtering
    expect(isDockerBridgeIp('172.17.0.2')).toBe(true);
    expect(isDockerBridgeIp('172.31.255.1')).toBe(true);
    expect(isDockerBridgeIp('192.168.1.50')).toBe(false);
    expect(
      detectLanUrls(3000, {
        inDocker: true,
        ips: ['172.17.0.2', '172.22.0.5', '192.168.1.50', '10.0.0.8'],
      }),
    ).toEqual(['http://192.168.1.50:3000', 'http://10.0.0.8:3000']);

    // 2. X-Forwarded-Proto & X-Forwarded-Host flow into /api/agent/skill when PUBLIC_URL is empty
    const skillBehindProxy = await ctx.app.request('http://127.0.0.1:3000/api/agent/skill', {
      headers: {
        authorization: `Bearer ${ctx.apiToken}`,
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'minday.nas.example.com',
      },
    });
    expect(await skillBehindProxy.text()).toContain('https://minday.nas.example.com');

    // 3. New MCP tools: fail_job, list_reviews, list_memories, manage_memory
    const j = enqueueAgentJob(ctx.db, {
      jobType: 'reduce',
      triggerSource: 'manual',
      nowIso: '2026-12-09T12:00:00+08:00',
    });
    const mcpCall = (id: number, name: string, args: Record<string, unknown>) =>
      ctx.app.request('http://127.0.0.1:3000/api/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });

    const failRes = await mcpCall(10, 'minday_fail_job', {
      job_id: j.job.id,
      error_detail: '模型超时',
    });
    const failData = JSON.parse(
      ((await failRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { job: { status: string; error_detail: string } };
    expect(failData.job.status).toBe('failed');
    expect(failData.job.error_detail).toBe('模型超时');

    ctx.db
      .prepare(`INSERT INTO memory_notes (content, active, created_at) VALUES ('长期背景', 1, '2026-12-09T10:00:00+08:00')`)
      .run();
    const listMemRes = await mcpCall(11, 'minday_list_memories', {});
    const listMemData = JSON.parse(
      ((await listMemRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { memories: Array<{ id: number }> };
    expect(listMemData.memories).toHaveLength(1);

    const archMemRes = await mcpCall(12, 'minday_manage_memory', {
      memory_id: listMemData.memories[0]!.id,
      action: 'archive',
    });
    const archMemData = JSON.parse(
      ((await archMemRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { active: number };
    expect(archMemData.active).toBe(0);

    // MCP manage_memory also enforces the 15-active-memory cap on restore
    for (let i = 1; i <= 15; i++) {
      ctx.db
        .prepare(
          `INSERT INTO memory_notes (content, active, created_at) VALUES (?, 1, '2026-12-09T10:00:00+08:00')`,
        )
        .run(`MCP 记忆 ${i}`);
    }
    const cappedMcpRestore = await mcpCall(15, 'minday_manage_memory', {
      memory_id: listMemData.memories[0]!.id,
      action: 'restore',
    });
    const cappedMcpBody = (await cappedMcpRestore.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(cappedMcpBody.result.isError).toBe(true);
    expect(cappedMcpBody.result.content[0]?.text).toContain('15');

    await mcpCall(13, 'minday_publish_review', {
      review_type: 'summary',
      silent: false,
      message: '阶段回顾完成',
      notify: false,
    });
    const listRevRes = await mcpCall(14, 'minday_list_reviews', { limit: 10 });
    const listRevData = JSON.parse(
      ((await listRevRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { reviews: Array<{ content: string }> };
    expect(listRevData.reviews).toHaveLength(1);
    expect(listRevData.reviews[0]?.content).toBe('阶段回顾完成');

    // 4. Auto-prune old finished jobs on enqueueAgentJob + keepLatest cap, while preserving pending jobs
    for (let k = 0; k < 5; k++) {
      ctx.db
        .prepare(
          `INSERT INTO agent_jobs (job_type, trigger_source, status, created_at, updated_at)
           VALUES ('reduce', 'capture', 'done', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')`,
        )
        .run();
    }
    const pendingKeep = enqueueAgentJob(ctx.db, {
      jobType: 'morning',
      triggerSource: 'cron',
      nowIso: '2026-12-09T12:00:00+08:00',
    });
    const oldDoneRemain = ctx.db
      .prepare(`SELECT COUNT(*) AS cnt FROM agent_jobs WHERE status = 'done'`)
      .get() as { cnt: number };
    expect(oldDoneRemain.cnt).toBe(0);

    for (let k = 0; k < 4; k++) {
      ctx.db
        .prepare(
          `INSERT INTO agent_jobs (job_type, trigger_source, status, created_at, updated_at)
           VALUES ('reduce', 'capture', 'done', '2026-12-09T11:00:00+08:00', '2026-12-09T11:00:00+08:00')`,
        )
        .run();
    }
    const prunedByCount = pruneOldAgentJobs(ctx.db, '2026-12-09T12:00:00+08:00', {
      retentionDays: 30,
      keepLatest: 2,
    });
    expect(prunedByCount).toBe(3); // 1 failed + 4 done = 5 finished -> keep latest 2
    const finishedRemain = ctx.db
      .prepare(`SELECT COUNT(*) AS cnt FROM agent_jobs WHERE status IN ('done', 'failed')`)
      .get() as { cnt: number };
    expect(finishedRemain.cnt).toBe(2);
    const stillPending = ctx.db
      .prepare('SELECT status FROM agent_jobs WHERE id = ?')
      .get(pendingKeep.job.id) as { status: string } | undefined;
    expect(stillPending?.status).toBe('pending');

    // 5. POST /api/settings/agent-webhook/test preserves masked secret & reports errors
    const loginRes = await ctx.app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const testOk = await ctx.app.request('http://127.0.0.1:3000/api/settings/agent-webhook/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        webhookUrl: 'http://192.168.1.99:18789/hooks/v2',
        webhookSecret: '••••1234',
      }),
    });
    expect(testOk.status).toBe(200);
    expect(webhookHits[0]?.headers['authorization']).toBe('Bearer secret-keep-1234');
    expect(JSON.parse(webhookHits[0]!.body)).toMatchObject({ event: 'webhook.test', test: true });

    const testFail = await ctx.app.request('http://127.0.0.1:3000/api/settings/agent-webhook/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        webhookUrl: 'http://192.168.1.99:18789/fail-endpoint',
        webhookSecret: '',
      }),
    });
    expect(testFail.status).toBe(400);

    // 6. Manual /api/sync and /api/reviews/trigger surface webhookError when webhook fails, and reject malformed job IDs
    const failHookCtx = setupExternalApp({
      webhookUrl: 'http://192.168.1.99:18789/fail-endpoint',
      fetchFn: mockFetch,
    });
    const failLogin = await failHookCtx.app.request('http://127.0.0.1:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const failCookie = (failLogin.headers.get('set-cookie') ?? '').split(';')[0]!;

    const syncFailRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/sync', {
      method: 'POST',
      headers: { cookie: failCookie },
    });
    expect(syncFailRes.status).toBe(200);
    const syncFailJson = (await syncFailRes.json()) as { dispatched: boolean; webhookError?: string };
    expect(syncFailJson.dispatched).toBe(true);
    expect(syncFailJson.webhookError).toBe('HTTP 502');

    const revFailRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/reviews/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: failCookie },
      body: JSON.stringify({ type: 'morning' }),
    });
    expect(revFailRes.status).toBe(200);
    const revFailJson = (await revFailRes.json()) as { dispatched: boolean; webhookError?: string };
    expect(revFailJson.dispatched).toBe(true);
    expect(revFailJson.webhookError).toBe('HTTP 502');

    const badJobIdRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/agent/jobs/12abc/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${failHookCtx.apiToken}` },
      body: '{}',
    });
    expect(badJobIdRes.status).toBe(400);

    // Salvage candidates include only overdue or repeatedly-mentioned (>5d stale) non-focus tasks,
    // never unscheduled single-mention backlog seeds.
    failHookCtx.db
      .prepare(
        `INSERT INTO tasks (id, title, context, status, due_date, mention_count, is_focus, created_at, updated_at)
         VALUES
           ('t_901', '老旧焦点任务', '', 'active', '2026-10-05', 3, 1, '2026-10-01T09:00:00+08:00', '2026-10-01T09:00:00+08:00'),
           ('t_902', '老旧普通储备项', '', 'active', NULL, 1, 0, '2026-10-01T09:00:00+08:00', '2026-10-01T09:00:00+08:00'),
           ('t_903', '逾期未处理待办', '', 'active', '2026-10-05', 1, 0, '2026-12-01T09:00:00+08:00', '2026-12-01T09:00:00+08:00'),
           ('t_904', '反复提及未推进', '', 'active', NULL, 2, 0, '2026-10-01T09:00:00+08:00', '2026-10-01T09:00:00+08:00')`,
      )
      .run();
    const zombieCtxRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/agent/context', {
      headers: { authorization: `Bearer ${failHookCtx.apiToken}` },
    });
    expect(zombieCtxRes.status).toBe(200);
    const zombieCtxJson = (await zombieCtxRes.json()) as {
      zombie_candidates: Array<{ id: string }>;
    };
    expect(zombieCtxJson.zombie_candidates.map((t) => t.id)).toEqual(['t_903', 't_904']);

    // Verify MCP minday_apply_patch supports create.is_focus, parent_task_id derivation, and focus/unfocus actions
    const mcpPatchRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${failHookCtx.apiToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: {
          name: 'minday_apply_patch',
          arguments: {
            ops: [
              { op: 'create', title: '今天急着修的线上问题', is_focus: true },
              { op: 'create', title: '后续有空研究的资料', due_date: null, parent_task_id: 't_902' },
            ],
          },
        },
      }),
    });
    expect(mcpPatchRes.status).toBe(200);
    const mcpPatchJson = (await mcpPatchRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const patchOutcome = JSON.parse(mcpPatchJson.result.content[0]!.text) as {
      ok: boolean;
      created_tasks: Array<{ id: string; title: string }>;
    };
    expect(patchOutcome.ok).toBe(true);
    expect(patchOutcome.created_tasks).toHaveLength(2);
    const urgentTask = failHookCtx.db
      .prepare('SELECT is_focus FROM tasks WHERE id = ?')
      .get(patchOutcome.created_tasks[0]!.id) as { is_focus: number };
    const laterTask = failHookCtx.db
      .prepare('SELECT is_focus, parent_task_id FROM tasks WHERE id = ?')
      .get(patchOutcome.created_tasks[1]!.id) as { is_focus: number; parent_task_id: string | null };
    expect(urgentTask.is_focus).toBe(1);
    expect(laterTask.is_focus).toBe(0);
    expect(laterTask.parent_task_id).toBe('t_902');

    const mcpFocusRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${failHookCtx.apiToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 78,
        method: 'tools/call',
        params: {
          name: 'minday_task_action',
          arguments: {
            task_id: patchOutcome.created_tasks[1]!.id,
            action: 'focus',
          },
        },
      }),
    });
    expect(mcpFocusRes.status).toBe(200);
    const pinnedRow = failHookCtx.db
      .prepare('SELECT is_focus FROM tasks WHERE id = ?')
      .get(patchOutcome.created_tasks[1]!.id) as { is_focus: number };
    expect(pinnedRow.is_focus).toBe(1);

    // Verify MCP minday_apply_patch with category/analysis/steps and minday_task_step toggle (rejecting promote)
    const mcpStructuredRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${failHookCtx.apiToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 79,
        method: 'tools/call',
        params: {
          name: 'minday_apply_patch',
          arguments: {
            ops: [
              {
                op: 'create',
                title: 'Steam 游戏发布准备',
                category: 'action',
                analysis: '先准备商店页素材与胶囊图。',
                steps: ['注册 Steamworks 与创建 AppID', '制作商店页胶囊图与截图'],
              },
            ],
          },
        },
      }),
    });
    expect(mcpStructuredRes.status).toBe(200);
    const structuredOutcome = JSON.parse(
      ((await mcpStructuredRes.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text,
    ) as { created_tasks: Array<{ id: string }> };
    const steamTaskId = structuredOutcome.created_tasks[0]!.id;

    const mcpStepToggleRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${failHookCtx.apiToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 80,
        method: 'tools/call',
        params: {
          name: 'minday_task_step',
          arguments: {
            task_id: steamTaskId,
            step_id: 's_1',
            action: 'toggle',
          },
        },
      }),
    });
    expect(mcpStepToggleRes.status).toBe(200);
    const stepToggleOutcome = JSON.parse(
      ((await mcpStepToggleRes.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text,
    ) as { ok: boolean; task: { category: string; analysis: string; steps: Array<{ id: string; done: boolean }> } };
    expect(stepToggleOutcome.ok).toBe(true);
    expect(stepToggleOutcome.task.category).toBe('action');
    expect(stepToggleOutcome.task.analysis).toBe('先准备商店页素材与胶囊图。');
    expect(stepToggleOutcome.task.steps[0]?.done).toBe(true);

    const mcpStepPromoteRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${failHookCtx.apiToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 81,
        method: 'tools/call',
        params: {
          name: 'minday_task_step',
          arguments: {
            task_id: steamTaskId,
            step_id: 's_2',
            action: 'promote',
          },
        },
      }),
    });
    expect(mcpStepPromoteRes.status).toBe(200);
    const stepPromoteResJson = (await mcpStepPromoteRes.json()) as {
      result: { isError?: boolean };
    };
    expect(stepPromoteResJson.result.isError).toBe(true);

    const mcpToolsListRes = await failHookCtx.app.request('http://127.0.0.1:3000/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${failHookCtx.apiToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 82, method: 'tools/list' }),
    });
    const toolsListJson = (await mcpToolsListRes.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties?: { action?: { enum?: string[] } } } }> };
    };
    const stepTool = toolsListJson.result.tools.find((t) => t.name === 'minday_task_step');
    expect(stepTool?.inputSchema.properties?.action?.enum).toEqual(['toggle']);

    failHookCtx.db.close();
    ctx.db.close();
  });
});
