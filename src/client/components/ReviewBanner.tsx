import { useEffect, useState } from 'react';
import { Button, Drawer, Empty, Tag, message } from 'antd';
import { CheckOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { api } from '../api.js';
import type { AiMode, ReviewItem, ReviewType } from '../../shared/types.js';

const TYPE_LABEL: Record<ReviewType, string> = {
  morning: '晨间定调',
  evening: '晚间捡漏',
  salvage: '僵尸打捞',
  summary: '阶段总结',
};

interface ReviewBannerProps {
  review: ReviewItem | null;
  onDismiss: (id: number) => Promise<void>;
}

export function ReviewBanner({ review, onDismiss }: ReviewBannerProps) {
  const [loading, setLoading] = useState(false);

  if (!review) return null;

  const handleRead = async () => {
    setLoading(true);
    try {
      await onDismiss(review.id);
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="rounded-xl border border-emerald-500/25 bg-emerald-950/20 px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1.5 min-w-0">
          <div className="flex items-center gap-2 text-xs text-emerald-300">
            <Tag color="green" className="!m-0">
              {TYPE_LABEL[review.review_type]}
            </Tag>
            <span className="text-zinc-500">{review.created_at.slice(0, 16).replace('T', ' ')}</span>
          </div>
          <p className="text-sm leading-relaxed text-zinc-200 whitespace-pre-wrap m-0">
            {review.content}
          </p>
        </div>
        <Button
          size="small"
          type="text"
          icon={<CheckOutlined />}
          loading={loading}
          onClick={() => void handleRead()}
          className="shrink-0 text-zinc-400 hover:text-zinc-100"
        >
          收起已读
        </Button>
      </div>
    </section>
  );
}

interface ReviewDrawerProps {
  open: boolean;
  aiMode: AiMode;
  onClose: () => void;
  onReviewGenerated: () => void;
}

export function ReviewDrawer({ open, aiMode, onClose, onReviewGenerated }: ReviewDrawerProps) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [triggering, setTriggering] = useState<ReviewType | null>(null);
  const [msgApi, contextHolder] = message.useMessage();

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getReviews(20);
      setItems(res.reviews);
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void load();
    }
  }, [open]);

  const handleTrigger = async (type: ReviewType) => {
    setTriggering(type);
    try {
      const res = await api.triggerReview(type, false);
      if (res.dispatched) {
        if (res.webhookError) {
          msgApi.warning(`已生成「${TYPE_LABEL[type]}」作业，但唤醒 Webhook 失败：${res.webhookError}`);
        } else {
          msgApi.success(`已派发「${TYPE_LABEL[type]}」任务，等待外部 Agent 处理`);
        }
      } else if (res.silent) {
        msgApi.info('当前事项较少，暂时没有需要打扰你的提醒');
      } else {
        msgApi.success(`已生成${TYPE_LABEL[type]}简报`);
      }
      if (res.pushErrors && res.pushErrors.length > 0) {
        msgApi.warning(`简报已生成，但外部推送失败：${res.pushErrors.join('；')}`);
      }
      await load();
      onReviewGenerated();
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setTriggering(null);
    }
  };

  return (
    <Drawer
      title="助理简报与主动回顾"
      open={open}
      onClose={onClose}
      size="default"
      styles={{ body: { padding: '16px' } }}
    >
      {contextHolder}
      <div className="mb-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
        <div className="mb-2 text-xs text-zinc-400">
          {aiMode === 'external' ? '派发回顾任务给外部 Agent' : '手动立即生成简报'}
        </div>
        <div className="flex flex-wrap gap-2">
          {(['morning', 'evening', 'salvage', 'summary'] as const).map((type) => (
            <Button
              key={type}
              size="small"
              icon={<ThunderboltOutlined />}
              loading={triggering === type}
              disabled={triggering !== null && triggering !== type}
              onClick={() => void handleTrigger(type)}
            >
              {TYPE_LABEL[type]}
            </Button>
          ))}
        </div>
      </div>

      {loading && items.length === 0 ? (
        <div className="py-8 text-center text-xs text-zinc-500">加载中...</div>
      ) : items.length === 0 ? (
        <Empty description="暂无历史简报" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <div className="space-y-3">
          {items.map((item) => (
            <div
              key={item.id}
              className="rounded-xl border border-zinc-800 bg-[#141417] p-3 space-y-1.5"
            >
              <div className="flex items-center justify-between text-xs">
                <Tag color={item.read_at ? 'default' : 'green'} className="!m-0">
                  {TYPE_LABEL[item.review_type]}
                </Tag>
                <span className="text-zinc-500">
                  {item.created_at.slice(0, 16).replace('T', ' ')}
                </span>
              </div>
              <div className="text-sm text-zinc-200 whitespace-pre-wrap leading-relaxed">
                {item.content}
              </div>
            </div>
          ))}
        </div>
      )}
    </Drawer>
  );
}
