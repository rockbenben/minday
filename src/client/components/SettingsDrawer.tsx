import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Collapse,
  Divider,
  Drawer,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Tabs,
  Tag,
  message,
} from 'antd';
import {
  ApiOutlined,
  BellOutlined,
  ControlOutlined,
  CopyOutlined,
  DownloadOutlined,
  ExportOutlined,
  GithubOutlined,
  KeyOutlined,
  LogoutOutlined,
  ReloadOutlined,
  RobotOutlined,
  SaveOutlined,
  SettingOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { api } from '../api.js';
import type {
  AiConfigSource,
  AiConfigStore,
  AiMode,
  ExternalAgentConfig,
  PushConfig,
  SettingsResponse,
} from '../../shared/types.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { NO_AUTOFILL_INPUT_PROPS } from '../utils/noAutofill.js';
import { AiSettingsSection } from './AiSettingsSection.js';
import { BrandMark } from './BrandMark.js';
import { ScheduleSettingsSection } from './ScheduleSettingsSection.js';
import { SecretInput } from './SecretInput.js';

const GITHUB_REPO_URL = 'https://github.com/rockbenben/minday';

type SettingsTabKey = 'ai' | 'schedule' | 'integrations' | 'account';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  onLoggedOut: () => void;
  onOpenAdmin?: () => void;
  onPasswordChanged?: () => void;
}

function TabLabel({ label, dirty }: { label: string; dirty?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{label}</span>
      {dirty && (
        <span
          aria-label="有未保存更改"
          className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400"
        />
      )}
    </span>
  );
}

