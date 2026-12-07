import { useEffect, useState } from 'react';
import { Button, Divider, Drawer, Input, message } from 'antd';
import {
  CopyOutlined,
  LogoutOutlined,
  ReloadOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import { api } from '../api.js';
import type { AiConfigStore, PushConfig, SettingsResponse } from '../../shared/types.js';
import { AiSettingsSection } from './AiSettingsSection.js';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  onLoggedOut: () => void;
}

export function SettingsDrawer({
  open,
  onClose,
  onSaved,
  onLoggedOut,
}: SettingsDrawerProps) {
  const [stored, setStored] = useState<SettingsResponse | null>(null);
  const [aiConfig, setAiConfig] = useState<AiConfigStore | null>(null);
  const [cronMorning, setCronMorning] = useState('0 9 * * *');
  const [cronEvening, setCronEvening] = useState('0 21 * * *');
  const [cronSalvage, setCronSalvage] = useState('0 20 */3 * *');
  const [pushConfig, setPushConfig] = useState<PushConfig>({
    barkUrl: '',
    webhookUrl: '',
    telegramBotToken: '',
    telegramChatId: '',
  });
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [msgApi, contextHolder] = message.useMessage();

  const load = async () => {
    try {
      const res = await api.getSettings();
      setStored(res);
      setAiConfig(res.aiConfig);
      setCronMorning(res.cronMorning);
      setCronEvening(res.cronEvening);
      setCronSalvage(res.cronSalvage);
      setPushConfig(res.pushConfig);
    } catch (err) {
      msgApi.error((err as Error).message);
    }
  };

  useEffect(() => {
    if (open) {
      void load();
    }
  }, [open]);

  const handleSave = async () => {
    if (!aiConfig) return;
    setSaving(true);
    try {
      const updated = await api.updateSettings({
        aiConfig,
        cronMorning,
        cronEvening,
        cronSalvage,
        pushConfig,
      });
      setStored(updated);
      setAiConfig(updated.aiConfig);
      setPushConfig(updated.pushConfig);
      msgApi.success('设置已保存并热生效');
      onSaved();
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleRotate = async () => {
    setRotating(true);
    try {
      const res = await api.rotateToken();
      setStored((prev) => (prev ? { ...prev, apiToken: res.apiToken } : prev));
      msgApi.success('外部捕获 Token 已重置');
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setRotating(false);
    }
  };

  const copyText = async (val: string, label: string) => {
    try {
      await navigator.clipboard.writeText(val);
      msgApi.success(`已复制${label}`);
    } catch {
      msgApi.warning('浏览器未授予剪贴板权限，请手动复制');
    }
  };

  const curlSnippet = stored
    ? `curl -X POST ${window.location.origin}/api/logs \\\n  -H "Authorization: Bearer ${stored.apiToken}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"content":"明天下午记得续费域名"}'`
    : '';

  return (
    <Drawer
      title="系统设置"
      open={open}
      onClose={onClose}
      size="large"
      styles={{ body: { padding: '16px 20px' } }}
      extra={
        <div className="flex items-center gap-2">
          {stored?.authRequired && (
            <Button
              size="small"
              icon={<LogoutOutlined />}
              onClick={() => {
                void api.logout().then(onLoggedOut);
              }}
            >
              退出登录
            </Button>
          )}
          <Button
            type="primary"
            size="small"
            icon={<SaveOutlined />}
            loading={saving}
            disabled={!aiConfig}
            onClick={() => void handleSave()}
          >
            保存设置
          </Button>
        </div>
      }
    >
      {contextHolder}
      {!stored || !aiConfig ? (
        <div className="py-10 text-center text-xs text-zinc-500">加载设置中...</div>
      ) : (
        <div className="space-y-6">
          <AiSettingsSection
            draft={aiConfig}
            stored={stored.aiConfig}
            inDocker={stored.inDocker}
            onChange={setAiConfig}
          />

          <Divider className="!my-4" />

          <div className="space-y-3">
            <div className="text-sm font-medium text-zinc-200">主动简报 Cron 调度</div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <div className="mb-1 text-xs text-zinc-400">晨间定调</div>
                <Input
                  value={cronMorning}
                  onChange={(e) => setCronMorning(e.target.value)}
                  placeholder="0 9 * * *"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-zinc-400">晚间捡漏</div>
                <Input
                  value={cronEvening}
                  onChange={(e) => setCronEvening(e.target.value)}
                  placeholder="0 21 * * *"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-zinc-400">僵尸打捞</div>
                <Input
                  value={cronSalvage}
                  onChange={(e) => setCronSalvage(e.target.value)}
                  placeholder="0 20 */3 * *"
                />
              </div>
            </div>
          </div>

          <Divider className="!my-4" />

          <div className="space-y-3">
            <div className="text-sm font-medium text-zinc-200">
              可选外部单向推送（页面已有简报卡，可按需留空）
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <div className="mb-1 text-xs text-zinc-400">Bark 推送地址</div>
                <Input
                  value={pushConfig.barkUrl}
                  onChange={(e) => setPushConfig({ ...pushConfig, barkUrl: e.target.value })}
                  placeholder="https://api.day.app/<key>/"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-zinc-400">通用 Webhook URL</div>
                <Input
                  value={pushConfig.webhookUrl}
                  onChange={(e) => setPushConfig({ ...pushConfig, webhookUrl: e.target.value })}
                  placeholder="https://example.com/hook"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-zinc-400">Telegram Bot Token</div>
                <Input.Password
                  value={pushConfig.telegramBotToken}
                  onChange={(e) =>
                    setPushConfig({ ...pushConfig, telegramBotToken: e.target.value })
                  }
                  placeholder="可选"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-zinc-400">Telegram Chat ID</div>
                <Input
                  value={pushConfig.telegramChatId}
                  onChange={(e) =>
                    setPushConfig({ ...pushConfig, telegramChatId: e.target.value })
                  }
                  placeholder="可选"
                />
              </div>
            </div>
          </div>

          <Divider className="!my-4" />

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="text-sm font-medium text-zinc-200">外部快捷捕获（Bearer Token）</div>
              <div className="flex items-center gap-2">
                <Button
                  size="small"
                  icon={<CopyOutlined />}
                  onClick={() => void copyText(stored.apiToken, 'Token')}
                >
                  复制 Token
                </Button>
                <Button
                  size="small"
                  danger
                  icon={<ReloadOutlined />}
                  loading={rotating}
                  onClick={() => void handleRotate()}
                >
                  重置
                </Button>
              </div>
            </div>
            <Input readOnly value={stored.apiToken} className="font-mono text-xs" />
            <pre className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-[11px] text-zinc-400 overflow-x-auto m-0">
              {curlSnippet}
            </pre>
          </div>
        </div>
      )}
    </Drawer>
  );
}
