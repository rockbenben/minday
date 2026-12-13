import type { DatabaseSync } from 'node:sqlite';
import type { StepInput, TaskCategory, TaskItem, TaskStatus, TaskStep } from '../shared/types.js';

export const TASK_SELECT_SQL = `
  SELECT
    t.id,
    t.title,
    t.context,
    t.category,
    t.analysis,
    t.steps_json,
    t.status,
    t.due_date,
    t.snooze_until,
    t.mention_count,
    t.is_focus,
    t.zombie_reason,
    t.parent_task_id,
    p.title AS parent_task_title,
    t.source_log_id,
    l.content AS source_log_content,
    t.created_at,
    t.updated_at
  FROM tasks t
  LEFT JOIN raw_logs l ON l.id = t.source_log_id
  LEFT JOIN tasks p ON p.id = t.parent_task_id
`;

export function normalizeCategory(raw: unknown): TaskCategory {
  if (raw === 'reference' || raw === 'idea' || raw === 'action') {
    return raw;
  }
  return 'action';
}

export function parseTaskSteps(raw: unknown): TaskStep[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: TaskStep[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      if (!title) continue;
      const id =
        typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `s_${i + 1}`;
      const done = Boolean(rec.done);
      const promoted =
        typeof rec.promoted_task_id === 'string' && rec.promoted_task_id.trim()
          ? rec.promoted_task_id.trim()
          : null;
      out.push({
        id,
        title,
        done,
        ...(promoted ? { promoted_task_id: promoted } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function normalizeStepInputs(
  inputs: StepInput[],
  existingSteps: TaskStep[] = [],
): TaskStep[] {
  const existingByKey = new Map<string, TaskStep>();
  for (const step of existingSteps) {
    existingByKey.set(step.title.trim().toLowerCase(), step);
  }

  const seenTitles = new Set<string>();
  const out: TaskStep[] = [];
  for (const raw of inputs) {
    const title = (typeof raw === 'string' ? raw : raw.title).trim();
    if (!title) continue;
    const key = title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);

    const prev = existingByKey.get(key);
    const explicitDone = typeof raw === 'object' && raw.done !== undefined ? raw.done : undefined;
    const done = explicitDone ?? prev?.done ?? false;
    const promoted = prev?.promoted_task_id ?? null;

    out.push({
      id: `s_${out.length + 1}`,
      title,
      done,
      ...(promoted ? { promoted_task_id: promoted } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

export function hydrateTaskRow(row: Record<string, unknown>): TaskItem {
  return {
    id: String(row.id ?? ''),
    title: String(row.title ?? ''),
    context: typeof row.context === 'string' ? row.context : '',
    category: normalizeCategory(row.category),
    analysis: typeof row.analysis === 'string' ? row.analysis : '',
    steps: parseTaskSteps(row.steps_json),
    status: (typeof row.status === 'string' ? row.status : 'active') as TaskStatus,
    due_date: typeof row.due_date === 'string' ? row.due_date : null,
    snooze_until: typeof row.snooze_until === 'string' ? row.snooze_until : null,
    mention_count: Number(row.mention_count ?? 1),
    is_focus: Number(row.is_focus ?? 0),
    zombie_reason: typeof row.zombie_reason === 'string' ? row.zombie_reason : null,
    parent_task_id: typeof row.parent_task_id === 'string' ? row.parent_task_id : null,
    parent_task_title:
      typeof row.parent_task_title === 'string' ? row.parent_task_title : null,
    source_log_id:
      typeof row.source_log_id === 'number' ? row.source_log_id : null,
    source_log_content:
      typeof row.source_log_content === 'string' ? row.source_log_content : null,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

export function getTaskById(db: DatabaseSync, taskId: string): TaskItem | null {
  const row = db
    .prepare(`${TASK_SELECT_SQL} WHERE t.id = ?`)
    .get(taskId) as Record<string, unknown> | undefined;
  return row ? hydrateTaskRow(row) : null;
}

/** 准备把 targetTaskId 设为今日焦点前，若已有其他活跃焦点超过 2 条则顺位降出最末项，保证活跃焦点总数 <= 3。 */
export function demoteExcessFocusTasks(db: DatabaseSync, targetTaskId: string): void {
  const otherFocus = db
    .prepare(
      `SELECT id FROM tasks
       WHERE status = 'active' AND is_focus = 1 AND id != ?
       ORDER BY due_date IS NULL ASC, due_date ASC, updated_at DESC`,
    )
    .all(targetTaskId) as Array<{ id: string }>;
  if (otherFocus.length > 2) {
    const demoteStmt = db.prepare('UPDATE tasks SET is_focus = 0 WHERE id = ?');
    for (const row of otherFocus.slice(2)) {
      demoteStmt.run(row.id);
    }
  }
}
