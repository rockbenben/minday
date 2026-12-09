import { useEffect, useState } from 'react';
import { Button, Drawer, Empty, Input, Tag, message } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { api } from '../api.js';
import type { LogProcessStatus, LogSource, RawLogItem } from '../../shared/types.js';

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
  onClose: () => void;
}

export function LogDrawer({ open, onClose }: LogDrawerProps) {
  const [logs, setLogs] = useState<RawLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [msgApi, contextHolder] = message.useMessage();

  const load = async (q: string, append = false) => {
    setLoading(true);
    try {
      const offset = append ? logs.length : 0;
      const res = await api.getLogs({ limit: 50, offset, q: q.trim() || undefined });
      setTotal(res.total);
      setLogs((prev) => (append ? [...prev, ...res.logs] : res.logs));
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void load(query, false);
    }
  }, [open]);

  return (
    <Drawer
      title={`原始记录流（不可编辑 · 共 ${total} 条）`}
      open={open}
      onClose={onClose}
      size="large"
      styles={{ body: { padding: '16px' } }}
    >
      {contextHolder}
      <div className="mb-4">
        <Input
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
      </div>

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
                    {log.ai_summary && (
                      <span className="text-zinc-400">{log.ai_summary}</span>
                    )}
                  </div>
                  <span className="text-zinc-500">
                    #{log.id} · {log.created_at.slice(0, 16).replace('T', ' ')}
                  </span>
                </div>
                <div className="text-sm text-zinc-200 whitespace-pre-wrap leading-relaxed">
                  {log.content}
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
    </Drawer>
  );
}
