import "server-only";

import { getPricingCatalog } from "@/lib/pricing/catalog";
import {
  estimateCostUsd,
  resolveOfficialPricingMatch,
  resolveOfficialPricingProvider,
} from "@/lib/pricing/resolve";
import { prisma } from "@/lib/prisma";
import { tokenCountToNumber } from "@/lib/token-counts";
import {
  getPreviousRange,
  getZonedWeekdayHour,
  groupByHourOrDay,
  listRangeBuckets,
} from "./date-range";
import { formatDateInput } from "./format";
import {
  computeDailyCappedActiveSeconds,
  computeMergedActiveSeconds,
  dedupeCrossDeviceSessions,
  MAX_DAILY_ACTIVE_SECONDS,
} from "./session-metrics";
import {
  getUsageSourceFilter,
  getUsageSourceLabel,
  normalizeUsageSource,
} from "./sources";
import type {
  ActivityTrendPoint,
  BreakdownRow,
  DashboardRange,
  DimensionTrendData,
  DimensionTrendPoint,
  DimensionTrendSeries,
  DimensionTrendValue,
  FilterOption,
  HourlyActivityHeatmapCell,
  ModelPricingRow,
  TokenTrendPoint,
  UsageBreakdowns,
  UsageFilterOptions,
  UsageFilters,
  UsageMetricTotals,
  UsageOverviewMetrics,
  UsagePricingSummary,
  UsageSessionRow,
} from "./types";

const USAGE_READ_PAGE_SIZE = 1_000;
/**
 * Ceiling on rows a single dashboard read may pull into memory.
 *
 * The range is already capped (see `MAX_CUSTOM_RANGE_DAYS`), but a heavy account
 * can still exceed that within the window, and every row here is summed
 * in-process. Dashboard callers display a partial-data warning when this limit
 * is reached. Other callers fail rather than return totals that look complete.
 */
export const USAGE_READ_MAX_ROWS = 200_000;

export async function loadUsagePages<
  T extends { id: string },
  TCursor = string,
>(
  fetchPage: (cursor?: TCursor) => Promise<T[]>,
  onTruncated?: () => void,
  options?: {
    getCursor?: (row: T) => TCursor;
    isSameCursor?: (left: TCursor, right: TCursor) => boolean;
  },
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: TCursor | undefined;
  const getCursor =
    options?.getCursor ?? ((row: T) => row.id as unknown as TCursor);
  const isSameCursor =
    options?.isSameCursor ??
    ((left: TCursor, right: TCursor) => left === right);

  while (true) {
    const page = await fetchPage(cursor);
    rows.push(...page);
    // Read one page past the cap so exactly MAX_ROWS records remain complete.
    if (rows.length > USAGE_READ_MAX_ROWS) {
      if (!onTruncated) {
        throw new Error(
          `Usage range exceeds the ${USAGE_READ_MAX_ROWS}-row read limit; narrow the range or filters.`,
        );
      }
      onTruncated();
      return rows.slice(0, USAGE_READ_MAX_ROWS);
    }
    if (page.length < USAGE_READ_PAGE_SIZE) return rows;
    const lastRow = page.at(-1);
    if (!lastRow) return rows;
    const nextCursor = getCursor(lastRow);
    if (
      !nextCursor ||
      (cursor !== undefined && isSameCursor(nextCursor, cursor))
    ) {
      throw new Error("Usage pagination did not advance");
    }
    cursor = nextCursor;
  }
}
const DASHBOARD_SESSION_PAGE_SIZE = 50;

type UsageQueryInput = {
  userId: string;
  range: DashboardRange;
  filters: UsageFilters;
};

type TimestampIdCursor = {
  timestamp: Date;
  id: string;
};

function isSameTimestampIdCursor(
  left: TimestampIdCursor,
  right: TimestampIdCursor,
) {
  return (
    left.id === right.id &&
    left.timestamp.getTime() === right.timestamp.getTime()
  );
}

function toPrismaStringFilter(
  values?: readonly string[],
): string | { in: string[] } | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }

  return values.length === 1 ? values[0] : { in: [...values] };
}

function applyBucketFilters<T extends Record<string, unknown>>(
  input: T,
  filters: UsageFilters,
) {
  const apiKeyFilter = toPrismaStringFilter(filters.apiKeyId);
  const deviceFilter = toPrismaStringFilter(filters.deviceId);
  const modelFilter = toPrismaStringFilter(filters.model);
  const projectFilter = toPrismaStringFilter(filters.projectKey);

  return {
    ...input,
    ...(apiKeyFilter ? { apiKeyId: apiKeyFilter } : {}),
    ...(deviceFilter ? { deviceId: deviceFilter } : {}),
    ...(filters.source?.length
      ? { source: getUsageSourceFilter(filters.source) }
      : {}),
    ...(modelFilter ? { model: modelFilter } : {}),
    ...(projectFilter ? { projectKey: projectFilter } : {}),
  };
}

function applySessionFilters<T extends Record<string, unknown>>(
  input: T,
  filters: UsageFilters,
) {
  const apiKeyFilter = toPrismaStringFilter(filters.apiKeyId);
  const deviceFilter = toPrismaStringFilter(filters.deviceId);
  const modelFilter = toPrismaStringFilter(filters.model);
  const projectFilter = toPrismaStringFilter(filters.projectKey);

  return {
    ...input,
    ...(apiKeyFilter ? { apiKeyId: apiKeyFilter } : {}),
    ...(deviceFilter ? { deviceId: deviceFilter } : {}),
    ...(filters.source?.length
      ? { source: getUsageSourceFilter(filters.source) }
      : {}),
    ...(modelFilter ? { primaryModel: modelFilter } : {}),
    ...(projectFilter ? { projectKey: projectFilter } : {}),
  };
}

async function loadBuckets(
  input: {
    userId: string;
    range: DashboardRange;
    filters: UsageFilters;
  },
  onTruncated?: () => void,
) {
  const rows = await loadUsagePages<
    {
      id: string;
      deviceId: string;
      source: string;
      model: string;
      projectKey: string;
      projectLabel: string;
      bucketStart: Date;
      totalTokens: bigint;
      inputTokens: bigint;
      outputTokens: bigint;
      reasoningTokens: bigint;
      cachedTokens: bigint;
      cacheCreationTokens: bigint;
    },
    TimestampIdCursor
  >(
    (cursor) => {
      const baseWhere = applyBucketFilters(
        {
          userId: input.userId,
          bucketStart: {
            gte: cursor ? cursor.timestamp : input.range.from,
            lte: input.range.to,
          },
        },
        input.filters,
      );

      return prisma.usageBucket.findMany({
        where: cursor
          ? {
              ...baseWhere,
              OR: [
                { bucketStart: { gt: cursor.timestamp } },
                { bucketStart: cursor.timestamp, id: { gt: cursor.id } },
              ],
            }
          : baseWhere,
        select: {
          id: true,
          deviceId: true,
          source: true,
          model: true,
          projectKey: true,
          projectLabel: true,
          bucketStart: true,
          totalTokens: true,
          inputTokens: true,
          outputTokens: true,
          reasoningTokens: true,
          cachedTokens: true,
          cacheCreationTokens: true,
        },
        orderBy: [{ bucketStart: "asc" }, { id: "asc" }],
        take: USAGE_READ_PAGE_SIZE,
      });
    },
    onTruncated,
    {
      getCursor: (row) => ({ timestamp: row.bucketStart, id: row.id }),
      isSameCursor: isSameTimestampIdCursor,
    },
  );

  return rows.map((bucket) => ({
    ...bucket,
    totalTokens: tokenCountToNumber(bucket.totalTokens),
    inputTokens: tokenCountToNumber(bucket.inputTokens),
    outputTokens: tokenCountToNumber(bucket.outputTokens),
    reasoningTokens: tokenCountToNumber(bucket.reasoningTokens),
    cachedTokens: tokenCountToNumber(bucket.cachedTokens),
    cacheCreationTokens: tokenCountToNumber(bucket.cacheCreationTokens),
  }));
}

