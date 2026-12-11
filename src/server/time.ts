const WEEKDAYS_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;

export interface TimeContext {
  tz: string;
  date: string;       // YYYY-MM-DD in local tz
  dateTime: string;   // YYYY-MM-DD HH:mm in local tz
  iso: string;        // YYYY-MM-DDTHH:mm:ss±HH:mm（本地时区偏移）
  weekday: string;    // 星期一..星期日
  promptLine: string; // 当前本地时间：...
}

export function resolveTimeZone(tz?: string): string {
  const candidate = (tz ?? process.env.TZ ?? 'Asia/Shanghai').trim() || 'Asia/Shanghai';
  try {
    Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return 'Asia/Shanghai';
  }
}

function formatOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

export function getTimeContext(tz?: string, now: Date = new Date()): TimeContext {
  const zone = resolveTimeZone(tz);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '00';

  const year = get('year');
  const month = get('month');
  const day = get('day');
  const rawHour = get('hour');
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = get('minute');
  const second = get('second');

  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const hh = Number(hour);
  const mm = Number(minute);
  const ss = Number(second);

  // Use calendar parts to calculate exact timezone offset in minutes.
  const asUtcMs = Date.UTC(y, m - 1, d, hh, mm, ss);
  const actualSecMs = Math.floor(now.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((asUtcMs - actualSecMs) / 60_000);

  const date = `${year}-${month}-${day}`;
  const dateTime = `${date} ${hour}:${minute}`;
  const iso = `${date}T${hour}:${minute}:${second}${formatOffset(offsetMinutes)}`;
  const weekday = WEEKDAYS_ZH[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? '星期一';

  return {
    tz: zone,
    date,
    dateTime,
    iso,
    weekday,
    promptLine: `当前本地时间：${dateTime}（${weekday}，今日日期：${date}，时区：${zone}）`,
  };
}

export function addDaysToDateStr(dateStr: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) {
    throw new Error(`无效日期格式: ${dateStr}`);
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  const ny = next.getUTCFullYear();
  const nm = String(next.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(next.getUTCDate()).padStart(2, '0');
  return `${ny}-${nm}-${nd}`;
}

export interface LogTimeAnchor {
  id: number;
  created_at: string;
  local_time: string;
  local_date: string;
  weekday: string;
  tomorrow: string;
}

export function buildLogTimeAnchors(
  logs: Array<{ id: number; created_at: string }>,
  tz?: string,
): LogTimeAnchor[] {
  const zone = resolveTimeZone(tz);
  return logs.map((log) => {
    const parsed = new Date(log.created_at);
    const valid = Number.isFinite(parsed.getTime()) ? parsed : new Date();
    const ctx = getTimeContext(zone, valid);
    return {
      id: log.id,
      created_at: log.created_at,
      local_time: ctx.dateTime,
      local_date: ctx.date,
      weekday: ctx.weekday,
      tomorrow: addDaysToDateStr(ctx.date, 1),
    };
  });
}
