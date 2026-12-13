import { describe, expect, it } from 'vitest';
import { allocateTaskId, ensureBootstrapSettings, openDb, setSetting } from '../src/server/db.js';
import { AiJobQueue } from '../src/server/ai/queue.js';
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

  it('collapses same-log multi-card explosions into a single card with steps while preserving short unrelated splits', async () => {
    const db = setupTestDb();
    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-14T05:00:00+08:00')`,
    );

    const aieNote = [
      'AIE 2026 心得',
      'https://gearzero.ai/download 用工具优化游戏项目',
      'waytoagi、42 章经 加入社群',
      '多加入黑客松等 ai 活动',
      '发布功能先 video, prv, hypit',
      'muse 等 personal agent 个人生产力提升市场不大，面对普通人需求才是最大，所以小应用化。',
    ].join('\n');
    const idAie = Number(insertLog.run(aieNote).lastInsertRowid);

    const flatListNote = [
      '周末出行准备',
      '- 订高铁票与酒店',
      '- 收拾充电器与相机',
      '- 提前查好天气预报',
      '- 确认猫粮够吃三天',
    ].join('\n');
    const idTrip = Number(insertLog.run(flatListNote).lastInsertRowid);

    const shortPair = '明天给客户发合同，顺便周末给猫买粮';
    const idPair = Number(insertLog.run(shortPair).lastInsertRowid);

    const res = await runReducerBatch(db, {
      tz: 'Asia/Shanghai',
      llmCaller: async () =>
        JSON.stringify({
          ops: [
            // Case 1: AI produced an umbrella `idea` card + 5 sibling `action` cards for the same log
            {
              op: 'create',
              title: 'AIE 2026 参会心得与行动项',
              context: '参会总结',
              category: 'idea',
              analysis: '个人 Agent 生产力市场偏小，重点转向小应用化。',
              steps: ['整理心得文档', '试用 GearZero 工具优化游戏项目'],
              source_log_id: idAie,
            },
            { op: 'create', title: '试用 GearZero 工具优化游戏项目', context: 'https://gearzero.ai/download', source_log_id: idAie },
            { op: 'create', title: '加入 waytoagi 与 42 章经社群', context: '', source_log_id: idAie },
            { op: 'create', title: '报名参与 AI 黑客松活动', context: '', source_log_id: idAie },
            { op: 'create', title: '规划游戏功能发布顺序: Video -> PRV -> Hypit', context: '', source_log_id: idAie },
            { op: 'create', title: '调研小应用化方向验证个人 Agent 市场假设', context: '', source_log_id: idAie },

            // Case 2: AI exploded a multi-line note into 4 flat `action` creates with no umbrella
            { op: 'create', title: '订高铁票与酒店', context: '', source_log_id: idTrip },
            { op: 'create', title: '收拾充电器与相机', context: '', source_log_id: idTrip },
            { op: 'create', title: '提前查好天气预报', context: '', source_log_id: idTrip },
            { op: 'create', title: '确认猫粮够吃三天', context: '', source_log_id: idTrip },

            // Case 3: Short genuinely unrelated errands in one sentence -> keep as 2 cards
            { op: 'create', title: '给客户发合同', due_date: '2026-12-15', source_log_id: idPair },
            { op: 'create', title: '给猫买粮', due_date: null, source_log_id: idPair },
          ],
        }),
    });

    expect(res.processed).toBe(3);

    const aieTasks = db
      .prepare('SELECT id, title, context, category, analysis, steps_json FROM tasks WHERE source_log_id = ?')
      .all(idAie) as Array<{
      id: string;
      title: string;
      context: string;
      category: string;
      analysis: string;
      steps_json: string;
    }>;
    expect(aieTasks).toHaveLength(1);
    expect(aieTasks[0]!.title).toBe('AIE 2026 参会心得与行动项');
    expect(aieTasks[0]!.category).toBe('idea');
    expect(aieTasks[0]!.context).toBe(aieNote);
    const aieSteps = JSON.parse(aieTasks[0]!.steps_json) as Array<{ title: string }>;
    // Deduplicates '试用 GearZero 工具优化游戏项目' and keeps all merged actions inside steps
    expect(aieSteps.map((s) => s.title)).toEqual([
      '整理心得文档',
      '试用 GearZero 工具优化游戏项目',
      '加入 waytoagi 与 42 章经社群',
      '报名参与 AI 黑客松活动',
      '规划游戏功能发布顺序: Video -> PRV -> Hypit',
      '调研小应用化方向验证个人 Agent 市场假设',
    ]);

    const tripTasks = db
      .prepare('SELECT id, title, context, steps_json FROM tasks WHERE source_log_id = ?')
      .all(idTrip) as Array<{
      id: string;
      title: string;
      context: string;
      steps_json: string;
    }>;
    expect(tripTasks).toHaveLength(1);
    expect(tripTasks[0]!.title).toBe('周末出行准备');
    expect(tripTasks[0]!.context).toBe(flatListNote);
    const tripSteps = JSON.parse(tripTasks[0]!.steps_json) as Array<{ title: string }>;
    expect(tripSteps.map((s) => s.title)).toEqual([
      '订高铁票与酒店',
      '收拾充电器与相机',
      '提前查好天气预报',
      '确认猫粮够吃三天',
    ]);

    const pairTasks = db
      .prepare('SELECT title FROM tasks WHERE source_log_id = ? ORDER BY id ASC')
      .all(idPair) as Array<{ title: string }>;
    expect(pairTasks.map((t) => t.title)).toEqual(['给客户发合同', '给猫买粮']);

    db.close();
  });

  it('queues mid-organize logs into a follow-up batch without resetting timers or adding redundant runs', async () => {
    const db = setupTestDb();
    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-08T09:00:00+08:00')`,
    );
    const id1 = Number(insertLog.run('整理周报').lastInsertRowid);

    const queue = new AiJobQueue({ debounceMs: 25, maxWaitMs: 120 });
    const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    let batch1Started!: () => void;
    const batch1StartedPromise = new Promise<void>((resolve) => {
      batch1Started = resolve;
    });
    let releaseBatch1!: () => void;
    const batch1Gate = new Promise<void>((resolve) => {
      releaseBatch1 = resolve;
    });

    let handlerCalls = 0;
    let startEvents = 0;
    let batch2OpenTaskIds: string[] = [];

    queue.setReduceHandler(async () => {
      handlerCalls++;
      const callIndex = handlerCalls;
      await runReducerBatch(db, {
        tz: 'Asia/Shanghai',
        onStart: () => {
          startEvents++;
        },
        onMorePending: () => queue.ensureReduceScheduled(),
        llmCaller: async (_endpoint, messages) => {
          if (callIndex === 1) {
            batch1Started();
            await batch1Gate;
            return JSON.stringify({
              ops: [{ op: 'create', title: '整理周报', source_log_id: id1 }],
            });
          }
          const userMsg = messages[1]?.content ?? '';
          const match = userMsg.match(/当前活跃与已延后任务：(\[.*?\])\n/);
          if (match?.[1]) {
            const tasks = JSON.parse(match[1]) as Array<{ id: string }>;
            batch2OpenTaskIds = tasks.map((t) => t.id);
          }
          return JSON.stringify({
            ops: [{ op: 'create', title: '补充下周计划', source_log_id: id2 }],
          });
        },
      });
    });

    const firstRun = queue.triggerReduceNow();
    await batch1StartedPromise;

    // Add log 2 while batch 1 is running and let debounce fire so batch 2 enters the queue tail
    const id2 = Number(insertLog.run('补充下周计划').lastInsertRowid);
    queue.scheduleReduce();
    await waitMs(45);

    releaseBatch1();
    await firstRun;
    // Wait past debounceMs to ensure batch 2 finishes and no redundant 3rd run is scheduled
    await waitMs(60);
    await queue.drain();

    expect(handlerCalls).toBe(2);
    expect(startEvents).toBe(2);
    expect(batch2OpenTaskIds).toContain('t_101');

    const logs = db
      .prepare('SELECT id, process_status FROM raw_logs ORDER BY id ASC')
      .all() as Array<{ id: number; process_status: string }>;
    expect(logs.map((l) => ({ ...l }))).toEqual([
      { id: id1, process_status: 'processed' },
      { id: id2, process_status: 'processed' },
    ]);

    db.close();
  });

  it('does not reset an already-pending debounce timer when Batch 1 ends with more pending logs', async () => {
    const db = setupTestDb();
    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-08T09:00:00+08:00')`,
    );
    const id1 = Number(insertLog.run('任务一').lastInsertRowid);

    const queue = new AiJobQueue({ debounceMs: 45, maxWaitMs: 150 });
    const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    let batch1Started!: () => void;
    const batch1StartedPromise = new Promise<void>((resolve) => {
      batch1Started = resolve;
    });
    let releaseBatch1!: () => void;
    const batch1Gate = new Promise<void>((resolve) => {
      releaseBatch1 = resolve;
    });

    let handlerCalls = 0;
    let id2 = 0;

    queue.setReduceHandler(async () => {
      handlerCalls++;
      const callIndex = handlerCalls;
      await runReducerBatch(db, {
        tz: 'Asia/Shanghai',
        onMorePending: () => queue.ensureReduceScheduled(),
        llmCaller: async () => {
          if (callIndex === 1) {
            batch1Started();
            await batch1Gate;
            return JSON.stringify({
              ops: [{ op: 'create', title: '任务一', source_log_id: id1 }],
            });
          }
          return JSON.stringify({
            ops: [{ op: 'create', title: '任务二', source_log_id: id2 }],
          });
        },
      });
    });

    const firstRun = queue.triggerReduceNow();
    await batch1StartedPromise;

    // Schedule log 2, wait ~25ms (still before 45ms debounce), then finish Batch 1.
    // ensureReduceScheduled() must preserve the existing timer (~20ms left) instead of resetting to 45ms.
    id2 = Number(insertLog.run('任务二').lastInsertRowid);
    queue.scheduleReduce();
    await waitMs(25);
    releaseBatch1();
    await firstRun;

    // 32ms after releaseBatch1 (~57ms after scheduleReduce), the original 45ms timer should have fired.
    // If it had been reset to 45ms on Batch 1 end, handlerCalls would still be 1 here.
    await waitMs(32);
    expect(handlerCalls).toBe(2);

    await waitMs(40);
    await queue.drain();
    expect(handlerCalls).toBe(2);

    db.close();
  });

  it('keeps mid-flight logs pending when Batch 1 fails and processes them in Batch 2', async () => {
    const db = setupTestDb();
    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-08T09:00:00+08:00')`,
    );
    const id1 = Number(insertLog.run('会失败的日志').lastInsertRowid);

    const queue = new AiJobQueue({ debounceMs: 25, maxWaitMs: 120 });
    const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    let batch1Started!: () => void;
    const batch1StartedPromise = new Promise<void>((resolve) => {
      batch1Started = resolve;
    });
    let releaseBatch1!: () => void;
    const batch1Gate = new Promise<void>((resolve) => {
      releaseBatch1 = resolve;
    });

    let handlerCalls = 0;
    let id2 = 0;

    queue.setReduceHandler(async () => {
      handlerCalls++;
      const callIndex = handlerCalls;
      await runReducerBatch(db, {
        tz: 'Asia/Shanghai',
        onMorePending: () => queue.ensureReduceScheduled(),
        llmCaller: async () => {
          if (callIndex === 1) {
            batch1Started();
            await batch1Gate;
            throw new Error('upstream timeout');
          }
          return JSON.stringify({
            ops: [{ op: 'create', title: '正常任务', source_log_id: id2 }],
          });
        },
      });
    });

    const firstRun = queue.triggerReduceNow();
    await batch1StartedPromise;

    id2 = Number(insertLog.run('正常任务').lastInsertRowid);
    queue.scheduleReduce();

    await waitMs(10);
    releaseBatch1();
    await firstRun;

    await waitMs(50);
    await queue.drain();

    expect(handlerCalls).toBe(2);
    const logs = db
      .prepare('SELECT id, process_status, error_detail FROM raw_logs ORDER BY id ASC')
      .all() as Array<{ id: number; process_status: string; error_detail: string | null }>;
    expect(logs.map((l) => ({ ...l }))).toEqual([
      { id: id1, process_status: 'failed', error_detail: 'upstream timeout' },
      { id: id2, process_status: 'processed', error_detail: null },
    ]);

    db.close();
  });

  it('triggers follow-up batch via ensureReduceScheduled when more than 20 pending logs exist', async () => {
    const db = setupTestDb();
    const insertLog = db.prepare(
      `INSERT INTO raw_logs (content, source, process_status, created_at)
       VALUES (?, 'web', 'pending', '2026-12-08T09:00:00+08:00')`,
    );
    const ids: number[] = [];
    for (let i = 1; i <= 21; i++) {
      ids.push(Number(insertLog.run(`批量日志 ${i}`).lastInsertRowid));
    }

    const queue = new AiJobQueue({ debounceMs: 20, maxWaitMs: 80 });
    const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let handlerCalls = 0;

    queue.setReduceHandler(async () => {
      handlerCalls++;
      const callIndex = handlerCalls;
      await runReducerBatch(db, {
        tz: 'Asia/Shanghai',
        onMorePending: () => queue.ensureReduceScheduled(),
        llmCaller: async () => {
          if (callIndex === 1) {
            return JSON.stringify({
              ops: ids.slice(0, 20).map((id) => ({
                op: 'noop',
                source_log_id: id,
                reason: 'batch1',
              })),
            });
          }
          return JSON.stringify({
            ops: [{ op: 'create', title: '第21条任务', source_log_id: ids[20]! }],
          });
        },
      });
    });

    await queue.triggerReduceNow();
    await waitMs(50);
    await queue.drain();

    expect(handlerCalls).toBe(2);
    const remaining = db
      .prepare(`SELECT COUNT(*) AS cnt FROM raw_logs WHERE process_status = 'pending'`)
      .get() as { cnt: number };
    expect(remaining.cnt).toBe(0);
    const task = db.prepare('SELECT title, source_log_id FROM tasks').get() as {
      title: string;
      source_log_id: number;
    };
    expect({ ...task }).toEqual({ title: '第21条任务', source_log_id: ids[20]! });

    db.close();
  });
});
