export const MAX_DAILY_ACTIVE_SECONDS = 24 * 60 * 60;

export type CrossDeviceSessionLike = {
  source?: string | null;
  sessionHash?: string | null;
  activeSeconds: number;
  totalTokens?: bigint | number | null;
  messageCount?: number | null;
  lastMessageAt?: Date | string | null;
};

export type CrossDeviceBucketLike = {
  deviceId?: string | null;
  source?: string | null;
  model?: string | null;
  bucketStart: Date | string;
  inputTokens: bigint | number;
  outputTokens: bigint | number;
  reasoningTokens?: bigint | number | null;
  cachedTokens: bigint | number;
  cacheCreationTokens?: bigint | number | null;
  totalTokens: bigint | number;
};

export type ActiveSpanSessionLike = {
  firstMessageAt: Date | string;
  lastMessageAt?: Date | string | null;
  activeSeconds: number;
};

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toTokenBigInt(value: bigint | number | null | undefined): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  return BigInt(0);
}

function isRicherSession(
  candidate: CrossDeviceSessionLike,
  existing: CrossDeviceSessionLike,
): boolean {
  const candTokens = toTokenBigInt(candidate.totalTokens);
  const existTokens = toTokenBigInt(existing.totalTokens);
  if (candTokens !== existTokens) {
    return candTokens > existTokens;
  }

  if (candidate.activeSeconds !== existing.activeSeconds) {
    return candidate.activeSeconds > existing.activeSeconds;
  }

  const candMsgs = candidate.messageCount ?? 0;
  const existMsgs = existing.messageCount ?? 0;
  if (candMsgs !== existMsgs) {
    return candMsgs > existMsgs;
  }

  const candLast = toTimestampMs(candidate.lastMessageAt) ?? -1;
  const existLast = toTimestampMs(existing.lastMessageAt) ?? -1;
  return candLast > existLast;
}

/**
 * Collapse duplicate `(source, sessionHash)` rows uploaded from multiple
 * devices for the same user, retaining the single richest copy.
 *
 * Rows without a non-empty `source` or `sessionHash` are preserved untouched.
 */
export function dedupeCrossDeviceSessions<T extends CrossDeviceSessionLike>(
  sessions: readonly T[],
): T[] {
  const result: T[] = [];
  const indexByKey = new Map<string, number>();

  for (const session of sessions) {
    const source = session.source?.trim();
    const sessionHash = session.sessionHash?.trim();
    if (!source || !sessionHash) {
      result.push(session);
      continue;
    }

    const key = `${source}\0${sessionHash}`;
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, result.length);
      result.push(session);
      continue;
    }

    if (isRicherSession(session, result[existingIndex])) {
      result[existingIndex] = session;
    }
  }

  return result;
}

/**
 * Collapse exact-duplicate usage buckets uploaded from multiple `deviceId`s for
 * the same user (for example, ephemeral containers or machine migrations
 * re-uploading the same local log directory under a new UUID).
 *
 * Rows from the same `deviceId` (e.g., two distinct projects with identical
 * small counts in the same 30-minute slot) are preserved by keeping the single
 * device with the highest multiplicity for each exact signature. Rows missing
 * `deviceId`, `source`, `model`, or a valid `bucketStart` are preserved
 * untouched.
 */
export function dedupeCrossDeviceBuckets<T extends CrossDeviceBucketLike>(
  buckets: readonly T[],
  onDuplicate?: (
    signature: string,
    deviceId: string,
    retainedDeviceId: string,
  ) => void,
): T[] {
  if (buckets.length <= 1) {
    return [...buckets];
  }

  const keys = new Array<string | null>(buckets.length).fill(null);
  const deviceIds = new Array<string | null>(buckets.length).fill(null);
  const countsBySig = new Map<string, Map<string, number>>();
  const winnerBySig = new Map<string, { deviceId: string; count: number }>();

  for (let i = 0; i < buckets.length; i += 1) {
    const bucket = buckets[i];
    const deviceId = bucket.deviceId?.trim();
    const source = bucket.source?.trim();
    const model = bucket.model?.trim();
    const startMs = toTimestampMs(bucket.bucketStart);
    if (!deviceId || !source || !model || startMs === null) {
      continue;
    }

    const sig = [
      source,
      model,
      String(startMs),
      toTokenBigInt(bucket.inputTokens).toString(),
      toTokenBigInt(bucket.outputTokens).toString(),
      toTokenBigInt(bucket.reasoningTokens).toString(),
      toTokenBigInt(bucket.cachedTokens).toString(),
      toTokenBigInt(bucket.cacheCreationTokens).toString(),
      toTokenBigInt(bucket.totalTokens).toString(),
    ].join("\0");

    keys[i] = sig;
    deviceIds[i] = deviceId;

    let perDevice = countsBySig.get(sig);
    if (!perDevice) {
      perDevice = new Map<string, number>();
      countsBySig.set(sig, perDevice);
    }
    const nextCount = (perDevice.get(deviceId) ?? 0) + 1;
    perDevice.set(deviceId, nextCount);

    const winner = winnerBySig.get(sig);
    if (!winner || nextCount > winner.count) {
      winnerBySig.set(sig, { deviceId, count: nextCount });
    }
  }

  const result: T[] = [];
  for (let i = 0; i < buckets.length; i += 1) {
    const sig = keys[i];
    if (sig === null) {
      result.push(buckets[i]);
      continue;
    }
    const winner = winnerBySig.get(sig);
    const deviceId = deviceIds[i];
    if (!winner || !deviceId || deviceId === winner.deviceId) {
      result.push(buckets[i]);
    } else {
      onDuplicate?.(sig, deviceId, winner.deviceId);
    }
  }

  return result;
}

