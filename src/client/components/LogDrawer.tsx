import { useEffect, useRef, useState } from 'react';
import { Button, Drawer, Dropdown, Empty, Input, Tabs, Tag, message } from 'antd';
import {
  DownloadOutlined,
  InboxOutlined,
  RollbackOutlined,
  SearchOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { api } from '../api.js';
import { NO_AUTOFILL_INPUT_PROPS } from '../utils/noAutofill.js';
import { renderTextWithLinks } from '../utils/renderTextWithLinks.js';
import type {
  LogProcessStatus,
  LogSource,
  MemoryItem,
  RawLogItem,
} from '../../shared/types.js';

const SOURCE_BADGE: Record<LogSource, { text: string; color: string }> = {
  web: { text: 'Web', color: 'blue' },
  api: { text: 'API', color: 'purple' },
  quick_action: { text: '快捷', color: 'default' },
  agent: { text: 'Agent', color: 'cyan' },
};

const STATUS_BADGE: Record<LogProcessStatus, { text: string; color: string }> = {
  pending: { text: '等待整理', color: 'processing' },
  processed: { text: '已整理', color: 'success' },
  skipped: { text: '无需整理', color: 'default' },
  failed: { text: '整理失败', color: 'error' },
};

interface LogDrawerProps {
  open: boolean;
  failedCount?: number;
  syncing?: boolean;
  refreshSeq?: number;
  onSyncNow?: () => Promise<void>;
  onClose: () => void;
}

export function LogDrawer({
  open,
  failedCount = 0,
  syncing = false,
  refreshSeq = 0,
  onSyncNow,
  onClose,
}: LogDrawerProps) {
  const [logs, setLogs] = useState<RawLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [memoryBusyId, setMemoryBusyId] = useState<number | null>(null);
  const [exporting, setExporting] = useState(false);
  const [tab, setTab] = useState('logs');
  const logsSeqRef = useRef(0);
  const memoriesSeqRef = useRef(0);
  const [msgApi, contextHolder] = message.useMessage();

  const handleExport = async (format: 'markdown' | 'json') => {
    setExporting(true);
    try {
      const { blob, filename } = await api.exportBackup(format);
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        URL.revokeObjectURL(url);
      }
      msgApi.success(`已导出 ${filename}`);
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setExporting(false);
    }
  };

  const load = async (q: string, append = false) => {
    const seq = ++logsSeqRef.current;
    setLoading(true);
    try {
      const offset = append ? logs.length : 0;
      const res = await api.getLogs({ limit: 50, offset, q: q.trim() || undefined });
      if (seq === logsSeqRef.current) {
        setTotal(res.total);
        setLogs((prev) => (append ? [...prev, ...res.logs] : res.logs));
      }
    } catch (err) {
      if (seq === logsSeqRef.current) {
        msgApi.error((err as Error).message);
      }
    } finally {
      if (seq === logsSeqRef.current) {
        setLoading(false);
      }
    }
  };

  const loadMemories = async () => {
    const seq = ++memoriesSeqRef.current;
    setMemoriesLoading(true);
    try {
      const res = await api.getMemories(true);
      if (seq === memoriesSeqRef.current) {
        setMemories(res.memories);
      }
    } catch (err) {
      if (seq === memoriesSeqRef.current) {
        msgApi.error((err as Error).message);
      }
    } finally {
      if (seq === memoriesSeqRef.current) {
        setMemoriesLoading(false);
      }
    }
  };

  useEffect(() => {
    if (open) {
      void load(query, false);
      void loadMemories();
    }
  }, [open]);

  useEffect(() => {
    if (open && refreshSeq > 0 && logs.length <= 50) {
      void load(query, false);
    }
  }, [open, refreshSeq]);

  const handleRetryFailed = async () => {
    if (!onSyncNow) return;
    await onSyncNow();
    await load(query, false);
  };

  const toggleMemory = async (memory: MemoryItem) => {
    setMemoryBusyId(memory.id);
    try {
      if (memory.active) {
        await api.archiveMemory(memory.id);
      } else {
        await api.restoreMemory(memory.id);
      }
      await loadMemories();
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setMemoryBusyId(null);
    }
  };

  const activeMemoryCount = memories.filter((memory) => memory.active).length;

  const logsPanel = (
    <div className="space-y-4">
      <search>
        <Input
          name="minday-log-search"
          role="searchbox"
          enterKeyHint="search"
          {...NO_AUTOFILL_INPUT_PROPS}
          allowClear
          prefix={<SearchOutlined className="text-zinc-500" />}
          placeholder="搜索原始内容或 AI 摘要..."
          value={query}
          onChange={(e) => {
            const v = e.target.value;
            setQuery(v);
            if (v === '') void load('', false);
          }}
          onPressEnter={() => void load(query, false)}
        />
      </search>

      {loading && logs.length === 0 ? (
        <div className="py-8 text-center text-xs text-zinc-500">加载中...</div>
      ) : logs.length === 0 ? (
        <Empty description="没有匹配的记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <div className="space-y-2.5">
          {logs.map((log) => {
            const src = SOURCE_BADGE[log.source];
            const st = STATUS_BADGE[log.process_status];
            return (
              <div
                key={log.id}
                className="rounded-xl border border-zinc-800 bg-[#141417] p-3 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-1.5">
                    <Tag color={src.color} className="!m-0 text-[11px]">
                      {src.text}
                    </Tag>
                    <Tag color={st.color} className="!m-0 text-[11px]">
                      {st.text}
                    </Tag>
                  </div>
                  <span className="text-zinc-500">
                    #{log.id} · {log.created_at.slice(0, 16).replace('T', ' ')}
                  </span>
                </div>
                {log.ai_summary && (
                  <div className="text-xs text-zinc-400">{log.ai_summary}</div>
                )}
                <div className="text-sm text-zinc-200 whitespace-pre-wrap leading-relaxed">
                  {renderTextWithLinks(log.content)}
                </div>
                {log.error_detail && (
                  <div className="rounded bg-rose-950/30 border border-rose-500/20 px-2.5 py-1.5 text-xs text-rose-300">
                    {log.error_detail}
                  </div>
                )}
              </div>
            );
          })}

          {logs.length < total && (
            <div className="pt-2 text-center">
              <Button size="small" loading={loading} onClick={() => void load(query, true)}>
                加载更多
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const memoriesPanel = (
    <div className="space-y-3">
      <p className="m-0 text-[11px] leading-relaxed text-zinc-500">
        AI 从记录里沉淀的背景事实（如「最近在准备考试」），最多 15 条生效；归档后不再参与整理与回顾。
      </p>
      {memoriesLoading && memories.length === 0 ? (
        <div className="py-8 text-center text-xs text-zinc-500">加载中...</div>
      ) : memories.length === 0 ? (
        <Empty
          description="还没有沉淀记忆：随手记些近况或背景，AI 会自动整理"
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      ) : (
        <div className="space-y-2.5">
          {memories.map((memory) => (
            <div
              key={memory.id}
              className="rounded-xl border border-zinc-800 bg-[#141417] p-3 space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <Tag color={memory.active ? 'green' : 'default'} className="!m-0 text-[11px]">
                  {memory.active ? '生效中' : '已归档'}
                </Tag>
                <span className="text-zinc-500">
                  #{memory.id} · {memory.created_at.slice(0, 10)}
                </span>
              </div>
              <div className="text-sm text-zinc-200 whitespace-pre-wrap leading-relaxed">
                {memory.content}
              </div>
              <div className="flex justify-end">
                <Button
                  size="small"
                  type="text"
                  icon={memory.active ? <InboxOutlined /> : <RollbackOutlined />}
                  loading={memoryBusyId === memory.id}
                  disabled={memoryBusyId !== null && memoryBusyId !== memory.id}
                  onClick={() => void toggleMemory(memory)}
                  className="text-zinc-400 hover:text-zinc-100"
                >
                  {memory.active ? '归档' : '恢复'}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <Drawer
      title="记录流与 AI 记忆"
      open={open}
      onClose={onClose}
      size="large"
      styles={{ body: { padding: '8px 16px 16px' } }}
      extra={
        <div className="flex items-center gap-2">
          {failedCount > 0 && onSyncNow && (
            <Button
              size="small"
              danger
              icon={<SyncOutlined />}
              loading={syncing}
              onClick={() => void handleRetryFailed()}
            >
              重试失败 ({failedCount})
            </Button>
          )}
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'markdown', label: '导出为 Markdown (.md)' },
                { key: 'json', label: '导出为 JSON (.json)' },
              ],
              onClick: ({ key }) => void handleExport(key as 'markdown' | 'json'),
            }}
          >
            <Button size="small" icon={<DownloadOutlined />} loading={exporting}>
              导出备份
            </Button>
          </Dropdown>
        </div>
      }
    >
      {contextHolder}
      <Tabs
        activeKey={tab}
        onChange={(key) => {
          setTab(key);
          if (key === 'memories') void loadMemories();
        }}
        items={[
          {
            key: 'logs',
            label: `原始记录（共 ${total} 条）`,
            children: logsPanel,
          },
          {
            key: 'memories',
            label: `AI 记忆${activeMemoryCount > 0 ? `（${activeMemoryCount} 条生效）` : ''}`,
            children: memoriesPanel,
          },
        ]}
      />
    </Drawer>
  );
}
