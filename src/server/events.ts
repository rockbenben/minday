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
  private readonly listenersByUser = new Map<number, Set<AppEventListener>>();
  private readonly closeHooks = new Set<() => void>();

  emit(userId: number, type: AppEventType, detail?: Record<string, unknown>): void {
    const listeners = this.listenersByUser.get(userId);
    if (!listeners || listeners.size === 0) return;
    const evt: AppEvent = {
      id: ++this.seq,
      type,
      timestamp: new Date().toISOString(),
      ...(detail ? { detail } : {}),
    };
    for (const listener of listeners) {
      try {
        listener(evt);
      } catch {
        // Ignore disconnected listeners
      }
    }
  }

  emitAll(type: AppEventType, detail?: Record<string, unknown>): void {
    if (this.listenersByUser.size === 0) return;
    const evt: AppEvent = {
      id: ++this.seq,
      type,
      timestamp: new Date().toISOString(),
      ...(detail ? { detail } : {}),
    };
    for (const listeners of this.listenersByUser.values()) {
      for (const listener of listeners) {
        try {
          listener(evt);
        } catch {
          // Ignore disconnected listeners
        }
      }
    }
  }

  subscribe(userId: number, listener: AppEventListener): () => void {
    let set = this.listenersByUser.get(userId);
    if (!set) {
      set = new Set();
      this.listenersByUser.set(userId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listenersByUser.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listenersByUser.delete(userId);
      }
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
    this.listenersByUser.clear();
    for (const hook of hooks) {
      try {
        hook();
      } catch {
        // Ignore cleanup errors during shutdown
      }
    }
  }
}
