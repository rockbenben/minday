export class AiJobQueue {
  private tail: Promise<void> = Promise.resolve();
  private activeCount = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private reduceHandler: (() => Promise<void>) | null = null;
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

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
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

  private flushScheduledReduce(): void {
    this.clearTimers();
    if (this.closed || !this.reduceHandler) return;
    const handler = this.reduceHandler;
    void this.enqueue('reduce-debounced', handler).catch(() => undefined);
  }

  triggerReduceNow(): Promise<void> {
    this.clearTimers();
    if (this.closed || !this.reduceHandler) {
      return Promise.resolve();
    }
    const handler = this.reduceHandler;
    return this.enqueue('reduce-immediate', handler);
  }

  async drain(): Promise<void> {
    this.closed = true;
    this.clearTimers();
    await this.tail;
  }
}
