import { useRef, useState } from 'react';
import { Button, Input, Select, Switch, Tag } from 'antd';
import {
  FREQUENCY_OPTIONS,
  HOUR_OPTIONS,
  INTERVAL_DAY_OPTIONS,
  MINUTE_STEP_OPTIONS,
  WEEKDAY_OPTIONS,
  describeCronSchedule,
  formatCronSchedule,
  parseCronSchedule,
  type ParsedCronSchedule,
  type ScheduleFrequency,
} from '../../shared/cronSchedule.js';
import type { AiMode } from '../../shared/types.js';
import { NO_AUTOFILL_INPUT_PROPS } from '../utils/noAutofill.js';

interface ScheduleSettingsSectionProps {
  aiMode: AiMode;
  cronMorning: string;
  cronEvening: string;
  cronSalvage: string;
  onChangeMorning: (expr: string) => void;
  onChangeEvening: (expr: string) => void;
  onChangeSalvage: (expr: string) => void;
}

type SlotKey = 'morning' | 'evening' | 'salvage';

interface SlotMeta {
  key: SlotKey;
  title: string;
  description: string;
  inputName: string;
  defaultCron: string;
}

const SLOTS: SlotMeta[] = [
  {
    key: 'morning',
    title: '晨间定调',
    description: '梳理今日重点，定下最值得先做的事',
    inputName: 'minday-cron-morning',
    defaultCron: '0 9 * * *',
  },
  {
    key: 'evening',
    title: '晚间捡漏',
    description: '复盘今天进展，提醒容易漏掉的待办',
    inputName: 'minday-cron-evening',
    defaultCron: '0 21 * * *',
  },
  {
    key: 'salvage',
    title: '僵尸打捞',
    description: '定期捞出长期搁置的任务，决定重启或放弃',
    inputName: 'minday-cron-salvage',
    defaultCron: '0 20 */3 * *',
  },
];

function buildScheduleWithFrequency(
  current: Exclude<ParsedCronSchedule, { kind: 'disabled' | 'custom' }>,
  freq: ScheduleFrequency,
): ParsedCronSchedule {
  const { hour, minute } = current;
  switch (freq) {
    case 'daily':
      return { kind: 'daily', hour, minute };
    case 'weekdays':
      return { kind: 'weekdays', hour, minute };
    case 'weekends':
      return { kind: 'weekends', hour, minute };
    case 'every_n_days':
      return {
        kind: 'every_n_days',
        intervalDays: current.kind === 'every_n_days' ? current.intervalDays : 3,
        hour,
        minute,
      };
    case 'weekly':
      return {
        kind: 'weekly',
        weekday: current.kind === 'weekly' ? current.weekday : 0,
        hour,
        minute,
      };
  }
}

