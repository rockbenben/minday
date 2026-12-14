import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConfigProvider } from 'antd';
import { describe, expect, it } from 'vitest';
import { AiSettingsSection } from '../src/client/components/AiSettingsSection.js';
import { CaptureBox } from '../src/client/components/CaptureBox.js';
import { CategorySwitchTag } from '../src/client/components/CategorySwitchTag.js';
import { FocusSection } from '../src/client/components/FocusSection.js';
import { LoginView } from '../src/client/components/LoginView.js';
import { ScheduleSettingsSection } from '../src/client/components/ScheduleSettingsSection.js';
import { SecretInput } from '../src/client/components/SecretInput.js';
import { TaskList } from '../src/client/components/TaskList.js';
import { TaskDetailPanel } from '../src/client/components/TaskDetailPanel.js';
import { ZombieSection } from '../src/client/components/ZombieSection.js';
import { renderTextWithLinks } from '../src/client/utils/renderTextWithLinks.js';
import { formatTaskMarkdown } from '../src/client/utils/taskMarkdown.js';
import type { AiConfigStore, SyncState, TaskItem } from '../src/shared/types.js';

const CLIENT_DIR = path.resolve(process.cwd(), 'src/client');

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function makeSampleAiConfig(): AiConfigStore {
  return {
    activeProviderId: 'gemini-openai',
    showCodingPlans: false,
    endpoints: {
      'gemini-openai': {
        protocol: 'openai',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: '••••1234',
        model: 'gemini-2.5-flash',
      },
    },
  };
}

