import { z } from 'zod';

export const DateStrSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期必须是 YYYY-MM-DD');

export const TaskCategorySchema = z.enum(['action', 'reference', 'idea']);
export type TaskCategory = z.infer<typeof TaskCategorySchema>;

export interface TaskStep {
  id: string;
  title: string;
  done: boolean;
}

export const StepInputSchema = z.union([
  z.string().trim().min(1),
  z.object({
    title: z.string().trim().min(1),
    done: z.boolean().optional(),
  }),
]);
export type StepInput = z.infer<typeof StepInputSchema>;

export const PatchOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'),
    title: z.string().trim().min(1),
    context: z.string().default(''),
    category: TaskCategorySchema.optional(),
    analysis: z.string().optional(),
    steps: z.array(StepInputSchema).max(10).optional(),
    due_date: DateStrSchema.nullable().optional(),
    is_focus: z.boolean().optional(),
    parent_task_id: z.string().trim().min(1).nullable().optional(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('update'),
    task_id: z.string().trim().min(1),
    title: z.string().trim().min(1).optional(),
    context_append: z.string().optional(),
    category: TaskCategorySchema.optional(),
    analysis: z.string().optional(),
    steps: z.array(StepInputSchema).max(10).optional(),
    due_date: DateStrSchema.nullable().optional(),
    reopen: z.boolean().optional(),
    increment_mention: z.boolean().default(true),
    parent_task_id: z.string().trim().min(1).nullable().optional(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('complete'),
    task_id: z.string().trim().min(1),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('drop'),
    task_id: z.string().trim().min(1),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('snooze'),
    task_id: z.string().trim().min(1),
    snooze_until: DateStrSchema,
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('add_memory'),
    content: z.string().trim().min(1),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('archive_memory'),
    memory_id: z.number().int(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('noop'),
    source_log_id: z.number().int(),
    reason: z.string().optional(),
  }),
]);

export type PatchOp = z.infer<typeof PatchOpSchema>;

export const ReducerResponseSchema = z.object({
  ops: z.array(PatchOpSchema),
  daily_focus_ids: z.array(z.string()).max(3).optional(),
  daily_brief: z.string().optional(),
});

export type ReducerResponse = z.infer<typeof ReducerResponseSchema>;

export const AgentPatchOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'),
    title: z.string().trim().min(1),
    context: z.string().default(''),
    category: TaskCategorySchema.optional(),
    analysis: z.string().optional(),
    steps: z.array(StepInputSchema).max(10).optional(),
    due_date: DateStrSchema.nullable().optional(),
    is_focus: z.boolean().optional(),
    parent_task_id: z.string().trim().min(1).nullable().optional(),
    source_log_id: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('update'),
    task_id: z.string().trim().min(1),
    title: z.string().trim().min(1).optional(),
    context_append: z.string().optional(),
    category: TaskCategorySchema.optional(),
    analysis: z.string().optional(),
    steps: z.array(StepInputSchema).max(10).optional(),
    due_date: DateStrSchema.nullable().optional(),
    reopen: z.boolean().optional(),
    increment_mention: z.boolean().default(true),
    clear_zombie: z.boolean().optional(),
    zombie_reason: z.string().trim().nullable().optional(),
    parent_task_id: z.string().trim().min(1).nullable().optional(),
    source_log_id: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('complete'),
    task_id: z.string().trim().min(1),
    source_log_id: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('drop'),
    task_id: z.string().trim().min(1),
    source_log_id: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('snooze'),
    task_id: z.string().trim().min(1),
    snooze_until: DateStrSchema,
    source_log_id: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('add_memory'),
    content: z.string().trim().min(1),
    source_log_id: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('archive_memory'),
    memory_id: z.number().int(),
    source_log_id: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('noop'),
    source_log_id: z.number().int(),
    reason: z.string().optional(),
  }),
]);

export type AgentPatchOp = z.infer<typeof AgentPatchOpSchema>;

export const ReviewTypeSchema = z.enum(['morning', 'evening', 'salvage', 'summary']);
export type ReviewType = z.infer<typeof ReviewTypeSchema>;

