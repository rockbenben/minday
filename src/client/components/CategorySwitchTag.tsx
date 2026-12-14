import { Dropdown, Tag, Tooltip, type MenuProps } from 'antd';
import { CheckOutlined } from '@ant-design/icons';
import type { TaskCategory } from '../../shared/types.js';
import { CATEGORY_META } from '../utils/taskMarkdown.js';

const CATEGORY_ORDER: readonly TaskCategory[] = ['action', 'reference', 'idea'];

export interface CategorySwitchTagProps {
  category: TaskCategory;
  disabled?: boolean;
  showActionLabel?: boolean;
  onChange?: (next: TaskCategory) => void;
}

export function CategorySwitchTag({
  category,
  disabled = false,
  showActionLabel = false,
  onChange,
}: CategorySwitchTagProps) {
  const meta = CATEGORY_META[category] ?? CATEGORY_META.action;
  const labelText = showActionLabel ? meta.label : meta.shortLabel;

  const tagNode = (
    <Tag
      color={meta.tagColor}
      className={`!m-0 text-[11px]${
        onChange
          ? disabled
            ? ' opacity-60 cursor-not-allowed select-none'
            : ' cursor-pointer hover:opacity-85 transition-opacity select-none'
          : ''
      }`}
    >
      {labelText}
    </Tag>
  );

  if (!onChange) {
    return tagNode;
  }

  if (disabled) {
    return (
      <span
        className="inline-flex items-center"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {tagNode}
      </span>
    );
  }

  const menuItems: MenuProps['items'] = CATEGORY_ORDER.map((cat) => ({
    key: cat,
    label: CATEGORY_META[cat].label,
    icon: (
      <CheckOutlined
        className={cat === category ? 'text-emerald-400' : 'opacity-0'}
      />
    ),
  }));

  return (
    <span
      className="inline-flex items-center"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <Dropdown
        trigger={['click']}
        menu={{
          items: menuItems,
          onClick: ({ key, domEvent }) => {
            domEvent.stopPropagation();
            if (key !== category) {
              onChange(key as TaskCategory);
            }
          },
        }}
      >
        <Tooltip title="点击切换分类">
          <button
            type="button"
            aria-label={`切换分类（当前：${meta.label}）`}
            className="inline-flex items-center bg-transparent border-0 p-0 cursor-pointer"
          >
            {tagNode}
          </button>
        </Tooltip>
      </Dropdown>
    </span>
  );
}
