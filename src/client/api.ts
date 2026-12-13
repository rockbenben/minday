import type {
  AdminSettingsResponse,
  AdminSettingsUpdatePayload,
  AdminUserItem,
  AgentJobItem,
  AiEndpoint,
  AuthMeResponse,
  AuthUser,
  DashboardResponse,
  ExternalAgentConfig,
  MemoryItem,
  PushConfig,
  RawLogItem,
  ReviewItem,
  ReviewType,
  SettingsResponse,
  SettingsUpdatePayload,
  TaskAction,
  TaskCategory,
  TaskItem,
  TaskStepActionPayload,
  UserRole,
} from '../shared/types.js';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

const AUTH_PUBLIC_PATHS = new Set(['/api/auth/login', '/api/auth/register', '/api/auth/me']);

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (res.status === 401 && !AUTH_PUBLIC_PATHS.has(path)) {
    unauthorizedHandler?.();
  }

  let data: Record<string, unknown> = {};
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new ApiError(res.status, text.slice(0, 200));
    }
  }

  if (!res.ok) {
    const msg =
      typeof data.error === 'string' && data.error
        ? data.error
        : `请求失败 (${res.status})`;
    throw new ApiError(res.status, msg);
  }

  return data as T;
}

export const api = {
  getMe: () => request<AuthMeResponse>('/api/auth/me'),
  login: (password: string, username?: string) =>
    request<{ ok: boolean; authRequired?: boolean; user: AuthUser | null }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        ...(username?.trim() ? { username: username.trim() } : {}),
        password,
      }),
    }),
  register: (payload: { username: string; displayName?: string; password: string }) =>
    request<{ ok: boolean; user: AuthUser }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  changePassword: (payload: { currentPassword?: string; newPassword: string }) =>
    request<{ ok: boolean; authRequired: boolean }>('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getAdminSettings: () => request<AdminSettingsResponse>('/api/admin/settings'),
  updateAdminSettings: (payload: AdminSettingsUpdatePayload) =>
    request<AdminSettingsResponse>('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testAdminAi: (providerId: string, endpoint: AiEndpoint) =>
    request<{ ok: boolean; reply?: string; error?: string }>('/api/admin/ai/test', {
      method: 'POST',
      body: JSON.stringify({ providerId, endpoint }),
    }),
  getAdminUsers: () => request<{ users: AdminUserItem[] }>('/api/admin/users'),
  createAdminUser: (payload: {
    username: string;
    displayName?: string;
    password: string;
    role?: UserRole;
  }) =>
    request<{ user: AdminUserItem }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateAdminUser: (
    id: number,
    payload: {
      displayName?: string;
      role?: UserRole;
      disabled?: boolean;
      password?: string;
    },
  ) =>
    request<{ user: AdminUserItem }>(`/api/admin/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteAdminUser: (id: number) =>
    request<{ ok: boolean }>(`/api/admin/users/${id}`, {
      method: 'DELETE',
    }),

  getDashboard: () => request<DashboardResponse>('/api/dashboard'),

  createLog: (content: string) =>
    request<{ log: RawLogItem }>('/api/logs', {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),

  getLogs: (params: { limit?: number; offset?: number; q?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.offset) qs.set('offset', String(params.offset));
    if (params.q) qs.set('q', params.q);
    return request<{ logs: RawLogItem[]; total: number }>(`/api/logs?${qs.toString()}`);
  },

  taskAction: (taskId: string, action: TaskAction) =>
    request<{ task: TaskItem; log_id: number }>(`/api/tasks/${encodeURIComponent(taskId)}/action`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  setTaskCategory: (taskId: string, category: TaskCategory) =>
    request<{ task: TaskItem; log_id: number; changed: boolean }>(
      `/api/tasks/${encodeURIComponent(taskId)}/category`,
      {
        method: 'POST',
        body: JSON.stringify({ category }),
      },
    ),

  taskStepAction: (taskId: string, payload: TaskStepActionPayload) =>
    request<{ task: TaskItem; log_id: number }>(
      `/api/tasks/${encodeURIComponent(taskId)}/steps`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  breakdownTask: (taskId: string) =>
    request<{
      ok: boolean;
      mode?: string;
      dispatched?: boolean;
      task?: TaskItem;
      job?: AgentJobItem;
      webhookError?: string;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/breakdown`, {
      method: 'POST',
    }),

  syncNow: () =>
    request<{
      ok: boolean;
      mode?: string;
      dispatched?: boolean;
      job?: AgentJobItem;
      webhookError?: string;
      processed_count?: number;
      remaining_pending_count?: number;
      failed_count?: number;
      error?: string;
    }>('/api/sync', {
      method: 'POST',
    }),

  getReviews: (limit = 20) => request<{ reviews: ReviewItem[] }>(`/api/reviews?limit=${limit}`),
  markReviewRead: (id: number) =>
    request<{ ok: boolean }>(`/api/reviews/${id}/read`, { method: 'POST' }),
  triggerReview: (type: ReviewType, dryRun = false) =>
    request<{
      skipped: boolean;
      dryRun: boolean;
      silent: boolean;
      review: ReviewItem | null;
      previewMessage?: string;
      pushErrors?: string[];
      dispatched?: boolean;
      job?: AgentJobItem;
      webhookError?: string;
    }>('/api/reviews/trigger', {
      method: 'POST',
      body: JSON.stringify({ type, dry_run: dryRun }),
    }),

  getMemories: (includeArchived = true) =>
    request<{ memories: MemoryItem[] }>(
      `/api/memories?include_archived=${includeArchived ? '1' : '0'}`,
    ),
  archiveMemory: (id: number) =>
    request<{ ok: boolean }>(`/api/memories/${id}/archive`, { method: 'POST' }),
  restoreMemory: (id: number) =>
    request<{ ok: boolean }>(`/api/memories/${id}/restore`, { method: 'POST' }),

  getSettings: () => request<SettingsResponse>('/api/settings'),
  updateSettings: (payload: SettingsUpdatePayload) =>
    request<SettingsResponse>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testAi: (providerId: string, endpoint: AiEndpoint) =>
    request<{ ok: boolean; reply?: string; error?: string }>('/api/settings/ai/test', {
      method: 'POST',
      body: JSON.stringify({ providerId, endpoint }),
    }),
  testAgentWebhook: (externalAgentConfig: Partial<ExternalAgentConfig>) =>
    request<{ ok: boolean; status?: number; latencyMs?: number; error?: string }>(
      '/api/settings/agent-webhook/test',
      {
        method: 'POST',
        body: JSON.stringify(externalAgentConfig),
      },
    ),
  testPush: (pushConfig: Partial<PushConfig>) =>
    request<{ ok: boolean; channels?: string[]; error?: string }>('/api/settings/push/test', {
      method: 'POST',
      body: JSON.stringify(pushConfig),
    }),
  exportBackup: async (
    format: 'markdown' | 'json',
  ): Promise<{ blob: Blob; filename: string }> => {
    const res = await fetch(`/api/export?format=${format}`, {
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      unauthorizedHandler?.();
    }
    if (!res.ok) {
      let msg = `导出失败 (${res.status})`;
      try {
        const data = (await res.json()) as { error?: unknown };
        if (typeof data.error === 'string' && data.error) {
          msg = data.error;
        }
      } catch {
        // Keep HTTP status message
      }
      throw new ApiError(res.status, msg);
    }
    const disposition = res.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/i.exec(disposition);
    const filename =
      match?.[1] ?? `minday-backup.${format === 'json' ? 'json' : 'md'}`;
    const blob = await res.blob();
    return { blob, filename };
  },
  rotateToken: () =>
    request<{ apiToken: string }>('/api/settings/token/rotate', { method: 'POST' }),
};
