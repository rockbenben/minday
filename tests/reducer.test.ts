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

  it('supports create.is_focus promotion, 3-focus cap merging, daily_focus_ids: [] reset, and memory summary previews', async () => {
    const db = setupTestDb();
    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-13T10:00:00+08:00')`,
    );

    const longMemory =
      '这周三到周五要出差去上海拜访客户，白天基本在外面跑现场，晚上才会回到酒店看电脑和回复消息，周末尽量不要安排任何额外的杂事和会议。';
    const shortMemory = '平时晚间九点后不看工作消息';
    const id1 = Number(insertLog.run('今天必须把报销单交了').lastInsertRowid);
    const id2 = Number(insertLog.run('steam 游戏发布准备').lastInsertRowid);
    const id3 = Number(insertLog.run(longMemory).lastInsertRowid);
    const id3b = Number(insertLog.run(shortMemory).lastInsertRowid);

    // Seed an existing daily_brief to ensure omitting daily_brief preserves it
    setSetting(db, 'daily_brief', '先完成报销与重点跟进');

    const res1 = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [
            {
              op: 'create',
              title: '提交报销单',
              due_date: '2026-12-13',
              is_focus: true,
              source_log_id: id1,
            },
            {
              op: 'create',
              title: 'Steam 游戏发布准备',
              due_date: null,
              source_log_id: id2,
            },
            {
              op: 'add_memory',
              content: longMemory,
              source_log_id: id3,
            },
            {
              op: 'add_memory',
              content: shortMemory,
              source_log_id: id3b,
            },
          ],
        }),
    });
    expect(res1.processed).toBe(4);

    const t101 = db.prepare('SELECT is_focus FROM tasks WHERE id = ?').get('t_101') as {
      is_focus: number;
    };
    const t102 = db.prepare('SELECT is_focus FROM tasks WHERE id = ?').get('t_102') as {
      is_focus: number;
    };
    expect(t101.is_focus).toBe(1);
    expect(t102.is_focus).toBe(0);

    // Omitting daily_brief preserves existing brief
    const briefRow = db
      .prepare("SELECT value FROM settings WHERE key = 'daily_brief'")
      .get() as { value: string };
    expect(briefRow.value).toBe('先完成报销与重点跟进');

    // add_memory ai_summary includes preview truncated at 60 chars with ellipsis
    const memLog = db
      .prepare('SELECT ai_summary FROM raw_logs WHERE id = ?')
      .get(id3) as { ai_summary: string };
    expect(memLog.ai_summary).toBe(`沉淀记忆：${longMemory.slice(0, 60)}…`);
    const shortMemLog = db
      .prepare('SELECT ai_summary FROM raw_logs WHERE id = ?')
      .get(id3b) as { ai_summary: string };
    expect(shortMemLog.ai_summary).toBe(`沉淀记忆：${shortMemory}`);

    // Merging create.is_focus: true with existing focus enforces max 3
    const id4 = Number(insertLog.run('今天再补两件急事和一件第三急事').lastInsertRowid);
    const res2 = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [
            { op: 'create', title: '急事二', is_focus: true, source_log_id: id4 },
            { op: 'create', title: '急事三', is_focus: true, source_log_id: id4 },
            { op: 'create', title: '急事四', is_focus: true, source_log_id: id4 },
          ],
        }),
    });
    expect(res2.processed).toBe(1);
    const focusAfterCap = db
      .prepare(`SELECT id FROM tasks WHERE is_focus = 1 ORDER BY id ASC`)
      .all() as Array<{ id: string }>;
    expect(focusAfterCap.map((r) => r.id)).toEqual(['t_103', 't_104', 't_105']);

    // daily_focus_ids: [] combined with create.is_focus: true keeps only newly created focus
    const id5 = Number(insertLog.run('改一下今日唯一焦点').lastInsertRowid);
    const res3 = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [{ op: 'create', title: '唯一新焦点', is_focus: true, source_log_id: id5 }],
          daily_focus_ids: [],
        }),
    });
    expect(res3.processed).toBe(1);
    const focusAfterReset = db
      .prepare(`SELECT id FROM tasks WHERE is_focus = 1 ORDER BY id ASC`)
      .all() as Array<{ id: string }>;
    expect(focusAfterReset.map((r) => r.id)).toEqual(['t_106']);

    // Derivation via parent_task_id, invalid parent warning, and self-referential update guard
    const id6 = Number(insertLog.run('从 t_102 拆出商店页面准备').lastInsertRowid);
    const id7 = Number(insertLog.run('无效父任务与自引用测试').lastInsertRowid);
    const res4 = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [
            {
              op: 'create',
              title: '准备 Steam 商店页截图',
              parent_task_id: 't_102',
              source_log_id: id6,
            },
            {
              op: 'create',
              title: '无效父任务回退为顶级待办',
              parent_task_id: 't_missing_parent',
              source_log_id: id7,
            },
            {
              op: 'update',
              task_id: 't_102',
              context_append: '补充一条笔记',
              parent_task_id: 't_102',
              source_log_id: id7,
            },
          ],
        }),
    });
    expect(res4.processed).toBe(2);

    const derivedTask = db
      .prepare('SELECT parent_task_id FROM tasks WHERE id = ?')
      .get('t_107') as { parent_task_id: string | null };
    expect(derivedTask.parent_task_id).toBe('t_102');

    const derivedLog = db
      .prepare('SELECT ai_summary FROM raw_logs WHERE id = ?')
      .get(id6) as { ai_summary: string };
    expect(derivedLog.ai_summary).toBe('衍生：准备 Steam 商店页截图');

    const orphanTask = db
      .prepare('SELECT parent_task_id FROM tasks WHERE id = ?')
      .get('t_108') as { parent_task_id: string | null };
    expect(orphanTask.parent_task_id).toBeNull();

    const selfGuardTask = db
      .prepare('SELECT parent_task_id FROM tasks WHERE id = ?')
      .get('t_102') as { parent_task_id: string | null };
    expect(selfGuardTask.parent_task_id).toBeNull();

    // Create with category, analysis, and mixed string/object steps, then update preserving completed steps
    const id8 = Number(insertLog.run('FDE 认证 https://example.com/fde').lastInsertRowid);
    const res5 = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [
            {
              op: 'create',
              title: 'FDE 认证学习',
              context: 'https://example.com/fde',
              category: 'reference',
              analysis: '先看考纲与实操比例，分三步推进。',
              steps: [
                { title: '确认考纲与课时', done: true },
                '完成第一章实操实验',
                '完成第一章实操实验', // duplicate step title deduped automatically
              ],
              source_log_id: id8,
            },
          ],
        }),
    });
    expect(res5.processed).toBe(1);

    const createdRef = db
      .prepare('SELECT category, analysis, steps_json FROM tasks WHERE id = ?')
      .get('t_109') as { category: string; analysis: string; steps_json: string };
    expect(createdRef.category).toBe('reference');
    expect(createdRef.analysis).toBe('先看考纲与实操比例，分三步推进。');
    expect(JSON.parse(createdRef.steps_json)).toEqual([
      { id: 's_1', title: '确认考纲与课时', done: true },
      { id: 's_2', title: '完成第一章实操实验', done: false },
    ]);

    const id9 = Number(insertLog.run('细化 FDE 认证后续步骤').lastInsertRowid);
    await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [
            {
              op: 'update',
              task_id: 't_109',
              analysis: '考纲已读完，重点放在实操和模拟考。',
              steps: ['确认考纲与课时', '完成第一章实操实验', '预约认证考试'],
              source_log_id: id9,
            },
          ],
        }),
    });
    const updatedRef = db
      .prepare('SELECT analysis, steps_json FROM tasks WHERE id = ?')
      .get('t_109') as { analysis: string; steps_json: string };
    expect(updatedRef.analysis).toBe('考纲已读完，重点放在实操和模拟考。');
    // Previously done step '确认考纲与课时' stays done: true!
    expect(JSON.parse(updatedRef.steps_json)).toEqual([
      { id: 's_1', title: '确认考纲与课时', done: true },
      { id: 's_2', title: '完成第一章实操实验', done: false },
      { id: 's_3', title: '预约认证考试', done: false },
    ]);

    db.close();
  });
});
