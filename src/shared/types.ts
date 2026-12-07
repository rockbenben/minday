import { z } from 'zod';

export const DateStrSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期必须是 YYYY-MM-DD');

export const PatchOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'),
    title: z.string().trim().min(1),
    context: z.string().default(''),
    due_date: DateStrSchema.nullable().optional(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('update'),
    task_id: z.string().trim().min(1),
    title: z.string().trim().min(1).optional(),
    context_append: z.string().optional(),
    due_date: DateStrSchema.nullable().optional(),
    reopen: z.boolean().optional(),
    increment_mention: z.boolean().default(true),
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

export const ReviewTypeSchema = z.enum(['morning', 'evening', 'salvage', 'summary']);
export type ReviewType = z.infer<typeof ReviewTypeSchema>;

export const AiModeSchema = z.enum(['api', 'external']);
export type AiMode = z.infer<typeof AiModeSchema>;

export const AgentPatchPayloadSchema = ReducerResponseSchema.extend({
  processed_log_ids: z.array(z.number().int()).optional(),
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
});
export type AgentReviewPayload = z.infer<typeof AgentReviewPayloadSchema>;

export const TaskActionSchema = z.enum([
  'complete',
  'snooze_3d',
  'snooze_7d',
  'drop',
  'ignore',
  'restore',
]);

export type TaskAction = z.infer<typeof TaskActionSchema>;

export type AiThinkingLevel = 'off' | 'low' | 'medium' | 'high';
export type AiProtocol = 'openai' | 'anthropic';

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

export type LogSource = 'web' | 'api' | 'quick_action';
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
  status: TaskStatus;
  due_date: string | null;
  snooze_until: string | null;
  mention_count: number;
  is_focus: number;
  zombie_reason: string | null;
  source_log_id: number | null;
  source_log_content: string | null;
  created_at: string;
  updated_at: string;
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
}

export interface DashboardResponse {
  today: string;
  daily_brief: string;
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
  aiConfig: AiConfigStore;
  cronMorning: string;
  cronEvening: string;
  cronSalvage: string;
  pushConfig: PushConfig;
  apiToken: string;
  authRequired: boolean;
}

export interface SettingsUpdatePayload {
  aiMode?: AiMode;
  aiConfig?: AiConfigStore;
  cronMorning?: string;
  cronEvening?: string;
  cronSalvage?: string;
  pushConfig?: Partial<PushConfig>;
}