async function loadSessions(
  input: {
    userId: string;
    range: DashboardRange;
    filters: UsageFilters;
  },
  onTruncated?: () => void,
) {
  return loadUsagePages<
    {
      id: string;
      deviceId: string;
      source: string;
      sessionHash?: string;
      projectKey: string;
      projectLabel: string;
      firstMessageAt: Date;
      lastMessageAt?: Date;
      durationSeconds: number;
      activeSeconds: number;
      totalTokens: bigint;
      messageCount: number;
      userMessageCount: number;
    },
    TimestampIdCursor
  >(
    (cursor) => {
      const baseWhere = applySessionFilters(
        {
          userId: input.userId,
          firstMessageAt: {
            gte: cursor ? cursor.timestamp : input.range.from,
            lte: input.range.to,
          },
        },
        input.filters,
      );

      return prisma.usageSession.findMany({
        where: cursor
          ? {
              ...baseWhere,
              OR: [
                { firstMessageAt: { gt: cursor.timestamp } },
                { firstMessageAt: cursor.timestamp, id: { gt: cursor.id } },
              ],
            }
          : baseWhere,
        select: {
          id: true,
          deviceId: true,
          source: true,
          sessionHash: true,
          projectKey: true,
          projectLabel: true,
          firstMessageAt: true,
          lastMessageAt: true,
          durationSeconds: true,
          activeSeconds: true,
          totalTokens: true,
          messageCount: true,
          userMessageCount: true,
        },
        orderBy: [{ firstMessageAt: "asc" }, { id: "asc" }],
        take: USAGE_READ_PAGE_SIZE,
      });
    },
    onTruncated,
    {
      getCursor: (row) => ({ timestamp: row.firstMessageAt, id: row.id }),
      isSameCursor: isSameTimestampIdCursor,
    },
  );
}

const SESSION_DISPLAY_SELECT = {
  id: true,
  sessionHash: true,
  source: true,
  projectKey: true,
  projectLabel: true,
  deviceId: true,
  firstMessageAt: true,
  lastMessageAt: true,
  durationSeconds: true,
  activeSeconds: true,
  inputTokens: true,
  outputTokens: true,
  reasoningTokens: true,
  cachedTokens: true,
  cacheCreationTokens: true,
  totalTokens: true,
  primaryModel: true,
  estimatedCostUsd: true,
  messageCount: true,
  userMessageCount: true,
} as const;

async function loadDetailedSessions(
  input: UsageQueryInput,
  onTruncated?: () => void,
) {
  return loadUsagePages<UsageSessionDisplayRecord, TimestampIdCursor>(
    (cursor) => {
      const baseWhere = applySessionFilters(
        {
          userId: input.userId,
          firstMessageAt: {
            gte: cursor ? cursor.timestamp : input.range.from,
            lte: input.range.to,
          },
        },
        input.filters,
      );

      return prisma.usageSession.findMany({
        where: cursor
          ? {
              ...baseWhere,
              OR: [
                { firstMessageAt: { gt: cursor.timestamp } },
                { firstMessageAt: cursor.timestamp, id: { gt: cursor.id } },
              ],
            }
          : baseWhere,
        select: SESSION_DISPLAY_SELECT,
        orderBy: [{ firstMessageAt: "asc" }, { id: "asc" }],
        take: USAGE_READ_PAGE_SIZE,
      });
    },
    onTruncated,
    {
      getCursor: (row) => ({ timestamp: row.firstMessageAt, id: row.id }),
      isSameCursor: isSameTimestampIdCursor,
    },
  );
}

async function loadRecentSessions(input: UsageQueryInput) {
  return prisma.usageSession.findMany({
    where: applySessionFilters(
      {
        userId: input.userId,
        firstMessageAt: {
          gte: input.range.from,
          lte: input.range.to,
        },
        // Exclude empty 0-token sessions (e.g. failed/cancelled chats) from the
        // session detail list without altering overall session/duration KPIs.
        totalTokens: {
          gt: 0,
        },
      },
      input.filters,
    ),
    orderBy: [{ firstMessageAt: "desc" }, { lastMessageAt: "desc" }],
    take: DASHBOARD_SESSION_PAGE_SIZE,
    select: SESSION_DISPLAY_SELECT,
  });
}

type UsageBucketRecord = Awaited<ReturnType<typeof loadBuckets>>[number];
type UsageSessionRecord = Awaited<ReturnType<typeof loadSessions>>[number];

function estimateBucketCostUsd(
  bucket: Pick<
    UsageBucketRecord,
    | "model"
    | "inputTokens"
    | "outputTokens"
    | "reasoningTokens"
    | "cachedTokens"
    | "cacheCreationTokens"
  >,
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
) {
  const match = resolveOfficialPricingMatch(catalog, bucket.model);
  const estimate = estimateCostUsd(
    {
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      reasoningTokens: bucket.reasoningTokens,
      cachedTokens: bucket.cachedTokens,
      cacheCreationTokens: bucket.cacheCreationTokens ?? 0,
    },
    match?.cost,
  );

  return estimate?.totalUsd ?? 0;
}

function emptyTotals(): UsageMetricTotals {
  return {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    activeSeconds: 0,
    totalSeconds: 0,
    sessions: 0,
    messages: 0,
    userMessages: 0,
  };
}

function summarizeTotals(input: {
  buckets: UsageBucketRecord[];
  sessions: UsageSessionRecord[];
  timezone?: string;
}): UsageMetricTotals {
  const totals = emptyTotals();

  for (const bucket of input.buckets) {
    totals.totalTokens += bucket.totalTokens;
    totals.inputTokens += bucket.inputTokens;
    totals.outputTokens += bucket.outputTokens;
    totals.reasoningTokens += bucket.reasoningTokens;
    totals.cachedTokens += bucket.cachedTokens;
    totals.cacheCreationTokens += bucket.cacheCreationTokens ?? 0;
  }

  const dedupedSessions = dedupeCrossDeviceSessions(input.sessions);
  totals.sessions = dedupedSessions.length;

  const tz = input.timezone ?? "UTC";
  totals.activeSeconds = computeDailyCappedActiveSeconds(
    dedupedSessions,
    (ts) => formatDateInput(ts, tz),
  ).totalSeconds;

  for (const session of dedupedSessions) {
    totals.totalSeconds += session.durationSeconds;
    totals.messages += session.messageCount;
    totals.userMessages += session.userMessageCount;
  }

  return totals;
}

