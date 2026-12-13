import { useState } from 'react';
import { Button, Dropdown, Tag, Tooltip } from 'antd';
import {
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  CopyOutlined,
  DownOutlined,
  MessageOutlined,
  MoreOutlined,
  RightOutlined,
  RollbackOutlined,
  StopOutlined,
  TagOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type {
  TaskAction,
  TaskCategory,
  TaskItem,
  TaskStep,
} from '../../shared/types.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { CATEGORY_META, formatTaskMarkdown } from '../utils/taskMarkdown.js';
import { CategorySwitchTag } from './CategorySwitchTag.js';
import { TaskDetailPanel } from './TaskDetailPanel.js';

export interface FocusSectionProps {
  today: string;
  dailyBrief: string;
  dailyBriefAt: string | null;
  tasks: TaskItem[];
  breakingDownId?: string | null;
  onAction: (task: TaskItem, action: TaskAction) => Promise<void>;
  onFollowUp?: (task: TaskItem) => void;
  onToggleStep?: (task: TaskItem, step: TaskStep) => Promise<void>;
  onBreakdown?: (task: TaskItem) => Promise<void>;
  onChangeCategory?: (task: TaskItem, category: TaskCategory) => Promise<void>;
  onCopied?: (ok: boolean) => void;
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
  breakingDownId,
  onAction,
  onFollowUp,
  onToggleStep,
  onBreakdown,
  onChangeCategory,
  onCopied,
}: FocusSectionProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const briefDate = dailyBriefAt ? dailyBriefAt.slice(0, 10) : '';
  const briefLabel =
    briefDate && briefDate !== today ? `${briefDate.slice(5)} 摘要：${dailyBrief}` : dailyBrief;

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

  const handleBreakdownClick = async (task: TaskItem) => {
    if (!onBreakdown) return;
    setExpandedId(task.id);
    await onBreakdown(task);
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
          const totalSteps = task.steps.length;
          const doneSteps = task.steps.filter((s) => s.done).length;
          const nextStep = task.steps.find((s) => !s.done);
          const hasBreakdown = Boolean(task.analysis.trim() || totalSteps > 0);
          const isBreakingDown = breakingDownId === task.id;
          const taskBusy = busyKey?.startsWith(`${task.id}:`) ?? false;
          const moreBusy =
            busyKey === `${task.id}:unfocus` ||
            busyKey === `${task.id}:drop` ||
            busyKey === `${task.id}:ignore` ||
            busyKey === `${task.id}:category`;

          const collapsedSummary =
            totalSteps > 0
              ? nextStep
                ? `下一步：${nextStep.title}`
                : '全部拆解步骤已完成，可直接标记完成'
              : task.analysis.trim() || task.context.trim();

          return (
            <div
              key={task.id}
              className="group rounded-xl border border-zinc-800 bg-[#141417] p-3.5 hover:border-zinc-700 transition-colors"
            >
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
                <div
                  className="min-w-0 flex-1 cursor-pointer"
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  onClick={() => setExpandedId(expanded ? null : task.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setExpandedId(expanded ? null : task.id);
                    }
                  }}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-zinc-600 group-hover:text-zinc-400 shrink-0 transition-colors">
                      {expanded ? <DownOutlined /> : <RightOutlined />}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-zinc-100">
                        {task.title}
                      </span>
                      {task.category !== 'action' && (
                        <CategorySwitchTag
                          category={task.category}
                          disabled={taskBusy}
                          onChange={
                            onChangeCategory
                              ? (next) => void runCategory(task, next)
                              : undefined
                          }
                        />
                      )}
                      {totalSteps > 0 && (
                        <Tag
                          color={doneSteps === totalSteps ? 'success' : 'default'}
                          className="!m-0 text-[11px]"
                        >
                          步骤 {doneSteps}/{totalSteps}
                        </Tag>
                      )}
                      {dueBadge(task.due_date, today)}
                      {task.mention_count >= 2 && (
                        <Tag className="!m-0 text-[11px]">提及 {task.mention_count} 次</Tag>
                      )}
                    </div>
                  </div>
                  {!expanded && collapsedSummary && (
                    <p
                      className={`mt-1 pl-4 text-xs line-clamp-1 m-0 ${
                        totalSteps > 0 && nextStep
                          ? 'text-emerald-400/85'
                          : 'text-zinc-400'
                      }`}
                    >
                      {collapsedSummary}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1 shrink-0 sm:opacity-80 sm:group-hover:opacity-100 transition-opacity">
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
                    loading={busyKey === `${task.id}:snooze_3d`}
                    disabled={taskBusy && busyKey !== `${task.id}:snooze_3d`}
                    onClick={() => void run(task, 'snooze_3d')}
                  >
                    推迟3天
                  </Button>
                  {onFollowUp && (
                    <Tooltip title="在顶部输入框补充进度、改期或让 AI 调整拆解步骤">
                      <Button
                        size="small"
                        type="text"
                        icon={<MessageOutlined />}
                        onClick={() => onFollowUp(task)}
                        className="text-zinc-400 hover:text-zinc-100"
                      >
                        补充/细化
                      </Button>
                    </Tooltip>
                  )}
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        ...(onBreakdown
                          ? [
                              {
                                key: 'breakdown',
                                icon: <ThunderboltOutlined />,
                                label: hasBreakdown ? 'AI 重新拆解' : 'AI 拆解分析',
                                disabled: Boolean(breakingDownId),
                              },
                            ]
                          : []),
                        ...(onChangeCategory
                          ? [
                              {
                                key: 'category_menu',
                                icon: <TagOutlined />,
                                label: '切换分类',
                                disabled: taskBusy,
                                children: (['action', 'reference', 'idea'] as const).map((cat) => ({
                                  key: `cat:${cat}`,
                                  label: CATEGORY_META[cat].label,
                                  icon: (
                                    <CheckOutlined
                                      className={
                                        cat === task.category ? 'text-emerald-400' : 'opacity-0'
                                      }
                                    />
                                  ),
                                })),
                              },
                            ]
                          : []),
                        {
                          key: 'copy_md',
                          icon: <CopyOutlined />,
                          label: '复制 Markdown 方案',
                        },
                        {
                          key: 'unfocus',
                          icon: <RollbackOutlined />,
                          label: '移出今日焦点',
                          disabled: taskBusy,
                        },
                        {
                          key: 'drop',
                          icon: <CloseOutlined />,
                          label: '放弃任务',
                          disabled: taskBusy,
                        },
                        {
                          key: 'ignore',
                          icon: <StopOutlined />,
                          label: '标为误识别',
                          disabled: taskBusy,
                        },
                      ],
                      onClick: ({ key, domEvent }) => {
                        if (key === 'breakdown') {
                          void handleBreakdownClick(task);
                        } else if (key.startsWith('cat:')) {
                          const nextCat = key.slice(4) as TaskCategory;
                          if (nextCat !== task.category) {
                            void runCategory(task, nextCat);
                          }
                        } else if (key === 'copy_md') {
                          const anchor =
                            domEvent.currentTarget instanceof HTMLElement
                              ? domEvent.currentTarget
                              : null;
                          void copyToClipboard(
                            formatTaskMarkdown(task),
                            anchor,
                          ).then((ok) => onCopied?.(ok));
                        } else {
                          void run(task, key as TaskAction);
                        }
                      },
                    }}
                  >
                    <Button
                      size="small"
                      type="text"
                      icon={<MoreOutlined />}
                      loading={moreBusy || isBreakingDown}
                      aria-label="更多操作"
                      className="text-zinc-400 hover:text-zinc-100"
                    />
                  </Dropdown>
                </div>
              </div>

              {expanded && (
                <TaskDetailPanel
                  task={task}
                  isFocus
                  focusActionLoading={busyKey === `${task.id}:unfocus`}
                  breakingDown={isBreakingDown}
                  breakdownDisabled={Boolean(breakingDownId)}
                  onAction={run}
                  onFollowUp={onFollowUp}
                  onToggleStep={onToggleStep}
                  onBreakdown={onBreakdown ? handleBreakdownClick : undefined}
                  onChangeCategory={onChangeCategory ? runCategory : undefined}
                  onCopied={onCopied}
                />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
