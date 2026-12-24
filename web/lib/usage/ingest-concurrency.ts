/**
 * In-process concurrency and backpressure gate for `POST /api/usage/ingest`.
 *
 * Bounds how many ingest payloads may buffer JSON and execute Postgres
 * transactions at once across the VPS:
 * - At most `INGEST_MAX_CONCURRENT_PER_USER` (1) active ingest per user, so
 *   concurrent uploads from older clients never waste DB pool connections
 *   waiting on the user's Postgres advisory lock.
 * - At most `INGEST_MAX_CONCURRENT_GLOBAL` (4) active ingests across all users,
 *   leaving spare connections in the default 10-connection Postgres pool for
 *   dashboard, leaderboard, and auth reads.
 * - Bounded FIFO wait queue (`INGEST_MAX_QUEUED_GLOBAL`) so extreme spikes
 *   shed excess load with 503 + `Retry-After` before buffering request bodies.
 */
export const INGEST_MAX_CONCURRENT_GLOBAL = 4;
export const INGEST_MAX_CONCURRENT_PER_USER = 1;
export const INGEST_MAX_QUEUED_GLOBAL = 120;
export const INGEST_OVERLOADED_RETRY_AFTER_SECONDS = 2;

export type IngestConcurrencyGateOptions = {
  maxConcurrentGlobal?: number;
  maxConcurrentPerUser?: number;
  maxQueuedGlobal?: number;
};

export type IngestSlotResult =
  | { acquired: true; release: () => void }
  | { acquired: false; reason: "overloaded" | "aborted" };

type Waiter = {
  userId: string;
  resolve: (result: IngestSlotResult) => void;
  cleanup: () => void;
};

export class IngestConcurrencyGate {
  readonly maxConcurrentGlobal: number;
  readonly maxConcurrentPerUser: number;
  readonly maxQueuedGlobal: number;

  private activeGlobal = 0;
  private readonly activeByUser = new Map<string, number>();
  private readonly waitQueue: Waiter[] = [];

  constructor(options: IngestConcurrencyGateOptions = {}) {
    this.maxConcurrentGlobal =
      options.maxConcurrentGlobal ?? INGEST_MAX_CONCURRENT_GLOBAL;
    this.maxConcurrentPerUser =
      options.maxConcurrentPerUser ?? INGEST_MAX_CONCURRENT_PER_USER;
    this.maxQueuedGlobal = options.maxQueuedGlobal ?? INGEST_MAX_QUEUED_GLOBAL;
  }

  private canRun(userId: string): boolean {
    if (this.activeGlobal >= this.maxConcurrentGlobal) {
      return false;
    }
    return (this.activeByUser.get(userId) ?? 0) < this.maxConcurrentPerUser;
  }

  private takeSlot(userId: string): () => void {
    this.activeGlobal += 1;
    this.activeByUser.set(userId, (this.activeByUser.get(userId) ?? 0) + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;

      this.activeGlobal = Math.max(0, this.activeGlobal - 1);
      const userActive = (this.activeByUser.get(userId) ?? 1) - 1;
      if (userActive <= 0) {
        this.activeByUser.delete(userId);
      } else {
        this.activeByUser.set(userId, userActive);
      }

      this.drain();
    };
  }

  private drain(): void {
    while (
      this.activeGlobal < this.maxConcurrentGlobal &&
      this.waitQueue.length > 0
    ) {
      const nextIdx = this.waitQueue.findIndex((waiter) =>
        this.canRun(waiter.userId),
      );
      if (nextIdx === -1) {
        break;
      }

      const [waiter] = this.waitQueue.splice(nextIdx, 1);
      if (!waiter) {
        break;
      }
      waiter.cleanup();
      waiter.resolve({
        acquired: true,
        release: this.takeSlot(waiter.userId),
      });
    }
  }

  acquire(userId: string, signal?: AbortSignal): Promise<IngestSlotResult> {
    if (signal?.aborted) {
      return Promise.resolve({ acquired: false, reason: "aborted" });
    }

    if (this.canRun(userId)) {
      return Promise.resolve({
        acquired: true,
        release: this.takeSlot(userId),
      });
    }

    if (this.waitQueue.length >= this.maxQueuedGlobal) {
      return Promise.resolve({ acquired: false, reason: "overloaded" });
    }

    return new Promise<IngestSlotResult>((resolve) => {
      const onAbort = () => {
        const idx = this.waitQueue.indexOf(waiter);
        if (idx !== -1) {
          this.waitQueue.splice(idx, 1);
        }
        waiter.cleanup();
        resolve({ acquired: false, reason: "aborted" });
      };

      const waiter: Waiter = {
        userId,
        resolve,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waitQueue.push(waiter);
    });
  }

  getStats() {
    return {
      activeGlobal: this.activeGlobal,
      activeUsers: this.activeByUser.size,
      queued: this.waitQueue.length,
    };
  }

  reset(): void {
    for (const waiter of this.waitQueue.splice(0)) {
      waiter.cleanup();
      waiter.resolve({ acquired: false, reason: "aborted" });
    }
    this.activeGlobal = 0;
    this.activeByUser.clear();
  }
}

export const ingestConcurrencyGate = new IngestConcurrencyGate();

/** Reset the shared ingest concurrency gate (intended for isolated unit tests). */
export function resetIngestConcurrencyGate(): void {
  ingestConcurrencyGate.reset();
}
