import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Drawer,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Switch,
  Tabs,
  Tag,
  message,
} from 'antd';
import {
  CheckCircleOutlined,
  DeleteOutlined,
  KeyOutlined,
  PlusOutlined,
  RobotOutlined,
  SaveOutlined,
  StopOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import type {
  AdminSettingsResponse,
  AdminUserItem,
  AiConfigStore,
  AuthUser,
  UserRole,
} from '../../shared/types.js';
import { api } from '../api.js';
import { NO_AUTOFILL_INPUT_PROPS } from '../utils/noAutofill.js';
import { AiSettingsSection } from './AiSettingsSection.js';
import { SecretInput } from './SecretInput.js';

type AdminTabKey = 'ai' | 'users';

interface AdminDrawerProps {
  open: boolean;
  currentUser: AuthUser | null;
  authRequired: boolean;
  onClose: () => void;
  onSystemSettingsSaved: () => void;
}

function AdminTabLabel({ label, dirty }: { label: string; dirty?: boolean }) {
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

export function AdminDrawer({
  open,
  currentUser,
  authRequired,
  onClose,
  onSystemSettingsSaved,
}: AdminDrawerProps) {
  const [activeTab, setActiveTab] = useState<AdminTabKey>('ai');
  const [stored, setStored] = useState<AdminSettingsResponse | null>(null);
  const [aiConfig, setAiConfig] = useState<AiConfigStore | null>(null);
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [users, setUsers] = useState<AdminUserItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('user');
  const [creating, setCreating] = useState(false);

  const [resetUser, setResetUser] = useState<AdminUserItem | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetting, setResetting] = useState(false);

  const [busyUserId, setBusyUserId] = useState<number | null>(null);
  const [msgApi, contextHolder] = message.useMessage();

  const load = async () => {
    setLoading(true);
    try {
      const [settingsRes, usersRes] = await Promise.all([
        api.getAdminSettings(),
        api.getAdminUsers(),
      ]);
      setStored(settingsRes);
      setAiConfig(settingsRes.aiConfig);
      setAllowRegistration(settingsRes.allowRegistration);
      setUsers(usersRes.users);
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setActiveTab('ai');
      void load();
    }
  }, [open]);

  const aiDirty = Boolean(
    stored &&
      aiConfig &&
      JSON.stringify(aiConfig) !== JSON.stringify(stored.aiConfig),
  );
  const regDirty = Boolean(stored && allowRegistration !== stored.allowRegistration);
  const isDirty = aiDirty || regDirty;

  const handleSaveSystem = async () => {
    if (!aiConfig) return;
    setSaving(true);
    try {
      const updated = await api.updateAdminSettings({
        aiConfig,
        allowRegistration,
      });
      setStored(updated);
      setAiConfig(updated.aiConfig);
      setAllowRegistration(updated.allowRegistration);
      msgApi.success('管理端设置已保存');
      onSystemSettingsSaved();
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateUser = async () => {
    if (!newUsername.trim() || !newPassword) {
      msgApi.warning('请填写用户名和初始密码');
      return;
    }
    setCreating(true);
    try {
      const res = await api.createAdminUser({
        username: newUsername.trim(),
        displayName: newDisplayName.trim() || undefined,
        password: newPassword,
        role: newRole,
      });
      setUsers((prev) => [...prev, res.user]);
      setCreateOpen(false);
      setNewUsername('');
      setNewDisplayName('');
      setNewPassword('');
      setNewRole('user');
      msgApi.success(`已创建用户 ${res.user.username}`);
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const handleResetPassword = async () => {
    if (!resetUser || !resetPassword) {
      msgApi.warning('请输入新密码');
      return;
    }
    setResetting(true);
    try {
      const res = await api.updateAdminUser(resetUser.id, { password: resetPassword });
      setUsers((prev) => prev.map((u) => (u.id === res.user.id ? res.user : u)));
      setResetUser(null);
      setResetPassword('');
      msgApi.success(`已重置 ${res.user.username} 的密码`);
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setResetting(false);
    }
  };

  const handleToggleDisable = async (u: AdminUserItem) => {
    setBusyUserId(u.id);
    try {
      const res = await api.updateAdminUser(u.id, { disabled: !u.disabled });
      setUsers((prev) => prev.map((item) => (item.id === res.user.id ? res.user : item)));
      msgApi.success(
        res.user.disabled ? `已停用 ${res.user.username}` : `已启用 ${res.user.username}`,
      );
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setBusyUserId(null);
    }
  };

  const handleToggleRole = async (u: AdminUserItem) => {
    const nextRole: UserRole = u.role === 'admin' ? 'user' : 'admin';
    setBusyUserId(u.id);
    try {
      const res = await api.updateAdminUser(u.id, { role: nextRole });
      setUsers((prev) => prev.map((item) => (item.id === res.user.id ? res.user : item)));
      msgApi.success(
        `已将 ${res.user.username} 设为${nextRole === 'admin' ? '管理员' : '普通用户'}`,
      );
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDeleteUser = async (u: AdminUserItem) => {
    setBusyUserId(u.id);
    try {
      await api.deleteAdminUser(u.id);
      setUsers((prev) => prev.filter((item) => item.id !== u.id));
      msgApi.success(`已删除用户 ${u.username}`);
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      setBusyUserId(null);
    }
  };

  const activeAdminCount = users.filter((u) => u.role === 'admin' && !u.disabled).length;

  return (
    <Drawer
      title="管理端"
      open={open}
      onClose={onClose}
      size="large"
      styles={{ body: { padding: '12px 20px 20px' } }}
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
            onClick={() => void handleSaveSystem()}
          >
            保存系统设置
          </Button>
        </div>
      }
    >
      {contextHolder}
      {loading && !stored ? (
        <div className="py-10 text-center text-xs text-zinc-500">加载管理端配置中...</div>
      ) : (
        <div data-form-type="other">
          <Tabs
            activeKey={activeTab}
            onChange={(key) => setActiveTab(key as AdminTabKey)}
            items={[
              {
                key: 'ai',
                icon: <RobotOutlined />,
                label: <AdminTabLabel label="统一 AI 接口" dirty={aiDirty} />,
                children:
                  stored && aiConfig ? (
                    <div className="space-y-3 pt-1">
                      <Alert
                        type="info"
                        showIcon
                        title="系统统一 AI 接口"
                        description="选择「使用系统统一 AI」的用户将共用此模型接口进行整理与简报；普通用户无法查看这里的 API Key 或接口地址，也可在各自设置中切换为自定义 AI。"
                      />
                      <AiSettingsSection
                        title="系统统一 AI 服务商"
                        draft={aiConfig}
                        stored={stored.aiConfig}
                        inDocker={stored.inDocker}
                        onChange={setAiConfig}
                        onTest={api.testAdminAi}
                      />
                    </div>
                  ) : null,
              },
              {
                key: 'users',
                icon: <TeamOutlined />,
                label: <AdminTabLabel label={`用户管理 (${users.length})`} dirty={regDirty} />,
                children: (
                  <div className="space-y-3 pt-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs text-zinc-500">
                        每个用户的待办、记录流、记忆、简报与外部 Token 完全隔离
                      </div>
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<PlusOutlined />}
                        disabled={!authRequired}
                        onClick={() => setCreateOpen(true)}
                      >
                        新建用户
                      </Button>
                    </div>

                    {!authRequired && (
                      <Alert
                        type="warning"
                        showIcon
                        title="当前处于免密模式"
                        description="请先在「系统设置 → 账号与数据」设置管理员密码或配置 APP_PASSWORD 后，再创建多用户或开启自助注册。"
                      />
                    )}

                    <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/40 px-3 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-zinc-200">开放自助注册</div>
                        <div className="text-[11px] text-zinc-500">
                          {allowRegistration
                            ? '登录页会显示注册入口，访客可自行注册普通用户账号（保存后生效）'
                            : '默认关闭，仅管理员可在后台创建账号'}
                        </div>
                      </div>
                      <Switch
                        checked={allowRegistration}
                        disabled={!authRequired}
                        onChange={setAllowRegistration}
                      />
                    </div>

                    <div className="space-y-2">
                      {users.map((u) => {
                        const isSelf = u.id === currentUser?.id;
                        const isLastActiveAdmin =
                          u.role === 'admin' && !u.disabled && activeAdminCount <= 1;
                        const busy = busyUserId === u.id;
                        return (
                          <div
                            key={u.id}
                            className="rounded-xl border border-zinc-800 bg-[#141417] p-3 space-y-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                <span className="text-sm font-medium text-zinc-100 truncate">
                                  {u.displayName}
                                </span>
                                <span className="text-xs text-zinc-500 font-mono">
                                  @{u.username}
                                </span>
                                <Tag
                                  color={u.role === 'admin' ? 'emerald' : 'default'}
                                  className="!m-0 text-[11px]"
                                >
                                  {u.role === 'admin' ? '管理员' : '普通用户'}
                                </Tag>
                                {isSelf && (
                                  <Tag color="blue" className="!m-0 text-[11px]">
                                    当前
                                  </Tag>
                                )}
                                {u.disabled && (
                                  <Tag color="error" className="!m-0 text-[11px]">
                                    已停用
                                  </Tag>
                                )}
                              </div>
                              <div className="text-[11px] text-zinc-500">
                                任务 {u.taskCount} · 记录 {u.logCount} ·{' '}
                                {u.aiMode === 'external'
                                  ? '外部 Agent'
                                  : u.aiConfigSource === 'custom'
                                    ? '自定义 AI'
                                    : '系统 AI'}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                size="small"
                                icon={<KeyOutlined />}
                                disabled={busy || !authRequired}
                                onClick={() => {
                                  setResetUser(u);
                                  setResetPassword('');
                                }}
                              >
                                重置密码
                              </Button>
                              <Button
                                size="small"
                                disabled={
                                  busy || isSelf || (u.role === 'admin' && isLastActiveAdmin)
                                }
                                onClick={() => void handleToggleRole(u)}
                              >
                                {u.role === 'admin' ? '设为普通用户' : '设为管理员'}
                              </Button>
                              <Button
                                size="small"
                                icon={u.disabled ? <CheckCircleOutlined /> : <StopOutlined />}
                                disabled={
                                  busy || isSelf || (!u.disabled && isLastActiveAdmin)
                                }
                                onClick={() => void handleToggleDisable(u)}
                              >
                                {u.disabled ? '启用' : '停用'}
                              </Button>
                              <Popconfirm
                                title={`确认删除用户 @${u.username}？`}
                                description="将永久清空该用户的记录、任务、记忆、简报与配置，且不可恢复。"
                                okText="确认删除"
                                cancelText="取消"
                                okButtonProps={{ danger: true }}
                                disabled={busy || isSelf || u.id === 1 || isLastActiveAdmin}
                                onConfirm={() => void handleDeleteUser(u)}
                              >
                                <Button
                                  size="small"
                                  danger
                                  icon={<DeleteOutlined />}
                                  disabled={busy || isSelf || u.id === 1 || isLastActiveAdmin}
                                >
                                  删除
                                </Button>
                              </Popconfirm>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      <Modal
        title="新建用户"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        okText="创建"
        cancelText="取消"
        confirmLoading={creating}
        onOk={() => void handleCreateUser()}
      >
        <div className="space-y-3 pt-1" data-form-type="other">
          <div>
            <div className="mb-1 text-xs text-zinc-400">用户名</div>
            <Input
              name="minday-admin-new-username"
              {...NO_AUTOFILL_INPUT_PROPS}
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="例如 alice（2–32 位字母数字开头）"
            />
          </div>
          <div>
            <div className="mb-1 text-xs text-zinc-400">显示名称（选填）</div>
            <Input
              name="minday-admin-new-display-name"
              {...NO_AUTOFILL_INPUT_PROPS}
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              placeholder="默认同用户名"
            />
          </div>
          <div>
            <div className="mb-1 text-xs text-zinc-400">初始密码</div>
            <SecretInput
              name="minday-admin-new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="至少 6 位"
            />
          </div>
          <div>
            <div className="mb-1 text-xs text-zinc-400">角色</div>
            <Radio.Group
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as UserRole)}
              optionType="button"
              options={[
                { label: '普通用户', value: 'user' },
                { label: '管理员', value: 'admin' },
              ]}
            />
          </div>
        </div>
      </Modal>

      <Modal
        title={resetUser ? `重置密码（@${resetUser.username}）` : '重置密码'}
        open={Boolean(resetUser)}
        onCancel={() => setResetUser(null)}
        okText="确认重置"
        cancelText="取消"
        confirmLoading={resetting}
        onOk={() => void handleResetPassword()}
      >
        <div className="space-y-2 pt-1" data-form-type="other">
          <div className="text-xs text-zinc-400">重置后该用户现有的登录会话将立即失效。</div>
          <SecretInput
            name="minday-admin-reset-password"
            value={resetPassword}
            onChange={(e) => setResetPassword(e.target.value)}
            placeholder="输入新密码（至少 6 位）"
          />
        </div>
      </Modal>
    </Drawer>
  );
}
