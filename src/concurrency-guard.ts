/**
 * Global + per-user semaphore with a bounded, cancellable queue.
 *
 * - Per-user full  → immediate rejection.
 * - Global full    → queued with position; caller sees "N ahead of you".
 * - Queue overflow → immediate rejection.
 * - Abort while queued → entry removed, semaphores released, no stale work.
 */
class Semaphore {
  private slots: number;
  constructor(private limit: number) {
    this.slots = limit;
  }
  tryAcquire(): boolean {
    if (this.slots > 0) {
      this.slots--;
      return true;
    }
    return false;
  }
  release() {
    if (this.slots < this.limit) this.slots++;
  }
}

interface QueueEntry {
  /** resolve(true) = global slot granted; resolve(false) = cancelled */
  resolve: (granted: boolean) => void;
  cancelled: boolean;
}

export type RunOutcome<T> =
  | { result: T; rejected?: undefined; queued?: undefined }
  | { rejected: 'user' | 'overflow' | 'cancelled'; queued?: undefined }
  | { result: T; queued: number; rejected?: undefined };

export class ConcurrencyGuard {
  private global: Semaphore;
  private perUser = new Map<string, Semaphore>();
  private queue: QueueEntry[] = [];
  private maxQueue: number;

  constructor(globalLimit: number, private userLimit: number, maxQueue = 100) {
    this.global = new Semaphore(globalLimit);
    this.maxQueue = maxQueue;
  }

  private userSem(userId: string): Semaphore {
    let s = this.perUser.get(userId);
    if (!s) {
      s = new Semaphore(this.userLimit);
      this.perUser.set(userId, s);
    }
    return s;
  }

  /** Number of requests currently waiting in the global queue. */
  get pending(): number {
    return this.queue.length;
  }

  /**
   * Run fn inside both semaphores.
   *
   * - Per-user full → { rejected: 'user' }
   * - Global full + queue overflow → { rejected: 'overflow' }
   * - Cancelled while queued → { rejected: 'cancelled' }
   * - Global full + queue space → awaits slot, returns { result, queued: N }
   * - Slot available → { result }
   *
   * The user semaphore is held while queued to prevent the same user from
   * stacking multiple queue entries.
   *
   * `signal` allows the caller to cancel a queued entry. The entry is removed
   * from the queue and semaphores are released without executing fn.
   */
  async tryRun<T>(
    userId: string,
    fn: () => Promise<T>,
    onQueued?: (position: number) => void,
    signal?: AbortSignal,
  ): Promise<RunOutcome<T>> {
    const u = this.userSem(userId);
    if (!u.tryAcquire()) return { rejected: 'user' };

    if (this.global.tryAcquire()) {
      // Fast path: slot available
      try {
        const result = await fn();
        return { result };
      } finally {
        this.global.release();
        u.release();
        this.drain();
      }
    }

    // Global full — try to queue (user sem stays held)
    if (this.queue.length >= this.maxQueue) {
      u.release();
      return { rejected: 'overflow' };
    }

    const position = this.queue.length + 1;
    try { onQueued?.(position); } catch { /* caller error must not break queue */ }

    const entry: QueueEntry = { resolve: () => {}, cancelled: false };
    let settled = false; // true once drain() has granted the global slot

    // Cancel handler: remove from queue, release user sem, wake awaiter.
    // If drain() already granted (settled=true), do NOT release user sem
    // — the continuation owns it and will release in its finally block.
    const onAbort = () => {
      entry.cancelled = true;
      const idx = this.queue.indexOf(entry);
      if (idx >= 0) this.queue.splice(idx, 1);
      if (!settled) {
        u.release();
        entry.resolve(false);
      }
      // If settled, the promise already resolved true and the continuation
      // will check abort.signal.aborted inside fn(), then release in finally.
    };
    if (signal?.aborted) {
      u.release();
      return { rejected: 'cancelled' };
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    let granted: boolean;
    try {
      granted = await new Promise<boolean>((resolve) => {
        entry.resolve = (g: boolean) => { if (g) settled = true; resolve(g); };
        this.queue.push(entry);
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }

    if (!granted) {
      // Aborted while queued — user sem already released by onAbort
      return { rejected: 'cancelled' };
    }

    // We have global slot (from drain) + user slot (held since entry)
    try {
      const result = await fn();
      return { result, queued: position };
    } finally {
      this.global.release();
      u.release();
      this.drain();
    }
  }

  /** Wake the next live queued entry if a global slot is free. */
  private drain() {
    while (this.queue.length > 0) {
      if (!this.global.tryAcquire()) break;
      const next = this.queue.shift()!;
      if (next.cancelled) {
        this.global.release(); // skip stale entry
        continue;
      }
      next.resolve(true);
      break;
    }
  }
}