export function ScheduleSettingsSection({
  aiMode,
  cronMorning,
  cronEvening,
  cronSalvage,
  onChangeMorning,
  onChangeEvening,
  onChangeSalvage,
}: ScheduleSettingsSectionProps) {
  const [advancedMode, setAdvancedMode] = useState(false);

  const lastEnabledRef = useRef<Record<SlotKey, string>>({
    morning: cronMorning.trim() || '0 9 * * *',
    evening: cronEvening.trim() || '0 21 * * *',
    salvage: cronSalvage.trim() || '0 20 */3 * *',
  });

  const valueMap: Record<SlotKey, { value: string; onChange: (expr: string) => void }> = {
    morning: { value: cronMorning, onChange: onChangeMorning },
    evening: { value: cronEvening, onChange: onChangeEvening },
    salvage: { value: cronSalvage, onChange: onChangeSalvage },
  };

  for (const slot of SLOTS) {
    const trimmed = valueMap[slot.key].value.trim();
    if (trimmed) {
      lastEnabledRef.current[slot.key] = trimmed;
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium text-zinc-200">
          定时简报
          <span className="ml-2 text-xs font-normal text-zinc-500">
            {aiMode === 'external'
              ? '（到点自动派发回顾任务给外部助手）'
              : '（到点自动整理并生成简报）'}
          </span>
        </div>
        <Button
          size="small"
          type="link"
          className="!px-1 !text-xs text-zinc-400"
          onClick={() => setAdvancedMode((v) => !v)}
        >
          {advancedMode ? '返回简易设置' : '高级 Cron'}
        </Button>
      </div>

      <div className="space-y-2.5">
        {SLOTS.map((slot) => {
          const { value, onChange } = valueMap[slot.key];
          const parsed = parseCronSchedule(value);
          const enabled = parsed.kind !== 'disabled';
          const summary = describeCronSchedule(value);

          const handleToggle = (checked: boolean) => {
            if (checked) {
              const restored = lastEnabledRef.current[slot.key] || slot.defaultCron;
              onChange(restored);
            } else {
              if (value.trim()) {
                lastEnabledRef.current[slot.key] = value.trim();
              }
              onChange('');
            }
          };

          const intervalOptions =
            parsed.kind === 'every_n_days' &&
            !INTERVAL_DAY_OPTIONS.some((o) => o.value === parsed.intervalDays)
              ? [
                  ...INTERVAL_DAY_OPTIONS,
                  { value: parsed.intervalDays, label: `每 ${parsed.intervalDays} 天` },
                ].sort((a, b) => a.value - b.value)
              : INTERVAL_DAY_OPTIONS;

          const minuteOptions =
            parsed.kind !== 'disabled' &&
            parsed.kind !== 'custom' &&
            !MINUTE_STEP_OPTIONS.some((o) => o.value === parsed.minute)
              ? [
                  ...MINUTE_STEP_OPTIONS,
                  { value: parsed.minute, label: String(parsed.minute).padStart(2, '0') },
                ].sort((a, b) => a.value - b.value)
              : MINUTE_STEP_OPTIONS;

          return (
            <div
              key={slot.key}
              className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-3 py-2.5 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-zinc-200">{slot.title}</div>
                  <div className="text-[11px] text-zinc-500">{slot.description}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Tag
                    color={enabled ? 'green' : 'default'}
                    className="!m-0 text-[11px]"
                  >
                    {summary}
                  </Tag>
                  <Switch
                    size="small"
                    aria-label={`启用${slot.title}`}
                    checked={enabled}
                    onChange={handleToggle}
                  />
                </div>
              </div>

              {advancedMode ? (
                <div className="space-y-1">
                  <Input
                    size="small"
                    name={slot.inputName}
                    {...NO_AUTOFILL_INPUT_PROPS}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    placeholder={`${slot.defaultCron}（留空可关闭）`}
                    className="font-mono text-xs"
                  />
                  <div className="text-[11px] text-zinc-500">
                    留空即可关闭该定时简报
                  </div>
                </div>
              ) : !enabled ? null : parsed.kind === 'custom' ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    size="small"
                    name={slot.inputName}
                    {...NO_AUTOFILL_INPUT_PROPS}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    placeholder={slot.defaultCron}
                    className="flex-1 min-w-[160px] font-mono text-xs"
                  />
                  <Button
                    size="small"
                    type="link"
                    className="!px-1 !text-xs"
                    onClick={() => onChange(slot.defaultCron)}
                  >
                    改用常用定时
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    size="small"
                    aria-label={`${slot.title}频率`}
                    value={parsed.kind}
                    options={FREQUENCY_OPTIONS}
                    onChange={(nextFreq) =>
                      onChange(formatCronSchedule(buildScheduleWithFrequency(parsed, nextFreq)))
                    }
                    className="min-w-[104px]"
                  />

                  {parsed.kind === 'every_n_days' && (
                    <Select
                      size="small"
                      aria-label={`${slot.title}间隔天数`}
                      value={parsed.intervalDays}
                      options={intervalOptions}
                      onChange={(intervalDays) =>
                        onChange(formatCronSchedule({ ...parsed, intervalDays }))
                      }
                      className="min-w-[96px]"
                    />
                  )}

                  {parsed.kind === 'weekly' && (
                    <Select
                      size="small"
                      aria-label={`${slot.title}星期`}
                      value={parsed.weekday}
                      options={WEEKDAY_OPTIONS}
                      onChange={(weekday) =>
                        onChange(formatCronSchedule({ ...parsed, weekday }))
                      }
                      className="min-w-[88px]"
                    />
                  )}

                  <div className="inline-flex items-center gap-1">
                    <Select
                      size="small"
                      aria-label={`${slot.title}小时`}
                      value={parsed.hour}
                      options={HOUR_OPTIONS}
                      onChange={(hour) => onChange(formatCronSchedule({ ...parsed, hour }))}
                      className="w-[68px]"
                    />
                    <span className="text-xs text-zinc-500">:</span>
                    <Select
                      size="small"
                      aria-label={`${slot.title}分钟`}
                      value={parsed.minute}
                      options={minuteOptions}
                      onChange={(minute) => onChange(formatCronSchedule({ ...parsed, minute }))}
                      className="w-[68px]"
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
