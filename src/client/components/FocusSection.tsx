import { useState } from 'react';
import { Button, Dropdown, Tag, Tooltip } from 'antd';
import {
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  MessageOutlined,
  MoreOutlined,
  RollbackOutlined,
  StopOutlined,
} from '@ant-design/icons';
import type { TaskAction, TaskItem } from '../../shared/types.js';
import { renderTextWithLinks } from '../utils/renderTextWithLinks.js';

interface FocusSectionProps {
  today: string;
  dailyBrief: string;
  dailyBriefAt: string | null;
  tasks: TaskItem[];
  childrenByParentId?: Map<string, TaskItem[]>;
  onAction: (task: TaskItem, action: TaskAction) => Promise<void>;
  onFollowUp?: (task: TaskItem) => void;
}

function dueBadge(dueDate: string | null, today: string) {
  if (!dueDate) return null;
  const overdue = dueDate < today;
  const isToday = dueDate === today;
  return (
    <Tag
      color={overdue ? 'error' : isToday ? 'warning' : 'default'}
      className="!m-0 text-[11px]"
    >
      {overdue ? `已逾期 ${dueDate}` : isToday ? '今天到期' : dueDate}
    </Tag>
  );
}

export function FocusSection({
  today,
  dailyBrief,
  dailyBriefAt,
  tasks,
  childrenByParentId,
  onAction,
  onFollowUp,
}: FocusSectionProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  // 摘要可能来自昨天（定时回顾没跑/失败时），标出日期，避免被误读成"今天的安排"。
  const briefDate = dailyBriefAt ? dailyBriefAt.slice(0, 10) : '';
  const briefLabel =
    briefDate && briefDate !== today ? `${briefDate.slice(5)} 摘要：${dailyBrief}` : dailyBrief;

  const run = async (task: TaskItem, action: TaskAction) => {
    const key = `${task.id}:${action}`;
    setBusyKey(key);
    try {
      await onAction(task, action);
    } finally {
      setBusyKey(null);
    }
  };

  if (!dailyBrief && tasks.length === 0) return null;

  if (tasks.length === 0) {
    return (
      <section className="rounded-xl border border-zinc-800/80 bg-[#141417]/60 px-3.5 py-2.5 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
        <Tag className="!m-0 text-[11px]">今日暂无焦点</Tag>
        <span className="leading-relaxed">{briefLabel}</span>
      </section>
    );
  }

  return (
    <section className="space-y-3">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-medium uppercase tracking-wider text-zinc-400 m-0">
            今日焦点
          </h2>
          <span className="text-[11px] text-zinc-500">今日优先推进</span>
        </div>
        {dailyBrief && (
          <p className="text-xs leading-relaxed text-zinc-400 m-0">
            {briefLabel}
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 gap-2.5">
        {tasks.map((task) => {
          const expanded = expandedId === task.id;
          const derivedChildren = childrenByParentId?.get(task.id) ?? [];
          const hasDetails = Boolean(
            task.context || task.source_log_content || derivedChildren.length > 0,
          );
          const moreBusy =
            busyKey === `${task.id}:unfocus` ||
            busyKey === `${task.id}:drop` ||
            busyKey === `${task.id}:ignore`;
          return (
            <div
              key={task.id}
              className="group rounded-xl border border-zinc-800 bg-[#141417] p-3.5 hover:border-zinc-700 transition-colors"
            >
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
                <div
                  className={`min-w-0 flex-1 ${hasDetails ? 'cursor-pointer' : ''}`}
                  role={hasDetails ? 'button' : undefined}
                  tabIndex={hasDetails ? 0 : undefined}
                  aria-expanded={hasDetails ? expanded : undefined}
                  onClick={
                    hasDetails ? () => setExpandedId(expanded ? null : task.id) : undefined
                  }
                  onKeyDown={
                    hasDetails
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setExpandedId(expanded ? null : task.id);
                          }
                        }
                      : undefined
                  }
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-zinc-100">
                      {task.title}
                    </span>
                    {dueBadge(task.due_date, today)}
                    {task.mention_count >= 2 && (
                      <Tag className="!m-0 text-[11px]">提及 {task.mention_count} 次</Tag>
                    )}
                    {task.parent_task_id && (
                      <Tag className="!m-0 text-[11px] text-zinc-400">
                        衍生自 {task.parent_task_title ?? task.parent_task_id}
                      </Tag>
                    )}
                    {derivedChildren.length > 0 && (
                      <Tag color="cyan" className="!m-0 text-[11px]">
                        已衍生 {derivedChildren.length}
                      </Tag>
                    )}
                  </div>
                  {task.context && (
                    <p
                      className={`mt-1 text-xs text-zinc-400 whitespace-pre-wrap m-0 ${
                        expanded ? '' : 'line-clamp-1'
                      }`}
                    >
                      {expanded ? renderTextWithLinks(task.context) : task.context}
                    </p>
                  )}
                  {expanded && derivedChildren.length > 0 && (
                    <div className="mt-2 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-2 space-y-1">
                      <div className="text-[11px] text-zinc-500">
                        已衍生事项（{derivedChildren.length}）
                      </div>
                      {derivedChildren.map((child) => (
                        <div key={child.id} className="text-xs text-zinc-300 truncate">
                          · {child.title}
                        </div>
                      ))}
                    </div>
                  )}
                  {expanded && task.source_log_content && (
                    <div className="mt-2 rounded-lg bg-zinc-900/70 px-2.5 py-1.5 text-[11px] text-zinc-500 whitespace-pre-wrap">
                      来源记录：{renderTextWithLinks(task.source_log_content)}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1 shrink-0 sm:opacity-80 sm:group-hover:opacity-100 transition-opacity">
                  <Button
                    size="small"
                    type="primary"
                    ghost
                    icon={<CheckOutlined />}
                    loading={busyKey === `${task.id}:complete`}
                    onClick={() => void run(task, 'complete')}
                  >
                    完成
                  </Button>
                  <Button
                    size="small"
                    icon={<ClockCircleOutlined />}
                    loading={busyKey === `${task.id}:snooze_3d`}
                    onClick={() => void run(task, 'snooze_3d')}
                  >
                    推迟3天
                  </Button>
                  {onFollowUp && (
                    <Tooltip title="在顶部输入框补充进度、改期或衍生子事项">
                      <Button
                        size="small"
                        type="text"
                        icon={<MessageOutlined />}
                        onClick={() => onFollowUp(task)}
                        className="text-zinc-400 hover:text-zinc-100"
                      >
                        衍生/补充
                      </Button>
                    </Tooltip>
                  )}
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        {
                          key: 'unfocus',
                          icon: <RollbackOutlined />,
                          label: '移出今日焦点',
                          disabled: moreBusy,
                        },
                        {
                          key: 'drop',
                          icon: <CloseOutlined />,
                          label: '放弃任务',
                          disabled: moreBusy,
                        },
                        {
                          key: 'ignore',
                          icon: <StopOutlined />,
                          label: '标为误识别',
                          disabled: moreBusy,
                        },
                      ],
                      onClick: ({ key }) => void run(task, key as TaskAction),
                    }}
                  >
                    <Button
                      size="small"
                      type="text"
                      icon={<MoreOutlined />}
                      loading={moreBusy}
                      aria-label="更多操作"
                      className="text-zinc-400 hover:text-zinc-100"
                    />
                  </Dropdown>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
