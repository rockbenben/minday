import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentJobItem, AgentJobType } from '../shared/types.js';
import { readExternalAgentConfig } from './ai/settings.js';
import {
  DEFAULT_USER_ID,
  getUserSetting,
  inTransaction,
  setUserSetting,
} from './db.js';

export function touchAgentSeen(
  db: DatabaseSync,
  nowIso: string,
  agentName?: string | null,
  userId: number = DEFAULT_USER_ID,
): void {
  setUserSetting(db, userId, 'last_agent_seen_at', nowIso);
  const trimmed = agentName?.trim();
  if (trimmed) {
    setUserSetting(db, userId, 'last_agent_name', trimmed.slice(0, 80));
  }
}

export function readAgentSeen(
  db: DatabaseSync,
  userId: number = DEFAULT_USER_ID,
): {
  last_agent_seen_at: string | null;
  last_agent_name: string | null;
} {
  return {
    last_agent_seen_at: getUserSetting(db, userId, 'last_agent_seen_at'),
    last_agent_name: getUserSetting(db, userId, 'last_agent_name'),
  };
}

export function toUtcIso(iso: string): string {
  const ms = Date.parse(iso);
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

export function expireStaleClaims(
  db: DatabaseSync,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): number {
  const nowUtc = toUtcIso(nowIso);
  const info = db
    .prepare(
      `UPDATE agent_jobs
       SET status = 'pending',
           claimed_by = NULL,
           claimed_until = NULL,
           updated_at = ?
       WHERE user_id = ?
         AND status = 'claimed'
         AND claimed_until IS NOT NULL
         AND claimed_until <= ?`,
    )
    .run(nowIso, userId, nowUtc);
  return Number(info.changes ?? 0);
}

export interface EnqueueAgentJobInput {
  userId?: number;
  jobType: AgentJobType;
  triggerSource: string;
  payload?: Record<string, unknown> | null;
  nowIso: string;
  dedupePending?: boolean;
}

export function pruneOldAgentJobs(
  db: DatabaseSync,
  nowIso: string,
  opts: { userId?: number; retentionDays?: number; keepLatest?: number } = {},
): number {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const retentionDays = Math.max(1, opts.retentionDays ?? 30);
  const keepLatest = Math.max(0, opts.keepLatest ?? 200);
  const nowMs = Date.parse(nowIso);
  const cutoffMs = (Number.isFinite(nowMs) ? nowMs : Date.now()) - retentionDays * 86_400_000;

  const finished = db
    .prepare(
      `SELECT id, updated_at FROM agent_jobs
       WHERE user_id = ? AND status IN ('done', 'failed')
       ORDER BY id DESC`,
    )
    .all(userId) as Array<{ id: number; updated_at: string }>;

  const toDelete: number[] = [];
  for (let i = 0; i < finished.length; i++) {
    const row = finished[i]!;
    const ts = Date.parse(row.updated_at);
    const expiredByAge = Number.isFinite(ts) && ts < cutoffMs;
    const beyondKeep = i >= keepLatest;
    if (expiredByAge || beyondKeep) {
      toDelete.push(row.id);
    }
  }

  if (toDelete.length === 0) return 0;
  const delStmt = db.prepare('DELETE FROM agent_jobs WHERE id = ? AND user_id = ?');
  for (const id of toDelete) {
    delStmt.run(id, userId);
  }
  return toDelete.length;
}

export function enqueueAgentJob(
  db: DatabaseSync,
  input: EnqueueAgentJobInput,
): { job: AgentJobItem; deduplicated: boolean } {
  const userId = input.userId ?? DEFAULT_USER_ID;
  const dedupe = input.dedupePending ?? true;
  const payloadJson = input.payload ? JSON.stringify(input.payload) : null;

  return inTransaction(db, () => {
    expireStaleClaims(db, input.nowIso, userId);

    if (dedupe) {
      const existing = db
        .prepare(
          `SELECT * FROM agent_jobs
           WHERE user_id = ? AND job_type = ? AND status = 'pending'
           ORDER BY id ASC
           LIMIT 1`,
        )
        .get(userId, input.jobType) as unknown as AgentJobItem | undefined;

      if (existing) {
        if (payloadJson !== null) {
          db.prepare(
            `UPDATE agent_jobs
             SET payload_json = ?, updated_at = ?
             WHERE id = ? AND user_id = ?`,
          ).run(payloadJson, input.nowIso, existing.id, userId);
        } else {
          db.prepare(
            `UPDATE agent_jobs
             SET updated_at = ?
             WHERE id = ? AND user_id = ?`,
          ).run(input.nowIso, existing.id, userId);
        }
        const refreshed = db
          .prepare('SELECT * FROM agent_jobs WHERE id = ? AND user_id = ?')
          .get(existing.id, userId) as unknown as AgentJobItem;
        pruneOldAgentJobs(db, input.nowIso, { userId });
        return { job: { ...refreshed }, deduplicated: true };
      }
    }

    const res = db
      .prepare(
        `INSERT INTO agent_jobs (
           user_id, job_type, trigger_source, status, payload_json,
           claimed_by, claimed_until, error_detail, created_at, updated_at
         ) VALUES (?, ?, ?, 'pending', ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(userId, input.jobType, input.triggerSource, payloadJson, input.nowIso, input.nowIso);

    const row = db
      .prepare('SELECT * FROM agent_jobs WHERE id = ? AND user_id = ?')
      .get(Number(res.lastInsertRowid), userId) as unknown as AgentJobItem;
    pruneOldAgentJobs(db, input.nowIso, { userId });
    return { job: { ...row }, deduplicated: false };
  });
}

export function listOpenAgentJobs(
  db: DatabaseSync,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): AgentJobItem[] {
  expireStaleClaims(db, nowIso, userId);
  const rows = db
    .prepare(
      `SELECT * FROM agent_jobs
       WHERE user_id = ? AND status IN ('pending', 'claimed')
       ORDER BY id ASC`,
    )
    .all(userId) as unknown as AgentJobItem[];
  return rows.map((r) => ({ ...r }));
}

export function countOpenAgentJobs(
  db: DatabaseSync,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): number {
  expireStaleClaims(db, nowIso, userId);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM agent_jobs WHERE user_id = ? AND status IN ('pending', 'claimed')`,
    )
    .get(userId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function claimAgentJob(
  db: DatabaseSync,
  jobId: number,
  agentName: string,
  leaseSeconds: number,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): { ok: true; job: AgentJobItem } | { ok: false; reason: 'not_found' | 'conflict'; job?: AgentJobItem } {
  const safeLeaseSec = Math.min(Math.max(Math.floor(leaseSeconds) || 300, 30), 3600);
  const nowMs = Date.parse(nowIso);
  const claimUntilIso = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + safeLeaseSec * 1000).toISOString();
  const safeAgent = agentName.trim().slice(0, 80) || 'external-agent';

  return inTransaction(db, () => {
    expireStaleClaims(db, nowIso, userId);
    const existing = db
      .prepare('SELECT * FROM agent_jobs WHERE id = ? AND user_id = ?')
      .get(jobId, userId) as unknown as AgentJobItem | undefined;
    if (!existing) {
      return { ok: false as const, reason: 'not_found' as const };
    }
    if (existing.status !== 'pending') {
      return { ok: false as const, reason: 'conflict' as const, job: { ...existing } };
    }

    db.prepare(
      `UPDATE agent_jobs
       SET status = 'claimed',
           claimed_by = ?,
           claimed_until = ?,
           updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).run(safeAgent, claimUntilIso, nowIso, jobId, userId);

    const updated = db
      .prepare('SELECT * FROM agent_jobs WHERE id = ? AND user_id = ?')
      .get(jobId, userId) as unknown as AgentJobItem;
    return { ok: true as const, job: { ...updated } };
  });
}

export function completeAgentJob(
  db: DatabaseSync,
  jobId: number,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): AgentJobItem | null {
  const info = db
    .prepare(
      `UPDATE agent_jobs
       SET status = 'done',
           claimed_until = NULL,
           error_detail = NULL,
           updated_at = ?
       WHERE id = ? AND user_id = ?`,
    )
    .run(nowIso, jobId, userId);
  if (Number(info.changes ?? 0) === 0) return null;
  const row = db
    .prepare('SELECT * FROM agent_jobs WHERE id = ? AND user_id = ?')
    .get(jobId, userId) as unknown as AgentJobItem | undefined;
  return row ? { ...row } : null;
}

export function failAgentJob(
  db: DatabaseSync,
  jobId: number,
  errorDetail: string,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): AgentJobItem | null {
  const info = db
    .prepare(
      `UPDATE agent_jobs
       SET status = 'failed',
           claimed_until = NULL,
           error_detail = ?,
           updated_at = ?
       WHERE id = ? AND user_id = ?`,
    )
    .run(errorDetail.slice(0, 500), nowIso, jobId, userId);
  if (Number(info.changes ?? 0) === 0) return null;
  const row = db
    .prepare('SELECT * FROM agent_jobs WHERE id = ? AND user_id = ?')
    .get(jobId, userId) as unknown as AgentJobItem | undefined;
  return row ? { ...row } : null;
}

export function completeOpenJobsByType(
  db: DatabaseSync,
  jobType: AgentJobType,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): number {
  const info = db
    .prepare(
      `UPDATE agent_jobs
       SET status = 'done',
           claimed_until = NULL,
           error_detail = NULL,
           updated_at = ?
       WHERE user_id = ?
         AND job_type = ?
         AND status IN ('pending', 'claimed')`,
    )
    .run(nowIso, userId, jobType);
  return Number(info.changes ?? 0);
}

export interface WebhookDispatchResult {
  sent: boolean;
  error?: string;
}

export async function dispatchExternalAgentWebhook(
  db: DatabaseSync,
  payload: {
    event: string;
    job: AgentJobItem;
    pendingLogsCount: number;
    publicUrl: string;
    nowIso: string;
  },
  opts: { userId?: number; fetchFn?: typeof fetch } = {},
): Promise<WebhookDispatchResult> {
  const userId = opts.userId ?? DEFAULT_USER_ID;
  const cfg = readExternalAgentConfig(db, userId);
  const webhookUrl = cfg.webhookUrl.trim();
  if (!webhookUrl) {
    return { sent: false };
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const bodyStr = JSON.stringify({
    event: payload.event,
    job: payload.job,
    pending_logs_count: payload.pendingLogsCount,
    public_url: payload.publicUrl,
    timestamp: payload.nowIso,
  });

  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  const secret = cfg.webhookSecret.trim();
  if (secret) {
    headers['authorization'] = `Bearer ${secret}`;
    const sig = createHmac('sha256', secret).update(bodyStr, 'utf8').digest('hex');
    headers['x-minday-signature'] = `sha256=${sig}`;
  }

  try {
    const res = await fetchFn(webhookUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const errMsg = `HTTP ${res.status}`;
      console.warn(`[agentWebhook] dispatch failed: ${errMsg}`);
      return { sent: false, error: errMsg };
    }
    return { sent: true };
  } catch (err) {
    const errMsg = (err as Error).message || 'Webhook 请求失败';
    console.warn(`[agentWebhook] dispatch error: ${errMsg}`);
    return { sent: false, error: errMsg };
  }
}

export async function testExternalAgentWebhook(
  cfg: { webhookUrl: string; webhookSecret: string; publicUrl: string },
  opts: { nowIso: string; fetchFn?: typeof fetch },
): Promise<{ ok: boolean; status?: number; latencyMs?: number; error?: string }> {
  const webhookUrl = cfg.webhookUrl.trim();
  if (!webhookUrl) {
    return { ok: false, error: '请先填写 Agent 唤醒 Webhook URL' };
  }
  if (!/^https?:\/\//i.test(webhookUrl)) {
    return { ok: false, error: 'Webhook URL 必须以 http:// 或 https:// 开头' };
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const bodyStr = JSON.stringify({
    event: 'webhook.test',
    test: true,
    public_url: cfg.publicUrl,
    timestamp: opts.nowIso,
  });

  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  const secret = cfg.webhookSecret.trim();
  if (secret) {
    headers['authorization'] = `Bearer ${secret}`;
    const sig = createHmac('sha256', secret).update(bodyStr, 'utf8').digest('hex');
    headers['x-minday-signature'] = `sha256=${sig}`;
  }

  const startedAt = Date.now();
  try {
    const res = await fetchFn(webhookUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(10_000),
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: `目标返回 HTTP ${res.status}`,
      };
    }
    return { ok: true, status: res.status, latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: false,
      latencyMs,
      error: (err as Error).message || 'Webhook 请求失败',
    };
  }
}
