import { useEffect, useRef, useState } from 'react';
import { Button, Input, Tooltip } from 'antd';
import {
  BellOutlined,
  ControlOutlined,
  HistoryOutlined,
  LoadingOutlined,
  SendOutlined,
  SettingOutlined,
  SyncOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { AuthUser, SyncState } from '../../shared/types.js';
import { NO_AUTOFILL_DATA_ATTRS } from '../utils/noAutofill.js';
import { BrandMark } from './BrandMark.js';

interface CaptureBoxProps {
  syncState: SyncState;
  syncing?: boolean;
  currentUser?: AuthUser | null;
  prefill?: { text: string; seq: number } | null;
  /** 成功保存返回 true；失败由上层提示，输入框保留原文供重试。 */
  onSubmitLog: (content: string) => Promise<boolean>;
  onSyncNow: () => Promise<void>;
  onOpenReviews: () => void;
  onOpenLogs: () => void;
  onOpenSettings: () => void;
  onOpenAdmin?: () => void;
}

export function CaptureBox({
  syncState,
  syncing = false,
  currentUser,
  prefill,
  onSubmitLog,
  onSyncNow,
  onOpenReviews,
  onOpenLogs,
  onOpenSettings,
  onOpenAdmin,
}: CaptureBoxProps) {
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [queuedFeedback, setQueuedFeedback] = useState(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queuedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const effectiveProcessing = syncState.is_processing || Boolean(syncing);

  useEffect(() => {
    if (!prefill) return;
    setText(prefill.text);
    boxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const frameId = requestAnimationFrame(() => {
      const textarea = boxRef.current?.querySelector('textarea');
      if (textarea) {
        textarea.focus({ preventScroll: true });
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [prefill?.seq]);

  useEffect(() => {
    if (!effectiveProcessing) {
      setQueuedFeedback(false);
      if (queuedTimerRef.current) {
        clearTimeout(queuedTimerRef.current);
        queuedTimerRef.current = null;
      }
    }
  }, [effectiveProcessing]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      if (queuedTimerRef.current) clearTimeout(queuedTimerRef.current);
    };
  }, []);

  const handleSend = async () => {
    const content = text.trim();
    if (!content || submitting) return;
    const wasProcessing = effectiveProcessing;
    setSubmitting(true);
    try {
      const saved = await onSubmitLog(content);
      if (saved) {
        setText('');
        if (wasProcessing) {
          setJustSaved(false);
          if (savedTimerRef.current) {
            clearTimeout(savedTimerRef.current);
            savedTimerRef.current = null;
          }
          setQueuedFeedback(true);
          if (queuedTimerRef.current) clearTimeout(queuedTimerRef.current);
          queuedTimerRef.current = setTimeout(() => setQueuedFeedback(false), 2500);
        } else {
          setQueuedFeedback(false);
          if (queuedTimerRef.current) {
            clearTimeout(queuedTimerRef.current);
            queuedTimerRef.current = null;
          }
          setJustSaved(true);
          if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
          savedTimerRef.current = setTimeout(() => setJustSaved(false), 1800);
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  const renderStatusPill = () => {
    if (syncState.ai_mode === 'external' && syncing && !syncState.is_processing) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-400/45 bg-sky-500/15 px-2.5 py-1 text-xs text-sky-200">
          <LoadingOutlined spin />
          <span>派发中...</span>
        </span>
      );
    }
    if (effectiveProcessing) {
      const activeCount =
        syncState.pending_count > 0
          ? syncState.pending_count
          : syncing
            ? syncState.failed_count
            : 0;
      const countSuffix = activeCount > 0 ? `（${activeCount} 条）` : '';
      const label =
        syncing && syncState.failed_count > 0 && syncState.pending_count === 0
          ? '重试整理中...'
          : '整理中...';
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs text-emerald-300">
          <LoadingOutlined spin />
          <span>
            {label}
            {countSuffix}
            {queuedFeedback ? ' · 已记下，排入下一批' : ''}
          </span>
        </span>
      );
    }
    if (syncState.ai_mode === 'external') {
      const seenLabel = syncState.last_agent_seen_at
        ? `最近活跃：${syncState.last_agent_name ? `${syncState.last_agent_name} · ` : ''}${syncState.last_agent_seen_at.slice(0, 16).replace('T', ' ')}`
        : '尚无外部 Agent 连接记录';
      const totalPending = syncState.pending_count + syncState.failed_count;
      const hasWork = totalPending > 0 || syncState.pending_jobs_count > 0;
      const label =
        totalPending > 0 && syncState.pending_jobs_count > 0
          ? `外部 Agent · ${totalPending} 条待整理 / ${syncState.pending_jobs_count} 作业`
          : totalPending > 0
            ? `外部 Agent · ${totalPending} 条待整理 · 点击派发`
            : syncState.pending_jobs_count > 0
              ? `外部 Agent · ${syncState.pending_jobs_count} 个待处理作业`
              : '外部 Agent 托管';

      return (
        <Tooltip title={`${seenLabel}${totalPending > 0 ? '（点击手动派发整理作业）' : '（点击打开设置）'}`}>
          <button
            type="button"
            onClick={() => {
              if (totalPending > 0) {
                void onSyncNow();
              } else {
                onOpenSettings();
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition cursor-pointer ${
              hasWork
                ? 'border-sky-400/45 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25'
                : 'border-sky-500/35 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20'
            }`}
          >
            <span>{label}</span>
          </button>
        </Tooltip>
      );
    }
    if (!syncState.ai_configured) {
      return (
        <button
          type="button"
          onClick={onOpenSettings}
          className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs text-amber-300 hover:bg-amber-500/20 transition cursor-pointer"
        >
          <WarningOutlined />
          <span>
            {syncState.pending_count > 0
              ? `未配置 AI · ${syncState.pending_count} 条待整理`
              : '未配置 AI · 去设置'}
          </span>
        </button>
      );
    }
    if (syncState.failed_count > 0) {
      return (
        <Tooltip title={syncState.last_error || '整理失败，点击立即重试'}>
          <button
            type="button"
            onClick={() => void onSyncNow()}
            className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/20 transition cursor-pointer"
          >
            <WarningOutlined />
            <span>{syncState.failed_count} 条整理失败 · 点击重试</span>
          </button>
        </Tooltip>
      );
    }
    if (syncState.pending_count > 0) {
      return (
        <button
          type="button"
          onClick={() => void onSyncNow()}
          className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 text-xs text-zinc-300 hover:border-emerald-500/50 hover:text-emerald-300 transition cursor-pointer"
        >
          <SyncOutlined />
          <span>{syncState.pending_count} 条待整理 · 立即整理</span>
        </button>
      );
    }
    if (justSaved) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs text-emerald-300">
          已记下
        </span>
      );
    }
    return null;
  };

  return (
    <header className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BrandMark size={19} />
          <h1 className="m-0 text-base font-semibold tracking-[-0.018em] text-zinc-100">
            minday
          </h1>
          {renderStatusPill()}
        </div>
        <div className="flex items-center gap-1">
          <Tooltip title="助理简报">
            <Button
              type="text"
              size="small"
              icon={<BellOutlined />}
              onClick={onOpenReviews}
              aria-label="助理简报"
              className="text-zinc-400 hover:text-zinc-100"
            >
              <span className="hidden sm:inline">简报</span>
            </Button>
          </Tooltip>
          <Tooltip title="原始记录流">
            <Button
              type="text"
              size="small"
              icon={<HistoryOutlined />}
              onClick={onOpenLogs}
              aria-label="原始记录流"
              className="text-zinc-400 hover:text-zinc-100"
            >
              <span className="hidden sm:inline">记录流</span>
            </Button>
          </Tooltip>
          <Tooltip title="系统设置">
            <Button
              type="text"
              size="small"
              icon={<SettingOutlined />}
              onClick={onOpenSettings}
              aria-label="系统设置"
              className="text-zinc-400 hover:text-zinc-100"
            >
              <span className="hidden sm:inline">设置</span>
            </Button>
          </Tooltip>
          {currentUser?.role === 'admin' && onOpenAdmin && (
            <Tooltip title="管理端">
              <Button
                type="text"
                size="small"
                icon={<ControlOutlined />}
                onClick={onOpenAdmin}
                aria-label="管理端"
                className="text-zinc-400 hover:text-zinc-100"
              >
                <span className="hidden sm:inline">管理</span>
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      <div
        ref={boxRef}
        className="rounded-2xl border border-zinc-800 bg-[#141417] p-3 focus-within:border-zinc-600 transition-colors"
      >
        <Input.TextArea
          name="minday-capture"
          autoComplete="off"
          {...NO_AUTOFILL_DATA_ATTRS}
          autoFocus
          variant="borderless"
          autoSize={{ minRows: 2, maxRows: 6 }}
          placeholder="待办、想法、心得或资料链接都丢进来，AI 自动按任务拆解分析..."
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSend();
            }
          }}
          className="text-sm text-zinc-100 placeholder:text-zinc-500 resize-none !px-1"
        />
        <div className="mt-2 flex items-center justify-between gap-2 px-1">
          <span className="text-[11px] text-zinc-500">
            <span className="hidden sm:inline">Ctrl / Cmd + Enter 发送 · 自动归类与任务化拆解，无需填表单</span>
            <span className="sm:hidden">自动归类与任务拆解 · 随取随用</span>
          </span>
          <Button
            type="primary"
            size="small"
            icon={<SendOutlined />}
            loading={submitting}
            disabled={!text.trim()}
            onClick={() => void handleSend()}
          >
            记下
          </Button>
        </div>
      </div>
    </header>
  );
}
