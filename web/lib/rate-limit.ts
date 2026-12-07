import { NextResponse } from "next/server";
import { BoundedMap } from "@/lib/bounded-map";

const DEFAULT_MAX_RATE_LIMIT_KEYS = 10_000;

export type SlidingWindowRateLimiterOptions = {
  limit: number;
  windowMs: number;
  maxKeys?: number;
};

export type RateLimitDecision = {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: number;
};

/**
 * In-process sliding-window rate limiter backed by a bounded LRU map so a
 * flood of distinct keys cannot grow server memory without bound.
 */
export class SlidingWindowRateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly entries: BoundedMap<string, number[]>;

  constructor(options: SlidingWindowRateLimiterOptions) {
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.entries = new BoundedMap<string, number[]>(
      options.maxKeys ?? DEFAULT_MAX_RATE_LIMIT_KEYS,
    );
  }

  private pruneExpired(cutoff: number) {
    for (const [entryKey, timestamps] of this.entries) {
      const latest = timestamps[timestamps.length - 1];
      if (latest === undefined || latest <= cutoff) {
        this.entries.delete(entryKey);
      }
    }
  }

  check(key: string, now = Date.now()): RateLimitDecision {
    const cutoff = now - this.windowMs;
    const existing = this.entries.get(key) ?? [];
    const active = existing.filter((timestamp) => timestamp > cutoff);

    if (active.length >= this.limit) {
      this.entries.set(key, active);
      const oldest = active[0] ?? now;
      const resetAt = oldest + this.windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));

      return {
        allowed: false,
        limit: this.limit,
        remaining: 0,
        retryAfterSeconds,
        resetAt,
      };
    }

    if (
      !this.entries.has(key) &&
      this.entries.size >= this.entries.maxEntries
    ) {
      // Reclaim expired windows before LRU capacity eviction so active blocked
      // windows are not reset by stale entries.
      this.pruneExpired(cutoff);
    }

    active.push(now);
    this.entries.set(key, active);
    const oldest = active[0] ?? now;

    return {
      allowed: true,
      limit: this.limit,
      remaining: Math.max(0, this.limit - active.length),
      retryAfterSeconds: 0,
      resetAt: oldest + this.windowMs,
    };
  }

  reset() {
    this.entries.clear();
  }
}

export function createRateLimitResponse(decision: RateLimitDecision) {
  return NextResponse.json(
    {
      error: "RATE_LIMITED",
      retryAfterSeconds: decision.retryAfterSeconds,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(decision.retryAfterSeconds),
        "Cache-Control": "no-store",
      },
    },
  );
}

/** Generous enough for legitimate CLI parallel multi-batch syncs. */
export const INGEST_POST_RATE_LIMIT = {
  limit: 120,
  windowMs: 60_000,
} as const;

export const INGEST_DELETE_RATE_LIMIT = {
  limit: 30,
  windowMs: 60_000,
} as const;

export const USAGE_KEY_CREATE_RATE_LIMIT = {
  limit: 10,
  windowMs: 60_000,
} as const;

export const USAGE_SETTINGS_RATE_LIMIT = {
  limit: 60,
  windowMs: 60_000,
} as const;

export const USAGE_PREFERENCES_PATCH_RATE_LIMIT = {
  limit: 30,
  windowMs: 60_000,
} as const;

export const WECHAT_SHARE_TICKET_RATE_LIMIT = {
  limit: 20,
  windowMs: 60_000,
} as const;

export const AVATAR_UPLOAD_RATE_LIMIT = {
  limit: 20,
  windowMs: 60_000,
} as const;

export const ingestPostRateLimiter = new SlidingWindowRateLimiter(
  INGEST_POST_RATE_LIMIT,
);

export const ingestDeleteRateLimiter = new SlidingWindowRateLimiter(
  INGEST_DELETE_RATE_LIMIT,
);

export const usageKeyCreateRateLimiter = new SlidingWindowRateLimiter(
  USAGE_KEY_CREATE_RATE_LIMIT,
);

export const usageSettingsRateLimiter = new SlidingWindowRateLimiter(
  USAGE_SETTINGS_RATE_LIMIT,
);

export const usagePreferencesPatchRateLimiter = new SlidingWindowRateLimiter(
  USAGE_PREFERENCES_PATCH_RATE_LIMIT,
);

export const wechatShareTicketRateLimiter = new SlidingWindowRateLimiter(
  WECHAT_SHARE_TICKET_RATE_LIMIT,
);

export const avatarUploadRateLimiter = new SlidingWindowRateLimiter(
  AVATAR_UPLOAD_RATE_LIMIT,
);

/** Reset all route rate limiters (intended for isolated unit tests). */
export function resetRateLimiters() {
  ingestPostRateLimiter.reset();
  ingestDeleteRateLimiter.reset();
  usageKeyCreateRateLimiter.reset();
  usageSettingsRateLimiter.reset();
  usagePreferencesPatchRateLimiter.reset();
  wechatShareTicketRateLimiter.reset();
  avatarUploadRateLimiter.reset();
}
