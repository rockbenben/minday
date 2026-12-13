import type { TaskCategory, TaskItem, TaskStatus } from '../../shared/types.js';

export const CATEGORY_META: Record<
  TaskCategory,
  { label: string; shortLabel: string; tagColor: string }
> = {
  action: { label: '行动与项目', shortLabel: '行动', tagColor: 'default' },
  reference: { label: '学习与资料', shortLabel: '学习/资料', tagColor: 'blue' },
  idea: { label: '想法与心得', shortLabel: '想法/心得', tagColor: 'purple' },
};

const CHILD_STATUS_TEXT: Record<TaskStatus, string> = {
  active: '待办',
  done: '已完成',
  dropped: '已放弃',
  snoozed: '已延后',
  ignored: '误识别',
};

export function formatTaskMarkdown(
  task: TaskItem,
  derivedChildren: TaskItem[] = [],
): string {
  const lines: string[] = [`# ${task.title}`, ''];

  const meta: string[] = [`- 类型：${CATEGORY_META[task.category].label}`];
  if (task.due_date) {
    meta.push(`- 截止日期：${task.due_date}`);
  }
  if (task.parent_task_id) {
    meta.push(`- 衍生自：${task.parent_task_title ?? task.parent_task_id}`);
  }
  lines.push(...meta);

  if (task.analysis.trim()) {
    lines.push('', '## AI 切入分析', '', task.analysis.trim());
  }

  if (task.steps.length > 0) {
    lines.push('', '## 执行步骤清单', '');
    for (const step of task.steps) {
      lines.push(`- [${step.done ? 'x' : ' '}] ${step.title}`);
    }
  }

  const rawText = task.context.trim() || task.source_log_content?.trim() || '';
  if (rawText) {
    lines.push('', '## 原始记录与补充', '', rawText);
  }

  if (derivedChildren.length > 0) {
    lines.push('', '## 已衍生事项', '');
    for (const child of derivedChildren) {
      const statusText =
        child.status === 'active' && child.is_focus === 1
          ? '今日焦点'
          : CHILD_STATUS_TEXT[child.status];
      lines.push(`- [${statusText}] ${child.title}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
