import { useState } from 'react';
import { Button, Dropdown, Empty, Tag, type MenuProps } from 'antd';
import {
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  DownOutlined,
  MessageOutlined,
  MoreOutlined,
  PushpinOutlined,
  RightOutlined,
  RollbackOutlined,
  SettingOutlined,
  StopOutlined,
} from '@ant-design/icons';
import type { SyncState, TaskAction, TaskItem, TaskStatus } from '../../shared/types.js';
import { renderTextWithLinks } from '../utils/renderTextWithLinks.js';

const ACTIVE_PREVIEW_LIMIT = 10;

const ONBOARDING_EXAMPLES = [
  '明天下午三点给客户发报价单',
  'steam 游戏发布准备',
  '学习 FDE 认证课程，后面有空慢慢看',
];

interface TaskListProps {
  today: string;
  activeTasks: TaskItem[];
  snoozedTasks: TaskItem[];
  archivedTasks: TaskItem[];
  childrenByParentId?: Map<string, TaskItem[]>;
  hasFocusTasks: boolean;
  hasAnyTasks: boolean;
  syncState?: SyncState;
  onAction: (task: TaskItem, action: TaskAction) => Promise<void>;
  onOpenSettings?: () => void;
  onPrefillCapture?: (text: string) => void;
  onFollowUp?: (task: TaskItem) => void;
}

const ARCHIVE_STATUS_LABEL: Record<TaskStatus, { text: string; color: string }> = {
  active: { text: '活跃', color: 'default' },
  done: { text: '已完成', color: 'success' },
  dropped: { text: '已放弃', color: 'default' },
  snoozed: { text: '已延后', color: 'processing' },
  ignored: { text: '误识别', color: 'default' },
};

export function TaskList({
  today,
  activeTasks,
  snoozedTasks,
  archivedTasks,
  childrenByParentId,
  hasFocusTasks,
  hasAnyTasks,
  syncState,
  onAction,
  onOpenSettings,
  onPrefillCapture,
  onFollowUp,
}: TaskListProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showFolded, setShowFolded] = useState(false);
  const [showAllActive, setShowAllActive] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const run = async (task: TaskItem, action: TaskAction) => {
    const key = `${task.id}:${action}`;
    setBusyKey(key);
    try {
      await onAction(task, action);
    } finally {
      setBusyKey(null);
    }
  };

  const foldedCount = snoozedTasks.length + archivedTasks.length;
  // 记录用久了活跃任务会很多，默认只露前 10 条，其余点「展开全部」再看，避免看板被长列表淹没。
  const hiddenActiveCount = Math.max(activeTasks.length - ACTIVE_PREVIEW_LIMIT, 0);
  const visibleActiveTasks =
    hiddenActiveCount === 0 || showAllActive
      ? activeTasks
      : activeTasks.slice(0, ACTIVE_PREVIEW_LIMIT);

  return (
    <div className="space-y-6">
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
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
                    随便记点什么，默认收进待办清单，随时在此基础上衍生
                  </div>
                  <div className="text-xs text-zinc-500">
                    不用填表单、不用选分类；有明确期限或急事时再浮入今日焦点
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
        ) : (
          <>
          <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800 bg-[#141417] overflow-hidden">
            {visibleActiveTasks.map((task) => {
              const expanded = expandedId === task.id;
              const overdue = Boolean(task.due_date && task.due_date < today);
              const isToday = Boolean(task.due_date && task.due_date === today);
              const derivedChildren = childrenByParentId?.get(task.id) ?? [];
              const moreBusy =
                busyKey === `${task.id}:focus` ||
                busyKey === `${task.id}:snooze_3d` ||
                busyKey === `${task.id}:drop` ||
                busyKey === `${task.id}:ignore`;
              const moreItems: MenuProps['items'] = [
                {
                  key: 'focus',
                  icon: <PushpinOutlined />,
                  label: '置顶今日焦点',
                  disabled: moreBusy,
                },
                {
                  key: 'snooze_3d',
                  icon: <ClockCircleOutlined />,
                  label: '推迟 3 天',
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
              ];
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
                      </div>
                      {!expanded && task.context.trim() && (
                        <p className="mt-0.5 pl-4 text-xs text-zinc-500 line-clamp-1 m-0">
                          {task.context}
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
                          衍生/补充
                        </Button>
                      )}
                      <Button
                        size="small"
                        type="text"
                        icon={<CheckOutlined />}
                        loading={busyKey === `${task.id}:complete`}
                        onClick={() => void run(task, 'complete')}
                        className="text-emerald-400 hover:text-emerald-300"
                      >
                        完成
                      </Button>
                      <Dropdown
                        trigger={['click']}
                        menu={{
                          items: moreItems,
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

                  {expanded && (
                    <div className="mt-2 space-y-2 border-t border-zinc-800/70 pt-2 text-xs text-zinc-400">
                      {task.context ? (
                        <div className="whitespace-pre-wrap leading-relaxed">
                          {renderTextWithLinks(task.context)}
                        </div>
                      ) : (
                        <div className="text-zinc-500">暂无补充上下文，可直接点「衍生/补充」继续完善</div>
                      )}
                      {derivedChildren.length > 0 && (
                        <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-2 space-y-1">
                          <div className="text-[11px] text-zinc-500">
                            已衍生事项（{derivedChildren.length}）
                          </div>
                          {derivedChildren.map((child) => {
                            const childLabel =
                              child.status === 'active' && child.is_focus === 1
                                ? { text: '今日焦点', color: 'green' }
                                : child.status === 'active'
                                  ? { text: '待办', color: 'default' }
                                  : ARCHIVE_STATUS_LABEL[child.status];
                            return (
                              <div key={child.id} className="flex items-center gap-2 text-xs">
                                <Tag color={childLabel.color} className="!m-0 text-[10px]">
                                  {childLabel.text}
                                </Tag>
                                <span
                                  className={
                                    child.status === 'done' ||
                                    child.status === 'dropped' ||
                                    child.status === 'ignored'
                                      ? 'text-zinc-500 line-through truncate'
                                      : 'text-zinc-300 truncate'
                                  }
                                >
                                  {child.title}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {task.source_log_content && (
                        <div className="rounded bg-zinc-900/80 px-2.5 py-1.5 text-[11px] text-zinc-500 whitespace-pre-wrap">
                          来源：{renderTextWithLinks(task.source_log_content)}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-3">
                        {onFollowUp && (
                          <Button
                            size="small"
                            type="link"
                            icon={<MessageOutlined />}
                            className="!px-0 !text-xs text-emerald-400"
                            onClick={() => onFollowUp(task)}
                          >
                            继续衍生 / 补充
                          </Button>
                        )}
                        <Button
                          size="small"
                          type="link"
                          icon={<PushpinOutlined />}
                          loading={busyKey === `${task.id}:focus`}
                          className="!px-0 !text-xs text-zinc-400 hover:text-zinc-200"
                          onClick={() => void run(task, 'focus')}
                        >
                          置顶今日焦点
                        </Button>
                      </div>
                    </div>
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
                {showAllActive ? '收起' : `展开全部（${activeTasks.length}）`}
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
