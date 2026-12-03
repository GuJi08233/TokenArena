import { hostname } from "node:os";
import { hasInvalidTokenCounts } from "./token-usage";
import type { TokenBucket, TokenUsageEntry } from "./types";

/**
 * Round a date down to the nearest 30-minute bucket
 */
export function roundToHalfHour(date: Date): Date {
  const d = new Date(date);
  d.setMinutes(d.getMinutes() < 30 ? 0 : 30, 0, 0);
  return d;
}

/** 15-minute UTC window: every IANA timezone offset is a multiple of 15 min. */
const QUARTER_HOUR_MS = 15 * 60_000;

/**
 * Aggregate raw token usage entries into 30-minute buckets
 */
export function aggregateToBuckets(entries: TokenUsageEntry[]): TokenBucket[] {
  const map = new Map<string, TokenBucket>();
  const bucketStartCache = new Map<number, string>();
  const host = hostname().replace(/\.local$/, "");

  for (const e of entries) {
    if (hasInvalidTokenCounts(e)) {
      continue;
    }

    const ms = e.timestamp.getTime();
    const slot = Math.floor(ms / QUARTER_HOUR_MS);
    let bucketStart = bucketStartCache.get(slot);
    if (bucketStart === undefined) {
      bucketStart = roundToHalfHour(e.timestamp).toISOString();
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