function toOverview(
  current: UsageMetricTotals,
  previous: UsageMetricTotals,
): UsageOverviewMetrics {
  return {
    totalTokens: {
      current: current.totalTokens,
      previous: previous.totalTokens,
      delta: current.totalTokens - previous.totalTokens,
    },
    inputTokens: {
      current: current.inputTokens,
      previous: previous.inputTokens,
      delta: current.inputTokens - previous.inputTokens,
    },
    outputTokens: {
      current: current.outputTokens,
      previous: previous.outputTokens,
      delta: current.outputTokens - previous.outputTokens,
    },
    reasoningTokens: {
      current: current.reasoningTokens,
      previous: previous.reasoningTokens,
      delta: current.reasoningTokens - previous.reasoningTokens,
    },
    cachedTokens: {
      current: current.cachedTokens,
      previous: previous.cachedTokens,
      delta: current.cachedTokens - previous.cachedTokens,
    },
    cacheCreationTokens: {
      current: current.cacheCreationTokens,
      previous: previous.cacheCreationTokens,
      delta: current.cacheCreationTokens - previous.cacheCreationTokens,
    },
    activeSeconds: {
      current: current.activeSeconds,
      previous: previous.activeSeconds,
      delta: current.activeSeconds - previous.activeSeconds,
    },
    totalSeconds: {
      current: current.totalSeconds,
      previous: previous.totalSeconds,
      delta: current.totalSeconds - previous.totalSeconds,
    },
    sessions: {
      current: current.sessions,
      previous: previous.sessions,
      delta: current.sessions - previous.sessions,
    },
    messages: {
      current: current.messages,
      previous: previous.messages,
      delta: current.messages - previous.messages,
    },
    userMessages: {
      current: current.userMessages,
      previous: previous.userMessages,
      delta: current.userMessages - previous.userMessages,
    },
  };
}

export async function getOverviewMetrics(input: {
  userId: string;
  range: DashboardRange;
  filters: UsageFilters;
}) {
  const previousRange = getPreviousRange(input.range);
  const [currentBuckets, currentSessions, previousBuckets, previousSessions] =
    await Promise.all([
      loadBuckets(input),
      loadSessions(input),
      loadBuckets({ ...input, range: previousRange }),
      loadSessions({ ...input, range: previousRange }),
    ]);

  return buildOverviewMetrics({
    currentBuckets,
    currentSessions,
    previousBuckets,
    previousSessions,
    timezone: input.range.timezone,
  });
}

function buildOverviewMetrics(input: {
  currentBuckets: UsageBucketRecord[];
  currentSessions: UsageSessionRecord[];
  previousBuckets: UsageBucketRecord[];
  previousSessions: UsageSessionRecord[];
  timezone?: string;
}) {
  return toOverview(
    summarizeTotals({
      buckets: input.currentBuckets,
      sessions: input.currentSessions,
      timezone: input.timezone,
    }),
    summarizeTotals({
      buckets: input.previousBuckets,
      sessions: input.previousSessions,
      timezone: input.timezone,
    }),
  );
}

export async function getTokenTrend(input: UsageQueryInput) {
  const [catalog, buckets, sessions] = await Promise.all([
    getPricingCatalog(),
    loadBuckets(input),
    loadSessions(input),
  ]);

  return buildTokenTrend(input, catalog, buckets, sessions);
}

function buildTokenTrend(
  input: UsageQueryInput,
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
  buckets: UsageBucketRecord[],
  sessions: UsageSessionRecord[],
) {
  const seeded = new Map<string, TokenTrendPoint>(
    listRangeBuckets(input.range).map((bucket) => [
      bucket.key,
      {
        label: bucket.label,
        start: bucket.start.toISOString(),
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        estimatedCostUsd: 0,
        totalSeconds: 0,
      },
    ]),
  );

  for (const bucket of buckets) {
    const key = groupByHourOrDay(input.range, bucket.bucketStart);
    const point = seeded.get(key);

    if (!point) {
      continue;
    }

    point.totalTokens += bucket.totalTokens;
    point.inputTokens += bucket.inputTokens;
    point.outputTokens += bucket.outputTokens;
    point.reasoningTokens += bucket.reasoningTokens;
    point.cachedTokens += bucket.cachedTokens;
    point.cacheCreationTokens += bucket.cacheCreationTokens ?? 0;
    point.estimatedCostUsd += estimateBucketCostUsd(bucket, catalog);
  }

  for (const session of sessions) {
    const key = groupByHourOrDay(input.range, session.firstMessageAt);
    const point = seeded.get(key);

    if (!point) {
      continue;
    }

    point.totalSeconds += session.durationSeconds;
  }

  return Array.from(seeded.values());
}

