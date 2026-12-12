export type ScheduleFrequency = 'daily' | 'weekdays' | 'weekends' | 'every_n_days' | 'weekly';

export type ParsedCronSchedule =
  | { kind: 'disabled' }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekdays'; hour: number; minute: number }
  | { kind: 'weekends'; hour: number; minute: number }
  | { kind: 'every_n_days'; intervalDays: number; hour: number; minute: number }
  | { kind: 'weekly'; weekday: number; hour: number; minute: number }
  | { kind: 'custom'; expr: string };

const WEEKDAY_NAME_MAP: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const WEEKDAY_LABEL_MAP: Record<number, string> = {
  0: '周日',
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
};

export const FREQUENCY_OPTIONS: Array<{ value: ScheduleFrequency; label: string }> = [
  { value: 'daily', label: '每天' },
  { value: 'weekdays', label: '工作日' },
  { value: 'weekends', label: '周末' },
  { value: 'every_n_days', label: '每隔几天' },
  { value: 'weekly', label: '每周一次' },
];

export const WEEKDAY_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 0, label: '周日' },
];

export const INTERVAL_DAY_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 2, label: '每 2 天' },
  { value: 3, label: '每 3 天' },
  { value: 4, label: '每 4 天' },
  { value: 5, label: '每 5 天' },
  { value: 7, label: '每 7 天' },
  { value: 14, label: '每 14 天' },
];

export const HOUR_OPTIONS: Array<{ value: number; label: string }> = Array.from(
  { length: 24 },
  (_, h) => ({
    value: h,
    label: String(h).padStart(2, '0'),
  }),
);

export const MINUTE_STEP_OPTIONS: Array<{ value: number; label: string }> = Array.from(
  { length: 12 },
  (_, idx) => {
    const m = idx * 5;
    return {
      value: m,
      label: String(m).padStart(2, '0'),
    };
  },
);

function parseStrictInt(raw: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function parseSingleWeekday(raw: string): number | null {
  const upper = raw.toUpperCase();
  if (upper in WEEKDAY_NAME_MAP) {
    return WEEKDAY_NAME_MAP[upper]!;
  }
  const num = parseStrictInt(raw, 0, 7);
  if (num === null) return null;
  return num === 7 ? 0 : num;
}

export function formatTimeHHMM(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function parseCronSchedule(expr: string): ParsedCronSchedule {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { kind: 'disabled' };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return { kind: 'custom', expr: trimmed };
  }

  const [minStr, hourStr, domStr, monStr, dowStr] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  const minute = parseStrictInt(minStr, 0, 59);
  const hour = parseStrictInt(hourStr, 0, 23);
  if (minute === null || hour === null || monStr !== '*') {
    return { kind: 'custom', expr: trimmed };
  }

  const dowUpper = dowStr.toUpperCase();

  if (domStr === '*') {
    if (dowStr === '*') {
      return { kind: 'daily', hour, minute };
    }
    if (dowUpper === '1-5' || dowUpper === '1,2,3,4,5' || dowUpper === 'MON-FRI') {
      return { kind: 'weekdays', hour, minute };
    }
    if (
      dowUpper === '0,6' ||
      dowUpper === '6,0' ||
      dowUpper === '6,7' ||
      dowUpper === '7,6' ||
      dowUpper === 'SAT,SUN' ||
      dowUpper === 'SUN,SAT'
    ) {
      return { kind: 'weekends', hour, minute };
    }
    const singleWeekday = parseSingleWeekday(dowStr);
    if (singleWeekday !== null) {
      return { kind: 'weekly', weekday: singleWeekday, hour, minute };
    }
  }

  if (dowStr === '*') {
    const stepMatch = /^\*\/(\d{1,2})$/.exec(domStr);
    if (stepMatch) {
      const intervalDays = Number(stepMatch[1]);
      if (intervalDays === 1) {
        return { kind: 'daily', hour, minute };
      }
      if (intervalDays >= 2 && intervalDays <= 31) {
        return { kind: 'every_n_days', intervalDays, hour, minute };
      }
    }
  }

  return { kind: 'custom', expr: trimmed };
}

export function formatCronSchedule(schedule: ParsedCronSchedule): string {
  switch (schedule.kind) {
    case 'disabled':
      return '';
    case 'daily':
      return `${schedule.minute} ${schedule.hour} * * *`;
    case 'weekdays':
      return `${schedule.minute} ${schedule.hour} * * 1-5`;
    case 'weekends':
      return `${schedule.minute} ${schedule.hour} * * 0,6`;
    case 'every_n_days':
      return `${schedule.minute} ${schedule.hour} */${schedule.intervalDays} * *`;
    case 'weekly':
      return `${schedule.minute} ${schedule.hour} * * ${schedule.weekday}`;
    case 'custom':
      return schedule.expr.trim();
  }
}

export function describeCronSchedule(expr: string): string {
  const parsed = parseCronSchedule(expr);
  switch (parsed.kind) {
    case 'disabled':
      return '已关闭';
    case 'daily':
      return `每天 ${formatTimeHHMM(parsed.hour, parsed.minute)}`;
    case 'weekdays':
      return `工作日 ${formatTimeHHMM(parsed.hour, parsed.minute)}`;
    case 'weekends':
      return `周末 ${formatTimeHHMM(parsed.hour, parsed.minute)}`;
    case 'every_n_days':
      return `每 ${parsed.intervalDays} 天 ${formatTimeHHMM(parsed.hour, parsed.minute)}`;
    case 'weekly':
      return `每${WEEKDAY_LABEL_MAP[parsed.weekday] ?? '周'} ${formatTimeHHMM(parsed.hour, parsed.minute)}`;
    case 'custom':
      return `自定义（${parsed.expr}）`;
  }
}
