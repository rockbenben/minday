import { describe, expect, it } from 'vitest';
import { validateCronExpr } from '../src/server/cron.js';
import {
  describeCronSchedule,
  formatCronSchedule,
  parseCronSchedule,
  type ParsedCronSchedule,
} from '../src/shared/cronSchedule.js';

describe('cronSchedule parser & formatter', () => {
  it('parses default and disabled schedules cleanly', () => {
    expect(parseCronSchedule('')).toEqual({ kind: 'disabled' });
    expect(parseCronSchedule('   ')).toEqual({ kind: 'disabled' });
    expect(describeCronSchedule('')).toBe('已关闭');

    expect(parseCronSchedule('0 9 * * *')).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    expect(describeCronSchedule('0 9 * * *')).toBe('每天 09:00');

    expect(parseCronSchedule('0 21 * * *')).toEqual({ kind: 'daily', hour: 21, minute: 0 });
    expect(describeCronSchedule('0 21 * * *')).toBe('每天 21:00');

    expect(parseCronSchedule('0 20 */3 * *')).toEqual({
      kind: 'every_n_days',
      intervalDays: 3,
      hour: 20,
      minute: 0,
    });
    expect(describeCronSchedule('0 20 */3 * *')).toBe('每 3 天 20:00');
  });

  it('recognizes weekdays, weekends, intervals, and weekly variants', () => {
    expect(parseCronSchedule('30 8 * * 1-5')).toEqual({
      kind: 'weekdays',
      hour: 8,
      minute: 30,
    });
    expect(parseCronSchedule('30 8 * * MON-FRI')).toEqual({
      kind: 'weekdays',
      hour: 8,
      minute: 30,
    });
    expect(parseCronSchedule('30 8 * * 1,2,3,4,5')).toEqual({
      kind: 'weekdays',
      hour: 8,
      minute: 30,
    });
    expect(describeCronSchedule('30 8 * * 1-5')).toBe('工作日 08:30');

    expect(parseCronSchedule('0 10 * * 0,6')).toEqual({
      kind: 'weekends',
      hour: 10,
      minute: 0,
    });
    expect(parseCronSchedule('0 10 * * 6,0')).toEqual({
      kind: 'weekends',
      hour: 10,
      minute: 0,
    });
    expect(parseCronSchedule('0 10 * * SAT,SUN')).toEqual({
      kind: 'weekends',
      hour: 10,
      minute: 0,
    });
    expect(describeCronSchedule('0 10 * * 0,6')).toBe('周末 10:00');

    expect(parseCronSchedule('15 19 * * */1')).toBeDefined();
    expect(parseCronSchedule('15 19 */1 * *')).toEqual({
      kind: 'daily',
      hour: 19,
      minute: 15,
    });
    expect(parseCronSchedule('0 20 */7 * *')).toEqual({
      kind: 'every_n_days',
      intervalDays: 7,
      hour: 20,
      minute: 0,
    });

    expect(parseCronSchedule('0 20 * * 0')).toEqual({
      kind: 'weekly',
      weekday: 0,
      hour: 20,
      minute: 0,
    });
    expect(parseCronSchedule('0 20 * * 7')).toEqual({
      kind: 'weekly',
      weekday: 0,
      hour: 20,
      minute: 0,
    });
    expect(parseCronSchedule('5 9 * * MON')).toEqual({
      kind: 'weekly',
      weekday: 1,
      hour: 9,
      minute: 5,
    });
    expect(describeCronSchedule('0 20 * * 0')).toBe('每周日 20:00');
  });

  it('preserves non-standard expressions as custom without overwriting', () => {
    expect(parseCronSchedule('0 9,18 * * *')).toEqual({
      kind: 'custom',
      expr: '0 9,18 * * *',
    });
    expect(parseCronSchedule('0 9 1 * *')).toEqual({
      kind: 'custom',
      expr: '0 9 1 * *',
    });
    expect(describeCronSchedule('0 9 1 * *')).toBe('自定义（0 9 1 * *）');
    expect(formatCronSchedule({ kind: 'custom', expr: ' 0 9 1 * * ' })).toBe('0 9 1 * *');
  });

  it('formats every structured schedule into a cron expression accepted by validateCronExpr', () => {
    const samples: ParsedCronSchedule[] = [
      { kind: 'disabled' },
      { kind: 'daily', hour: 9, minute: 0 },
      { kind: 'weekdays', hour: 8, minute: 30 },
      { kind: 'weekends', hour: 10, minute: 15 },
      { kind: 'every_n_days', intervalDays: 3, hour: 20, minute: 0 },
      { kind: 'weekly', weekday: 5, hour: 18, minute: 45 },
    ];

    for (const item of samples) {
      const expr = formatCronSchedule(item);
      expect(validateCronExpr(expr)).toBeNull();
    }
  });
});