/**
 * Merge overlapping concurrent sessions so parallel agent runs cannot produce
 * more active seconds than the wall-clock union of their intervals.
 *
 * Each overlapping cluster `[clusterStart, clusterEnd]` contributes
 * `min(sum(clampedActiveSeconds), clusterWallSpanSeconds)`. When `maxTotalSeconds`
 * is provided (e.g. `MAX_DAILY_ACTIVE_SECONDS = 86400`), the final total is
 * capped accordingly.
 */
export function computeMergedActiveSeconds(
  sessions: readonly ActiveSpanSessionLike[],
  maxTotalSeconds?: number,
): number {
  const intervals: Array<{
    startMs: number;
    endMs: number;
    activeSeconds: number;
  }> = [];

  for (const session of sessions) {
    const active = Math.max(0, Math.round(session.activeSeconds || 0));
    if (active === 0) {
      continue;
    }

    const startMs = toTimestampMs(session.firstMessageAt);
    if (startMs === null) {
      continue;
    }

    const parsedEnd = toTimestampMs(session.lastMessageAt);
    const endMs =
      parsedEnd !== null && parsedEnd >= startMs
        ? parsedEnd
        : startMs + active * 1000;
    const spanSec = Math.max(0, Math.ceil((endMs - startMs) / 1000));
    const clampedActive = Math.min(active, spanSec);
    if (clampedActive <= 0) {
      continue;
    }

    intervals.push({
      startMs,
      endMs: Math.max(endMs, startMs + clampedActive * 1000),
      activeSeconds: clampedActive,
    });
  }

  if (intervals.length === 0) {
    return 0;
  }

  intervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  let totalSeconds = 0;
  let clusterStartMs = intervals[0].startMs;
  let clusterEndMs = intervals[0].endMs;
  let clusterActiveSum = intervals[0].activeSeconds;

  const flushCluster = () => {
    const clusterSpanSec = Math.max(
      0,
      Math.ceil((clusterEndMs - clusterStartMs) / 1000),
    );
    totalSeconds += Math.min(clusterActiveSum, clusterSpanSec);
  };

  for (let i = 1; i < intervals.length; i++) {
    const item = intervals[i];
    if (item.startMs < clusterEndMs) {
      if (item.endMs > clusterEndMs) {
        clusterEndMs = item.endMs;
      }
      clusterActiveSum += item.activeSeconds;
    } else {
      flushCluster();
      clusterStartMs = item.startMs;
      clusterEndMs = item.endMs;
      clusterActiveSum = item.activeSeconds;
    }
  }
  flushCluster();

  return maxTotalSeconds !== undefined
    ? Math.min(totalSeconds, maxTotalSeconds)
    : totalSeconds;
}

export function computeDailyCappedActiveSeconds<
  T extends ActiveSpanSessionLike,
>(
  sessions: readonly T[],
  getDayKey: (firstMessageAt: Date | string) => string,
  maxDailySeconds = MAX_DAILY_ACTIVE_SECONDS,
): {
  byDay: Map<string, number>;
  totalSeconds: number;
} {
  const grouped = new Map<string, T[]>();

  for (const session of sessions) {
    const startMs = toTimestampMs(session.firstMessageAt);
    const key =
      startMs !== null ? getDayKey(session.firstMessageAt) : "__unknown__";
    const list = grouped.get(key);
    if (list) {
      list.push(session);
    } else {
      grouped.set(key, [session]);
    }
  }

  const byDay = new Map<string, number>();
  let totalSeconds = 0;

  for (const [key, daySessions] of grouped) {
    const merged = computeMergedActiveSeconds(daySessions, maxDailySeconds);
    byDay.set(key, merged);
    totalSeconds += merged;
  }

  return { byDay, totalSeconds };
}
