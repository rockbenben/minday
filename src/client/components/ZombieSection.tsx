import { useState } from 'react';
import { Button, Tag, Tooltip } from 'antd';
import {
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  MessageOutlined,
} from '@ant-design/icons';
import type { TaskAction, TaskCategory, TaskItem } from '../../shared/types.js';
import { CategorySwitchTag } from './CategorySwitchTag.js';

interface ZombieSectionProps {
  tasks: TaskItem[];
  onAction: (task: TaskItem, action: TaskAction) => Promise<void>;
  onFollowUp?: (task: TaskItem) => void;
  onChangeCategory?: (task: TaskItem, category: TaskCategory) => Promise<void>;
}

export function ZombieSection({
  tasks,
  onAction,
  onFollowUp,
  onChangeCategory,
}: ZombieSectionProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  if (tasks.length === 0) return null;

  const run = async (task: TaskItem, action: TaskAction) => {
    if (busyKey?.startsWith(`${task.id}:`)) return;
    const key = `${task.id}:${action}`;
    setBusyKey(key);
    try {
      await onAction(task, action);
    } finally {
      setBusyKey(null);
    }
  };

  const runCategory = async (task: TaskItem, category: TaskCategory) => {
    if (!onChangeCategory || busyKey?.startsWith(`${task.id}:`)) return;
    setBusyKey(`${task.id}:category`);
    try {
      await onChangeCategory(task, category);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="space-y-2.5">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-medium uppercase tracking-wider text-amber-400/90 m-0">
          长期滞留打捞
        </h2>
        <span className="text-[11px] text-zinc-500">已逾期或反复提及未推进，可直接拆解、推迟或放弃</span>
      </div>

      <div className="space-y-2">
        {tasks.map((task) => {
          const taskBusy = busyKey?.startsWith(`${task.id}:`) ?? false;
          return (
          <div
            key={task.id}
            className="rounded-xl border border-amber-500/25 bg-amber-950/15 p-3.5"
          >
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-zinc-100">{task.title}</span>
                  <CategorySwitchTag
                    category={task.category}
                    disabled={taskBusy}
                    onChange={
                      onChangeCategory
                        ? (next) => void runCategory(task, next)
                        : undefined
                    }
                  />
                  {task.mention_count >= 2 && (
                    <Tag color="warning" className="!m-0 text-[11px]">
                      提及 {task.mention_count} 次
                    </Tag>
                  )}
                </div>
                {task.zombie_reason && (
                  <p className="text-xs text-amber-200/85 m-0 leading-relaxed">
                    {task.zombie_reason}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1 shrink-0">
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<CheckOutlined />}
                  loading={busyKey === `${task.id}:complete`}
                  disabled={taskBusy && busyKey !== `${task.id}:complete`}
                  onClick={() => void run(task, 'complete')}
                >
                  完成
                </Button>
                <Button
                  size="small"
                  icon={<ClockCircleOutlined />}
                  loading={busyKey === `${task.id}:snooze_7d`}
                  disabled={taskBusy && busyKey !== `${task.id}:snooze_7d`}
                  onClick={() => void run(task, 'snooze_7d')}
                >
                  推迟一周
                </Button>
                {onFollowUp && (
                  <Tooltip title="带标题填入顶部输入框，直接告诉 AI 如何拆解或补充">
                    <Button
                      size="small"
                      type="text"
                      icon={<MessageOutlined />}
                      onClick={() => onFollowUp(task)}
                      className="text-amber-300/80 hover:text-amber-200"
                    >
                      拆解
                    </Button>
                  </Tooltip>
                )}
                <Button
                  size="small"
                  type="text"
                  icon={<CloseOutlined />}
                  loading={busyKey === `${task.id}:drop`}
                  disabled={taskBusy && busyKey !== `${task.id}:drop`}
                  onClick={() => void run(task, 'drop')}
                  className="text-zinc-400"
                >
                  放弃
                </Button>
              </div>
            </div>
          </div>
          );
        })}
      </div>
    </section>
  );
}
