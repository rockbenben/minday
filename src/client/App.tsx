import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, ConfigProvider, message, theme } from 'antd';
import { RollbackOutlined } from '@ant-design/icons';
import { api, ApiError, setUnauthorizedHandler } from './api.js';
import { AdminDrawer } from './components/AdminDrawer.js';
import { BrandMark } from './components/BrandMark.js';
import { CaptureBox } from './components/CaptureBox.js';
import { FocusSection } from './components/FocusSection.js';
import { LogDrawer } from './components/LogDrawer.js';
import { LoginView } from './components/LoginView.js';
import { ReviewBanner, ReviewDrawer } from './components/ReviewBanner.js';
import { SettingsDrawer } from './components/SettingsDrawer.js';
import { TaskList } from './components/TaskList.js';
import { ZombieSection } from './components/ZombieSection.js';
import type {
  AuthUser,
  DashboardResponse,
  TaskAction,
  TaskCategory,
  TaskItem,
  TaskStep,
} from '../shared/types.js';
import { CATEGORY_META } from './utils/taskMarkdown.js';

const ACTION_LABEL: Record<TaskAction, string> = {
  complete: '已完成',
  snooze_3d: '已推迟3天',
  snooze_7d: '已推迟一周',
  drop: '已放弃',
  ignore: '已标为误识别',
  restore: '已恢复活跃',
  focus: '已置顶今日焦点',
  unfocus: '已移出今日焦点',
};

