import { describe, expect, it } from 'vitest';
import { allocateTaskId, ensureBootstrapSettings, openDb, setSetting } from '../src/server/db.js';
import { runReducerBatch } from '../src/server/ai/reducer.js';
import { saveAiConfig } from '../src/server/ai/settings.js';

function setupTestDb() {
  const db = openDb(':memory:');
  ensureBootstrapSettings(db, {});
  saveAiConfig(db, {
    activeProviderId: 'test',
    showCodingPlans: false,
    endpoints: {
      test: {
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-123456',
        model: 'test-model',
      },
    },
  });
  return db;
}

describe('Patch Ops reducer', () => {
  it('allocates monotonic numeric task IDs past t_999 -> t_1000 -> t_1001 without lexicographical collision', () => {
    const db = setupTestDb();
    expect(allocateTaskId(db)).toBe('t_101');
    setSetting(db, 'next_task_seq', '999');
    expect(allocateTaskId(db)).toBe('t_999');
    expect(allocateTaskId(db)).toBe('t_1000');
    expect(allocateTaskId(db)).toBe('t_1001');
    db.close();
  });

  it('applies create/update/complete/snooze/add_memory/noop, skips invalid task_id, and falls back unreferenced logs', async () => {
    const db = setupTestDb();
    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-08T09:00:00+08:00')`,
    );
    const id1 = Number(insertLog.run('明天给客户发合同').lastInsertRowid);
    const id2 = Number(insertLog.run('今天下雨好烦啊').lastInsertRowid);
    const id3 = Number(insertLog.run('最近两周在准备考驾照').lastInsertRowid);
    const id4 = Number(insertLog.run('随便说一句未被 AI 引用').lastInsertRowid);

    const res = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [
            {
              op: 'create',
              title: '给客户发合同',
              context: '周三前发出',
              due_date: '2026-12-09',
              source_log_id: id1,
            },
            {
              op: 'complete',
              task_id: 't_not_exist',
              source_log_id: id1,
            },
            {
              op: 'noop',
              source_log_id: id2,
              reason: '天气吐槽',
            },
            {
              op: 'add_memory',
              content: '最近两周在准备考驾照',
              source_log_id: id3,
            },
          ],
          daily_focus_ids: ['t_101'],
          daily_brief: '今天先搞定客户合同。',
        }),
    });

    expect(res.processed).toBe(4);
    expect(res.failed).toBe(0);

    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get('t_101') as Record<string, unknown>;
    expect({ ...task }).toMatchObject({
      id: 't_101',
      title: '给客户发合同',
      status: 'active',
      due_date: '2026-12-09',
      is_focus: 1,
      source_log_id: id1,
    });

    const log4 = db.prepare('SELECT process_status, ai_summary FROM raw_logs WHERE id = ?').get(id4) as {
      process_status: string;
      ai_summary: string;
    };
    expect(log4.process_status).toBe('processed');
    expect(log4.ai_summary).toBe('纯记录归档');

    const mem = db.prepare('SELECT content FROM memory_notes WHERE active = 1').get() as {
      content: string;
    };
    expect(mem.content).toBe('最近两周在准备考驾照');

    const briefAt = db.prepare("SELECT value FROM settings WHERE key = 'daily_brief_at'").get() as {
      value: string;
    };
    expect(briefAt.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    // Second batch: snooze t_101 and verify retry on initial invalid JSON
    const id5 = Number(insertLog.run('合同推迟到下周再说').lastInsertRowid);
    let calls = 0;
    const res2 = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () => {
        calls++;
        if (calls === 1) {
          return 'not json at all';
        }
        return '```json\n' + JSON.stringify({
          ops: [{ op: 'snooze', task_id: 't_101', snooze_until: '2026-12-15', source_log_id: id5 }],
        }) + '\n```';
      },
    });
    expect(calls).toBe(2);
    expect(res2.processed).toBe(1);

    const snoozed = db.prepare('SELECT status, snooze_until, is_focus FROM tasks WHERE id = ?').get('t_101') as {
      status: string;
      snooze_until: string;
      is_focus: number;
    };
    expect(snoozed.status).toBe('snoozed');
    expect(snoozed.snooze_until).toBe('2026-12-15');
    expect(snoozed.is_focus).toBe(0);

    // Clearing daily_brief resets daily_brief_at in settings
    const id6 = Number(insertLog.run('今天先清空摘要').lastInsertRowid);
    const res3 = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [{ op: 'noop', source_log_id: id6, reason: '清空摘要' }],
          daily_brief: '',
        }),
    });
    expect(res3.processed).toBe(1);
    const clearedBriefAt = db
      .prepare("SELECT value FROM settings WHERE key = 'daily_brief_at'")
      .get() as { value: string };
    expect(clearedBriefAt.value).toBe('');

    db.close();
  });
});
