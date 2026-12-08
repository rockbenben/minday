import { useState } from 'react';
import { Button, Input } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import { api } from '../api.js';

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
          <div className="text-base font-medium text-zinc-100">minday · AI 思考记录与主动回顾</div>
          <div className="mt-1 text-xs text-zinc-400">输入容器访问密码以继续</div>
        </div>
        <div className="space-y-3">
          <Input.Password
            autoFocus
            size="large"
            prefix={<LockOutlined className="text-zinc-500" />}
            placeholder="访问密码"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onPressEnter={() => void submit()}
          />
          {error && <div className="text-xs text-rose-400">{error}</div>}
          <Button
            type="primary"
            block
            size="large"
            loading={loading}
            onClick={() => void submit()}
          >
            进入工作台
          </Button>
        </div>
      </div>
    </div>
  );
}
