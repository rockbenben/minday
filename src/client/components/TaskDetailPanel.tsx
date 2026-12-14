import { useState } from 'react';
import { Button } from 'antd';
import {
  CheckOutlined,
  CopyOutlined,
  MessageOutlined,
  PushpinOutlined,
  RollbackOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type {
  TaskAction,
  TaskCategory,
  TaskItem,
  TaskStep,
} from '../../shared/types.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { renderTextWithLinks } from '../utils/renderTextWithLinks.js';
import { formatTaskMarkdown } from '../utils/taskMarkdown.js';
import { CategorySwitchTag } from './CategorySwitchTag.js';

export interface TaskDetailPanelProps {
  task: TaskItem;
  isFocus: boolean;
  focusActionLoading?: boolean;
  breakingDown?: boolean;
  breakdownDisabled?: boolean;
  categoryDisabled?: boolean;
  onAction: (task: TaskItem, action: TaskAction) => Promise<void>;
  onFollowUp?: (task: TaskItem) => void;
  onToggleStep?: (task: TaskItem, step: TaskStep) => Promise<void>;
  onBreakdown?: (task: TaskItem) => Promise<void>;
  onChangeCategory?: (task: TaskItem, category: TaskCategory) => Promise<void>;
  onCopied?: (ok: boolean) => void;
}

export function TaskDetailPanel({
  task,
  isFocus,
  focusActionLoading,
  breakingDown,
  breakdownDisabled,
  categoryDisabled,
  onAction,
  onFollowUp,
  onToggleStep,
  onBreakdown,
  onChangeCategory,
  onCopied,
}: TaskDetailPanelProps) {
  const [stepBusyId, setStepBusyId] = useState<string | null>(null);

  const hasBreakdown = Boolean(task.analysis.trim() || task.steps.length > 0);
  const rawContext = task.context.trim();
  const rawSource = task.source_log_content?.trim() ?? '';
  const showSourceBox = Boolean(rawSource && rawSource !== rawContext);

  const runToggleStep = async (step: TaskStep) => {
    if (!onToggleStep) return;
    setStepBusyId(step.id);
    try {
      await onToggleStep(task, step);
    } finally {
      setStepBusyId(null);
    }
  };

  const handleCopy = async (el: HTMLElement | null) => {
    const md = formatTaskMarkdown(task);
    const ok = await copyToClipboard(md, el);
    onCopied?.(ok);
  };

  return (
    <div className="mt-2.5 space-y-2.5 border-t border-zinc-800/70 pt-2.5 text-xs text-zinc-300">
      {task.analysis.trim() && (
        <div className="rounded-lg border border-emerald-500/20 bg-emerald-950/15 px-3 py-2 space-y-1">
          <div className="text-[11px] font-medium text-emerald-300/90">AI 切入分析</div>
          <div className="whitespace-pre-wrap leading-relaxed text-zinc-200">
            {renderTextWithLinks(task.analysis.trim())}
          </div>
        </div>
      )}

      {task.steps.length > 0 && (
        <div className="rounded-lg border border-zinc-800/90 bg-zinc-900/40 px-3 py-2 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-zinc-500">
            <span>
              执行步骤清单（{task.steps.filter((s) => s.done).length}/{task.steps.length}）
            </span>
            <span>
              {isFocus ? '点击勾选步骤进度' : '点击勾选进度 · 想今天推进可置顶今日焦点'}
            </span>
          </div>
          <div className="space-y-1">
            {task.steps.map((step, idx) => {
              const toggling = stepBusyId === step.id;
              return (
                <div
                  key={step.id}
                  className="flex items-start gap-2 rounded-md px-1.5 py-1 hover:bg-zinc-800/40 transition-colors"
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={step.done}
                    disabled={toggling || !onToggleStep}
                    onClick={() => void runToggleStep(step)}
                    className="min-w-0 flex-1 flex items-start gap-2 text-left bg-transparent border-0 p-0 cursor-pointer disabled:cursor-default"
                  >
                    <span
                      className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] transition-colors ${
                        step.done
                          ? 'border-emerald-500 bg-emerald-500/20 text-emerald-300'
                          : 'border-zinc-600 bg-zinc-900 text-transparent hover:border-emerald-400/70'
                      }`}
                    >
                      <CheckOutlined />
                    </span>
                    <span
                      className={`leading-relaxed ${
                        step.done ? 'text-zinc-500 line-through' : 'text-zinc-200'
                      }`}
                    >
                      {idx + 1}. {step.title}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {rawContext ? (
        <div className="space-y-1">
          {hasBreakdown && (
            <div className="text-[11px] text-zinc-500">原始记录与补充</div>
          )}
          <div className="whitespace-pre-wrap leading-relaxed text-zinc-300">
            {renderTextWithLinks(rawContext)}
          </div>
        </div>
      ) : (
        !hasBreakdown &&
        !showSourceBox && (
          <div className="text-zinc-500">
            暂无拆解与补充，可点下方「AI 拆解分析」生成可执行步骤，或点「补充进度 / 细化」
          </div>
        )
      )}

      {showSourceBox && (
        <div className="rounded bg-zinc-900/80 px-2.5 py-1.5 text-[11px] text-zinc-500 whitespace-pre-wrap">
          来源：{renderTextWithLinks(rawSource)}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 pt-0.5">
        <div className="inline-flex items-center gap-1.5">
          <span className="text-[11px] text-zinc-500">分类</span>
          <CategorySwitchTag
            showActionLabel
            category={task.category}
            disabled={categoryDisabled}
            onChange={
              onChangeCategory
                ? (next) => void onChangeCategory(task, next)
                : undefined
            }
          />
        </div>
        {onBreakdown && (
          <Button
            size="small"
            type="link"
            icon={<ThunderboltOutlined />}
            loading={breakingDown}
            disabled={breakdownDisabled && !breakingDown}
            className="!px-0 !text-xs text-emerald-400"
            onClick={() => void onBreakdown(task)}
          >
            {hasBreakdown ? 'AI 重新拆解' : 'AI 拆解分析'}
          </Button>
        )}
        <Button
          size="small"
          type="link"
          icon={<CopyOutlined />}
          className="!px-0 !text-xs text-zinc-400 hover:text-zinc-200"
          onClick={(e) => void handleCopy(e.currentTarget)}
        >
          复制方案
        </Button>
        {onFollowUp && (
          <Button
            size="small"
            type="link"
            icon={<MessageOutlined />}
            className="!px-0 !text-xs text-zinc-400 hover:text-zinc-200"
            onClick={() => onFollowUp(task)}
          >
            补充进度 / 细化
          </Button>
        )}
        <Button
          size="small"
          type="link"
          icon={isFocus ? <RollbackOutlined /> : <PushpinOutlined />}
          loading={focusActionLoading}
          className="!px-0 !text-xs text-zinc-400 hover:text-zinc-200"
          onClick={() => void onAction(task, isFocus ? 'unfocus' : 'focus')}
        >
          {isFocus ? '移出今日焦点' : '置顶今日焦点'}
        </Button>
      </div>
    </div>
  );
}
