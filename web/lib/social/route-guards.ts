import {
  isValidUsername,
  normalizeUsername,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
} from "@/lib/auth-username";
import { BoundedMap } from "@/lib/bounded-map";
import { SlidingWindowRateLimiter } from "@/lib/rate-limit";
import type { PublicBadgeState } from "./badges";

const MAX_RAW_USERNAME_LENGTH = 128;
const MAX_IP_KEY_LENGTH = 64;

const PUBLIC_SVG_CACHE_TTL_MS = 60_000;
const PUBLIC_SVG_CACHE_MAX_ENTRIES = 1024;

export const FOLLOW_MUTATION_RATE_LIMIT = {
  limit: 60,
  windowMs: 60_000,
} as const;

export const PUBLIC_SVG_IP_RATE_LIMIT = {
  limit: 60,
  windowMs: 60_000,
} as const;

export const PUBLIC_SVG_USERNAME_RATE_LIMIT = {
  limit: 120,
  windowMs: 60_000,
} as const;

/**
 * Strictly validate a route username before any database query runs.
 * Rejects overly long raw segments, usernames shorter than 3 or longer than
 * 30 characters, and characters outside `[a-zA-Z0-9_.]`.
 */
export function parseRouteUsername(raw: string): string | null {
  if (raw.length > MAX_RAW_USERNAME_LENGTH) {
    return null;
  }

  const normalized = normalizeUsername(raw);

  if (
    normalized.length < USERNAME_MIN_LENGTH ||
    normalized.length > USERNAME_MAX_LENGTH ||
    !isValidUsername(normalized)
  ) {
    return null;
  }

  return normalized;
}

/**
 * Extract a bounded client IP key from standard proxy headers with a stable
 * fallback so unauthenticated endpoints can enforce per-IP rate limits even
 * without reverse-proxy headers.
 */
export function extractClientIpKey(request: Request): string {
  const candidates = [
    request.headers.get("cf-connecting-ip"),
    request.headers.get("x-real-ip"),
    request.headers.get("x-forwarded-for")?.split(",", 1)[0],
  ];

  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      return trimmed.slice(0, MAX_IP_KEY_LENGTH);
    }
  }

  return "anonymous";
}

type BoundedTtlCacheEntry<T> = {
  value: T;
  expiresAt: number;
};

/**
 * Process-local bounded LRU TTL cache with single-flight promise deduplication.
 *
 * Keys must be canonical (ignoring cache-busting query params like `?cb=`) so
 * repeated requests for the same resource collapse to one load per TTL window.
 */
export function createBoundedTtlCache<T>(options: {
  maxEntries: number;
  ttlMs: number;
}) {
  const entries = new BoundedMap<string, BoundedTtlCacheEntry<T>>(
    options.maxEntries,
  );
  const pending = new Map<string, Promise<T>>();

  return {
    async getOrLoad(key: string, load: () => Promise<T>): Promise<T> {
      const now = Date.now();
      const cached = entries.get(key);

      if (cached) {
        if (cached.expiresAt > now) {
          return cached.value;
        }
        entries.delete(key);
      }

      const inflight = pending.get(key);
      if (inflight) {
        return inflight;
      }

      const promise = load()
        .then((value) => {
          entries.set(key, {
            value,
            expiresAt: Date.now() + options.ttlMs,
          });
          return value;
        })
        .finally(() => {
          pending.delete(key);
        });
      pending.set(key, promise);

      return promise;
    },
    clear() {
      entries.clear();
      pending.clear();
    },
  };
}

export const followMutationRateLimiter = new SlidingWindowRateLimiter(
  FOLLOW_MUTATION_RATE_LIMIT,
);

export const badgeIpRateLimiter = new SlidingWindowRateLimiter(
  PUBLIC_SVG_IP_RATE_LIMIT,
);

export const badgeUsernameRateLimiter = new SlidingWindowRateLimiter(
  PUBLIC_SVG_USERNAME_RATE_LIMIT,
);

export const activitySvgIpRateLimiter = new SlidingWindowRateLimiter(
  PUBLIC_SVG_IP_RATE_LIMIT,
);

export const activitySvgUsernameRateLimiter = new SlidingWindowRateLimiter(
  PUBLIC_SVG_USERNAME_RATE_LIMIT,
);

export const publicBadgeDataCache = createBoundedTtlCache<PublicBadgeState>({
  maxEntries: PUBLIC_SVG_CACHE_MAX_ENTRIES,
  ttlMs: PUBLIC_SVG_CACHE_TTL_MS,
});

export const activityHeatmapSvgCache = createBoundedTtlCache<string | null>({
  maxEntries: PUBLIC_SVG_CACHE_MAX_ENTRIES,
  ttlMs: PUBLIC_SVG_CACHE_TTL_MS,
});

/** Reset social route limiters and caches for isolated unit tests. */
export function resetSocialRouteGuards() {
  followMutationRateLimiter.reset();
  badgeIpRateLimiter.reset();
  badgeUsernameRateLimiter.reset();
  activitySvgIpRateLimiter.reset();
  activitySvgUsernameRateLimiter.reset();
  publicBadgeDataCache.clear();
  activityHeatmapSvgCache.clear();
}