function buildDimensionTrend(input: {
  range: DashboardRange;
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>;
  buckets: UsageBucketRecord[];
  sessions?: UsageSessionRecord[];
  getBucketDimension: (bucket: UsageBucketRecord) => {
    key: string;
    label: string;
  };
  getSessionDimension?: (session: UsageSessionRecord) => {
    key: string;
    label: string;
  };
}): DimensionTrendData {
  type SeededDimensionPoint = {
    label: string;
    start: string;
    totalTokens: number;
    estimatedCostUsd: number;
    totalSeconds: number;
    byKey: Map<string, DimensionTrendValue>;
  };

  const seeded = new Map<string, SeededDimensionPoint>(
    listRangeBuckets(input.range).map((bucket) => [
      bucket.key,
      {
        label: bucket.label,
        start: bucket.start.toISOString(),
        totalTokens: 0,
        estimatedCostUsd: 0,
        totalSeconds: 0,
        byKey: new Map<string, DimensionTrendValue>(),
      },
    ]),
  );
  const seriesMap = new Map<string, DimensionTrendSeries>();

  const ensureSeries = (key: string, label: string) => {
    let entry = seriesMap.get(key);
    if (!entry) {
      entry = {
        key,
        label,
        totalTokens: 0,
        estimatedCostUsd: 0,
        totalSeconds: 0,
      };
      seriesMap.set(key, entry);
    }
    return entry;
  };

  const ensurePointEntry = (point: SeededDimensionPoint, key: string) => {
    let entry = point.byKey.get(key);
    if (!entry) {
      entry = {
        totalTokens: 0,
        estimatedCostUsd: 0,
        totalSeconds: 0,
      };
      point.byKey.set(key, entry);
    }
    return entry;
  };

  for (const bucket of input.buckets) {
    const timeKey = groupByHourOrDay(input.range, bucket.bucketStart);
    const point = seeded.get(timeKey);
    if (!point) {
      continue;
    }

    const dimension = input.getBucketDimension(bucket);
    const key = dimension.key || "unknown";
    const label = dimension.label || "unknown";

    const cost = estimateBucketCostUsd(bucket, input.catalog);
    point.totalTokens += bucket.totalTokens;
    point.estimatedCostUsd += cost;

    const pointEntry = ensurePointEntry(point, key);
    pointEntry.totalTokens += bucket.totalTokens;
    pointEntry.estimatedCostUsd += cost;

    const series = ensureSeries(key, label);
    series.totalTokens += bucket.totalTokens;
    series.estimatedCostUsd += cost;
  }

  if (input.sessions && input.getSessionDimension) {
    for (const session of input.sessions) {
      const timeKey = groupByHourOrDay(input.range, session.firstMessageAt);
      const point = seeded.get(timeKey);
      if (!point) {
        continue;
      }

      const dimension = input.getSessionDimension(session);
      const key = dimension.key || "unknown";
      const label = dimension.label || "unknown";

      point.totalSeconds += session.durationSeconds;

      const pointEntry = ensurePointEntry(point, key);
      pointEntry.totalSeconds += session.durationSeconds;

      const series = ensureSeries(key, label);
      series.totalSeconds += session.durationSeconds;
    }
  }

  const series = Array.from(seriesMap.values()).sort((left, right) => {
    if (right.totalTokens !== left.totalTokens) {
      return right.totalTokens - left.totalTokens;
    }
    if (right.estimatedCostUsd !== left.estimatedCostUsd) {
      return right.estimatedCostUsd - left.estimatedCostUsd;
    }
    if (right.totalSeconds !== left.totalSeconds) {
      return right.totalSeconds - left.totalSeconds;
    }
    return left.label.localeCompare(right.label);
  });

  const points: DimensionTrendPoint[] = Array.from(seeded.values()).map(
    (point) => {
      // Must stay a plain object (`Object.prototype`) so Next.js RSC Flight
      // can serialize `toolTrend` / `modelTrend` into Client Components; using
      // `Object.defineProperty` avoids invoking `Object.prototype.__proto__`.
      const byKey: Record<string, DimensionTrendValue> = {};
      for (const [entryKey, value] of point.byKey.entries()) {
        Object.defineProperty(byKey, entryKey, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }

      return {
        label: point.label,
        start: point.start,
        totalTokens: point.totalTokens,
        estimatedCostUsd: point.estimatedCostUsd,
        totalSeconds: point.totalSeconds,
        byKey,
      };
    },
  );

  return {
    series,
    points,
  };
}

function buildToolTrend(
  input: UsageQueryInput,
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
  buckets: UsageBucketRecord[],
  sessions: UsageSessionRecord[],
): DimensionTrendData {
  return buildDimensionTrend({
    range: input.range,
    catalog,
    buckets,
    sessions,
    getBucketDimension: (bucket) => ({
      key: normalizeUsageSource(bucket.source),
      label: getUsageSourceLabel(bucket.source),
    }),
    getSessionDimension: (session) => ({
      key: normalizeUsageSource(session.source),
      label: getUsageSourceLabel(session.source),
    }),
  });
}

function buildModelTrend(
  input: UsageQueryInput,
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
  buckets: UsageBucketRecord[],
): DimensionTrendData {
  return buildDimensionTrend({
    range: input.range,
    catalog,
    buckets,
    getBucketDimension: (bucket) => {
      const model = bucket.model.trim() || "unknown";
      return {
        key: model,
        label: model,
      };
    },
  });
}

export async function getActivityTrend(input: UsageQueryInput) {
  const sessions = await loadSessions(input);
  return buildActivityTrend(input, sessions);
}

function buildActivityTrend(
  input: UsageQueryInput,
  sessions: UsageSessionRecord[],
) {
  const seeded = new Map<string, ActivityTrendPoint>(
    listRangeBuckets(input.range).map((bucket) => [
      bucket.key,
      {
        label: bucket.label,
        start: bucket.start.toISOString(),
        activeSeconds: 0,
        totalSeconds: 0,
        sessions: 0,
        messages: 0,
        userMessages: 0,
      },
    ]),
  );

  const dedupedSessions = dedupeCrossDeviceSessions(sessions);
  const sessionsByPoint = new Map<string, UsageSessionRecord[]>();

  for (const session of dedupedSessions) {
    const key = groupByHourOrDay(input.range, session.firstMessageAt);
    const point = seeded.get(key);

    if (!point) {
      continue;
    }

    point.totalSeconds += session.durationSeconds;
    point.sessions += 1;
    point.messages += session.messageCount;
    point.userMessages += session.userMessageCount;
    const list = sessionsByPoint.get(key);
    if (list) {
      list.push(session);
    } else {
      sessionsByPoint.set(key, [session]);
    }
  }

  const maxBucketActive =
    input.range.granularity === "hour" ? 3600 : MAX_DAILY_ACTIVE_SECONDS;
  for (const [key, bucketSessions] of sessionsByPoint) {
    const point = seeded.get(key);
    if (point) {
      point.activeSeconds = computeMergedActiveSeconds(
        bucketSessions,
        maxBucketActive,
      );
    }
  }

  return Array.from(seeded.values());
}

function createHourlyHeatmapCells() {
  const cells: HourlyActivityHeatmapCell[] = [];

  for (let weekday = 0; weekday < 7; weekday += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      cells.push({
        weekday,
        hour,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        activeSeconds: 0,
        sessions: 0,
      });
    }
  }

  return cells;
}

function getHourlyHeatmapCell(
  cells: HourlyActivityHeatmapCell[],
  weekday: number,
  hour: number,
) {
  return cells[weekday * 24 + hour];
}

export async function getHourlyActivityHeatmap(input: UsageQueryInput) {
  const [catalog, buckets, sessions] = await Promise.all([
    getPricingCatalog(),
    loadBuckets(input),
    loadSessions(input),
  ]);
  return buildHourlyActivityHeatmap(input, catalog, buckets, sessions);
}

function buildHourlyActivityHeatmap(
  input: UsageQueryInput,
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
  buckets: UsageBucketRecord[],
  sessions: UsageSessionRecord[],
) {
  const cells = createHourlyHeatmapCells();

  for (const bucket of buckets) {
    const { weekday, hour } = getZonedWeekdayHour(
      bucket.bucketStart,
      input.range.timezone,
    );
    const cell = getHourlyHeatmapCell(cells, weekday, hour);

    if (!cell) {
      continue;
    }

    cell.inputTokens += bucket.inputTokens;
    cell.outputTokens += bucket.outputTokens;
    cell.totalTokens += bucket.totalTokens;
    cell.estimatedCostUsd += estimateBucketCostUsd(bucket, catalog);
  }

  for (const session of sessions) {
    const { weekday, hour } = getZonedWeekdayHour(
      session.firstMessageAt,
      input.range.timezone,
    );
    const cell = getHourlyHeatmapCell(cells, weekday, hour);

    if (!cell) {
      continue;
    }

    cell.activeSeconds += session.activeSeconds;
    cell.sessions += 1;
  }

  return cells;
}