describe('client autofill protection', () => {
  it('renders SecretInput as a masked text input with password-manager ignore attributes', () => {
    const html = renderToStaticMarkup(
      React.createElement(SecretInput, {
        name: 'minday-test-secret',
        value: 'sk-test',
        onChange: () => undefined,
      }),
    );

    expect(html).toContain('type="text"');
    expect(html).not.toMatch(/type="password"/i);
    expect(html).toMatch(/autocomplete="off"/i);
    expect(html).toContain('data-lpignore="true"');
    expect(html).toContain('data-1p-ignore="true"');
    expect(html).toContain('data-bwignore="true"');
    expect(html).toContain('data-protonpass-ignore="true"');
    expect(html).toContain('data-form-type="other"');
    expect(html).toContain('secret-input-masked');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-pressed="false"');
  });

  it('renders AiSettingsSection with zero type="password" and zero autocomplete="new-password" inputs', () => {
    const cfg = makeSampleAiConfig();
    const html = renderToStaticMarkup(
      React.createElement(
        ConfigProvider,
        {
          input: { autoComplete: 'off' },
          textArea: { autoComplete: 'off' },
          select: { autoComplete: 'off' },
        },
        React.createElement(AiSettingsSection, {
          draft: cfg,
          stored: cfg,
          inDocker: false,
          onChange: () => undefined,
        }),
      ),
    );

    expect(html).not.toMatch(/type="password"/i);
    expect(html).not.toMatch(/autocomplete="new-password"/i);

    const inputTags = html.match(/<input\b[^>]*>/gi) ?? [];
    const nonRadioInputs = inputTags.filter((tag) => !/type="radio"/i.test(tag));
    expect(nonRadioInputs.length).toBeGreaterThanOrEqual(4);
    for (const tag of nonRadioInputs) {
      expect(tag).toMatch(/autocomplete="off"/i);
    }
  });

  it('keeps LoginView as a genuine form with type="password" and autocomplete="current-password"', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ConfigProvider,
        {
          input: { autoComplete: 'off' },
          textArea: { autoComplete: 'off' },
          select: { autoComplete: 'off' },
        },
        React.createElement(LoginView, { onSuccess: () => undefined }),
      ),
    );

    expect(html).toContain('<form');
    expect(html).toContain('type="password"');
    expect(html).toContain('name="password"');
    expect(html).toMatch(/autocomplete="current-password"/i);
  });

  it('renders ScheduleSettingsSection with plain-language schedule summaries by default', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ConfigProvider,
        {
          input: { autoComplete: 'off' },
          textArea: { autoComplete: 'off' },
          select: { autoComplete: 'off' },
        },
        React.createElement(ScheduleSettingsSection, {
          aiMode: 'api',
          cronMorning: '0 9 * * *',
          cronEvening: '0 21 * * *',
          cronSalvage: '0 20 */3 * *',
          onChangeMorning: () => undefined,
          onChangeEvening: () => undefined,
          onChangeSalvage: () => undefined,
        }),
      ),
    );

    expect(html).toContain('定时简报');
    expect(html).toContain('每天 09:00');
    expect(html).toContain('每天 21:00');
    expect(html).toContain('每 3 天 20:00');
    expect(html).not.toContain('minday-cron-morning');
  });

  it('renders onboarding guidance and task follow-up controls for ordinary users', () => {
    const baseSync: SyncState = {
      pending_count: 2,
      failed_count: 0,
      last_error: null,
      is_processing: false,
      ai_configured: false,
      ai_mode: 'api',
      pending_jobs_count: 0,
      last_agent_seen_at: null,
      last_agent_name: null,
    };

    const unconfiguredHtml = renderToStaticMarkup(
      React.createElement(TaskList, {
        today: '2026-12-13',
        activeTasks: [],
        snoozedTasks: [],
        archivedTasks: [],
        hasFocusTasks: false,
        hasAnyTasks: false,
        syncState: baseSync,
        onAction: async () => undefined,
        onOpenSettings: () => undefined,
        onPrefillCapture: () => undefined,
      }),
    );
    expect(unconfiguredHtml).toContain('先配好 AI，即可自动整理你的随手记');
    expect(unconfiguredHtml).toContain('你记下的 2 条内容已安全保存');
    expect(unconfiguredHtml).toContain('打开设置');

    const readyHtml = renderToStaticMarkup(
      React.createElement(TaskList, {
        today: '2026-12-13',
        activeTasks: [],
        snoozedTasks: [],
        archivedTasks: [],
        hasFocusTasks: false,
        hasAnyTasks: false,
        syncState: { ...baseSync, ai_configured: true, pending_count: 0 },
        onAction: async () => undefined,
        onPrefillCapture: () => undefined,
      }),
    );
    expect(readyHtml).toContain('明天下午三点给客户发报价单');

    const sampleTask: TaskItem = {
      id: 't_101',
      title: '给客户发合同',
      context: '',
      category: 'action',
      analysis: '',
      steps: [],
      status: 'active',
      due_date: '2026-12-14',
      snooze_until: null,
      mention_count: 1,
      is_focus: 1,
      zombie_reason: '已经放了十天没动',
      parent_task_id: null,
      parent_task_title: null,
      source_log_id: 1,
      source_log_content: null,
      created_at: '2026-12-01T09:00:00+08:00',
      updated_at: '2026-12-01T09:00:00+08:00',
    };

    const focusHtml = renderToStaticMarkup(
      React.createElement(FocusSection, {
        today: '2026-12-13',
        dailyBrief: '',
        dailyBriefAt: null,
        tasks: [sampleTask],
        onAction: async () => undefined,
        onFollowUp: () => undefined,
      }),
    );
    expect(focusHtml).toContain('补充');

    const zombieHtml = renderToStaticMarkup(
      React.createElement(ZombieSection, {
        tasks: [sampleTask],
        onAction: async () => undefined,
        onFollowUp: () => undefined,
      }),
    );
    expect(zombieHtml).toContain('拆解');

    const reviewBannerSource = fs.readFileSync(
      path.join(CLIENT_DIR, 'components/ReviewBanner.tsx'),
      'utf8',
    );
    expect(reviewBannerSource).toContain("'summary'");
  });

  it('keeps GitHub link out of CaptureBox header and places it in SettingsDrawer About bar', () => {
    const captureHtml = renderToStaticMarkup(
      React.createElement(
        ConfigProvider,
        {
          input: { autoComplete: 'off' },
          textArea: { autoComplete: 'off' },
          select: { autoComplete: 'off' },
        },
        React.createElement(CaptureBox, {
          syncState: {
            pending_count: 0,
            failed_count: 0,
            last_error: null,
            is_processing: false,
            ai_configured: true,
            ai_mode: 'api',
            pending_jobs_count: 0,
            last_agent_seen_at: null,
            last_agent_name: null,
          },
          onSubmitLog: async () => true,
          onSyncNow: async () => undefined,
          onOpenReviews: () => undefined,
          onOpenLogs: () => undefined,
          onOpenSettings: () => undefined,
        }),
      ),
    );

    expect(captureHtml).not.toContain('github.com/rockbenben/minday');
    expect(captureHtml).toContain('aria-label="助理简报"');
    expect(captureHtml).toContain('aria-label="原始记录流"');
    expect(captureHtml).toContain('aria-label="系统设置"');

    const settingsSource = fs.readFileSync(
      path.join(CLIENT_DIR, 'components/SettingsDrawer.tsx'),
      'utf8',
    );
    expect(settingsSource).toContain('https://github.com/rockbenben/minday');
    expect(settingsSource).toContain('GitHub 仓库');
  });

  it('renders unified today and overdue date badges in TaskList', () => {
    const baseTask: TaskItem = {
      id: 't_due_1',
      title: '今天要提交周报',
      context: '',
      category: 'action',
      analysis: '先整理本周重点交付数据',
      steps: [
        { id: 's_1', title: '汇总三项核心指标', done: true },
        { id: 's_2', title: '发给团队负责人确认', done: false },
      ],
      status: 'active',
      due_date: '2026-12-13',
      snooze_until: null,
      mention_count: 1,
      is_focus: 0,
      zombie_reason: null,
      parent_task_id: null,
      parent_task_title: null,
      source_log_id: 1,
      source_log_content: null,
      created_at: '2026-12-12T09:00:00+08:00',
      updated_at: '2026-12-12T09:00:00+08:00',
    };

    const html = renderToStaticMarkup(
      React.createElement(TaskList, {
        today: '2026-12-13',
        activeTasks: [
          baseTask,
          { ...baseTask, id: 't_due_2', title: '逾期任务', due_date: '2026-12-10' },
        ],
        snoozedTasks: [],
        archivedTasks: [],
        hasFocusTasks: false,
        hasAnyTasks: true,
        onAction: async () => undefined,
      }),
    );

    expect(html).toContain('今天到期');
    expect(html).toContain('已逾期 2026-12-10');
    expect(html).toContain('待办清单');
    expect(html).toContain('准备做 · 暂未排入今日焦点');
    expect(html).not.toContain('其余活跃事项');

    const ideaTask: TaskItem = {
      ...baseTask,
      id: 't_idea_1',
      title: 'AIE 2026 参会心得',
      context: '详见 https://waytoagi.com',
      category: 'idea',
      analysis: '',
      steps: [],
      due_date: null,
      parent_task_id: null,
      parent_task_title: null,
    };

    const withFocusHtml = renderToStaticMarkup(
      React.createElement(TaskList, {
        today: '2026-12-13',
        activeTasks: [baseTask, ideaTask],
        snoozedTasks: [],
        archivedTasks: [],
        hasFocusTasks: true,
        hasAnyTasks: true,
        onAction: async () => undefined,
        onFollowUp: () => undefined,
      }),
    );
    expect(withFocusHtml).toContain('其余待办');
    expect(withFocusHtml).toContain('未排入今日焦点');
    expect(withFocusHtml).toContain('补充/细化');
    expect(withFocusHtml).not.toContain('衍生自');
    expect(withFocusHtml).not.toContain('已衍生');
    expect(withFocusHtml).toContain('步骤 1/2');
    expect(withFocusHtml).toContain('下一步：发给团队负责人确认');
    expect(withFocusHtml).toContain('想法/心得');
    expect(withFocusHtml).toContain('行动与项目 · 1');
    expect(withFocusHtml).toContain('想法与心得 · 1');

    const detailHtml = renderToStaticMarkup(
      React.createElement(TaskDetailPanel, {
        task: baseTask,
        isFocus: false,
        onAction: async () => undefined,
        onFollowUp: () => undefined,
        onToggleStep: async () => undefined,
        onBreakdown: async () => undefined,
        onChangeCategory: async () => undefined,
      }),
    );
    expect(detailHtml).toContain('AI 切入分析');
    expect(detailHtml).toContain('补充进度 / 细化');
    expect(detailHtml).not.toContain('拎出今天做');
    expect(detailHtml).toContain('复制方案');
    expect(detailHtml).toContain('AI 重新拆解');
    expect(detailHtml).toContain('切换分类（当前：行动与项目）');
    expect(detailHtml).toContain('行动与项目');

    const referenceTask: TaskItem = {
      ...baseTask,
      id: 't_ref_1',
      title: 'TS 5.8 发布说明',
      category: 'reference',
      analysis: '',
      steps: [],
      due_date: null,
    };

    const interactiveListHtml = renderToStaticMarkup(
      React.createElement(TaskList, {
        today: '2026-12-13',
        activeTasks: [baseTask, referenceTask, ideaTask],
        snoozedTasks: [],
        archivedTasks: [],
        hasFocusTasks: false,
        hasAnyTasks: true,
        onAction: async () => undefined,
        onChangeCategory: async () => undefined,
      }),
    );
    expect(interactiveListHtml).toContain('切换分类（当前：行动与项目）');
    expect(interactiveListHtml).toContain('>行动<');
    expect(interactiveListHtml).toContain('切换分类（当前：学习与资料）');
    expect(interactiveListHtml).toContain('学习/资料');
    expect(interactiveListHtml).toContain('切换分类（当前：想法与心得）');
    expect(interactiveListHtml).toContain('想法/心得');

    const md = formatTaskMarkdown(baseTask);
    expect(md).toContain('# 今天要提交周报');
    expect(md).toContain('## AI 切入分析');
    expect(md).toContain('- [x] 汇总三项核心指标');
    expect(md).toContain('- [ ] 发给团队负责人确认');
    expect(md).not.toContain('## 已衍生事项');

    const focusCardHtml = renderToStaticMarkup(
      React.createElement(FocusSection, {
        today: '2026-12-13',
        dailyBrief: '今天优先推进关键项。',
        dailyBriefAt: '2026-12-13T09:00:00+08:00',
        tasks: [baseTask, ideaTask],
        onAction: async () => undefined,
        onFollowUp: () => undefined,
        onChangeCategory: async () => undefined,
      }),
    );
    expect(focusCardHtml).toContain('AIE 2026 参会心得');
    expect(focusCardHtml).toContain('补充/细化');
    expect(focusCardHtml).not.toContain('衍生自');
    expect(focusCardHtml).toContain('切换分类（当前：行动与项目）');
    expect(focusCardHtml).toContain('>行动<');
    expect(focusCardHtml).toContain('切换分类（当前：想法与心得）');

    const zombieCategoryHtml = renderToStaticMarkup(
      React.createElement(ZombieSection, {
        tasks: [
          { ...baseTask, zombie_reason: '长期未推进' },
          { ...referenceTask, zombie_reason: '课程链接搁置' },
        ],
        onAction: async () => undefined,
        onChangeCategory: async () => undefined,
      }),
    );
    expect(zombieCategoryHtml).toContain('切换分类（当前：行动与项目）');
    expect(zombieCategoryHtml).toContain('>行动<');
    expect(zombieCategoryHtml).toContain('切换分类（当前：学习与资料）');
    expect(zombieCategoryHtml).toContain('学习/资料');

    const disabledCategoryTagHtml = renderToStaticMarkup(
      React.createElement(CategorySwitchTag, {
        category: 'action',
        disabled: true,
        onChange: () => undefined,
      }),
    );
    expect(disabledCategoryTagHtml).toContain('opacity-60');
    expect(disabledCategoryTagHtml).toContain('cursor-not-allowed');
    expect(disabledCategoryTagHtml).not.toContain('<button');

    const busyDetailHtml = renderToStaticMarkup(
      React.createElement(TaskDetailPanel, {
        task: baseTask,
        isFocus: false,
        categoryDisabled: true,
        onAction: async () => undefined,
        onChangeCategory: async () => undefined,
      }),
    );
    expect(busyDetailHtml).toContain('opacity-60');
    expect(busyDetailHtml).not.toContain('切换分类（当前：行动与项目）');

    const linkHtml = renderToStaticMarkup(
      React.createElement(
        'div',
        null,
        renderTextWithLinks('学习课程 https://cloud.tencent.com/edu/learning/course-4742，有空看'),
      ),
    );
    expect(linkHtml).toContain('href="https://cloud.tencent.com/edu/learning/course-4742"');
    expect(linkHtml).toContain('</a>，有空看');
    expect(linkHtml).toContain('target="_blank"');

    const emptyFocusBriefHtml = renderToStaticMarkup(
      React.createElement(FocusSection, {
        today: '2026-12-13',
        dailyBrief: '今天暂无急事，保持日常节奏即可。',
        dailyBriefAt: '2026-12-13T09:00:00+08:00',
        tasks: [],
        onAction: async () => undefined,
      }),
    );
    expect(emptyFocusBriefHtml).toContain('今日暂无焦点');
    expect(emptyFocusBriefHtml).not.toContain('今日焦点');

    const processingSync: SyncState = {
      pending_count: 2,
      failed_count: 0,
      last_error: null,
      is_processing: true,
      ai_configured: true,
      ai_mode: 'api',
      pending_jobs_count: 0,
      last_agent_seen_at: null,
      last_agent_name: null,
    };

    const processingWithPendingHtml = renderToStaticMarkup(
      React.createElement(CaptureBox, {
        syncState: processingSync,
        onSubmitLog: async () => true,
        onSyncNow: async () => undefined,
        onOpenReviews: () => undefined,
        onOpenLogs: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    expect(processingWithPendingHtml).toContain('整理中...（2 条）');

    const processingZeroPendingHtml = renderToStaticMarkup(
      React.createElement(CaptureBox, {
        syncState: {
          ...processingSync,
          pending_count: 0,
        },
        onSubmitLog: async () => true,
        onSyncNow: async () => undefined,
        onOpenReviews: () => undefined,
        onOpenLogs: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    expect(processingZeroPendingHtml).toContain('整理中...');
    expect(processingZeroPendingHtml).not.toContain('（0 条）');

    const retryingFailedHtml = renderToStaticMarkup(
      React.createElement(CaptureBox, {
        syncState: {
          ...processingSync,
          pending_count: 0,
          failed_count: 2,
          is_processing: false,
        },
        syncing: true,
        onSubmitLog: async () => true,
        onSyncNow: async () => undefined,
        onOpenReviews: () => undefined,
        onOpenLogs: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    expect(retryingFailedHtml).toContain('重试整理中...（2 条）');
    expect(retryingFailedHtml).not.toContain('点击重试');

    const externalDispatchingHtml = renderToStaticMarkup(
      React.createElement(CaptureBox, {
        syncState: {
          ...processingSync,
          ai_mode: 'external',
          pending_count: 1,
          is_processing: false,
        },
        syncing: true,
        onSubmitLog: async () => true,
        onSyncNow: async () => undefined,
        onOpenReviews: () => undefined,
        onOpenLogs: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    expect(externalDispatchingHtml).toContain('派发中...');

    const otherTask: TaskItem = {
      id: 't_901',
      title: '另一个待办任务',
      context: '',
      category: 'action',
      analysis: '',
      steps: [],
      status: 'active',
      due_date: null,
      snooze_until: null,
      mention_count: 1,
      is_focus: 0,
      zombie_reason: null,
      parent_task_id: null,
      parent_task_title: null,
      source_log_id: 1,
      source_log_content: null,
      created_at: '2026-12-13T10:00:00+08:00',
      updated_at: '2026-12-13T10:00:00+08:00',
    };
    const busyFocusHtml = renderToStaticMarkup(
      React.createElement(FocusSection, {
        today: '2026-12-13',
        dailyBrief: '',
        dailyBriefAt: null,
        tasks: [{ ...otherTask, is_focus: 1 }],
        breakingDownId: 't_other',
        onAction: async () => undefined,
        onBreakdown: async () => undefined,
      }),
    );
    expect(busyFocusHtml).toContain('另一个待办任务');

    const busyListHtml = renderToStaticMarkup(
      React.createElement(TaskList, {
        today: '2026-12-13',
        activeTasks: [otherTask],
        snoozedTasks: [],
        archivedTasks: [],
        hasFocusTasks: false,
        hasAnyTasks: true,
        breakingDownId: 't_other',
        onAction: async () => undefined,
        onBreakdown: async () => undefined,
      }),
    );
    expect(busyListHtml).toContain('另一个待办任务');
  });

  it('enforces source-level regression guards across client components and CSS', () => {
    const tsxFiles = collectTsxFiles(CLIENT_DIR);
    for (const file of tsxFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const codeOnly = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      const isLogin = path.basename(file) === 'LoginView.tsx';
      if (!isLogin) {
        expect(codeOnly, `${file} must not use Input.Password`).not.toContain('Input.Password');
        expect(codeOnly, `${file} must not use type="password"`).not.toContain('type="password"');
      }
    }

    const appSource = fs.readFileSync(path.join(CLIENT_DIR, 'App.tsx'), 'utf8');
    expect(appSource).toContain("select={{ autoComplete: 'off' }}");
    expect(appSource).toContain("input={{ autoComplete: 'off' }}");
    expect(appSource).toContain('breakingDownRef');
    expect(appSource).toMatch(/onClick=\{\(\)\s*=>\s*\{\s*if\s*\(undoTimerRef\.current\)/s);
    expect(appSource).toMatch(/if\s*\(!res\.changed\)\s*return;/);
    expect(appSource).toMatch(/<ZombieSection[\s\S]*?onChangeCategory=\{handleChangeCategory\}/);

    const logDrawerSource = fs.readFileSync(
      path.join(CLIENT_DIR, 'components/LogDrawer.tsx'),
      'utf8',
    );
    expect(logDrawerSource).toContain('logsSeqRef');
    expect(logDrawerSource).toContain('重试失败');

    const cssSource = fs.readFileSync(path.join(CLIENT_DIR, 'index.css'), 'utf8');
    expect(cssSource).toMatch(/\.secret-input-masked\s*\{[^}]*-webkit-text-security:\s*disc/s);

    const guardedFiles = [
      path.join(CLIENT_DIR, 'components/AdminDrawer.tsx'),
      path.join(CLIENT_DIR, 'components/SettingsDrawer.tsx'),
      path.join(CLIENT_DIR, 'components/ScheduleSettingsSection.tsx'),
      path.join(CLIENT_DIR, 'components/AiSettingsSection.tsx'),
      path.join(CLIENT_DIR, 'components/LogDrawer.tsx'),
      path.join(CLIENT_DIR, 'components/TaskList.tsx'),
    ];
    for (const file of guardedFiles) {
      const source = fs.readFileSync(file, 'utf8');
      const inputMatches = source.match(/<Input\b[\s\S]*?(?:\/>|>)/g) ?? [];
      expect(inputMatches.length, `${file} should have <Input> usages`).toBeGreaterThan(0);
      for (const snippet of inputMatches) {
        expect(snippet, `Bare <Input> missing NO_AUTOFILL_INPUT_PROPS in ${file}:\n${snippet}`).toContain(
          '...NO_AUTOFILL_INPUT_PROPS',
        );
      }
    }
  });
});
