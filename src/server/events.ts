export type AppEventType = 'dashboard' | 'logs' | 'reviews' | 'jobs' | 'settings';

export interface AppEvent {
  id: number;
  type: AppEventType;
  timestamp: string;
  detail?: Record<string, unknown>;
}

export type AppEventListener = (event: AppEvent) => void;

export class EventHub {
  private seq = 0;
  private readonly listeners = new Set<AppEventListener>();
  private readonly closeHooks = new Set<() => void>();

  emit(type: AppEventType, detail?: Record<string, unknown>): void {
    const evt: AppEvent = {
      id: ++this.seq,
      type,
      timestamp: new Date().toISOString(),
      ...(detail ? { detail } : {}),
    };
    for (const listener of this.listeners) {
      try {
        listener(evt);
      } catch {
        // Ignore disconnected listeners
      }
    }
  }

  subscribe(listener: AppEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  registerCloseHook(fn: () => void): () => void {
    this.closeHooks.add(fn);
    return () => {
      this.closeHooks.delete(fn);
    };
  }

  closeAll(): void {
    const hooks = [...this.closeHooks];
    this.closeHooks.clear();
    this.listeners.clear();
    for (const hook of hooks) {
      try {
        hook();
      } catch {
        // Ignore cleanup errors during shutdown
      }
    }
  }
}
