import { DEFAULT_USER_ID } from '../db.js';

interface UserTimers {
  debounceTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
}

export class AiJobQueue {
  private readonly tails = new Map<number, Promise<void>>();
  private readonly activeCounts = new Map<number, number>();
  private readonly pendingReduceCounts = new Map<number, number>();
  private readonly reduceTimers = new Map<number, UserTimers>();
  private readonly externalTimers = new Map<number, UserTimers>();
  private reduceHandler: ((userId: number) => Promise<void>) | null = null;
  private externalNotifyHandler: ((userId: number) => Promise<void>) | null = null;
  private closed = false;

  private readonly debounceMs: number;
  private readonly maxWaitMs: number;

  constructor(opts: { debounceMs?: number; maxWaitMs?: number } = {}) {
    this.debounceMs = opts.debounceMs ?? 4_000;
    this.maxWaitMs = opts.maxWaitMs ?? 15_000;
  }

  setReduceHandler(handler: (userId: number) => Promise<void>): void {
    this.reduceHandler = handler;
  }

  setExternalNotifyHandler(handler: (userId: number) => Promise<void>): void {
    this.externalNotifyHandler = handler;
  }

  get isProcessing(): boolean {
    for (const count of this.activeCounts.values()) {
      if (count > 0) return true;
    }
    return false;
  }

  isProcessingForUser(userId: number = DEFAULT_USER_ID): boolean {
    return (this.activeCounts.get(userId) ?? 0) > 0;
  }

  enqueueForUser<T>(userId: number, name: string, task: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.activeCounts.set(userId, (this.activeCounts.get(userId) ?? 0) + 1);
      try {
        return await task();
      } finally {
        const nextCount = Math.max(0, (this.activeCounts.get(userId) ?? 1) - 1);
        if (nextCount === 0) {
          this.activeCounts.delete(userId);
        } else {
          this.activeCounts.set(userId, nextCount);
        }
      }
    };

    const prevTail = this.tails.get(userId) ?? Promise.resolve();
    const next = prevTail.then(run, run);
    const tailPromise = next.then(
      () => undefined,
      (err) => {
        console.error(`[aiJobQueue] user=${userId} job "${name}" failed:`, err);
      },
    );
    this.tails.set(userId, tailPromise);
    return next;
  }

  enqueue<T>(name: string, task: () => Promise<T>): Promise<T> {
    return this.enqueueForUser(DEFAULT_USER_ID, name, task);
  }

  private clearTimerEntry(map: Map<number, UserTimers>, userId: number): void {
    const entry = map.get(userId);
    if (!entry) return;
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    if (entry.maxWaitTimer) clearTimeout(entry.maxWaitTimer);
    map.delete(userId);
  }

  private clearReduceTimers(userId: number): void {
    this.clearTimerEntry(this.reduceTimers, userId);
  }

  private clearExternalTimers(userId: number): void {
    this.clearTimerEntry(this.externalTimers, userId);
  }

  clearPendingTimers(userId?: number): void {
    if (userId !== undefined) {
      this.clearReduceTimers(userId);
      this.clearExternalTimers(userId);
      return;
    }
    for (const id of [...this.reduceTimers.keys()]) {
      this.clearReduceTimers(id);
    }
    for (const id of [...this.externalTimers.keys()]) {
      this.clearExternalTimers(id);
    }
  }

  scheduleReduce(userId: number = DEFAULT_USER_ID): void {
    if (this.closed || !this.reduceHandler) return;

    const current = this.reduceTimers.get(userId) ?? {
      debounceTimer: null,
      maxWaitTimer: null,
    };
    if (current.debounceTimer) {
      clearTimeout(current.debounceTimer);
    }
    current.debounceTimer = setTimeout(() => {
      this.flushScheduledReduce(userId);
    }, this.debounceMs);

    if (!current.maxWaitTimer) {
      current.maxWaitTimer = setTimeout(() => {
        this.flushScheduledReduce(userId);
      }, this.maxWaitMs);
    }
    this.reduceTimers.set(userId, current);
  }

  scheduleExternalNotify(userId: number = DEFAULT_USER_ID): void {
    if (this.closed || !this.externalNotifyHandler) return;

    const current = this.externalTimers.get(userId) ?? {
      debounceTimer: null,
      maxWaitTimer: null,
    };
    if (current.debounceTimer) {
      clearTimeout(current.debounceTimer);
    }
    current.debounceTimer = setTimeout(() => {
      this.flushScheduledExternalNotify(userId);
    }, this.debounceMs);

    if (!current.maxWaitTimer) {
      current.maxWaitTimer = setTimeout(() => {
        this.flushScheduledExternalNotify(userId);
      }, this.maxWaitMs);
    }
    this.externalTimers.set(userId, current);
  }

  private enqueueReduce(userId: number, name: string): Promise<void> {
    if (this.closed || !this.reduceHandler) {
      return Promise.resolve();
    }
    this.pendingReduceCounts.set(userId, (this.pendingReduceCounts.get(userId) ?? 0) + 1);
    const handler = this.reduceHandler;
    return this.enqueueForUser(userId, name, () => {
      const next = Math.max(0, (this.pendingReduceCounts.get(userId) ?? 1) - 1);
      if (next === 0) {
        this.pendingReduceCounts.delete(userId);
      } else {
        this.pendingReduceCounts.set(userId, next);
      }
      return handler(userId);
    });
  }

  ensureReduceScheduled(userId: number = DEFAULT_USER_ID): void {
    if (this.closed || !this.reduceHandler) return;
    const timers = this.reduceTimers.get(userId);
    if (timers?.debounceTimer || (this.pendingReduceCounts.get(userId) ?? 0) > 0) return;
    this.scheduleReduce(userId);
  }

  private flushScheduledReduce(userId: number): void {
    this.clearReduceTimers(userId);
    if (this.closed || !this.reduceHandler) return;
    void this.enqueueReduce(userId, 'reduce-debounced').catch(() => undefined);
  }

  private flushScheduledExternalNotify(userId: number): void {
    this.clearExternalTimers(userId);
    if (this.closed || !this.externalNotifyHandler) return;
    const handler = this.externalNotifyHandler;
    void handler(userId).catch((err) => {
      console.error(`[aiJobQueue] user=${userId} external notify failed:`, err);
    });
  }

  triggerReduceNow(userId: number = DEFAULT_USER_ID): Promise<void> {
    this.clearReduceTimers(userId);
    return this.enqueueReduce(userId, 'reduce-immediate');
  }

  async drain(): Promise<void> {
    this.closed = true;
    this.clearPendingTimers();
    await Promise.all([...this.tails.values()]);
  }
}