function finalizeBreakdownRows(rows: Map<string, BreakdownRow>) {
  const values = Array.from(rows.values()).sort(
    (left, right) => right.totalTokens - left.totalTokens,
  );
  const totalTokens = values.reduce((sum, row) => sum + row.totalTokens, 0);

  for (const row of values) {
    row.share = totalTokens === 0 ? 0 : row.totalTokens / totalTokens;
  }

  return values;
}

function ensureBreakdownRow(
  rows: Map<string, BreakdownRow>,
  key: string,
  name: string,
): BreakdownRow {
  const existing = rows.get(key);

  if (existing) {
    return existing;
  }

  const next: BreakdownRow = {
    key,
    name,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    estimatedCostUsd: 0,
    activeSeconds: 0,
    totalSeconds: 0,
    sessions: 0,
    messages: 0,
    userMessages: 0,
    share: 0,
  };

  rows.set(key, next);

  return next;
}

function buildDeviceDisplayLabels(
  devices: Array<{ deviceId: string; hostname: string }>,
) {
  const hostnameCounts = new Map<string, number>();

  for (const device of devices) {
    hostnameCounts.set(
      device.hostname,
      (hostnameCounts.get(device.hostname) ?? 0) + 1,
    );
  }

  return new Map(
    devices.map((device) => [
      device.deviceId,
      (hostnameCounts.get(device.hostname) ?? 0) > 1
        ? `${device.hostname} · ${device.deviceId.slice(0, 8)}`
        : device.hostname,
    ]),
  );
}

export async function getBreakdowns(
  input: UsageQueryInput,
): Promise<UsageBreakdowns> {
  const [catalog, buckets, sessions, devices] = await Promise.all([
    getPricingCatalog(),
    loadBuckets(input),
    loadSessions(input),
    prisma.device.findMany({
      where: {
        userId: input.userId,
      },
      select: {
        deviceId: true,
        hostname: true,
      },
    }),
  ]);

  return buildBreakdowns(catalog, buckets, sessions, devices);
}

function buildBreakdowns(
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
  buckets: UsageBucketRecord[],
  sessions: UsageSessionRecord[],
  devices: UsageSessionDevice[],
): UsageBreakdowns {
  const deviceLabels = buildDeviceDisplayLabels(devices);
  const byDevice = new Map<string, BreakdownRow>();
  const byTool = new Map<string, BreakdownRow>();
  const byModel = new Map<string, BreakdownRow>();
  const byProject = new Map<string, BreakdownRow>();

  for (const bucket of buckets) {
    const deviceRow = ensureBreakdownRow(
      byDevice,
      bucket.deviceId,
      deviceLabels.get(bucket.deviceId) ?? bucket.deviceId,
    );
    const toolRow = ensureBreakdownRow(
      byTool,
      normalizeUsageSource(bucket.source),
      getUsageSourceLabel(bucket.source),
    );
    const modelRow = ensureBreakdownRow(byModel, bucket.model, bucket.model);
    const projectRow = ensureBreakdownRow(
      byProject,
      bucket.projectKey,
      bucket.projectLabel,
    );
    const estimatedCostUsd = estimateBucketCostUsd(bucket, catalog);

    for (const row of [deviceRow, toolRow, modelRow, projectRow]) {
      row.totalTokens += bucket.totalTokens;
      row.inputTokens += bucket.inputTokens;
      row.outputTokens += bucket.outputTokens;
      row.reasoningTokens += bucket.reasoningTokens;
      row.cachedTokens += bucket.cachedTokens;
      row.cacheCreationTokens += bucket.cacheCreationTokens ?? 0;
      row.estimatedCostUsd += estimatedCostUsd;
    }
  }

  for (const session of sessions) {
    const deviceRow = ensureBreakdownRow(
      byDevice,
      session.deviceId,
      deviceLabels.get(session.deviceId) ?? session.deviceId,
    );
    const toolRow = ensureBreakdownRow(
      byTool,
      normalizeUsageSource(session.source),
      getUsageSourceLabel(session.source),
    );
    const projectRow = ensureBreakdownRow(
      byProject,
      session.projectKey,
      session.projectLabel,
    );

    for (const row of [deviceRow, toolRow, projectRow]) {
      row.activeSeconds += session.activeSeconds;
      row.totalSeconds += session.durationSeconds;
      row.sessions += 1;
      row.messages += session.messageCount;
      row.userMessages += session.userMessageCount;
    }
  }

  return {
    devices: finalizeBreakdownRows(byDevice),
    tools: finalizeBreakdownRows(byTool),
    models: finalizeBreakdownRows(byModel),
    projects: finalizeBreakdownRows(byProject),
  };
}

function buildModelPricingRows(
  buckets: UsageBucketRecord[],
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
): ModelPricingRow[] {
  const byModel = new Map<string, ModelPricingRow>();

  for (const bucket of buckets) {
    const existing = byModel.get(bucket.model);

    if (existing) {
      existing.totalTokens += bucket.totalTokens;
      existing.inputTokens += bucket.inputTokens;
      existing.outputTokens += bucket.outputTokens;
      existing.reasoningTokens += bucket.reasoningTokens;
      existing.cachedTokens += bucket.cachedTokens;
      existing.cacheCreationTokens += bucket.cacheCreationTokens ?? 0;
      continue;
    }

    byModel.set(bucket.model, {
      rawModel: bucket.model,
      pricingProviderId: null,
      pricingProviderName: null,
      matchedModelId: null,
      matchedModelName: null,
      inputRateUsdPerMillion: null,
      outputRateUsdPerMillion: null,
      reasoningRateUsdPerMillion: null,
      cacheRateUsdPerMillion: null,
      cacheCreationRateUsdPerMillion: null,
      totalTokens: bucket.totalTokens,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      reasoningTokens: bucket.reasoningTokens,
      cachedTokens: bucket.cachedTokens,
      cacheCreationTokens: bucket.cacheCreationTokens ?? 0,
      estimatedCostUsd: null,
      estimatedInputUsd: null,
      estimatedOutputUsd: null,
      estimatedReasoningUsd: null,
      estimatedCacheUsd: null,
      estimatedCacheCreationUsd: null,
    });
  }

  const rows = Array.from(byModel.values());

  for (const row of rows) {
    const provider = resolveOfficialPricingProvider(catalog, row.rawModel);
    row.pricingProviderId = provider?.providerId ?? null;
    row.pricingProviderName = provider?.providerName ?? null;

    const match = resolveOfficialPricingMatch(catalog, row.rawModel);

    if (!match) {
      continue;
    }

    const estimate = estimateCostUsd(
      {
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
        cachedTokens: row.cachedTokens,
        cacheCreationTokens: row.cacheCreationTokens ?? 0,
      },
      match.cost,
    );

    row.pricingProviderId = match.providerId;
    row.pricingProviderName = match.providerName;
    row.matchedModelId = match.modelId;
    row.matchedModelName = match.modelName;
    row.inputRateUsdPerMillion = match.cost?.input ?? null;
    row.outputRateUsdPerMillion = match.cost?.output ?? null;
    row.reasoningRateUsdPerMillion = match.cost?.reasoning ?? null;
    row.cacheRateUsdPerMillion = match.cost?.cache_read ?? null;
    row.cacheCreationRateUsdPerMillion =
      match.cost?.cache_write ?? match.cost?.input ?? null;
    row.estimatedCostUsd = estimate?.totalUsd ?? null;
    row.estimatedInputUsd = estimate?.inputUsd ?? null;
    row.estimatedOutputUsd = estimate?.outputUsd ?? null;
    row.estimatedReasoningUsd = estimate?.reasoningUsd ?? null;
    row.estimatedCacheUsd = estimate?.cacheUsd ?? null;
    row.estimatedCacheCreationUsd = estimate?.cacheCreationUsd ?? null;
  }

  return rows.sort((left, right) => {
    const rightCost = right.estimatedCostUsd ?? -1;
    const leftCost = left.estimatedCostUsd ?? -1;

    if (rightCost !== leftCost) {
      return rightCost - leftCost;
    }

    if (right.totalTokens !== left.totalTokens) {
      return right.totalTokens - left.totalTokens;
    }

    return left.rawModel.localeCompare(right.rawModel);
  });
}

