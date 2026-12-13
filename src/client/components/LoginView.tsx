import { useState } from 'react';
import { Button, Input, Segmented } from 'antd';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import type { AuthUser } from '../../shared/types.js';
import { api } from '../api.js';
import { BrandMark } from './BrandMark.js';

interface LoginViewProps {
  allowRegistration?: boolean;
  onSuccess: (user?: AuthUser | null) => void;
}

export function LoginView({ allowRegistration = false, onSuccess }: LoginViewProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveMode = allowRegistration ? mode : 'login';

  const submit = async () => {
    if (effectiveMode === 'register') {
      if (!username.trim()) {
        setError('请输入用户名');
        return;
      }
      if (!password) {
        setError('请输入登录密码');
        return;
      }
      if (password !== confirmPassword) {
        setError('两次输入的密码不一致');
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await api.register({
          username: username.trim(),
          displayName: displayName.trim() || undefined,
          password,
        });
        onSuccess(res.user);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setLoading(false);
      }
      return;
    }

    if (!password.trim()) {
      setError('请输入访问密码');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.login(password, username.trim() || undefined);
      onSuccess(res.user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center px-4 bg-[#09090b]">
      <div className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-[#141417] p-6 shadow-2xl">
        <div className="mb-5">
          <div className="flex items-center gap-2">
            <BrandMark size={18} />
            <span className="text-base font-semibold tracking-[-0.018em] text-zinc-100">
              minday
            </span>
          </div>
          <div className="mt-1 text-xs text-zinc-400">
            {effectiveMode === 'register'
              ? '创建个人独立思考空间'
              : '输入账号密码以继续（管理员默认用户名 admin）'}
          </div>
        </div>

        {allowRegistration && (
          <div className="mb-4">
            <Segmented
              block
              value={effectiveMode}
              onChange={(v) => {
                setMode(v as 'login' | 'register');
                setError(null);
              }}
              options={[
                { label: '登录', value: 'login' },
                { label: '注册新账号', value: 'register' },
              ]}
            />
          </div>
        )}

        <form
          noValidate
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            id="minday-login-username"
            name="username"
            autoComplete="username"
            size="large"
            prefix={<UserOutlined className="text-zinc-500" />}
            placeholder={
              effectiveMode === 'register'
                ? '用户名（2–32 位字母/数字）'
                : '用户名（留空默认 admin）'
            }
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
          {effectiveMode === 'register' && (
            <Input
              id="minday-register-display-name"
              name="displayName"
              autoComplete="nickname"
              size="large"
              placeholder="显示名称（选填）"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          )}
          <Input.Password
            id="minday-login-password"
            name="password"
            autoComplete={effectiveMode === 'register' ? 'new-password' : 'current-password'}
            required
            autoFocus={effectiveMode === 'login'}
            size="large"
            prefix={<LockOutlined className="text-zinc-500" />}
            placeholder={effectiveMode === 'register' ? '设置密码（至少 6 位）' : '访问密码'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {effectiveMode === 'register' && (
            <Input.Password
              id="minday-register-confirm-password"
              name="confirmPassword"
              autoComplete="new-password"
              required
              size="large"
              prefix={<LockOutlined className="text-zinc-500" />}
              placeholder="再次输入密码"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          )}
          {error && <div className="text-xs text-rose-400">{error}</div>}
          <Button
            type="primary"
            htmlType="submit"
            block
            size="large"
            loading={loading}
          >
            {effectiveMode === 'register' ? '注册并进入工作台' : '进入工作台'}
          </Button>
        </form>
      </div>
    </div>
  );
}
