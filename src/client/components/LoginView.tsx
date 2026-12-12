import { useState } from 'react';
import { Button, Input } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import { api } from '../api.js';
import { BrandMark } from './BrandMark.js';

interface LoginViewProps {
  onSuccess: () => void;
}

export function LoginView({ onSuccess }: LoginViewProps) {
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!password.trim()) {
      setError('请输入访问密码');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await api.login(password);
      onSuccess();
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
          <div className="mt-1 text-xs text-zinc-400">输入容器访问密码以继续</div>
        </div>
        <form
          noValidate
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input.Password
            id="minday-login-password"
            name="password"
            autoComplete="current-password"
            required
            autoFocus
            size="large"
            prefix={<LockOutlined className="text-zinc-500" />}
            placeholder="访问密码"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {error && <div className="text-xs text-rose-400">{error}</div>}
          <Button
            type="primary"
            htmlType="submit"
            block
            size="large"
            loading={loading}
          >
            进入工作台
          </Button>
        </form>
      </div>
    </div>
  );
}
