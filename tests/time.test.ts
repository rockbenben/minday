import { describe, expect, it } from 'vitest';
import { addDaysToDateStr, buildLogTimeAnchors, getTimeContext } from '../src/server/time.js';

describe('time utilities', () => {
  it('uses local timezone date across UTC midnight boundary (Asia/Shanghai 00:30)', () => {
    // 2026-12-07T16:30:00Z === 2026-12-08 00:30+08:00
    const utcInstant = new Date('2026-12-07T16:30:00.000Z');
    const ctx = getTimeContext('Asia/Shanghai', utcInstant);

    expect(ctx.date).toBe('2026-12-08');
    expect(ctx.dateTime).toBe('2026-12-08 00:30');
    expect(ctx.iso).toBe('2026-12-08T00:30:00+08:00');
    expect(ctx.weekday).toBe('星期二');
    expect(ctx.promptLine).toContain('2026-12-08 00:30');
  });

  it('adds calendar days safely across month and year boundaries', () => {
    expect(addDaysToDateStr('2026-12-30', 3)).toBe('2027-01-02');
    expect(addDaysToDateStr('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('computes per-log local date anchors from each log created_at', () => {
    const anchors = buildLogTimeAnchors(
      [
        { id: 1, created_at: '2026-12-07T16:15:00.000Z' },
        { id: 2, created_at: '2026-12-08T09:00:00+08:00' },
      ],
      'Asia/Shanghai',
    );

    expect(anchors[0]).toMatchObject({
      id: 1,
      local_date: '2026-12-08',
      tomorrow: '2026-12-09',
    });
    expect(anchors[1]).toMatchObject({
      id: 2,
      local_date: '2026-12-08',
      tomorrow: '2026-12-09',
    });
  });
});
