import { useState } from 'react';
import { Input, type InputProps } from 'antd';
import { EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons';
import { NO_AUTOFILL_INPUT_PROPS } from '../utils/noAutofill.js';

export type SecretInputProps = Omit<InputProps, 'type' | 'suffix' | 'classNames'> & {
  inputClassName?: string;
};

/**
 * Text-typed secret input masked via CSS (`-webkit-text-security`) instead of
 * `<input type="password">`, preventing password managers from anchoring login
 * detection on configuration keys, tokens, and webhook secrets.
 */
export function SecretInput({ inputClassName, ...rest }: SecretInputProps) {
  const [visible, setVisible] = useState(false);

  const combinedInputClass = [
    !visible ? 'secret-input-masked' : '',
    inputClassName ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Input
      {...NO_AUTOFILL_INPUT_PROPS}
      {...rest}
      type="text"
      classNames={combinedInputClass ? { input: combinedInputClass } : undefined}
      suffix={
        <button
          type="button"
          aria-label={visible ? '隐藏内容' : '显示内容'}
          aria-pressed={visible}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setVisible((v) => !v)}
          className="inline-flex items-center justify-center border-0 bg-transparent p-0 text-zinc-400 hover:text-zinc-200 cursor-pointer leading-none"
        >
          {visible ? <EyeOutlined /> : <EyeInvisibleOutlined />}
        </button>
      }
    />
  );
}