function summarizePricingRows(
  currentRows: ModelPricingRow[],
  previousRows: ModelPricingRow[],
): UsagePricingSummary {
  const currentUsd = currentRows.reduce(
    (sum, row) => sum + (row.estimatedCostUsd ?? 0),
    0,
  );
  const previousUsd = previousRows.reduce(
    (sum, row) => sum + (row.estimatedCostUsd ?? 0),
    0,
  );
  const pricedTokens = currentRows.reduce(
    (sum, row) => sum + (row.estimatedCostUsd == null ? 0 : row.totalTokens),
    0,
  );
  const totalTokens = currentRows.reduce(
    (sum, row) => sum + row.totalTokens,
    0,
  );
  const pricedModels = currentRows.filter(
    (row) => row.estimatedCostUsd != null,
  ).length;

  return {
    currentUsd,
    previousUsd,
    deltaUsd: currentUsd - previousUsd,
    pricedTokens,
    totalTokens,
    coverage: totalTokens === 0 ? 0 : pricedTokens / totalTokens,
    pricedModels,
    totalModels: currentRows.length,
  };
}

type UsageSessionDevice = {
  deviceId: string;
  hostname: string;
};

type UsageSessionDisplayRecord = Awaited<
  ReturnType<typeof loadRecentSessions>
>[number];

function estimateSessionCostUsd(
  session: {
    primaryModel: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    cacheCreationTokens: number;
    totalTokens: number;
  },
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
): number | null {
  if (!session.primaryModel || session.totalTokens <= 0) {
    return null;
  }

  const match = resolveOfficialPricingMatch(catalog, session.primaryModel);
  const estimate = estimateCostUsd(
    {
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      reasoningTokens: session.reasoningTokens,
      cachedTokens: session.cachedTokens,
      cacheCreationTokens: session.cacheCreationTokens,
    },
    match?.cost,
  );

  return estimate?.totalUsd ?? null;
}

function mapSessionRows(
  sessions: UsageSessionDisplayRecord[],
  devices: UsageSessionDevice[],
  catalog: Awaited<ReturnType<typeof getPricingCatalog>> = null,
  limit = DASHBOARD_SESSION_PAGE_SIZE,
): UsageSessionRow[] {
  const deviceLabels = buildDeviceDisplayLabels(devices);

  return sessions.slice(0, limit).map((session) => {
    const totalTokens = tokenCountToNumber(session.totalTokens);
    const inputTokens = tokenCountToNumber(session.inputTokens);
    const outputTokens = tokenCountToNumber(session.outputTokens);
    const reasoningTokens = tokenCountToNumber(session.reasoningTokens);
    const cachedTokens = tokenCountToNumber(session.cachedTokens);
    const cacheCreationTokens = tokenCountToNumber(session.cacheCreationTokens);
    const primaryModel = session.primaryModel ?? "";

    return {
      id: session.id,
      sessionHash: session.sessionHash ?? "",
      source: session.source,
      projectKey: session.projectKey,
      projectLabel: session.projectLabel,
      deviceId: session.deviceId,
      deviceLabel: deviceLabels.get(session.deviceId) ?? session.deviceId,
      firstMessageAt: session.firstMessageAt.toISOString(),
      lastMessageAt: (
        session.lastMessageAt ?? session.firstMessageAt
      ).toISOString(),
      durationSeconds: session.durationSeconds,
      activeSeconds: session.activeSeconds,
      messageCount: session.messageCount,
      userMessageCount: session.userMessageCount,
      estimatedCostUsd:
        session.estimatedCostUsd ??
        estimateSessionCostUsd(
          {
            primaryModel,
            inputTokens,
            outputTokens,
            reasoningTokens,
            cachedTokens,
            cacheCreationTokens,
            totalTokens,
          },
          catalog,
        ),
      totalTokens,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedTokens,
      cacheCreationTokens,
      primaryModel,
    };
  });
}

export async function getPricingSummaryAndRows(input: {
  userId: string;
  range: DashboardRange;
  filters: UsageFilters;
}): Promise<{
  summary: UsagePricingSummary;
  modelPricingRows: ModelPricingRow[];
}> {
  const previousRange = getPreviousRange(input.range);
  const [catalog, currentBuckets, previousBuckets] = await Promise.all([
    getPricingCatalog(),
    loadBuckets(input),
    loadBuckets({ ...input, range: previousRange }),
  ]);

  return buildPricingSummaryAndRows(catalog, currentBuckets, previousBuckets);
}

function buildPricingSummaryAndRows(
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
  currentBuckets: UsageBucketRecord[],
  previousBuckets: UsageBucketRecord[],
): {
  summary: UsagePricingSummary;
  modelPricingRows: ModelPricingRow[];
} {
  const modelPricingRows = buildModelPricingRows(currentBuckets, catalog);
  const previousRows = buildModelPricingRows(previousBuckets, catalog);

  return {
    summary: summarizePricingRows(modelPricingRows, previousRows),
    modelPricingRows,
  };
}

export async function getSessionRows(input: {
  userId: string;
  range: DashboardRange;
  filters: UsageFilters;
}): Promise<UsageSessionRow[]> {
  const [sessions, devices] = await Promise.all([
    loadRecentSessions(input),
    prisma.device.findMany({
      where: {
        userId: input.userId,
      },
      select: {
        deviceId: true,
        hostname: true,
      },
    }),
  ]);

  const needsPricingFallback = sessions.some(
    (session) =>
      session.estimatedCostUsd == null &&
      Boolean(session.primaryModel) &&
      tokenCountToNumber(session.totalTokens) > 0,
  );
  const catalog = needsPricingFallback ? await getPricingCatalog() : null;

  return mapSessionRows(sessions, devices, catalog);
}

/**
 * Load the bounded datasets shared by every dashboard panel once per request.
 * The standalone query functions above remain useful for focused callers, but
 * the full dashboard should not materialize the same buckets/sessions six
 * times in parallel.
 */
