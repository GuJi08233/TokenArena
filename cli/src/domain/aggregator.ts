import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import { hasInvalidTokenCounts } from "./token-usage";
import type { TokenBucket, TokenUsageEntry } from "./types";

const rawEntriesCollectorStorage = new AsyncLocalStorage<TokenUsageEntry[]>();

/**
 * Runs an async parser operation while capturing all valid raw `TokenUsageEntry`
 * records passed through `aggregateToBuckets()` inside the current async scope.
 */
export async function withRawEntriesCollector<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; entries: TokenUsageEntry[] }> {
  const entries: TokenUsageEntry[] = [];
  const result = await rawEntriesCollectorStorage.run(entries, fn);
  return { result, entries };
}

const HALF_HOUR_MS = 30 * 60_000;

/**
 * Round a date down to the nearest UTC 30-minute bucket.
 *
 * Uses pure UTC epoch floor arithmetic so DST fall-back transitions never
 * shift buckets backward by an hour.
 */
export function roundToHalfHour(date: Date): Date {
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    return new Date(Number.NaN);
  }
  return new Date(Math.floor(ms / HALF_HOUR_MS) * HALF_HOUR_MS);
}

/**
 * Aggregate raw token usage entries into 30-minute buckets
 */
export function aggregateToBuckets(entries: TokenUsageEntry[]): TokenBucket[] {
  const map = new Map<string, TokenBucket>();
  const bucketStartCache = new Map<number, string>();
  const host = hostname().replace(/\.local$/, "");
  const collector = rawEntriesCollectorStorage.getStore();

  for (const e of entries) {
    if (hasInvalidTokenCounts(e)) {
      continue;
    }

    const ms = e.timestamp instanceof Date ? e.timestamp.getTime() : Number.NaN;
    if (!Number.isFinite(ms)) {
      continue;
    }

    if (collector) {
      collector.push(e);
    }

    const slot = Math.floor(ms / HALF_HOUR_MS);
    let bucketStart = bucketStartCache.get(slot);
    if (bucketStart === undefined) {
      bucketStart = new Date(slot * HALF_HOUR_MS).toISOString();
      bucketStartCache.set(slot, bucketStart);
    }
    const key = `${e.source}|${e.model}|${e.project}|${bucketStart}`;

    let b = map.get(key);
    if (!b) {
      b = {
        source: e.source,
        model: e.model,
        project: e.project,
        bucketStart,
        hostname: host,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0,
      };
      map.set(key, b);
    }

    const inputTokens = e.inputTokens || 0;
    const outputTokens = e.outputTokens || 0;
    const reasoningTokens = e.reasoningTokens || 0;
    const cachedTokens = e.cachedTokens || 0;
    const cacheCreationTokens = e.cacheCreationTokens ?? 0;

    b.inputTokens += inputTokens;
    b.outputTokens += outputTokens;
    b.reasoningTokens += reasoningTokens;
    b.cachedTokens += cachedTokens;
    b.cacheCreationTokens = (b.cacheCreationTokens ?? 0) + cacheCreationTokens;
    b.totalTokens +=
      inputTokens +
      outputTokens +
      reasoningTokens +
      cachedTokens +
      cacheCreationTokens;
  }

  return Array.from(map.values());
}

/**
 * Add hostname to buckets after privacy filtering
 */
export function addHostname(buckets: TokenBucket[]): void {
  const host = hostname().replace(/\.local$/, "");
  for (const b of buckets) {
    b.hostname = host;
  }
}
