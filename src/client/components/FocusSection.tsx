import { useState } from 'react';
import { Button, Tag, Tooltip } from 'antd';
import {
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  MessageOutlined,
  StopOutlined,
} from '@ant-design/icons';
import type { TaskAction, TaskItem } from '../../shared/types.js';

interface FocusSectionProps {
  today: string;
  dailyBrief: string;
  dailyBriefAt: string | null;
  tasks: TaskItem[];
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

  return (
    <section className="space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-xs font-medium uppercase tracking-wider text-zinc-400 m-0">
          今日焦点
        </h2>
        {dailyBrief && (
          <span className="text-xs text-zinc-400 truncate max-w-[75%]" title={briefLabel}>
            {briefLabel}
          </span>
        )}
      </div>

      {tasks.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5">
          {tasks.map((task) => {
            const expanded = expandedId === task.id;
            return (
              <div
                key={task.id}
                className="group rounded-xl border border-zinc-800 bg-[#141417] p-3.5 hover:border-zinc-700 transition-colors"
              >
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
                  <div
                    className="min-w-0 flex-1 cursor-pointer"
                    onClick={() => setExpandedId(expanded ? null : task.id)}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-zinc-100">
                        {task.title}
                      </span>
                      {dueBadge(task.due_date, today)}
                      {task.mention_count >= 2 && (
                        <Tag className="!m-0 text-[11px]">提及 {task.mention_count} 次</Tag>
                      )}
                    </div>
                    {task.context && (
                      <p
                        className={`mt-1 text-xs text-zinc-400 whitespace-pre-wrap m-0 ${
                          expanded ? '' : 'line-clamp-1'
                        }`}
                      >
                        {task.context}
                      </p>
                    )}
                    {expanded && task.source_log_content && (
                      <div className="mt-2 rounded-lg bg-zinc-900/70 px-2.5 py-1.5 text-[11px] text-zinc-500">
                        来源记录：{task.source_log_content}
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
                      <Tooltip title="在顶部输入框补充进度、改期或拆解">
                        <Button
                          size="small"
                          type="text"
                          icon={<MessageOutlined />}
                          onClick={() => onFollowUp(task)}
                          className="text-zinc-400 hover:text-zinc-100"
                        >
                          补充
                        </Button>
                      </Tooltip>
                    )}
                    <Button
                      size="small"
                      type="text"
                      icon={<CloseOutlined />}
                      loading={busyKey === `${task.id}:drop`}
                      onClick={() => void run(task, 'drop')}
                      className="text-zinc-400"
                    >
                      放弃
                    </Button>
                    <Button
                      size="small"
                      type="text"
                      icon={<StopOutlined />}
                      loading={busyKey === `${task.id}:ignore`}
                      onClick={() => void run(task, 'ignore')}
                      className="text-zinc-500"
                    >
                      误识别
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