function Workbench() {
  const [authState, setAuthState] = useState<'checking' | 'login' | 'offline' | 'ready'>('checking');
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [authRequired, setAuthRequired] = useState(true);
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [reviewsOpen, setReviewsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [capturePrefill, setCapturePrefill] = useState<{ text: string; seq: number } | null>(
    null,
  );
  const [breakingDownId, setBreakingDownId] = useState<string | null>(null);
  const breakingDownRef = useRef<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const syncingRef = useRef(false);
  const [logsRefreshSeq, setLogsRefreshSeq] = useState(0);
  const [undoItem, setUndoItem] = useState<
    | {
        kind: 'action';
        taskId: string;
        title: string;
        label: string;
        undoAction: TaskAction;
      }
    | {
        kind: 'category';
        taskId: string;
        title: string;
        label: string;
        undoCategory: TaskCategory;
      }
    | null
  >(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefillSeqRef = useRef(0);
  const [msgApi, contextHolder] = message.useMessage();

  const prefillCapture = useCallback((text: string) => {
    prefillSeqRef.current += 1;
    setCapturePrefill({ text, seq: prefillSeqRef.current });
  }, []);

  const handleFollowUpTask = useCallback(
    (task: TaskItem) => {
      prefillCapture(`关于「${task.title}」：`);
    },
    [prefillCapture],
  );

  const fetchDashboard = useCallback(async () => {
    try {
      const data = await api.getDashboard();
      setDashboard(data);
    } catch (err) {
      if ((err as { status?: number }).status !== 401) {
        msgApi.error((err as Error).message);
      }
    }
  }, [msgApi]);

  const checkAuth = useCallback(() => {
    setAuthState('checking');
    void api
      .getMe()
      .then((me) => {
        setAuthRequired(me.authRequired);
        setAllowRegistration(me.allowRegistration);
        if (me.authenticated || !me.authRequired) {
          setCurrentUser(me.user);
          setAuthState('ready');
          void fetchDashboard();
        } else {
          setCurrentUser(null);
          setAuthState('login');
        }
      })
      .catch((err) => {
        setAuthState(err instanceof ApiError ? 'login' : 'offline');
      });
  }, [fetchDashboard]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthState('login');
      setCurrentUser(null);
      setDashboard(null);
      setSettingsOpen(false);
      setAdminOpen(false);
      setLogsOpen(false);
      setReviewsOpen(false);
    });
    checkAuth();
    return () => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    };
  }, [checkAuth]);

  useEffect(() => {
    if (authState !== 'offline') return;
    const onOnline = () => checkAuth();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [authState, checkAuth]);

  // 队列正在处理，或内置 API 模式下有积压待整理时，开启 2s 按需短轮询
  useEffect(() => {
    if (authState !== 'ready' || !dashboard) return;
    const active =
      dashboard.sync_state.is_processing ||
      (dashboard.sync_state.ai_mode === 'api' &&
        dashboard.sync_state.ai_configured &&
        dashboard.sync_state.pending_count > 0);
    if (!active) return;

    const timer = setInterval(() => {
      void fetchDashboard();
    }, 2000);
    return () => clearInterval(timer);
  }, [
    authState,
    dashboard?.sync_state.is_processing,
    dashboard?.sync_state.pending_count,
    dashboard?.sync_state.ai_configured,
    dashboard?.sync_state.ai_mode,
    fetchDashboard,
  ]);

  useEffect(() => {
    if (authState !== 'ready') return;
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void fetchDashboard();
      }
    };
    document.addEventListener('visibilitychange', onVis);

    let es: EventSource | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void fetchDashboard();
      }, 250);
    };

    if (typeof EventSource !== 'undefined') {
      es = new EventSource('/api/events', { withCredentials: true });
      for (const evtName of ['dashboard', 'logs', 'reviews', 'jobs', 'settings']) {
        es.addEventListener(evtName, () => {
          if (evtName === 'logs') {
            setLogsRefreshSeq((n) => n + 1);
          }
          scheduleRefresh();
        });
      }
    }

    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (refreshTimer) clearTimeout(refreshTimer);
      es?.close();
    };
  }, [authState, currentUser?.id, fetchDashboard]);

  const handleSubmitLog = async (content: string): Promise<boolean> => {
    try {
      await api.createLog(content);
      await fetchDashboard();
      return true;
    } catch (err) {
      msgApi.error((err as Error).message || '记录保存失败，请重试');
      return false;
    }
  };

  const handleSyncNow = async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const res = await api.syncNow();
      if (res.dispatched) {
        if (res.webhookError) {
          msgApi.warning(`已生成整理作业，但唤醒 Webhook 失败：${res.webhookError}`);
        } else {
          msgApi.success('已派发整理任务给外部 Agent');
        }
      } else if ((res.processed_count ?? 0) > 0) {
        const remain = res.remaining_pending_count ?? 0;
        msgApi.success(
          remain > 0
            ? `已整理 ${res.processed_count} 条，其余 ${remain} 条继续整理中`
            : `已整理 ${res.processed_count} 条记录`,
        );
      }
      await fetchDashboard();
    } catch (err) {
      msgApi.error((err as Error).message || '整理失败，请稍后重试');
      await fetchDashboard();
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  };

  const handleTaskAction = async (task: TaskItem, action: TaskAction) => {
    try {
      await api.taskAction(task.id, action);
      await fetchDashboard();
      if (action !== 'restore') {
        if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
        const undoAction: TaskAction =
          action === 'focus' ? 'unfocus' : action === 'unfocus' ? 'focus' : 'restore';
        setUndoItem({
          kind: 'action',
          taskId: task.id,
          title: task.title,
          label: ACTION_LABEL[action],
          undoAction,
        });
        undoTimerRef.current = setTimeout(() => setUndoItem(null), 5000);
      } else {
        setUndoItem(null);
      }
    } catch (err) {
      msgApi.error((err as Error).message);
    }
  };

  const handleChangeCategory = async (task: TaskItem, nextCategory: TaskCategory) => {
    if (nextCategory === task.category) return;
    const prevCategory = task.category;
    try {
      const res = await api.setTaskCategory(task.id, nextCategory);
      await fetchDashboard();
      if (!res.changed) return;
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      setUndoItem({
        kind: 'category',
        taskId: task.id,
        title: task.title,
        label: `已归入「${CATEGORY_META[nextCategory].label}」`,
        undoCategory: prevCategory,
      });
      undoTimerRef.current = setTimeout(() => setUndoItem(null), 5000);
    } catch (err) {
      msgApi.error((err as Error).message);
    }
  };

  const handleToggleStep = async (task: TaskItem, step: TaskStep) => {
    try {
      await api.taskStepAction(task.id, { action: 'toggle', step_id: step.id });
      await fetchDashboard();
    } catch (err) {
      msgApi.error((err as Error).message);
    }
  };

  const handleBreakdownTask = async (task: TaskItem) => {
    if (breakingDownRef.current) {
      msgApi.info('已有任务正在拆解，请稍候');
      return;
    }
    breakingDownRef.current = task.id;
    setBreakingDownId(task.id);
    try {
      const res = await api.breakdownTask(task.id);
      if (res.dispatched) {
        if (res.webhookError) {
          msgApi.warning(`已派发拆解任务给外部 Agent，但 Webhook 失败：${res.webhookError}`);
        } else {
          msgApi.success('已派发拆解任务给外部 Agent');
        }
      } else {
        msgApi.success(`已完成「${task.title}」的任务拆解`);
      }
      await fetchDashboard();
    } catch (err) {
      msgApi.error((err as Error).message);
    } finally {
      breakingDownRef.current = null;
      setBreakingDownId(null);
    }
  };

  const handleCopiedMarkdown = useCallback(
    (ok: boolean) => {
      if (ok) {
        msgApi.success('已复制完整 Markdown 方案');
      } else {
        msgApi.error('复制失败，请检查浏览器剪贴板权限');
      }
    },
    [msgApi],
  );

  const handleDismissReview = async (id: number) => {
    try {
      await api.markReviewRead(id);
    } catch (err) {
      msgApi.error((err as Error).message);
    }
    await fetchDashboard();
  };

  if (authState === 'checking') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#09090b] text-xs text-zinc-500">
        正在加载...
      </div>
    );
  }

  if (authState === 'offline') {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 bg-[#09090b]">
        <div className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-[#141417] p-6 shadow-2xl space-y-4">
          <div>
            <div className="flex items-center gap-2">
              <BrandMark size={18} />
              <span className="text-base font-semibold tracking-[-0.018em] text-zinc-100">
                minday
              </span>
            </div>
            <div className="mt-2 text-sm text-zinc-200">无法连接到 minday 服务，当前处于离线状态</div>
            <div className="mt-1 text-xs text-zinc-400">
              请确认网络或服务端容器已就绪后重试。
            </div>
          </div>
          <Button type="primary" block size="large" onClick={checkAuth}>
            重试连接
          </Button>
        </div>
      </div>
    );
  }

  if (authState === 'login') {
    return (
      <LoginView
        allowRegistration={allowRegistration}
        onSuccess={(user) => {
          setCurrentUser(user ?? null);
          setAuthState('ready');
          void fetchDashboard();
          if (!user) {
            checkAuth();
          }
        }}
      />
    );
  }

  const syncState = dashboard?.sync_state ?? {
    pending_count: 0,
    failed_count: 0,
    last_error: null,
    is_processing: false,
    ai_configured: true,
    ai_mode: 'api' as const,
    pending_jobs_count: 0,
    last_agent_seen_at: null,
    last_agent_name: null,
  };

  const hasAnyTasks = Boolean(
    dashboard &&
      (dashboard.focus_tasks.length > 0 ||
        dashboard.zombie_tasks.length > 0 ||
        dashboard.active_tasks.length > 0 ||
        dashboard.snoozed_tasks.length > 0 ||
        dashboard.archived_tasks.length > 0),
  );

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100">
      {contextHolder}
      <main className="mx-auto max-w-3xl px-4 py-6 sm:py-8 space-y-6 pb-20">
        <CaptureBox
          syncState={syncState}
          syncing={syncing}
          currentUser={currentUser}
          prefill={capturePrefill}
          onSubmitLog={handleSubmitLog}
          onSyncNow={handleSyncNow}
          onOpenReviews={() => setReviewsOpen(true)}
          onOpenLogs={() => setLogsOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenAdmin={() => setAdminOpen(true)}
        />

        {dashboard?.unread_review && (
          <ReviewBanner
            review={dashboard.unread_review}
            onDismiss={handleDismissReview}
          />
        )}

        {dashboard && (
          <>
            <FocusSection
              today={dashboard.today}
              dailyBrief={dashboard.daily_brief}
              dailyBriefAt={dashboard.daily_brief_at}
              tasks={dashboard.focus_tasks}
              breakingDownId={breakingDownId}
              onAction={handleTaskAction}
              onFollowUp={handleFollowUpTask}
              onToggleStep={handleToggleStep}
              onBreakdown={handleBreakdownTask}
              onChangeCategory={handleChangeCategory}
              onCopied={handleCopiedMarkdown}
            />

            <ZombieSection
              tasks={dashboard.zombie_tasks}
              onAction={handleTaskAction}
              onFollowUp={handleFollowUpTask}
              onChangeCategory={handleChangeCategory}
            />

            <TaskList
              today={dashboard.today}
              activeTasks={dashboard.active_tasks}
              snoozedTasks={dashboard.snoozed_tasks}
              archivedTasks={dashboard.archived_tasks}
              hasFocusTasks={dashboard.focus_tasks.length > 0}
              hasAnyTasks={hasAnyTasks}
              syncState={syncState}
              breakingDownId={breakingDownId}
              onAction={handleTaskAction}
              onOpenSettings={() => setSettingsOpen(true)}
              onPrefillCapture={prefillCapture}
              onFollowUp={handleFollowUpTask}
              onToggleStep={handleToggleStep}
              onBreakdown={handleBreakdownTask}
              onChangeCategory={handleChangeCategory}
              onCopied={handleCopiedMarkdown}
            />
          </>
        )}
      </main>

      {undoItem && (
        <div className="fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-50 flex max-w-[calc(100vw-2rem)] items-center gap-3 rounded-full border border-zinc-700 bg-zinc-900/95 px-4 py-2 text-xs text-zinc-200 shadow-2xl backdrop-blur">
          <span className="truncate max-w-[220px]">
            {undoItem.label}：{undoItem.title}
          </span>
          <Button
            size="small"
            type="link"
            icon={<RollbackOutlined />}
            className="!px-1 !h-auto"
            onClick={() => {
              if (undoTimerRef.current) {
                clearTimeout(undoTimerRef.current);
                undoTimerRef.current = null;
              }
              const target = undoItem;
              setUndoItem(null);
              const undoReq =
                target.kind === 'category'
                  ? api.setTaskCategory(target.taskId, target.undoCategory)
                  : api.taskAction(target.taskId, target.undoAction);
              void undoReq
                .then(fetchDashboard)
                .catch((err) => {
                  msgApi.error(`撤销失败：${(err as Error).message}`);
                  void fetchDashboard();
                });
            }}
          >
            撤销
          </Button>
        </div>
      )}

      <ReviewDrawer
        open={reviewsOpen}
        aiMode={syncState.ai_mode}
        onClose={() => setReviewsOpen(false)}
        onReviewGenerated={() => void fetchDashboard()}
      />

      <LogDrawer
        open={logsOpen}
        failedCount={syncState.failed_count}
        syncing={syncing}
        refreshSeq={logsRefreshSeq}
        onSyncNow={handleSyncNow}
        onClose={() => setLogsOpen(false)}
      />

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => void fetchDashboard()}
        onOpenAdmin={() => setAdminOpen(true)}
        onPasswordChanged={() => checkAuth()}
        onLoggedOut={() => {
          setSettingsOpen(false);
          setAdminOpen(false);
          setLogsOpen(false);
          setReviewsOpen(false);
          setCurrentUser(null);
          setDashboard(null);
          setAuthState('login');
          void api
            .getMe()
            .then((me) => {
              setAuthRequired(me.authRequired);
              setAllowRegistration(me.allowRegistration);
            })
            .catch(() => undefined);
        }}
      />

      {currentUser?.role === 'admin' && (
        <AdminDrawer
          open={adminOpen}
          currentUser={currentUser}
          authRequired={authRequired}
          onClose={() => setAdminOpen(false)}
          onSystemSettingsSaved={() => {
            void fetchDashboard();
            checkAuth();
          }}
        />
      )}
    </div>
  );
}

export function App() {
  return (
    <ConfigProvider
      input={{ autoComplete: 'off' }}
      textArea={{ autoComplete: 'off' }}
      select={{ autoComplete: 'off' }}
      theme={{
        algorithm: theme.darkAlgorithm,
        token: {
          colorPrimary: '#10b981',
          colorBgBase: '#09090b',
          colorBgContainer: '#141417',
          colorBgElevated: '#18181b',
          colorBorder: '#27272a',
          colorBorderSecondary: '#27272a',
          borderRadius: 10,
        },
      }}
    >
      <Workbench />
    </ConfigProvider>
  );
}