export const AgentJobTypeSchema = z.enum(['reduce', 'morning', 'evening', 'salvage', 'summary']);
export type AgentJobType = z.infer<typeof AgentJobTypeSchema>;
export type AgentJobStatus = 'pending' | 'claimed' | 'done' | 'failed';

export interface AgentJobItem {
  id: number;
  job_type: AgentJobType;
  trigger_source: string;
  status: AgentJobStatus;
  payload_json: string | null;
  claimed_by: string | null;
  claimed_until: string | null;
  error_detail: string | null;
  created_at: string;
  updated_at: string;
}

export const AiModeSchema = z.enum(['api', 'external']);
export type AiMode = z.infer<typeof AiModeSchema>;

export const AgentPatchPayloadSchema = z.object({
  ops: z.array(AgentPatchOpSchema),
  daily_focus_ids: z.array(z.string()).max(3).optional(),
  daily_brief: z.string().optional(),
  processed_log_ids: z.array(z.number().int()).optional(),
  job_id: z.number().int().optional(),
  agent_name: z.string().trim().max(80).optional(),
});
export type AgentPatchPayload = z.infer<typeof AgentPatchPayloadSchema>;

export const ReviewerResponseSchema = z.object({
  silent: z.boolean(),
  message: z.string().default(''),
  daily_brief: z.string().optional(),
  focus_ids: z.array(z.string()).max(3).optional(),
  zombies: z
    .array(
      z.object({
        task_id: z.string().trim().min(1),
        reason: z.string().trim().min(1),
      }),
    )
    .optional(),
});

export type ReviewerResponse = z.infer<typeof ReviewerResponseSchema>;

export const AgentReviewPayloadSchema = ReviewerResponseSchema.extend({
  review_type: ReviewTypeSchema.default('summary'),
  notify: z.boolean().optional(),
  job_id: z.number().int().optional(),
  agent_name: z.string().trim().max(80).optional(),
});
export type AgentReviewPayload = z.infer<typeof AgentReviewPayloadSchema>;

export const AgentSafeSettingsUpdateSchema = z.object({
  aiMode: AiModeSchema.optional(),
  cronMorning: z.string().optional(),
  cronEvening: z.string().optional(),
  cronSalvage: z.string().optional(),
  publicUrl: z.string().optional(),
});
export type AgentSafeSettingsUpdate = z.infer<typeof AgentSafeSettingsUpdateSchema>;

export const TaskActionSchema = z.enum([
  'complete',
  'snooze_3d',
  'snooze_7d',
  'drop',
  'ignore',
  'restore',
  'focus',
  'unfocus',
]);

export type TaskAction = z.infer<typeof TaskActionSchema>;

export const TaskStepActionSchema = z.object({
  action: z.literal('toggle'),
  step_id: z.string().trim().min(1),
  done: z.boolean().optional(),
});
export type TaskStepActionPayload = z.infer<typeof TaskStepActionSchema>;

export const TaskCategoryUpdateSchema = z.object({
  category: TaskCategorySchema,
});
export type TaskCategoryUpdatePayload = z.infer<typeof TaskCategoryUpdateSchema>;

export const TaskBreakdownResponseSchema = z.object({
  category: TaskCategorySchema.optional(),
  analysis: z.string().trim().min(1),
  steps: z.array(StepInputSchema).min(2).max(10),
});
export type TaskBreakdownResponse = z.infer<typeof TaskBreakdownResponseSchema>;

