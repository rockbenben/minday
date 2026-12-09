interface BrandMarkProps {
  /** 渲染边长（px）。顶栏用 19，登录页 18，PWA 图标 28。 */
  size?: number;
  className?: string;
}

/**
 * minday 品牌标记：一句话说到头，落一个点。
 * 与 public/icon.svg 同一套语言，16px 下仍可辨认，且不与「整理中」的转圈图标混淆。
 */
export function BrandMark({ size = 19, className }: BrandMarkProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3.4 8.2h12.6"
        fill="none"
        stroke="#e4e4e7"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M3.4 15.4h6.6"
        fill="none"
        stroke="#71717a"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <circle cx="18.1" cy="15.4" r="2.5" fill="#34d399" />
    </svg>
  );
}
