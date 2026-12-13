import { useState } from 'react';
import { Button, Dropdown, Empty, Input, Tag, type MenuProps } from 'antd';
import {
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  CopyOutlined,
  DownOutlined,
  MessageOutlined,
  MoreOutlined,
  PushpinOutlined,
  RightOutlined,
  RollbackOutlined,
  SearchOutlined,
  SettingOutlined,
  StopOutlined,
  TagOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type {
  SyncState,
  TaskAction,
  TaskCategory,
  TaskItem,
  TaskStatus,
  TaskStep,
} from '../../shared/types.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { NO_AUTOFILL_INPUT_PROPS } from '../utils/noAutofill.js';
import { CATEGORY_META, formatTaskMarkdown } from '../utils/taskMarkdown.js';
import { CategorySwitchTag } from './CategorySwitchTag.js';
import { TaskDetailPanel } from './TaskDetailPanel.js';

const ACTIVE_PREVIEW_LIMIT = 12;

const ONBOARDING_EXAMPLES = [
  '明天下午三点给客户发报价单',
  'steam 游戏发布准备',
  'FDE 认证 https://cloud.tencent.com/edu/learning/course-4742',
];

export interface TaskListProps {
  today: string;
  activeTasks: TaskItem[];
  snoozedTasks: TaskItem[];
  archivedTasks: TaskItem[];
  hasFocusTasks: boolean;
  hasAnyTasks: boolean;
  syncState?: SyncState;
  breakingDownId?: string | null;
  onAction: (task: TaskItem, action: TaskAction) => Promise<void>;
  onOpenSettings?: () => void;
  onPrefillCapture?: (text: string) => void;
  onFollowUp?: (task: TaskItem) => void;
  onToggleStep?: (task: TaskItem, step: TaskStep) => Promise<void>;
  onBreakdown?: (task: TaskItem) => Promise<void>;
  onChangeCategory?: (task: TaskItem, category: TaskCategory) => Promise<void>;
  onCopied?: (ok: boolean) => void;
}

const ARCHIVE_STATUS_LABEL: Record<TaskStatus, { text: string; color: string }> = {
  active: { text: '待办', color: 'default' },
  done: { text: '已完成', color: 'success' },
  dropped: { text: '已放弃', color: 'default' },
  snoozed: { text: '已延后', color: 'processing' },
  ignored: { text: '误识别', color: 'default' },
};

function matchesTaskQuery(task: TaskItem, qLower: string): boolean {
  if (!qLower) return true;
  if (task.title.toLowerCase().includes(qLower)) return true;
  if (task.context.toLowerCase().includes(qLower)) return true;
  if (task.analysis.toLowerCase().includes(qLower)) return true;
  if (task.source_log_content?.toLowerCase().includes(qLower)) return true;
  return task.steps.some((s) => s.title.toLowerCase().includes(qLower));
}

export function TaskList({
  today,
  activeTasks,
  snoozedTasks,
  archivedTasks,
  hasFocusTasks,
  hasAnyTasks,
  syncState,
  breakingDownId,
  onAction,
  onOpenSettings,
  onPrefillCapture,
  onFollowUp,
  onToggleStep,
  onBreakdown,
  onChangeCategory,
  onCopied,
}: TaskListProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showFolded, setShowFolded] = useState(false);
  const [showAllActive, setShowAllActive] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<'all' | TaskCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);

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

  const categoryCounts: Record<TaskCategory, number> = {
    action: 0,
    reference: 0,
    idea: 0,
  };
  for (const t of activeTasks) {
    categoryCounts[t.category] = (categoryCounts[t.category] ?? 0) + 1;
  }

  const qLower = searchQuery.trim().toLowerCase();
  const isFiltering = categoryFilter !== 'all' || qLower !== '';

  const filteredActiveTasks = activeTasks.filter((task) => {
    if (categoryFilter !== 'all' && task.category !== categoryFilter) return false;
    return matchesTaskQuery(task, qLower);
  });

  const foldedCount = snoozedTasks.length + archivedTasks.length;
  const hiddenActiveCount = isFiltering
    ? 0
    : Math.max(filteredActiveTasks.length - ACTIVE_PREVIEW_LIMIT, 0);
  const visibleActiveTasks =
    hiddenActiveCount === 0 || showAllActive
      ? filteredActiveTasks
      : filteredActiveTasks.slice(0, ACTIVE_PREVIEW_LIMIT);

  const filterPills: Array<{ key: 'all' | TaskCategory; label: string; count: number }> = [
    { key: 'all', label: '全部', count: activeTasks.length },
    { key: 'action', label: CATEGORY_META.action.label, count: categoryCounts.action },
    { key: 'reference', label: CATEGORY_META.reference.label, count: categoryCounts.reference },
    { key: 'idea', label: CATEGORY_META.idea.label, count: categoryCounts.idea },
  ];

  return (
    <div className="space-y-6">
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-medium uppercase tracking-wider text-zinc-400 m-0">
              {hasFocusTasks ? '其余待办' : '待办清单'}{' '}
              {activeTasks.length > 0 ? `(${activeTasks.length})` : ''}
            </h2>
            {activeTasks.length > 0 && (
              <span className="text-[11px] text-zinc-500">
                {hasFocusTasks ? '未排入今日焦点' : '准备做 · 暂未排入今日焦点'}
              </span>
            )}
          </div>
        </div>

        {activeTasks.length > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {filterPills.map((pill) => {
                const active = categoryFilter === pill.key;
                return (
                  <button
                    key={pill.key}
                    type="button"
                    onClick={() => setCategoryFilter(pill.key)}
                    className={`rounded-full border px-2.5 py-0.5 text-xs transition cursor-pointer ${
                      active
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                        : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                    }`}
                  >
                    {pill.label}
                    {pill.count > 0 ? ` · ${pill.count}` : ''}
                  </button>
                );
              })}
            </div>

            <search className="w-full sm:w-56">
              <Input
                name="minday-task-search"
                role="searchbox"
                enterKeyHint="search"
                {...NO_AUTOFILL_INPUT_PROPS}
                size="small"
                allowClear
                prefix={<SearchOutlined className="text-zinc-500" />}
                placeholder="搜标题、链接或拆解步骤..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </search>
          </div>
        )}

        {activeTasks.length === 0 ? (
          !hasAnyTasks ? (
            syncState && syncState.ai_mode === 'api' && !syncState.ai_configured ? (
              <div className="rounded-xl border border-dashed border-zinc-800 bg-[#141417]/60 px-5 py-6 text-center space-y-3">
                <div className="text-sm font-medium text-zinc-200">
                  先配好 AI，即可自动整理你的随手记
                </div>
                <div className="text-xs text-zinc-400 max-w-md mx-auto leading-relaxed">
                  支持内置 API 模型或外部 Agent 托管（Claude Code / Codex / OpenClaw）。
                  {syncState.pending_count > 0
                    ? ` 你记下的 ${syncState.pending_count} 条内容已安全保存，配好后会自动整理。`
                    : ' 配好后在顶部随手输入即可，无需手动建卡片。'}
                </div>
                {onOpenSettings && (
                  <Button
                    type="primary"
                    size="small"
                    icon={<SettingOutlined />}
                    onClick={onOpenSettings}
                  >
                    打开设置
                  </Button>
                )}
              </div>
            ) : onPrefillCapture ? (
              <div className="rounded-xl border border-dashed border-zinc-800 bg-[#141417]/60 px-5 py-5 space-y-3">
                <div className="text-center space-y-1">
                  <div className="text-sm font-medium text-zinc-200">
                    待办、想法、心得或链接都丢进来，AI 自动按任务拆解分析
                  </div>
                  <div className="text-xs text-zinc-500">
                    不用填表单、不用手动打标签；拆解留在原条目下随时勾选，或一键置顶今日焦点、复制方案开干
                  </div>
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {ONBOARDING_EXAMPLES.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => onPrefillCapture(sample)}
                      className="rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-1.5 text-xs text-zinc-300 hover:border-emerald-500/50 hover:text-emerald-200 transition cursor-pointer text-left"
                    >
                      “{sample}”
                    </button>
                  ))}
                </div>
                {syncState && syncState.pending_count > 0 && (
                  <div className="text-center text-[11px] text-zinc-500">
                    当前有 {syncState.pending_count} 条记录等待整理
                    {syncState.ai_mode === 'external' ? '（外部 Agent 托管中）' : '...'}
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-zinc-800 py-8">
                <Empty
                  description="还没有任务，在上方输入框随便记点什么吧"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                />
              </div>
            )
          ) : (
            <div className="text-xs text-zinc-500 py-2">
              {hasFocusTasks ? '暂无其余待办' : '暂无活跃待办'}
            </div>
          )
        ) : filteredActiveTasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-800 bg-[#141417]/40 px-4 py-6 text-center space-y-2">
            <div className="text-xs text-zinc-400">没有匹配的条目</div>
            <Button
              size="small"
              type="link"
              className="!text-xs"
              onClick={() => {
                setCategoryFilter('all');
                setSearchQuery('');
              }}
            >
              清除筛选条件
            </Button>
          </div>
        ) : (
          <>
            <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800 bg-[#141417] overflow-hidden">
              {visibleActiveTasks.map((task) => {
                const expanded = expandedId === task.id;
                const overdue = Boolean(task.due_date && task.due_date < today);
                const isToday = Boolean(task.due_date && task.due_date === today);
                const totalSteps = task.steps.length;
                const doneSteps = task.steps.filter((s) => s.done).length;
                const nextStep = task.steps.find((s) => !s.done);
                const hasBreakdown = Boolean(task.analysis.trim() || totalSteps > 0);
                const isBreakingDown = breakingDownId === task.id;
                const taskBusy = busyKey?.startsWith(`${task.id}:`) ?? false;

                const moreBusy =
                  busyKey === `${task.id}:focus` ||
                  busyKey === `${task.id}:snooze_3d` ||
                  busyKey === `${task.id}:drop` ||
                  busyKey === `${task.id}:ignore` ||
                  busyKey === `${task.id}:category`;

                const categoryMenuItems: NonNullable<MenuProps['items']> = (
                  ['action', 'reference', 'idea'] as const
                ).map((cat) => ({
                  key: `cat:${cat}`,
                  label: CATEGORY_META[cat].label,
                  icon: (
                    <CheckOutlined
                      className={cat === task.category ? 'text-emerald-400' : 'opacity-0'}
                    />
                  ),
                }));

                const moreItems: MenuProps['items'] = [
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
                          children: categoryMenuItems,
                        },
                      ]
                    : []),
                  {
                    key: 'copy_md',
                    icon: <CopyOutlined />,
                    label: '复制 Markdown 方案',
                  },
                  {
                    key: 'focus',
                    icon: <PushpinOutlined />,
                    label: '置顶今日焦点',
                    disabled: taskBusy,
                  },
                  {
                    key: 'snooze_3d',
                    icon: <ClockCircleOutlined />,
                    label: '推迟 3 天',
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
                ];

                const collapsedSummary =
                  totalSteps > 0
                    ? nextStep
                      ? `下一步：${nextStep.title}`
                      : '全部拆解步骤已完成，可直接标记完成'
                    : task.analysis.trim() || task.context.trim();

                return (
                  <div
                    key={task.id}
                    className="group px-3.5 py-2.5 hover:bg-zinc-900/50 transition-colors"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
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
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span className="text-sm text-zinc-200">{task.title}</span>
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
                            {task.due_date && (
                              <Tag
                                color={overdue ? 'error' : isToday ? 'warning' : 'default'}
                                className="!m-0 text-[11px]"
                              >
                                {overdue
                                  ? `已逾期 ${task.due_date}`
                                  : isToday
                                    ? '今天到期'
                                    : task.due_date}
                              </Tag>
                            )}
                            {task.mention_count >= 2 && (
                              <Tag className="!m-0 text-[11px]">提及 {task.mention_count} 次</Tag>
                            )}
                          </div>
                        </div>
                        {!expanded && collapsedSummary && (
                          <p
                            className={`mt-0.5 pl-4 text-xs line-clamp-1 m-0 ${
                              totalSteps > 0 && nextStep
                                ? 'text-emerald-400/85'
                                : 'text-zinc-500'
                            }`}
                          >
                            {collapsedSummary}
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1 shrink-0 sm:opacity-80 sm:group-hover:opacity-100 transition-opacity">
                        {onFollowUp && (
                          <Button
                            size="small"
                            type="text"
                            icon={<MessageOutlined />}
                            onClick={() => onFollowUp(task)}
                            className="text-zinc-300 hover:text-emerald-300"
                          >
                            补充/细化
                          </Button>
                        )}
                        <Button
                          size="small"
                          type="text"
                          icon={<CheckOutlined />}
                          loading={busyKey === `${task.id}:complete`}
                          disabled={taskBusy && busyKey !== `${task.id}:complete`}
                          onClick={() => void run(task, 'complete')}
                          className="text-emerald-400 hover:text-emerald-300"
                        >
                          完成
                        </Button>
                        <Dropdown
                          trigger={['click']}
                          menu={{
                            items: moreItems,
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
                        isFocus={false}
                        focusActionLoading={busyKey === `${task.id}:focus`}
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
            {hiddenActiveCount > 0 && (
              <div className="flex justify-center">
                <Button
                  size="small"
                  type="text"
                  onClick={() => setShowAllActive((value) => !value)}
                  className="text-xs text-zinc-400 hover:text-zinc-100"
                >
                  {showAllActive ? '收起' : `展开全部（${filteredActiveTasks.length}）`}
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      {foldedCount > 0 && (
        <section>
          <button
            type="button"
            onClick={() => setShowFolded(!showFolded)}
            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200 transition cursor-pointer bg-transparent border-0 p-0"
          >
            {showFolded ? <DownOutlined /> : <RightOutlined />}
            <span>
              已延后（{snoozedTasks.length}）与近期归档（{archivedTasks.length}）
            </span>
          </button>

          {showFolded && (
            <div className="mt-2.5 space-y-1.5 rounded-xl border border-zinc-800/80 bg-[#111114] p-3">
              {snoozedTasks.map((task) => (
                <div
                  key={task.id}
                  className="flex items-center justify-between gap-2 py-1 text-xs"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <Tag color="processing" className="!m-0 text-[11px]">
                      延后至 {task.snooze_until}
                    </Tag>
                    <span className="text-zinc-300 truncate">{task.title}</span>
                  </div>
                  <Button
                    size="small"
                    type="text"
                    icon={<RollbackOutlined />}
                    loading={busyKey === `${task.id}:restore`}
                    onClick={() => void run(task, 'restore')}
                    className="text-zinc-400 shrink-0"
                  >
                    恢复
                  </Button>
                </div>
              ))}

              {archivedTasks.map((task) => {
                const badge = ARCHIVE_STATUS_LABEL[task.status];
                return (
                  <div
                    key={task.id}
                    className="flex items-center justify-between gap-2 py-1 text-xs"
                  >
                    <div className="min-w-0 flex items-center gap-2">
                      <Tag color={badge.color} className="!m-0 text-[11px]">
                        {badge.text}
                      </Tag>
                      <span className="text-zinc-500 line-through truncate">
                        {task.title}
                      </span>
                    </div>
                    <Button
                      size="small"
                      type="text"
                      icon={<RollbackOutlined />}
                      loading={busyKey === `${task.id}:restore`}
                      onClick={() => void run(task, 'restore')}
                      className="text-zinc-500 shrink-0"
                    >
                      恢复
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