export const AI_THINKING_LEVELS = ['auto', 'off', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AiThinkingLevel = typeof AI_THINKING_LEVELS[number];
export type AiProtocol = 'openai' | 'anthropic';

export const UserRoleSchema = z.enum(['admin', 'user']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const AiConfigSourceSchema = z.enum(['system', 'custom']);
export type AiConfigSource = z.infer<typeof AiConfigSourceSchema>;

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
}

export interface AuthMeResponse {
  authenticated: boolean;
  authRequired: boolean;
  allowRegistration: boolean;
  user: AuthUser | null;
}

export interface SystemAiSummary {
  configured: boolean;
  providerLabel: string;
  model: string;
}

export interface AdminUserItem {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  aiMode: AiMode;
  aiConfigSource: AiConfigSource;
  taskCount: number;
  logCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminSettingsResponse {
  inDocker: boolean;
  aiConfig: AiConfigStore;
  systemAiSummary: SystemAiSummary;
  allowRegistration: boolean;
}

export interface AdminSettingsUpdatePayload {
  aiConfig?: AiConfigStore;
  allowRegistration?: boolean;
}

export interface AiEndpoint {
  protocol: AiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  thinking?: AiThinkingLevel;
  thinkingParams?: Record<string, unknown>;
}

export interface AiConfigStore {
  activeProviderId: string;
  showCodingPlans: boolean;
  endpoints: Record<string, AiEndpoint>;
}

export interface PushConfig {
  barkUrl: string;
  webhookUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
}

export interface ExternalAgentConfig {
  webhookUrl: string;
  webhookSecret: string;
  publicUrl: string;
}

export type LogSource = 'web' | 'api' | 'quick_action' | 'agent';
export type LogProcessStatus = 'pending' | 'processed' | 'skipped' | 'failed';
export type TaskStatus = 'active' | 'done' | 'dropped' | 'snoozed' | 'ignored';

export interface RawLogItem {
  id: number;
  content: string;
  source: LogSource;
  process_status: LogProcessStatus;
  ai_summary: string | null;
  error_detail: string | null;
  created_at: string;
}

export interface TaskItem {
  id: string;
  title: string;
  context: string;
  category: TaskCategory;
  analysis: string;
  steps: TaskStep[];
  status: TaskStatus;
  due_date: string | null;
  snooze_until: string | null;
  mention_count: number;
  is_focus: number;
  zombie_reason: string | null;
  parent_task_id: string | null;
  parent_task_title: string | null;
  source_log_id: number | null;
  source_log_content: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryItem {
  id: number;
  content: string;
  source_log_id: number | null;
  /** 1 = 生效中（参与 AI 上下文），0 = 已归档 */
  active: number;
  created_at: string;
}

export interface ReviewItem {
  id: number;
  review_type: ReviewType;
  content: string;
  read_at: string | null;
  pushed: number;
  created_at: string;
}

export interface SyncState {
  pending_count: number;
  failed_count: number;
  last_error: string | null;
  is_processing: boolean;
  ai_configured: boolean;
  ai_mode: AiMode;
  pending_jobs_count: number;
  last_agent_seen_at: string | null;
  last_agent_name: string | null;
}

export interface DashboardResponse {
  today: string;
  daily_brief: string;
  /** daily_brief 的生成时间（本地 ISO），用于在页面上标注「这是哪天的摘要」。 */
  daily_brief_at: string | null;
  unread_review: ReviewItem | null;
  focus_tasks: TaskItem[];
  zombie_tasks: TaskItem[];
  active_tasks: TaskItem[];
  snoozed_tasks: TaskItem[];
  archived_tasks: TaskItem[];
  sync_state: SyncState;
}

export interface SettingsResponse {
  inDocker: boolean;
  aiMode: AiMode;
  aiConfigSource: AiConfigSource;
  systemAiSummary: SystemAiSummary;
  aiConfig: AiConfigStore;
  cronMorning: string;
  cronEvening: string;
  cronSalvage: string;
  pushConfig: PushConfig;
  externalAgentConfig: ExternalAgentConfig;
  lanUrls: string[];
  apiToken: string;
  authRequired: boolean;
  user: AuthUser;
}

export interface SettingsUpdatePayload {
  aiMode?: AiMode;
  aiConfigSource?: AiConfigSource;
  aiConfig?: AiConfigStore;
  cronMorning?: string;
  cronEvening?: string;
  cronSalvage?: string;
  pushConfig?: Partial<PushConfig>;
  externalAgentConfig?: Partial<ExternalAgentConfig>;
}
