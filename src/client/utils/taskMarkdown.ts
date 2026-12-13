import type { TaskCategory, TaskItem } from '../../shared/types.js';

export const CATEGORY_META: Record<
  TaskCategory,
  { label: string; shortLabel: string; tagColor: string }
> = {
  action: { label: '行动与项目', shortLabel: '行动', tagColor: 'default' },
  reference: { label: '学习与资料', shortLabel: '学习/资料', tagColor: 'blue' },
  idea: { label: '想法与心得', shortLabel: '想法/心得', tagColor: 'purple' },
};

export function formatTaskMarkdown(task: TaskItem): string {
  const lines: string[] = [`# ${task.title}`, ''];

  const meta: string[] = [`- 类型：${CATEGORY_META[task.category].label}`];
  if (task.due_date) {
    meta.push(`- 截止日期：${task.due_date}`);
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

  return `${lines.join('\n')}\n`;
}