export async function getUsageDashboardSnapshot(input: UsageQueryInput) {
  const previousRange = getPreviousRange(input.range);
  let truncated = false;
  let currentSessionsTruncated = false;
  const markTruncated = () => {
    truncated = true;
  };
  const markCurrentSessionsTruncated = () => {
    truncated = true;
    currentSessionsTruncated = true;
  };
  const [
    catalog,
    currentBuckets,
    currentSessions,
    previousBuckets,
    previousSessions,
    devices,
  ] = await Promise.all([
    getPricingCatalog(),
    loadBuckets(input, markTruncated),
    loadDetailedSessions(input, markCurrentSessionsTruncated),
    loadBuckets({ ...input, range: previousRange }, markTruncated),
    loadSessions({ ...input, range: previousRange }, markTruncated),
    prisma.device.findMany({
      where: { userId: input.userId },
      select: { deviceId: true, hostname: true },
    }),
  ]);

  const pricing = buildPricingSummaryAndRows(
    catalog,
    currentBuckets,
    previousBuckets,
  );

  // Derive the recent-sessions table directly from `currentSessions` so the
  // dashboard does not scan `UsageSession` twice for the same range. Fall back
  // to the descending top-50 query only if `currentSessions` hit the read cap.
  const recentSessions = currentSessionsTruncated
    ? await loadRecentSessions(input)
    : currentSessions
        .filter((session) => tokenCountToNumber(session.totalTokens) > 0)
        .toSorted((left, right) => {
          const firstDiff =
            right.firstMessageAt.getTime() - left.firstMessageAt.getTime();
          if (firstDiff !== 0) {
            return firstDiff;
          }
          const rightLast = (
            right.lastMessageAt ?? right.firstMessageAt
          ).getTime();
          const leftLast = (
            left.lastMessageAt ?? left.firstMessageAt
          ).getTime();
          return rightLast - leftLast;
        })
        .slice(0, DASHBOARD_SESSION_PAGE_SIZE);

  const mappedSessions = mapSessionRows(recentSessions, devices, catalog);
  const nonEmptySessionCount = currentSessions.reduce(
    (count, session) =>
      count + (tokenCountToNumber(session.totalTokens) > 0 ? 1 : 0),
    0,
  );

  return {
    truncated,
    overview: buildOverviewMetrics({
      currentBuckets,
      currentSessions,
      previousBuckets,
      previousSessions,
      timezone: input.range.timezone,
    }),
    tokenTrend: buildTokenTrend(
      input,
      catalog,
      currentBuckets,
      currentSessions,
    ),
    toolTrend: buildToolTrend(input, catalog, currentBuckets, currentSessions),
    modelTrend: buildModelTrend(input, catalog, currentBuckets),
    activityTrend: buildActivityTrend(input, currentSessions),
    hourlyActivityHeatmap: buildHourlyActivityHeatmap(
      input,
      catalog,
      currentBuckets,
      currentSessions,
    ),
    breakdowns: buildBreakdowns(
      catalog,
      currentBuckets,
      currentSessions,
      devices,
    ),
    pricingSummary: pricing.summary,
    modelPricingRows: pricing.modelPricingRows,
    // The table already paginates at 20 rows; keep its server payload bounded.
    sessions: mappedSessions,
    sessionListTotalCount: Math.max(
      nonEmptySessionCount,
      mappedSessions.length,
    ),
  };
}

function shouldReplaceProjectLabel(
  currentLabel: string,
  currentBestTokens: number,
  nextLabel: string,
  nextTokens: number,
) {
  const hasCurrent = currentLabel.trim().length > 0;
  const hasNext = nextLabel.trim().length > 0;
  if (hasNext !== hasCurrent) {
    return hasNext;
  }
  if (nextTokens !== currentBestTokens) {
    return nextTokens > currentBestTokens;
  }
  return nextLabel.localeCompare(currentLabel) < 0;
}

