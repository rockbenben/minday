export class AiJobQueue {
  private tail: Promise<void> = Promise.resolve();
  private activeCount = 0;
  private pendingReduceJobs = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private externalDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private externalMaxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private reduceHandler: (() => Promise<void>) | null = null;
  private externalNotifyHandler: (() => Promise<void>) | null = null;
  private closed = false;

  private readonly debounceMs: number;
  private readonly maxWaitMs: number;

  constructor(opts: { debounceMs?: number; maxWaitMs?: number } = {}) {
    this.debounceMs = opts.debounceMs ?? 4_000;
    this.maxWaitMs = opts.maxWaitMs ?? 15_000;
  }

  setReduceHandler(handler: () => Promise<void>): void {
    this.reduceHandler = handler;
  }

  setExternalNotifyHandler(handler: () => Promise<void>): void {
    this.externalNotifyHandler = handler;
  }

  get isProcessing(): boolean {
    return this.activeCount > 0;
  }

  enqueue<T>(name: string, task: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.activeCount++;
      try {
        return await task();
      } finally {
        this.activeCount--;
      }
    };

    const next = this.tail.then(run, run);
    this.tail = next.then(
      () => undefined,
      (err) => {
        console.error(`[aiJobQueue] job "${name}" failed:`, err);
      },
    );
    return next;
  }

  private clearReduceTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
  }

  private clearExternalTimers(): void {
    if (this.externalDebounceTimer) {
      clearTimeout(this.externalDebounceTimer);
      this.externalDebounceTimer = null;
    }
    if (this.externalMaxWaitTimer) {
      clearTimeout(this.externalMaxWaitTimer);
      this.externalMaxWaitTimer = null;
    }
  }

  clearPendingTimers(): void {
    this.clearReduceTimers();
    this.clearExternalTimers();
  }

  scheduleReduce(): void {
    if (this.closed || !this.reduceHandler) return;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.flushScheduledReduce();
    }, this.debounceMs);

    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => {
        this.flushScheduledReduce();
      }, this.maxWaitMs);
    }
  }

  scheduleExternalNotify(): void {
    if (this.closed || !this.externalNotifyHandler) return;

    if (this.externalDebounceTimer) {
      clearTimeout(this.externalDebounceTimer);
    }
    this.externalDebounceTimer = setTimeout(() => {
      this.flushScheduledExternalNotify();
    }, this.debounceMs);

    if (!this.externalMaxWaitTimer) {
      this.externalMaxWaitTimer = setTimeout(() => {
        this.flushScheduledExternalNotify();
      }, this.maxWaitMs);
    }
  }

  private enqueueReduce(name: string): Promise<void> {
    if (this.closed || !this.reduceHandler) {
      return Promise.resolve();
    }
    this.pendingReduceJobs++;
    const handler = this.reduceHandler;
    return this.enqueue(name, () => {
      this.pendingReduceJobs = Math.max(0, this.pendingReduceJobs - 1);
      return handler();
    });
  }

  ensureReduceScheduled(): void {
    if (this.closed || !this.reduceHandler) return;
    if (this.debounceTimer !== null || this.pendingReduceJobs > 0) return;
    this.scheduleReduce();
  }

  private flushScheduledReduce(): void {
    this.clearReduceTimers();
    if (this.closed || !this.reduceHandler) return;
    void this.enqueueReduce('reduce-debounced').catch(() => undefined);
  }

  private flushScheduledExternalNotify(): void {
    this.clearExternalTimers();
    if (this.closed || !this.externalNotifyHandler) return;
    const handler = this.externalNotifyHandler;
    void handler().catch((err) => {
      console.error('[aiJobQueue] external notify failed:', err);
    });
  }

  triggerReduceNow(): Promise<void> {
    this.clearReduceTimers();
    return this.enqueueReduce('reduce-immediate');
  }

  async drain(): Promise<void> {
    this.closed = true;
    this.clearPendingTimers();
    await this.tail;
  }
}