export function SettingsDrawer({
  open,
  onClose,
  onSaved,
  onLoggedOut,
  onOpenAdmin,
  onPasswordChanged,
}: SettingsDrawerProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabKey>('ai');
  const [stored, setStored] = useState<SettingsResponse | null>(null);
  const [aiMode, setAiMode] = useState<AiMode>('api');
  const [aiConfigSource, setAiConfigSource] = useState<AiConfigSource>('system');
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
  const [externalAgentConfig, setExternalAgentConfig] = useState<ExternalAgentConfig>({
    webhookUrl: '',
    webhookSecret: '',
    publicUrl: '',
  });
  const [manualCopy, setManualCopy] = useState<{ label: string; text: string } | null>(null);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [exporting, setExporting] = useState<'markdown' | 'json' | null>(null);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookTestResult, setWebhookTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [testingPush, setTestingPush] = useState(false);
  const [pushTestResult, setPushTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [changingPwd, setChangingPwd] = useState(false);
  const [msgApi, contextHolder] = message.useMessage();

  const load = async () => {
    try {
      const res = await api.getSettings();
      setStored(res);
      setAiMode(res.aiMode);
      setAiConfigSource(res.aiConfigSource);
      setAiConfig(res.aiConfig);
      setCronMorning(res.cronMorning);
      setCronEvening(res.cronEvening);
      setCronSalvage(res.cronSalvage);
      setPushConfig(res.pushConfig);
      setExternalAgentConfig(res.externalAgentConfig);
      setWebhookTestResult(null);
      setPushTestResult(null);
      setCloseConfirmOpen(false);
    } catch (err) {
      msgApi.error((err as Error).message);
    }
  };

  useEffect(() => {
    if (open) {
      setActiveTab('ai');
      void load();
    }
  }, [open]);

  const handleSave = async (): Promise<boolean> => {
    if (!aiConfig) return false;
    setSaving(true);
    try {
      const updated = await api.updateSettings({
        aiMode,
        aiConfigSource,
        aiConfig,
        cronMorning,
        cronEvening,
        cronSalvage,
        pushConfig,
        externalAgentConfig,
      });
      setStored(updated);
      setAiMode(updated.aiMode);
      setAiConfigSource(updated.aiConfigSource);
      setAiConfig(updated.aiConfig);
      setCronMorning(updated.cronMorning);
      setCronEvening(updated.cronEvening);
      setCronSalvage(updated.cronSalvage);
      setPushConfig(updated.pushConfig);
      setExternalAgentConfig(updated.externalAgentConfig);
      msgApi.success('设置已保存并热生效');
      onSaved();
      return true;
    } catch (err) {
      msgApi.error((err as Error).message);
      return false;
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

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    setWebhookTestResult(null);
    try {
      const res = await api.testAgentWebhook(externalAgentConfig);
      setWebhookTestResult({
        ok: true,
        message: `唤醒测试成功（HTTP ${res.status ?? 200}，耗时 ${res.latencyMs ?? 0} ms）`,
      });
    } catch (err) {
      setWebhookTestResult({
        ok: false,
        message: (err as Error).message,
      });
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleTestPush = async () => {
    setTestingPush(true);
    setPushTestResult(null);
    try {
      const res = await api.testPush(pushConfig);
      setPushTestResult({
        ok: true,
        message: `测试推送已发送（${res.channels?.join('、') ?? '已配置渠道'}）`,
      });
    } catch (err) {
      setPushTestResult({
        ok: false,
        message: (err as Error).message,
      });
    } finally {
      setTestingPush(false);
    }
  };

  const handleExport = async (format: 'markdown' | 'json') => {
    setExporting(format);
    try {
      const { blob, filename } = await api.exportBackup(format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      msgApi.success(`已导出 ${filename}`);
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setExporting(null);
    }
  };

  const handleChangePassword = async () => {
    if (!newPwd) {
      msgApi.warning('请输入新密码');
      return;
    }
    if (newPwd !== confirmPwd) {
      msgApi.warning('两次输入的新密码不一致');
      return;
    }
    setChangingPwd(true);
    try {
      await api.changePassword({
        currentPassword: currentPwd || undefined,
        newPassword: newPwd,
      });
      setPwdOpen(false);
      setCurrentPwd('');
      setNewPwd('');
      setConfirmPwd('');
      msgApi.success('密码已更新');
      await load();
      onPasswordChanged?.();
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setChangingPwd(false);
    }
  };

  const aiDirty = Boolean(
    stored &&
      aiConfig &&
      (aiMode !== stored.aiMode ||
        aiConfigSource !== stored.aiConfigSource ||
        JSON.stringify(aiConfig) !== JSON.stringify(stored.aiConfig)),
  );
  const scheduleDirty = Boolean(
    stored &&
      (cronMorning !== stored.cronMorning ||
        cronEvening !== stored.cronEvening ||
        cronSalvage !== stored.cronSalvage ||
        JSON.stringify(pushConfig) !== JSON.stringify(stored.pushConfig)),
  );
  const integrationsDirty = Boolean(
    stored &&
      JSON.stringify(externalAgentConfig) !== JSON.stringify(stored.externalAgentConfig),
  );
  const isDirty = aiDirty || scheduleDirty || integrationsDirty;

  const handleRequestClose = () => {
    if (isDirty && !saving) {
      setCloseConfirmOpen(true);
      return;
    }
    onClose();
  };

  const copyText = async (
    val: string,
    label: string,
    anchorEl?: HTMLElement | null,
  ) => {
    if (!val) {
      msgApi.warning(`暂无可复制的${label}`);
      return;
    }
    const ok = await copyToClipboard(val, anchorEl);
    if (ok) {
      msgApi.success(`已复制${label}`);
    } else {
      setManualCopy({ label, text: val });
    }
  };

  const effectiveBaseUrl = (
    externalAgentConfig.publicUrl.trim() || window.location.origin
  ).replace(/\/+$/, '');

  const curlSnippet = stored
    ? `curl -X POST ${effectiveBaseUrl}/api/logs \\\n  -H "Authorization: Bearer ${stored.apiToken}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"content":"明天下午记得续费域名"}'`
    : '';

  const agentPromptSnippet = stored
    ? `请帮我接入并托管整理 minday 个人助理系统（地址：${effectiveBaseUrl}）。\n鉴权请求头：Authorization: Bearer ${stored.apiToken}\n\n步骤：\n1. 如支持 MCP，可直接连接 ${effectiveBaseUrl}/api/mcp（Streamable HTTP + Bearer Token）；或先请求 GET ${effectiveBaseUrl}/api/agent/guide 查看完整协议；\n2. 请求 GET ${effectiveBaseUrl}/api/agent/jobs 检查待整理日志数与排队作业（reduce / morning / evening / salvage / summary）；\n3. 请求 GET ${effectiveBaseUrl}/api/agent/context（支持 ?from=YYYY-MM-DD&to=YYYY-MM-DD&include_archived=1）读取待整理日志、任务与记忆；\n4. 通过 POST ${effectiveBaseUrl}/api/agent/patch 提交增量 Patch Ops（对纯碎碎念用 noop，不强造待办；直接操作可省略 source_log_id）；\n5. 通过 POST ${effectiveBaseUrl}/api/agent/review 写回晨晚报、僵尸打捞或阶段总结到页面顶部简报卡。`
    : '';

  const mcpConfigSnippet = stored
    ? JSON.stringify(
        {
          mcpServers: {
            minday: {
              type: 'http',
              url: `${effectiveBaseUrl}/api/mcp`,
              headers: {
                Authorization: `Bearer ${stored.apiToken}`,
              },
            },
          },
        },
        null,
        2,
      )
    : '';

  const skillCmdSnippet = stored
    ? `curl -H "Authorization: Bearer ${stored.apiToken}" ${effectiveBaseUrl}/api/agent/skill -o SKILL.md`
    : '';

  const configuredPushLabels = [
    pushConfig.barkUrl.trim() ? 'Bark' : '',
    pushConfig.webhookUrl.trim() ? 'Webhook' : '',
    pushConfig.telegramBotToken.trim() || pushConfig.telegramChatId.trim() ? 'Telegram' : '',
  ].filter(Boolean);

  return (
    <Drawer
      title="系统设置"
      open={open}
      onClose={handleRequestClose}
      size="large"
      styles={{ body: { padding: '12px 20px 20px' }, footer: { padding: '10px 20px' } }}
      extra={
        <div className="flex items-center gap-2">
          {isDirty && (
            <Tag color="warning" className="!m-0 text-[11px]">
              未保存
            </Tag>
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
      footer={
        stored && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BrandMark size={16} />
              <span className="text-xs font-medium text-zinc-300">minday</span>
              <span className="text-[11px] text-zinc-500">开源自托管 AI 思考工作台</span>
            </div>
            <div className="flex items-center gap-1">
              <Button
                type="text"
                size="small"
                icon={<GithubOutlined />}
                href={GITHUB_REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-zinc-400 hover:text-zinc-100"
              >
                GitHub 仓库
              </Button>
              {stored.authRequired && (
                <Button
                  type="text"
                  size="small"
                  icon={<LogoutOutlined />}
                  className="text-zinc-400 hover:text-rose-300"
                  onClick={() => {
                    void api.logout().then(onLoggedOut);
                  }}
                >
                  退出登录
                </Button>
              )}
            </div>
          </div>
        )
      }
    >
      {contextHolder}
      {!stored || !aiConfig ? (
        <div className="py-10 text-center text-xs text-zinc-500">加载设置中...</div>
      ) : (
        <div data-form-type="other">
          <Tabs
            activeKey={activeTab}
            onChange={(key) => setActiveTab(key as SettingsTabKey)}
            items={[
              {
                key: 'ai',
                icon: <RobotOutlined />,
                label: <TabLabel label="AI 模型" dirty={aiDirty} />,
                children: (
                  <div className="space-y-4 pt-1">
                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-3.5 space-y-2.5">
                      <div>
                        <div className="text-sm font-medium text-zinc-200">AI 整理与回顾方式</div>
                        <div className="text-xs text-zinc-500">
                          选择由内置模型自动整理，或托管给 Claude Code / Codex / OpenClaw
                        </div>
                      </div>
                      <Radio.Group
                        value={aiMode}
                        onChange={(e) => setAiMode(e.target.value as AiMode)}
                        optionType="button"
                        options={[
                          { label: '内置 API 自动整理', value: 'api' },
                          { label: '外部 Agent 托管（省额度）', value: 'external' },
                        ]}
                      />
                    </div>

                    {aiMode === 'external' ? (
                      <Alert
                        type="info"
                        showIcon
                        title="当前为外部 Agent 托管模式（全功能托管）"
                        description={
                          <div className="space-y-2 mt-1">
                            <div className="text-xs">
                              内置模型调用已关闭（零 API 额度消耗）。页面记录、手动整理与定时简报都会自动生成任务队列，外部助手可通过 MCP 或 HTTP 接口完成整理、简报与任务管理。
                            </div>
                            <Button
                              size="small"
                              icon={<ApiOutlined />}
                              onClick={() => setActiveTab('integrations')}
                            >
                              前往「外部接入」配置 MCP / Webhook
                            </Button>
                          </div>
                        }
                      />
                    ) : (
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/35 px-3.5 py-2.5">
                          <div>
                            <div className="text-sm font-medium text-zinc-200">AI 接口来源</div>
                            <div className="text-[11px] text-zinc-500">
                              默认复用管理端统一配置，也可切换为个人独立密钥
                            </div>
                          </div>
                          <Radio.Group
                            size="small"
                            value={aiConfigSource}
                            onChange={(e) => setAiConfigSource(e.target.value as AiConfigSource)}
                            optionType="button"
                            options={[
                              { label: '使用系统统一 AI', value: 'system' },
                              { label: '自定义 AI 接口', value: 'custom' },
                            ]}
                          />
                        </div>

                        {aiConfigSource === 'system' ? (
                          <Alert
                            type={stored.systemAiSummary.configured ? 'success' : 'warning'}
                            showIcon
                            title={
                              stored.systemAiSummary.configured
                                ? `当前使用系统统一 AI：${stored.systemAiSummary.providerLabel}${stored.systemAiSummary.model ? ` · ${stored.systemAiSummary.model}` : ''}`
                                : '管理员尚未配置系统统一 AI'
                            }
                            description={
                              <div className="flex flex-wrap items-center justify-between gap-2 mt-1">
                                <span className="text-xs">
                                  {stored.systemAiSummary.configured
                                    ? '由管理员统一维护模型与密钥，你也可以随时切换为「自定义 AI 接口」使用自己的 Key。'
                                    : '请联系管理员在管理端配置统一 AI，或切换为「自定义 AI 接口」填写你自己的 API Key。'}
                                </span>
                                {stored.user.role === 'admin' && onOpenAdmin && (
                                  <Button
                                    size="small"
                                    icon={<SettingOutlined />}
                                    onClick={() => {
                                      onClose();
                                      onOpenAdmin();
                                    }}
                                  >
                                    去管理端配置统一 AI
                                  </Button>
                                )}
                              </div>
                            }
                          />
                        ) : (
                          <AiSettingsSection
                            title="个人自定义 AI 服务商"
                            draft={aiConfig}
                            stored={stored.aiConfig}
                            inDocker={stored.inDocker}
                            onChange={setAiConfig}
                          />
                        )}
                      </div>
                    )}
                  </div>
                ),
              },
              {
                key: 'schedule',
                icon: <BellOutlined />,
                label: <TabLabel label="简报与推送" dirty={scheduleDirty} />,
                children: (
                  <div className="space-y-5 pt-1">
                    <ScheduleSettingsSection
                      aiMode={aiMode}
                      cronMorning={cronMorning}
                      cronEvening={cronEvening}
                      cronSalvage={cronSalvage}
                      onChangeMorning={setCronMorning}
                      onChangeEvening={setCronEvening}
                      onChangeSalvage={setCronSalvage}
                    />

                    <Divider className="!my-2" />

                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-zinc-200">
                              消息推送（可选）
                            </span>
                            <Tag
                              color={configuredPushLabels.length > 0 ? 'green' : 'default'}
                              className="!m-0 text-[11px]"
                            >
                              {configuredPushLabels.length > 0
                                ? configuredPushLabels.join(' · ')
                                : '未配置'}
                            </Tag>
                          </div>
                          <div className="text-xs text-zinc-500 mt-0.5">
                            页面顶部已有简报卡；如需同步推送到手机或即时通讯软件，可按需填写。
                          </div>
                        </div>
                        <Button
                          size="small"
                          icon={<BellOutlined />}
                          loading={testingPush}
                          disabled={configuredPushLabels.length === 0}
                          onClick={() => void handleTestPush()}
                        >
                          测试推送
                        </Button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <div className="mb-1 text-xs text-zinc-400">Bark 推送地址</div>
                          <Input
                            name="minday-push-bark-url"
                            inputMode="url"
                            {...NO_AUTOFILL_INPUT_PROPS}
                            value={pushConfig.barkUrl}
                            onChange={(e) => {
                              setPushConfig({ ...pushConfig, barkUrl: e.target.value });
                              setPushTestResult(null);
                            }}
                            placeholder="https://api.day.app/<key>/"
                          />
                        </div>
                        <div>
                          <div className="mb-1 text-xs text-zinc-400">通用 Webhook URL</div>
                          <Input
                            name="minday-push-hook-url"
                            inputMode="url"
                            {...NO_AUTOFILL_INPUT_PROPS}
                            value={pushConfig.webhookUrl}
                            onChange={(e) => {
                              setPushConfig({ ...pushConfig, webhookUrl: e.target.value });
                              setPushTestResult(null);
                            }}
                            placeholder="https://example.com/hook"
                          />
                        </div>
                        <div>
                          <div className="mb-1 text-xs text-zinc-400">Telegram Bot Token</div>
                          <SecretInput
                            name="minday-push-tg-bot"
                            value={pushConfig.telegramBotToken}
                            onChange={(e) => {
                              setPushConfig({
                                ...pushConfig,
                                telegramBotToken: e.target.value,
                              });
                              setPushTestResult(null);
                            }}
                            placeholder="可选"
                          />
                        </div>
                        <div>
                          <div className="mb-1 text-xs text-zinc-400">Telegram Chat ID</div>
                          <Input
                            name="minday-push-tg-chat"
                            {...NO_AUTOFILL_INPUT_PROPS}
                            value={pushConfig.telegramChatId}
                            onChange={(e) => {
                              setPushConfig({ ...pushConfig, telegramChatId: e.target.value });
                              setPushTestResult(null);
                            }}
                            placeholder="可选"
                          />
                        </div>
                      </div>

                      {pushTestResult && (
                        <Alert
                          type={pushTestResult.ok ? 'success' : 'error'}
                          showIcon
                          title={pushTestResult.message}
                        />
                      )}
                    </div>
                  </div>
                ),
              },
              {
                key: 'integrations',
                icon: <ApiOutlined />,
                label: <TabLabel label="外部接入" dirty={integrationsDirty} />,
                children: (
                  <div className="space-y-4 pt-1">
                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-3.5 space-y-3">
                      <div>
                        <div className="text-sm font-medium text-zinc-200">
                          外部助手与快捷接入
                        </div>
                        <div className="text-xs text-zinc-500">
                          连接 Claude Code、Codex、OpenClaw 或手机快捷指令（仅读写当前账号数据）
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="small"
                          type="primary"
                          ghost
                          icon={<RobotOutlined />}
                          onClick={(e) =>
                            void copyText(
                              agentPromptSnippet,
                              '外部 Agent 接入指令',
                              e.currentTarget,
                            )
                          }
                        >
                          复制接入指令
                        </Button>
                        <Button
                          size="small"
                          icon={<ApiOutlined />}
                          onClick={(e) =>
                            void copyText(mcpConfigSnippet, 'MCP 配置 JSON', e.currentTarget)
                          }
                        >
                          复制 MCP 配置
                        </Button>
                        <Button
                          size="small"
                          icon={<DownloadOutlined />}
                          onClick={(e) =>
                            void copyText(skillCmdSnippet, 'Skill 下载命令', e.currentTarget)
                          }
                        >
                          复制 Skill 命令
                        </Button>
                        <Button
                          size="small"
                          icon={<CopyOutlined />}
                          onClick={(e) =>
                            void copyText(stored.apiToken, 'Token', e.currentTarget)
                          }
                        >
                          复制 Token
                        </Button>
                        <Popconfirm
                          title="确认重置 Token？"
                          description="重置后旧 Token 会立即失效，已接入的外部助手与快捷指令需同步更新。"
                          okText="确认重置"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void handleRotate()}
                        >
                          <Button
                            size="small"
                            danger
                            icon={<ReloadOutlined />}
                            loading={rotating}
                          >
                            重置
                          </Button>
                        </Popconfirm>
                      </div>

                      <div>
                        <div className="mb-1 text-xs text-zinc-400">对外访问地址（选填）</div>
                        <Input
                          name="minday-public-url"
                          inputMode="url"
                          {...NO_AUTOFILL_INPUT_PROPS}
                          value={externalAgentConfig.publicUrl}
                          onChange={(e) =>
                            setExternalAgentConfig({
                              ...externalAgentConfig,
                              publicUrl: e.target.value,
                            })
                          }
                          placeholder={window.location.origin}
                        />
                        <div className="mt-1 text-[11px] text-zinc-500">
                          默认使用当前浏览器地址；跨设备或 NAS 访问时可填局域网地址或域名
                        </div>
                        {stored.lanUrls.length > 0 ? (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-zinc-500">检测到局域网地址：</span>
                            {stored.lanUrls.map((u) => (
                              <Tag
                                key={u}
                                className="!m-0 cursor-pointer border border-zinc-700 hover:border-emerald-500/60"
                                onClick={() =>
                                  setExternalAgentConfig({
                                    ...externalAgentConfig,
                                    publicUrl: u,
                                  })
                                }
                              >
                                {u}
                              </Tag>
                            ))}
                          </div>
                        ) : (
                          stored.inDocker && (
                            <div className="mt-1.5 text-[11px] text-zinc-500">
                              当前运行在 Docker Bridge 网络下，建议手动填写 NAS 宿主机局域网地址或反代域名（如 http://192.168.1.50:3000）。
                            </div>
                          )
                        )}
                      </div>

                      <Collapse
                        ghost
                        size="small"
                        items={[
                          {
                            key: 'advanced-access',
                            label: (
                              <span className="text-xs text-zinc-400">
                                查看 Token 与接口示例（curl / 端点）
                              </span>
                            ),
                            children: (
                              <div className="space-y-2.5 pt-1">
                                <div>
                                  <div className="mb-1 text-xs text-zinc-400">Bearer Token</div>
                                  <Input
                                    name="minday-bearer-readonly"
                                    {...NO_AUTOFILL_INPUT_PROPS}
                                    readOnly
                                    value={stored.apiToken}
                                    className="font-mono text-xs"
                                  />
                                </div>
                                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5 space-y-1.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-medium text-zinc-300">
                                      手机快捷指令配置（随手记）
                                    </span>
                                    <Button
                                      size="small"
                                      type="link"
                                      icon={<CopyOutlined />}
                                      className="!px-1 !text-xs"
                                      onClick={(e) =>
                                        void copyText(
                                          `${effectiveBaseUrl}/api/logs`,
                                          '录入接口地址',
                                          e.currentTarget,
                                        )
                                      }
                                    >
                                      复制地址
                                    </Button>
                                  </div>
                                  <div className="grid grid-cols-[64px_1fr] gap-x-2 gap-y-1 text-[11px]">
                                    <span className="text-zinc-500">请求地址</span>
                                    <code className="text-zinc-300 break-all">
                                      {effectiveBaseUrl}/api/logs
                                    </code>
                                    <span className="text-zinc-500">请求方法</span>
                                    <code className="text-zinc-300">POST</code>
                                    <span className="text-zinc-500">请求头</span>
                                    <code className="text-zinc-300 break-all">
                                      Authorization: Bearer &lt;上方 Token&gt;
                                    </code>
                                    <span className="text-zinc-500">请求体</span>
                                    <code className="text-zinc-300">
                                      {`{"content": "快捷指令输入的文本"}`}
                                    </code>
                                  </div>
                                </div>
                                <div className="text-[11px] text-zinc-500">
                                  MCP：POST /api/mcp · 作业队列：GET /api/agent/jobs · 协议：GET /api/agent/guide · Skill：GET /api/agent/skill · 实时流：GET /api/events
                                </div>
                                <div className="relative">
                                  <div className="mb-1 flex items-center justify-between">
                                    <span className="text-xs text-zinc-400">
                                      快速记一条（curl 示例）
                                    </span>
                                    <Button
                                      size="small"
                                      type="link"
                                      icon={<CopyOutlined />}
                                      className="!px-1 !text-xs"
                                      onClick={(e) =>
                                        void copyText(curlSnippet, 'curl 示例', e.currentTarget)
                                      }
                                    >
                                      复制 curl
                                    </Button>
                                  </div>
                                  <pre className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-[11px] text-zinc-400 overflow-x-auto m-0">
                                    {curlSnippet}
                                  </pre>
                                </div>
                              </div>
                            ),
                          },
                        ]}
                      />
                    </div>

                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-medium text-zinc-200">
                            主动唤醒通知（Webhook，可选）
                          </div>
                          <div className="text-xs text-zinc-500">
                            {aiMode === 'external'
                              ? '有待整理记录或定时简报到点时 POST 唤醒外部助手；不填也可以定时拉取'
                              : '仅在「外部 Agent 托管」模式下自动触发'}
                          </div>
                        </div>
                        <Button
                          size="small"
                          icon={<ApiOutlined />}
                          loading={testingWebhook}
                          disabled={!externalAgentConfig.webhookUrl.trim()}
                          onClick={() => void handleTestWebhook()}
                        >
                          测试唤醒
                        </Button>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <div className="mb-1 text-xs text-zinc-400">唤醒地址（Webhook URL）</div>
                          <Input
                            name="minday-agent-hook-url"
                            inputMode="url"
                            {...NO_AUTOFILL_INPUT_PROPS}
                            value={externalAgentConfig.webhookUrl}
                            onChange={(e) => {
                              setExternalAgentConfig({
                                ...externalAgentConfig,
                                webhookUrl: e.target.value,
                              });
                              setWebhookTestResult(null);
                            }}
                            placeholder="http://192.168.1.50:18789/hooks/minday"
                          />
                        </div>
                        <div>
                          <div className="mb-1 text-xs text-zinc-400">签名密钥（可选）</div>
                          <SecretInput
                            name="minday-agent-hook-sig"
                            value={externalAgentConfig.webhookSecret}
                            onChange={(e) => {
                              setExternalAgentConfig({
                                ...externalAgentConfig,
                                webhookSecret: e.target.value,
                              });
                              setWebhookTestResult(null);
                            }}
                            placeholder="未改动打码串将保留原密钥"
                          />
                        </div>
                      </div>
                      {webhookTestResult && (
                        <Alert
                          type={webhookTestResult.ok ? 'success' : 'error'}
                          showIcon
                          title={webhookTestResult.message}
                        />
                      )}
                    </div>
                  </div>
                ),
              },
              {
                key: 'account',
                icon: <UserOutlined />,
                label: '账号与数据',
                children: (
                  <div className="space-y-4 pt-1">
                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-medium text-zinc-200">账号与安全</div>
                          <div className="mt-1 flex flex-wrap items-center gap-2">
                            <span className="text-xs text-zinc-300">
                              {stored.user.displayName}
                            </span>
                            <span className="text-xs text-zinc-500 font-mono">
                              @{stored.user.username}
                            </span>
                            <Tag
                              color={stored.user.role === 'admin' ? 'emerald' : 'default'}
                              className="!m-0 text-[11px]"
                            >
                              {stored.user.role === 'admin' ? '管理员' : '普通用户'}
                            </Tag>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="small"
                            icon={<KeyOutlined />}
                            onClick={() => {
                              setCurrentPwd('');
                              setNewPwd('');
                              setConfirmPwd('');
                              setPwdOpen(true);
                            }}
                          >
                            {stored.authRequired ? '修改密码' : '设置密码'}
                          </Button>
                          {stored.user.role === 'admin' && onOpenAdmin && (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              icon={<ControlOutlined />}
                              onClick={() => {
                                onClose();
                                onOpenAdmin();
                              }}
                            >
                              打开管理端
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-3.5 space-y-2.5">
                      <div>
                        <div className="text-sm font-medium text-zinc-200">个人数据备份导出</div>
                        <div className="text-xs text-zinc-500">
                          仅导出当前账号的待办、步骤、记忆、简报与原始记录流（不含任何 API 密钥）
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="small"
                          icon={<ExportOutlined />}
                          loading={exporting === 'markdown'}
                          disabled={exporting !== null}
                          onClick={() => void handleExport('markdown')}
                        >
                          导出 Markdown
                        </Button>
                        <Button
                          size="small"
                          icon={<ExportOutlined />}
                          loading={exporting === 'json'}
                          disabled={exporting !== null}
                          onClick={() => void handleExport('json')}
                        >
                          导出 JSON
                        </Button>
                      </div>
                    </div>
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      <Modal
        title="有未保存的设置"
        open={closeConfirmOpen}
        onCancel={() => setCloseConfirmOpen(false)}
        footer={[
          <Button key="keep" onClick={() => setCloseConfirmOpen(false)}>
            继续编辑
          </Button>,
          <Button
            key="discard"
            danger
            onClick={() => {
              setCloseConfirmOpen(false);
              onClose();
            }}
          >
            放弃更改
          </Button>,
          <Button
            key="save"
            type="primary"
            loading={saving}
            onClick={() => {
              void handleSave().then((ok) => {
                if (ok) {
                  setCloseConfirmOpen(false);
                  onClose();
                }
              });
            }}
          >
            保存并关闭
          </Button>,
        ]}
      >
        <div className="text-xs text-zinc-400">
          你修改的设置尚未保存，关闭后这些改动将会丢失。
        </div>
      </Modal>

      <Modal
        title={stored?.authRequired ? '修改登录密码' : '设置登录密码'}
        open={pwdOpen}
        onCancel={() => setPwdOpen(false)}
        okText="确认更新"
        cancelText="取消"
        confirmLoading={changingPwd}
        onOk={() => void handleChangePassword()}
      >
        <div className="space-y-3 pt-1" data-form-type="other">
          {stored?.authRequired && (
            <div>
              <div className="mb-1 text-xs text-zinc-400">当前密码</div>
              <SecretInput
                name="minday-self-current-pwd"
                value={currentPwd}
                onChange={(e) => setCurrentPwd(e.target.value)}
                placeholder="输入当前密码"
              />
            </div>
          )}
          <div>
            <div className="mb-1 text-xs text-zinc-400">新密码（至少 6 位）</div>
            <SecretInput
              name="minday-self-new-pwd"
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              placeholder="输入新密码"
            />
          </div>
          <div>
            <div className="mb-1 text-xs text-zinc-400">确认新密码</div>
            <SecretInput
              name="minday-self-confirm-pwd"
              value={confirmPwd}
              onChange={(e) => setConfirmPwd(e.target.value)}
              placeholder="再次输入新密码"
            />
          </div>
        </div>
      </Modal>

      <Modal
        title={manualCopy ? `手动复制${manualCopy.label}` : '手动复制'}
        open={Boolean(manualCopy)}
        onCancel={() => setManualCopy(null)}
        footer={[
          <Button key="close" type="primary" onClick={() => setManualCopy(null)}>
            关闭
          </Button>,
        ]}
      >
        {manualCopy && (
          <div className="space-y-2">
            <div className="text-xs text-zinc-400">
              当前环境限制了自动写入剪贴板，请全选下方内容后按 Ctrl/Cmd + C 复制：
            </div>
            <Input.TextArea
              name="minday-manual-copy"
              {...NO_AUTOFILL_INPUT_PROPS}
              readOnly
              autoFocus
              rows={Math.min(8, Math.max(3, manualCopy.text.split('\n').length))}
              value={manualCopy.text}
              onFocus={(e) => e.currentTarget.select()}
              className="font-mono text-xs"
            />
          </div>
        )}
      </Modal>
    </Drawer>
  );
}