export async function getFilterOptions(
  userId: string,
  options?: {
    range?: Pick<DashboardRange, "from" | "to">;
    selectedFilters?: UsageFilters;
  },
): Promise<UsageFilterOptions> {
  const bucketWhere = options?.range
    ? {
        userId,
        bucketStart: {
          gte: options.range.from,
          lte: options.range.to,
        },
      }
    : { userId };

  const sessionWhere = options?.range
    ? {
        userId,
        firstMessageAt: {
          gte: options.range.from,
          lte: options.range.to,
        },
      }
    : { userId };

  const [
    apiKeys,
    devices,
    sourceRows,
    modelRows,
    projectRows,
    deviceGroupRows,
    apiKeyGroupRows,
    sessionSourceRows,
    sessionModelRows,
    sessionProjectRows,
    sessionDeviceGroupRows,
    sessionApiKeyGroupRows,
  ] = await Promise.all([
    prisma.usageApiKey.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: { id: true, name: true, status: true },
    }),
    prisma.device.findMany({
      where: { userId },
      orderBy: { lastSeenAt: "desc" },
      select: { deviceId: true, hostname: true },
    }),
    prisma.usageBucket.groupBy({
      by: ["source"],
      where: bucketWhere,
      _sum: { totalTokens: true },
    }),
    prisma.usageBucket.groupBy({
      by: ["model"],
      where: bucketWhere,
      _sum: { totalTokens: true },
    }),
    prisma.usageBucket.groupBy({
      by: ["projectKey", "projectLabel"],
      where: bucketWhere,
      _sum: { totalTokens: true },
    }),
    options?.range
      ? prisma.usageBucket.groupBy({
          by: ["deviceId"],
          where: bucketWhere,
          _sum: { totalTokens: true },
        })
      : Promise.resolve(null),
    options?.range
      ? prisma.usageBucket.groupBy({
          by: ["apiKeyId"],
          where: {
            ...bucketWhere,
            apiKeyId: { not: null },
          },
          _sum: { totalTokens: true },
        })
      : Promise.resolve(null),
    prisma.usageSession.groupBy({
      by: ["source"],
      where: sessionWhere,
      _sum: { totalTokens: true },
    }),
    prisma.usageSession.groupBy({
      by: ["primaryModel"],
      where: {
        ...sessionWhere,
        primaryModel: { not: "" },
      },
      _sum: { totalTokens: true },
    }),
    prisma.usageSession.groupBy({
      by: ["projectKey", "projectLabel"],
      where: sessionWhere,
      _sum: { totalTokens: true },
    }),
    options?.range
      ? prisma.usageSession.groupBy({
          by: ["deviceId"],
          where: sessionWhere,
          _sum: { totalTokens: true },
        })
      : Promise.resolve(null),
    options?.range
      ? prisma.usageSession.groupBy({
          by: ["apiKeyId"],
          where: {
            ...sessionWhere,
            apiKeyId: { not: null },
          },
          _sum: { totalTokens: true },
        })
      : Promise.resolve(null),
  ]);

  const deviceLabels = buildDeviceDisplayLabels(devices);
  const selectedDeviceSet = new Set(options?.selectedFilters?.deviceId ?? []);
  const selectedApiKeySet = new Set(options?.selectedFilters?.apiKeyId ?? []);

  let scopedApiKeys = apiKeys;
  if (apiKeyGroupRows || sessionApiKeyGroupRows) {
    const apiKeyTokens = new Map<string, number>();
    for (const row of apiKeyGroupRows ?? []) {
      if (!row.apiKeyId) continue;
      apiKeyTokens.set(
        row.apiKeyId,
        (apiKeyTokens.get(row.apiKeyId) ?? 0) +
          tokenCountToNumber(row._sum?.totalTokens),
      );
    }
    for (const row of sessionApiKeyGroupRows ?? []) {
      if (!row.apiKeyId || apiKeyTokens.has(row.apiKeyId)) continue;
      apiKeyTokens.set(row.apiKeyId, tokenCountToNumber(row._sum?.totalTokens));
    }
    const orderIndex = new Map(apiKeys.map((key, index) => [key.id, index]));
    scopedApiKeys = apiKeys
      .filter(
        (key) => apiKeyTokens.has(key.id) || selectedApiKeySet.has(key.id),
      )
      .sort((left, right) => {
        const rightTokens = apiKeyTokens.get(right.id) ?? -1;
        const leftTokens = apiKeyTokens.get(left.id) ?? -1;
        if (rightTokens !== leftTokens) {
          return rightTokens - leftTokens;
        }
        return (orderIndex.get(left.id) ?? 0) - (orderIndex.get(right.id) ?? 0);
      });
  }

  let scopedDevices: FilterOption[];
  if (deviceGroupRows || sessionDeviceGroupRows) {
    const deviceTokens = new Map<string, number>();
    for (const row of deviceGroupRows ?? []) {
      deviceTokens.set(
        row.deviceId,
        (deviceTokens.get(row.deviceId) ?? 0) +
          tokenCountToNumber(row._sum?.totalTokens),
      );
    }
    for (const row of sessionDeviceGroupRows ?? []) {
      if (deviceTokens.has(row.deviceId)) continue;
      deviceTokens.set(row.deviceId, tokenCountToNumber(row._sum?.totalTokens));
    }
    scopedDevices = devices
      .filter(
        (device) =>
          deviceTokens.has(device.deviceId) ||
          selectedDeviceSet.has(device.deviceId),
      )
      .map((device) => ({
        value: device.deviceId,
        label: deviceLabels.get(device.deviceId) ?? device.hostname,
        tokens: deviceTokens.get(device.deviceId) ?? -1,
      }))
      .sort((left, right) =>
        right.tokens !== left.tokens
          ? right.tokens - left.tokens
          : left.label.localeCompare(right.label),
      )
      .map(({ value, label }) => ({ value, label }));
  } else {
    scopedDevices = devices.map((device) => ({
      value: device.deviceId,
      label: deviceLabels.get(device.deviceId) ?? device.hostname,
    }));
  }

  const sourceTokens = new Map<string, number>();
  for (const row of sourceRows) {
    const normalized = normalizeUsageSource(row.source);
    sourceTokens.set(
      normalized,
      (sourceTokens.get(normalized) ?? 0) +
        tokenCountToNumber(row._sum?.totalTokens),
    );
  }
  for (const row of sessionSourceRows) {
    const normalized = normalizeUsageSource(row.source);
    if (sourceTokens.has(normalized)) continue;
    sourceTokens.set(normalized, tokenCountToNumber(row._sum?.totalTokens));
  }
  const sources = Array.from(sourceTokens.entries())
    .map(([source, tokens]) => ({
      value: source,
      label: getUsageSourceLabel(source),
      tokens,
    }))
    .sort((left, right) =>
      right.tokens !== left.tokens
        ? right.tokens - left.tokens
        : left.label.localeCompare(right.label),
    )
    .map(({ value, label }) => ({ value, label }));

  const modelTokens = new Map<string, number>();
  for (const row of modelRows) {
    modelTokens.set(
      row.model,
      (modelTokens.get(row.model) ?? 0) +
        tokenCountToNumber(row._sum?.totalTokens),
    );
  }
  for (const row of sessionModelRows) {
    if (!row.primaryModel || modelTokens.has(row.primaryModel)) continue;
    modelTokens.set(
      row.primaryModel,
      tokenCountToNumber(row._sum?.totalTokens),
    );
  }
  const models = Array.from(modelTokens.entries())
    .map(([model, tokens]) => ({
      value: model,
      label: model,
      tokens,
    }))
    .sort((left, right) =>
      right.tokens !== left.tokens
        ? right.tokens - left.tokens
        : left.label.localeCompare(right.label),
    )
    .map(({ value, label }) => ({ value, label }));

  const projects = new Map<
    string,
    { value: string; label: string; tokens: number; bestLabelTokens: number }
  >();
  for (const project of projectRows) {
    const tokens = tokenCountToNumber(project._sum?.totalTokens);
    const existing = projects.get(project.projectKey);
    if (existing) {
      existing.tokens += tokens;
      if (
        shouldReplaceProjectLabel(
          existing.label,
          existing.bestLabelTokens,
          project.projectLabel,
          tokens,
        )
      ) {
        existing.label = project.projectLabel;
        existing.bestLabelTokens = tokens;
      }
    } else {
      projects.set(project.projectKey, {
        value: project.projectKey,
        label: project.projectLabel,
        tokens,
        bestLabelTokens: tokens,
      });
    }
  }
  for (const project of sessionProjectRows) {
    const tokens = tokenCountToNumber(project._sum?.totalTokens);
    const existing = projects.get(project.projectKey);
    if (!existing) {
      projects.set(project.projectKey, {
        value: project.projectKey,
        label: project.projectLabel,
        tokens,
        bestLabelTokens: tokens,
      });
    } else if (
      existing.label.trim().length === 0 &&
      project.projectLabel.trim().length > 0
    ) {
      existing.label = project.projectLabel;
      existing.bestLabelTokens = tokens;
    }
  }

  return {
    apiKeys: scopedApiKeys,
    hasAnyApiKey: apiKeys.length > 0,
    devices: scopedDevices,
    sources,
    models,
    projects: Array.from(projects.values())
      .sort((left, right) =>
        right.tokens !== left.tokens
          ? right.tokens - left.tokens
          : left.label.localeCompare(right.label),
      )
      .map(({ value, label }) => ({ value, label })),
  };
}

export async function getLastSyncedAt(userId: string) {
  const [bucket, session, device] = await Promise.all([
    prisma.usageBucket.findFirst({
      where: { userId },
      orderBy: { updatedAt: "desc" },
      select: { updatedAt: true },
    }),
    prisma.usageSession.findFirst({
      where: { userId },
      orderBy: { updatedAt: "desc" },
      select: { updatedAt: true },
    }),
    prisma.device.findFirst({
      where: { userId },
      orderBy: { lastSeenAt: "desc" },
      select: { lastSeenAt: true },
    }),
  ]);

  const timestamps = [
    bucket?.updatedAt,
    session?.updatedAt,
    device?.lastSeenAt,
  ].reduce<number[]>((acc, d) => {
    if (d != null) {
      acc.push(d.getTime());
    }
    return acc;
  }, []);
  return timestamps.length > 0 ? new Date(Math.max(...timestamps)) : null;
}
