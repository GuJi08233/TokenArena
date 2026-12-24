import "server-only";

import { ADVISORY_LOCK_NAMESPACE, lockAdvisoryKeys } from "@/lib/advisory-lock";
import { BoundedMap } from "@/lib/bounded-map";
import {
  getActiveLeaderboardExclusions,
  isBucketExcludedFromLeaderboard,
  isSessionExcludedFromLeaderboard,
} from "@/lib/leaderboard/exclusions";
import { settlePendingLeaderboardPeriods } from "@/lib/leaderboard/finalize";
import { getUserGlobalLeaderboardRanksByTotalTokens } from "@/lib/leaderboard/rank";
import type { PricingCatalog } from "@/lib/pricing/catalog";
import { getPricingCatalog } from "@/lib/pricing/catalog";
import {
  estimateCostUsd,
  resolveOfficialPricingMatch,
} from "@/lib/pricing/resolve";
import { prisma } from "@/lib/prisma";
import { SlidingWindowRateLimiter } from "@/lib/rate-limit";
import { toUtcTimestampLiteral } from "@/lib/sql-timestamp";
import {
  countToPgInteger,
  tokenCountToBigInt,
  tokenCountToNumber,
} from "@/lib/token-counts";
import { getTransactionTimeoutMs } from "@/lib/transaction-timeout";
import { resolveDashboardRange } from "@/lib/usage/date-range";
import { formatDateInput } from "@/lib/usage/format";
import { getUsagePreference } from "@/lib/usage/preferences";
import {
  computeMergedActiveSeconds,
  dedupeCrossDeviceBuckets,
  dedupeCrossDeviceSessions,
  MAX_DAILY_ACTIVE_SECONDS,
} from "@/lib/usage/session-metrics";
import type { UsageShareCardPersona } from "@/lib/usage/share-card";
import {
  getLeaderboardEligibleSourceFilter,
  isLeaderboardEligibleSource,
  normalizeUsageSource,
} from "@/lib/usage/sources";
import {
  type AchievementAwardSource,
  Prisma,
} from "../../generated/prisma/client";
import { getArenaLevelFromScore } from "./arena-level";
import { achievementDefinitionMap } from "./catalog";
import {
  type AchievementInputMetrics,
  buildAchievementNotificationData,
  buildAchievementStatuses,
  buildAchievementsPageDataFromStatuses,
  previousDateKey,
  SOCIAL_ACHIEVEMENT_TARGETS,
} from "./evaluate";
import {
  buildAchievementAwardPlan,
  mergeAchievementRecords,
  type PlannedAchievementAward,
  type StoredAchievementRecord,
} from "./records";
import {
  addTimelineValue,
  finalizeDistinctTimeline,
  finalizeTimeline,
  recordDistinctTimelineKey,
} from "./timeline";
import type {
  AchievementCode,
  AchievementNotificationData,
  AchievementStatus,
  AchievementsPageData,
} from "./types";

function latestIso(values: Array<string | null | undefined>) {
  const timestamps: number[] = [];

  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      timestamps.push(parsed);
    }
  }

  if (timestamps.length === 0) {
    return null;
  }

  return new Date(Math.max(...timestamps)).toISOString();
}

function earliestIso(values: Array<string | null | undefined>) {
  const timestamps: number[] = [];

  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      timestamps.push(parsed);
    }
  }

  if (timestamps.length === 0) {
    return null;
  }

  return new Date(Math.min(...timestamps)).toISOString();
}

function estimateBucketCostUsd(
  bucket: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    cacheCreationTokens: number;
  },
  catalog: PricingCatalog | null,
) {
  if (!catalog) {
    return 0;
  }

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

function resolveCurrentPersona(input: {
  totalTokens: number;
  totalSessions: number;
  reasoningShare: number;
  cacheShare: number;
  topProjectShare: number;
  topModelShare: number;
  modelDiversity: number;
}): UsageShareCardPersona | null {
  if (input.totalTokens <= 0 && input.totalSessions <= 0) {
    return null;
  }

  const averageTokensPerSession =
    input.totalSessions > 0 ? input.totalTokens / input.totalSessions : 0;

  if (input.reasoningShare >= 0.28) {
    return "reasoning_master";
  }

  if (input.cacheShare >= 0.18) {
    return "cache_guardian";
  }

  if (input.topProjectShare >= 0.68) {
    return "project_deep_diver";
  }

  if (input.modelDiversity >= 3 && input.topModelShare <= 0.62) {
    return "model_orchestrator";
  }

  if (input.totalSessions >= 10 && averageTokensPerSession <= 120_000) {
    return "rapid_shipper";
  }

  return "steady_builder";
}

export function buildAllTimeMetrics(input: {
  timezone: string;
  buckets: Array<{
    bucketStart: Date;
    totalTokens: number | bigint;
    inputTokens: number | bigint;
    outputTokens: number | bigint;
    reasoningTokens: number | bigint;
    cachedTokens: number | bigint;
    cacheCreationTokens: number | bigint;
    model: string;
    source: string;
    projectKey: string;
    deviceId: string;
  }>;
  sessions: Array<{
    firstMessageAt: Date;
    lastMessageAt?: Date;
    activeSeconds: number;
    deviceId: string;
    source?: string;
    sessionHash?: string;
    totalTokens?: bigint | number;
    messageCount?: number;
  }>;
  following: Array<{ followingId: string; createdAt: Date }>;
  followers: Array<{ followerId: string; createdAt: Date }>;
  publicProfileEnabled: boolean;
  publicProfileUpdatedAt: Date | null;
  leaderboardRanks?: {
    day: number | null;
    week: number | null;
    month: number | null;
    all_time: number | null;
  };
  catalog: PricingCatalog | null;
}): AchievementInputMetrics {
  const leaderboardRanks = input.leaderboardRanks ?? {
    day: null,
    week: null,
    month: null,
    all_time: null,
  };
  const tokenValuesByTimestamp = new Map<string, number>();
  const costValuesByTimestamp = new Map<string, number>();
  const sessionValuesByTimestamp = new Map<string, number>();
  const activeSecondsByTimestamp = new Map<string, number>();
  const firstModelTimestamp = new Map<string, string>();
  const firstToolTimestamp = new Map<string, string>();
  const firstProjectTimestamp = new Map<string, string>();
  const firstDeviceTimestamp = new Map<string, string>();
  const activityDayKeys = new Set<string>();
  let totalTokens = 0;
  let totalActiveSeconds = 0;
  let totalEstimatedCostUsd = 0;
  const eligibleBuckets = dedupeCrossDeviceBuckets(
    input.buckets.filter((bucket) =>
      isLeaderboardEligibleSource(bucket.source),
    ),
  );
  const eligibleSessions = dedupeCrossDeviceSessions(
    input.sessions.filter(
      (session) =>
        session.source === undefined ||
        isLeaderboardEligibleSource(session.source),
    ),
  );

  for (const bucket of eligibleBuckets) {
    const at = bucket.bucketStart.toISOString();
    const normalized = {
      totalTokens: tokenCountToNumber(bucket.totalTokens),
      inputTokens: tokenCountToNumber(bucket.inputTokens),
      outputTokens: tokenCountToNumber(bucket.outputTokens),
      reasoningTokens: tokenCountToNumber(bucket.reasoningTokens),
      cachedTokens: tokenCountToNumber(bucket.cachedTokens),
      cacheCreationTokens: tokenCountToNumber(bucket.cacheCreationTokens),
    };
    const estimatedCostUsd = estimateBucketCostUsd(
      {
        model: bucket.model,
        inputTokens: normalized.inputTokens,
        outputTokens: normalized.outputTokens,
        reasoningTokens: normalized.reasoningTokens,
        cachedTokens: normalized.cachedTokens,
        cacheCreationTokens: normalized.cacheCreationTokens ?? 0,
      },
      input.catalog,
    );

    addTimelineValue(tokenValuesByTimestamp, at, normalized.totalTokens);
    addTimelineValue(costValuesByTimestamp, at, estimatedCostUsd);
    recordDistinctTimelineKey(firstModelTimestamp, bucket.model, at);
    recordDistinctTimelineKey(
      firstToolTimestamp,
      normalizeUsageSource(bucket.source),
      at,
    );
    recordDistinctTimelineKey(firstProjectTimestamp, bucket.projectKey, at);
    recordDistinctTimelineKey(firstDeviceTimestamp, bucket.deviceId, at);
    activityDayKeys.add(formatDateInput(bucket.bucketStart, input.timezone));
    totalTokens += normalized.totalTokens;
    totalEstimatedCostUsd += estimatedCostUsd;
  }

  const sessionsByDay = new Map<
    string,
    { latestAt: string; sessions: typeof eligibleSessions }
  >();

  for (const session of eligibleSessions) {
    const at = session.firstMessageAt.toISOString();
    const dayKey = formatDateInput(session.firstMessageAt, input.timezone);
    addTimelineValue(sessionValuesByTimestamp, at, 1);
    recordDistinctTimelineKey(firstDeviceTimestamp, session.deviceId, at);
    activityDayKeys.add(dayKey);
    const dayGroup = sessionsByDay.get(dayKey);
    if (dayGroup) {
      dayGroup.sessions.push(session);
      if (at > dayGroup.latestAt) {
        dayGroup.latestAt = at;
      }
    } else {
      sessionsByDay.set(dayKey, { latestAt: at, sessions: [session] });
    }
  }

  for (const { latestAt, sessions: daySessions } of sessionsByDay.values()) {
    const mergedDayActive = computeMergedActiveSeconds(
      daySessions,
      MAX_DAILY_ACTIVE_SECONDS,
    );
    if (mergedDayActive > 0) {
      addTimelineValue(activeSecondsByTimestamp, latestAt, mergedDayActive);
      totalActiveSeconds += mergedDayActive;
    }
  }

  const tokenTimeline = finalizeTimeline(tokenValuesByTimestamp);
  const costTimeline = finalizeTimeline(costValuesByTimestamp);
  const sessionTimeline = finalizeTimeline(sessionValuesByTimestamp);
  const activeSecondsTimeline = finalizeTimeline(activeSecondsByTimestamp);
  const modelTimeline = finalizeDistinctTimeline(firstModelTimestamp);
  const toolTimeline = finalizeDistinctTimeline(firstToolTimestamp);
  const projectTimeline = finalizeDistinctTimeline(firstProjectTimestamp);
  const deviceTimeline = finalizeDistinctTimeline(firstDeviceTimestamp);

  tokenValuesByTimestamp.clear();
  costValuesByTimestamp.clear();
  sessionValuesByTimestamp.clear();
  activeSecondsByTimestamp.clear();
  firstModelTimestamp.clear();
  firstToolTimestamp.clear();
  firstProjectTimestamp.clear();
  firstDeviceTimestamp.clear();

  const sortedActivityDayKeys = Array.from(activityDayKeys).sort(
    (left, right) => left.localeCompare(right),
  );

  const now = new Date();
  const todayKey = formatDateInput(now, input.timezone);
  const yesterdayKey = previousDateKey(todayKey);

  const followingMap = new Map(
    input.following.map(
      (record) => [record.followingId, record.createdAt] as const,
    ),
  );
  const mutualEffectiveDates = input.followers
    .reduce<string[]>((acc, record) => {
      const followingAt = followingMap.get(record.followerId);

      if (followingAt) {
        acc.push(
          new Date(
            Math.max(followingAt.getTime(), record.createdAt.getTime()),
          ).toISOString(),
        );
      }

      return acc;
    }, [])
    .sort((left, right) => Date.parse(left) - Date.parse(right));

  const recentRange = resolveDashboardRange({
    preset: "30d",
    timezone: input.timezone,
    now,
  });
  const recentTotals = {
    totalTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    byProject: new Map<string, number>(),
    byModel: new Map<string, number>(),
  };
  let recentSessionCount = 0;
  let lastRecentBucketAt: string | null = null;
  let lastRecentSessionAt: string | null = null;

  for (const bucket of eligibleBuckets) {
    const timestamp = bucket.bucketStart.getTime();
    if (
      timestamp < recentRange.from.getTime() ||
      timestamp > recentRange.to.getTime()
    ) {
      continue;
    }

    const bucketTotalTokens = tokenCountToNumber(bucket.totalTokens);
    recentTotals.totalTokens += bucketTotalTokens;
    recentTotals.reasoningTokens += tokenCountToNumber(bucket.reasoningTokens);
    recentTotals.cachedTokens += tokenCountToNumber(bucket.cachedTokens);
    recentTotals.cacheCreationTokens += tokenCountToNumber(
      bucket.cacheCreationTokens,
    );
    recentTotals.byProject.set(
      bucket.projectKey,
      (recentTotals.byProject.get(bucket.projectKey) ?? 0) + bucketTotalTokens,
    );
    recentTotals.byModel.set(
      bucket.model,
      (recentTotals.byModel.get(bucket.model) ?? 0) + bucketTotalTokens,
    );
    lastRecentBucketAt = bucket.bucketStart.toISOString();
  }

  for (const session of eligibleSessions) {
    const timestamp = session.firstMessageAt.getTime();
    if (
      timestamp < recentRange.from.getTime() ||
      timestamp > recentRange.to.getTime()
    ) {
      continue;
    }

    recentSessionCount += 1;
    lastRecentSessionAt = session.firstMessageAt.toISOString();
  }

  let topProjectTokens = 0;
  for (const value of recentTotals.byProject.values()) {
    if (value > topProjectTokens) {
      topProjectTokens = value;
    }
  }
  let topModelTokens = 0;
  for (const value of recentTotals.byModel.values()) {
    if (value > topModelTokens) {
      topModelTokens = value;
    }
  }
  const totalTokens30d = recentTotals.totalTokens;
  const reasoningShare30d =
    totalTokens30d > 0 ? recentTotals.reasoningTokens / totalTokens30d : 0;
  const cacheShare30d =
    totalTokens30d > 0 ? recentTotals.cachedTokens / totalTokens30d : 0;
  const topProjectShare30d =
    totalTokens30d > 0 ? topProjectTokens / totalTokens30d : 0;
  const topModelShare30d =
    totalTokens30d > 0 ? topModelTokens / totalTokens30d : 0;
  const currentPersona = resolveCurrentPersona({
    totalTokens: totalTokens30d,
    totalSessions: recentSessionCount,
    reasoningShare: reasoningShare30d,
    cacheShare: cacheShare30d,
    topProjectShare: topProjectShare30d,
    topModelShare: topModelShare30d,
    modelDiversity: recentTotals.byModel.size,
  });

  return {
    timezone: input.timezone,
    firstSyncAt: latestIso([
      tokenTimeline[0]?.at ?? null,
      sessionTimeline[0]?.at ?? null,
    ])
      ? earliestIso([tokenTimeline[0]?.at, sessionTimeline[0]?.at])
      : null,
    publicProfileEnabled: input.publicProfileEnabled,
    publicProfileUpdatedAt: input.publicProfileUpdatedAt?.toISOString() ?? null,
    activeDayKeys: sortedActivityDayKeys,
    todayKey,
    yesterdayKey,
    totalTokens,
    totalSessions: eligibleSessions.length,
    totalActiveSeconds,
    tokenTimeline,
    costTimeline,
    totalEstimatedCostUsd,
    sessionTimeline,
    activeSecondsTimeline,
    modelTimeline,
    toolTimeline,
    projectTimeline,
    deviceTimeline,
    reasoningShare30d,
    cacheShare30d,
    topProjectShare30d,
    recentWindowUnlockedAt: latestIso([
      lastRecentBucketAt,
      lastRecentSessionAt,
    ]),
    followingCount: input.following.length,
    firstFollowingAt: input.following[0]?.createdAt.toISOString() ?? null,
    followingTimeline: input.following.map((record) =>
      record.createdAt.toISOString(),
    ),
    followerCount: input.followers.length,
    firstFollowerAt: input.followers[0]?.createdAt.toISOString() ?? null,
    followerTimeline: input.followers.map((record) =>
      record.createdAt.toISOString(),
    ),
    mutualCount: mutualEffectiveDates.length,
    mutualReachedAt: mutualEffectiveDates[2] ?? null,
    mutualTimeline: mutualEffectiveDates,
    currentPersona,
    leaderboardDayRank: leaderboardRanks.day,
    leaderboardWeekRank: leaderboardRanks.week,
    leaderboardMonthRank: leaderboardRanks.month,
    leaderboardAllTimeRank: leaderboardRanks.all_time,
  };
}

function normalizeStoredAchievementRecord(row: {
  code: string;
  awardCount: number;
  firstAwardedAt: Date | null;
  lastAwardedAt: Date | null;
  state: unknown;
}): StoredAchievementRecord | null {
  return {
    code: row.code as StoredAchievementRecord["code"],
    awardCount: row.awardCount,
    firstAwardedAt: row.firstAwardedAt?.toISOString() ?? null,
    lastAwardedAt: row.lastAwardedAt?.toISOString() ?? null,
    state:
      row.state && typeof row.state === "object"
        ? (row.state as StoredAchievementRecord["state"])
        : null,
  };
}

async function loadAchievementMetrics(userId: string) {
  const [
    preference,
    buckets,
    sessions,
    following,
    followers,
    catalog,
    exclusions,
  ] = await Promise.all([
    getUsagePreference(userId),
    prisma.usageBucket.findMany({
      where: {
        userId,
        source: getLeaderboardEligibleSourceFilter(),
      },
      select: {
        bucketStart: true,
        totalTokens: true,
        inputTokens: true,
        outputTokens: true,
        reasoningTokens: true,
        cachedTokens: true,
        cacheCreationTokens: true,
        model: true,
        source: true,
        projectKey: true,
        deviceId: true,
      },
      orderBy: { bucketStart: "asc" },
    }),
    prisma.usageSession.findMany({
      where: {
        userId,
        source: getLeaderboardEligibleSourceFilter(),
      },
      select: {
        source: true,
        sessionHash: true,
        firstMessageAt: true,
        lastMessageAt: true,
        activeSeconds: true,
        totalTokens: true,
        messageCount: true,
        deviceId: true,
      },
      orderBy: { firstMessageAt: "asc" },
    }),
    prisma.follow.findMany({
      where: { followerId: userId },
      select: {
        followingId: true,
        createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    }),
    prisma.follow.findMany({
      where: { followingId: userId },
      select: {
        followerId: true,
        createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    }),
    getPricingCatalog(),
    getActiveLeaderboardExclusions(prisma, [userId]),
  ]);
  const publicProfileEnabled = preference.publicProfileEnabled ?? false;
  // Private profiles are excluded from global leaderboards, so skip the 4x
  // full-table rank scans completely when the profile is not public.
  const leaderboardRanks = publicProfileEnabled
    ? await getUserGlobalLeaderboardRanksByTotalTokens(userId)
    : {
        day: null,
        week: null,
        month: null,
        all_time: null,
      };

  return buildAllTimeMetrics({
    timezone: preference.timezone,
    buckets: buckets.filter(
      (b) =>
        !isBucketExcludedFromLeaderboard(
          { userId, source: b.source, bucketStart: b.bucketStart },
          exclusions,
        ),
    ),
    sessions: sessions.filter(
      (s) =>
        !isSessionExcludedFromLeaderboard(
          { userId, source: s.source, firstMessageAt: s.firstMessageAt },
          exclusions,
        ),
    ),
    following,
    followers,
    publicProfileEnabled,
    publicProfileUpdatedAt: preference.updatedAt ?? null,
    leaderboardRanks,
    catalog,
  });
}

function toStoredAchievementRecords(
  rows: Parameters<typeof normalizeStoredAchievementRecord>[0][],
) {
  return rows.reduce<StoredAchievementRecord[]>((acc, row) => {
    const record = normalizeStoredAchievementRecord(row);
    if (record) acc.push(record);
    return acc;
  }, []);
}

function toAchievementAwardRow(award: PlannedAchievementAward) {
  return {
    userId: award.userId,
    code: award.code,
    awardedAt: new Date(award.awardedAt),
    source: award.source,
    dedupeKey: award.dedupeKey,
    pointsAwarded: award.pointsAwarded,
    progressValue: award.progressValue,
    thresholdValue: award.thresholdValue,
    context: award.context,
  };
}

function isSameAchievementRecord(
  next: StoredAchievementRecord,
  stored: StoredAchievementRecord,
) {
  return (
    next.awardCount === stored.awardCount &&
    next.firstAwardedAt === stored.firstAwardedAt &&
    next.lastAwardedAt === stored.lastAwardedAt &&
    // A plan without state leaves the stored state alone.
    (next.state === null ||
      next.state.lastQualified === stored.state?.lastQualified)
  );
}

/**
 * Records the plan actually changed.
 *
 * The plan carries every stored record, including leaderboard badges it never
 * evaluates. Writing those back used to overwrite an increment a concurrent
 * finalization had just made; only changed rows are written now. A code that
 * was never awarded still gets no row.
 */
function listChangedAchievementRecords(
  planned: Map<AchievementCode, StoredAchievementRecord>,
  stored: StoredAchievementRecord[],
) {
  const storedByCode = new Map(stored.map((record) => [record.code, record]));

  return Array.from(planned.values()).filter((record) => {
    const existing = storedByCode.get(record.code);

    return existing
      ? !isSameAchievementRecord(record, existing)
      : record.awardCount > 0;
  });
}

/** Upsert changed award counts in one statement instead of one per code. */
async function upsertAchievementRecords(
  tx: Prisma.TransactionClient,
  userId: string,
  records: StoredAchievementRecord[],
  now: Date,
) {
  const nowLiteral = toUtcTimestampLiteral(now);
  const rows = records.map(
    (record) => Prisma.sql`(
      ${record.code}::text,
      ${countToPgInteger(record.awardCount)}::integer,
      ${record.firstAwardedAt === null ? null : toUtcTimestampLiteral(record.firstAwardedAt)}::timestamp(3),
      ${record.lastAwardedAt === null ? null : toUtcTimestampLiteral(record.lastAwardedAt)}::timestamp(3),
      ${record.state === null ? null : JSON.stringify(record.state)}::jsonb
    )`,
  );

  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "user_achievement" (
      "userId", "code", "awardCount", "firstAwardedAt", "lastAwardedAt",
      "state", "createdAt", "updatedAt"
    )
    SELECT
      ${userId}::text, v."code", v."awardCount", v."firstAwardedAt",
      v."lastAwardedAt", v."state", ${nowLiteral}::timestamp(3),
      ${nowLiteral}::timestamp(3)
    FROM (VALUES ${Prisma.join(rows)}) AS v(
      "code", "awardCount", "firstAwardedAt", "lastAwardedAt", "state"
    )
    ON CONFLICT ("userId", "code") DO UPDATE SET
      "awardCount" = EXCLUDED."awardCount",
      "firstAwardedAt" = EXCLUDED."firstAwardedAt",
      "lastAwardedAt" = EXCLUDED."lastAwardedAt",
      -- A record without state keeps the stored one, as the Prisma upsert did.
      "state" = COALESCE(EXCLUDED."state", "user_achievement"."state"),
      "updatedAt" = EXCLUDED."updatedAt"
  `);
}

/**
 * Plan and persist awards, counts, and the summary atomically under the user's
 * advisory lock.
 *
 * `buildAchievementAwardPlan` emits at most one delta row per achievement code,
 * so writing the ledger inside the locked transaction is always O(1) and keeps
 * range-keyed `threshold_step` awards strictly atomic with `user_achievement`
 * counts and `user_arena_summary` scores. Leaderboard finalization uses the
 * same lock, so neither side can overwrite the other.
 */
async function writeAchievementState(input: {
  userId: string;
  metrics: AchievementInputMetrics;
  statuses: AchievementStatus[];
  source: AchievementAwardSource;
  evaluatedAt: string;
}) {
  const now = new Date();

  return prisma.$transaction(
    async (tx) => {
      await lockAdvisoryKeys(tx, ADVISORY_LOCK_NAMESPACE.achievementState, [
        input.userId,
      ]);
      const stored = toStoredAchievementRecords(
        await tx.userAchievement.findMany({ where: { userId: input.userId } }),
      );
      const plan = buildAchievementAwardPlan({
        userId: input.userId,
        evaluatedAt: input.evaluatedAt,
        source: input.source,
        statuses: input.statuses,
        records: stored,
      });

      if (plan.awards.length > 0) {
        await tx.achievementAward.createMany({
          data: plan.awards.map(toAchievementAwardRow),
          skipDuplicates: true,
        });
      }

      const changed = listChangedAchievementRecords(plan.records, stored);
      if (changed.length > 0) {
        await upsertAchievementRecords(tx, input.userId, changed, now);
      }

      const pageData = buildAchievementsPageDataFromStatuses({
        metrics: input.metrics,
        achievements: mergeAchievementRecords(input.statuses, plan.records),
      });
      const summary = {
        score: countToPgInteger(pageData.summary.score),
        level: pageData.summary.level,
        totalTokens: tokenCountToBigInt(input.metrics.totalTokens),
        totalEstimatedCostUsd: input.metrics.totalEstimatedCostUsd,
        totalActiveSeconds: countToPgInteger(input.metrics.totalActiveSeconds),
        totalSessions: countToPgInteger(input.metrics.totalSessions),
        totalActiveDays: countToPgInteger(pageData.summary.totalActiveDays),
        computedAt: now,
      };

      await tx.userArenaSummary.upsert({
        where: { userId: input.userId },
        update: summary,
        create: { userId: input.userId, ...summary },
      });

      return { records: plan.records, pageData };
    },
    { timeout: getTransactionTimeoutMs() },
  );
}

async function synchronizeUserAchievements(input: {
  userId: string;
  metrics: AchievementInputMetrics;
  source: AchievementAwardSource;
}) {
  const evaluatedAt = new Date().toISOString();
  const statuses = buildAchievementStatuses(input.metrics);

  const result = await writeAchievementState({
    userId: input.userId,
    metrics: input.metrics,
    statuses,
    source: input.source,
    evaluatedAt,
  });

  rememberAchievementNotificationData(
    input.userId,
    buildAchievementNotificationData(result.pageData),
  );

  return result;
}

/**
 * Re-evaluate every achievement for a user and persist the results.
 *
 * This is the expensive path: it replays the user's whole bucket and session
 * history and runs four global rank queries, so it only belongs after writes
 * (ingest, follow) and on the owner's own pages — never on a public profile
 * view. It refreshes `UserArenaSummary` so those views can read a row instead.
 */
async function refreshUserAchievements(
  userId: string,
  source: AchievementAwardSource,
) {
  await settlePendingLeaderboardPeriods();
  const metrics = await loadAchievementMetrics(userId);
  return synchronizeUserAchievements({ userId, metrics, source });
}

export async function synchronizeAchievementsForUser(
  userId: string,
  source: AchievementAwardSource = "manual",
) {
  const { records } = await refreshUserAchievements(userId, source);
  return records;
}

type BackgroundAchievementSync = {
  source: AchievementAwardSource;
  rerun: boolean;
  done: Promise<void>;
};

const backgroundAchievementSyncs = new Map<string, BackgroundAchievementSync>();

async function runBackgroundAchievementSync(
  userId: string,
  sync: BackgroundAchievementSync,
) {
  try {
    do {
      sync.rerun = false;
      try {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- a rerun has to see what the previous pass wrote
        await synchronizeAchievementsForUser(userId, sync.source);
      } catch (error) {
        console.error("Failed to synchronize achievements", {
          userId,
          source: sync.source,
          error,
        });
      }
    } while (sync.rerun);
  } finally {
    backgroundAchievementSyncs.delete(userId);
  }
}

/**
 * Whether a user's follow counts reach a social award they do not hold yet.
 *
 * Social awards are issued once each, so this is the only way a follow change
 * can award anything. Three counts answer it, where a full synchronization
 * replays the user's entire usage history.
 */
async function hasDueSocialAward(userId: string) {
  const [following, followers, mutual, held] = await Promise.all([
    prisma.follow.count({ where: { followerId: userId } }),
    prisma.follow.count({ where: { followingId: userId } }),
    prisma.follow.count({
      where: {
        followerId: userId,
        following: { following: { some: { followingId: userId } } },
      },
    }),
    prisma.userAchievement.findMany({
      where: {
        userId,
        code: { in: Object.keys(SOCIAL_ACHIEVEMENT_TARGETS) },
        awardCount: { gt: 0 },
      },
      select: { code: true },
    }),
  ]);
  const counts = { following, followers, mutual };
  const heldCodes = new Set(held.map((row) => row.code));

  return Object.entries(SOCIAL_ACHIEVEMENT_TARGETS).some(
    ([code, { count, target }]) =>
      counts[count] >= target && !heldCodes.has(code),
  );
}

/**
 * Re-evaluate a user after a new follow, if it can have awarded anything.
 *
 * A follow change used to replay both accounts' whole histories every time,
 * so toggling a follow on many targets queued that many full replays. Like
 * `synchronizeAchievementsInBackground`, this logs a failure instead of
 * throwing: it runs after the follow has been saved and answered.
 */
export async function synchronizeSocialAchievementsIfDue(userId: string) {
  try {
    if (!(await hasDueSocialAward(userId))) {
      return;
    }
  } catch (error) {
    console.error("Failed to check social achievements", { userId, error });
    return;
  }

  await synchronizeAchievementsInBackground(userId, "social");
}

/**
 * Synchronize a user's achievements once the triggering response is sent.
 *
 * Callers have already committed the change that made achievements stale, so a
 * failure is logged instead of thrown: an upload or a follow must not be
 * reported as failed because the award pass behind it timed out. A call for a
 * user whose pass is still running folds into one more pass after it, so
 * repeated triggers cannot stack full-history replays.
 */
export function synchronizeAchievementsInBackground(
  userId: string,
  source: AchievementAwardSource,
): Promise<void> {
  const running = backgroundAchievementSyncs.get(userId);

  if (running) {
    running.source = source;
    running.rerun = true;
    return running.done;
  }

  const sync: BackgroundAchievementSync = {
    source,
    rerun: false,
    done: Promise.resolve(),
  };
  backgroundAchievementSyncs.set(userId, sync);
  sync.done = runBackgroundAchievementSync(userId, sync);
  return sync.done;
}

/**
 * Page data for the owner's achievement views.
 *
 * Awards are issued here too, but a failed award pass falls back to the awards
 * already stored instead of failing the page: the owner still sees current
 * progress, and the next upload or visit retries the pass.
 */
async function loadAchievementsPageData(
  userId: string,
): Promise<AchievementsPageData> {
  await settlePendingLeaderboardPeriods();
  const metrics = await loadAchievementMetrics(userId);

  try {
    const { pageData } = await synchronizeUserAchievements({
      userId,
      metrics,
      source: "manual",
    });
    return pageData;
  } catch (error) {
    console.error("Failed to synchronize achievements for a page view", {
      userId,
      error,
    });
  }

  const stored = toStoredAchievementRecords(
    await prisma.userAchievement.findMany({ where: { userId } }),
  );

  return buildAchievementsPageDataFromStatuses({
    metrics,
    achievements: mergeAchievementRecords(
      buildAchievementStatuses(metrics),
      new Map(stored.map((record) => [record.code, record])),
    ),
  });
}

export async function getAchievementsPageData(
  userId: string,
): Promise<AchievementsPageData> {
  return loadAchievementsPageData(userId);
}

type ProfileArenaSummary = {
  score: number;
  level: number;
  totalActiveDays: number | null;
};

/**
 * Read a profile's score without issuing awards or replaying usage history.
 * Missing or older summaries use the per-code achievement counts, whose size
 * does not grow with the award ledger. Only achievement synchronization writes
 * the summary; a public read must not overwrite a concurrent synchronization.
 */
export async function getArenaSummaryForProfile(
  userId: string,
): Promise<ProfileArenaSummary> {
  const stored = await prisma.userArenaSummary.findUnique({
    where: { userId },
  });

  let score = stored?.score ?? 0;
  let level = stored?.level ?? getArenaLevelFromScore(score);
  const hasNewAchievement = stored
    ? await prisma.userAchievement.findFirst({
        where: { userId, updatedAt: { gt: stored.computedAt } },
        select: { code: true },
      })
    : null;

  if (!stored || hasNewAchievement) {
    const achievements = await prisma.userAchievement.findMany({
      where: { userId },
      select: { code: true, awardCount: true },
    });
    score = countToPgInteger(
      achievements.reduce(
        (sum, achievement) =>
          sum +
          (achievementDefinitionMap.get(achievement.code as AchievementCode)
            ?.points ?? 0) *
            achievement.awardCount,
        0,
      ),
    );
    level = getArenaLevelFromScore(score);
  }

  return {
    score,
    level,
    totalActiveDays: stored?.totalActiveDays ?? null,
  };
}

export const ACHIEVEMENT_SUMMARY_RATE_LIMIT = {
  limit: 30,
  windowMs: 60_000,
} as const;

export const achievementSummaryRateLimiter = new SlidingWindowRateLimiter(
  ACHIEVEMENT_SUMMARY_RATE_LIMIT,
);

const ACHIEVEMENT_SUMMARY_CACHE_TTL_MS = 60_000;
const ACHIEVEMENT_SUMMARY_CACHE_MAX_ENTRIES = 2048;
const ACHIEVEMENT_SUMMARY_FRESH_MS = 5 * 60_000;

type CachedNotificationSummary = {
  data: AchievementNotificationData;
  expiresAt: number;
};

const notificationSummaryCache = new BoundedMap<
  string,
  CachedNotificationSummary
>(ACHIEVEMENT_SUMMARY_CACHE_MAX_ENTRIES);

const pendingStoredSummaries = new Map<
  string,
  Promise<{ data: AchievementNotificationData; needsRefresh: boolean }>
>();

const pendingNotificationComputations = new Map<
  string,
  Promise<AchievementNotificationData>
>();

function rememberAchievementNotificationData(
  userId: string,
  data: AchievementNotificationData,
) {
  notificationSummaryCache.set(userId, {
    data,
    expiresAt: Date.now() + ACHIEVEMENT_SUMMARY_CACHE_TTL_MS,
  });
}

function buildStoredSummaryMetrics(input: {
  timezone: string;
  publicProfileEnabled: boolean;
  publicProfileUpdatedAt: Date | null;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  totalActiveSeconds: number;
  totalSessions: number;
  totalActiveDays: number;
  now: Date;
}): AchievementInputMetrics {
  const todayKey = formatDateInput(input.now, input.timezone);
  const yesterdayKey = previousDateKey(todayKey);
  const hasUsage = input.totalTokens > 0 || input.totalSessions > 0;
  // Use placeholder past dates solely so active_days_* targets reflect stored
  // progress without falsely implying an active streak today.
  const activeDayKeys = Array.from(
    { length: Math.min(Math.max(0, input.totalActiveDays), 365) },
    () => "1970-01-01",
  );

  return {
    timezone: input.timezone,
    firstSyncAt: hasUsage ? input.now.toISOString() : null,
    publicProfileEnabled: input.publicProfileEnabled,
    publicProfileUpdatedAt: input.publicProfileUpdatedAt?.toISOString() ?? null,
    activeDayKeys,
    todayKey,
    yesterdayKey,
    totalTokens: input.totalTokens,
    totalSessions: input.totalSessions,
    totalActiveSeconds: input.totalActiveSeconds,
    tokenTimeline: [],
    costTimeline: [],
    totalEstimatedCostUsd: input.totalEstimatedCostUsd,
    sessionTimeline: [],
    activeSecondsTimeline: [],
    modelTimeline: [],
    toolTimeline: [],
    projectTimeline: [],
    deviceTimeline: [],
    reasoningShare30d: 0,
    cacheShare30d: 0,
    topProjectShare30d: 0,
    recentWindowUnlockedAt: null,
    followingCount: 0,
    firstFollowingAt: null,
    followingTimeline: [],
    followerCount: 0,
    firstFollowerAt: null,
    followerTimeline: [],
    mutualCount: 0,
    mutualReachedAt: null,
    mutualTimeline: [],
    currentPersona: null,
    leaderboardDayRank: null,
    leaderboardWeekRank: null,
    leaderboardMonthRank: null,
    leaderboardAllTimeRank: null,
  };
}

/**
 * Read-only achievement summary for `GET /api/achievements/summary`.
 *
 * Serves directly from the bounded process cache or the materialized
 * `UserArenaSummary` + `UserAchievement` rows without settling leaderboard
 * periods, scanning usage history, or opening a write transaction. Callers can
 * schedule `synchronizeAchievementsInBackground` via `after()` only when
 * `needsRefresh` is true.
 */
export async function getStoredAchievementSummary(
  userId: string,
): Promise<{ data: AchievementNotificationData; needsRefresh: boolean }> {
  const now = Date.now();
  const cached = notificationSummaryCache.get(userId);
  if (cached) {
    if (cached.expiresAt > now) {
      return { data: cached.data, needsRefresh: false };
    }
    notificationSummaryCache.delete(userId);
  }

  const inflight = pendingStoredSummaries.get(userId);
  if (inflight) {
    return inflight;
  }

  const promise = (async () => {
    const [preference, summary, storedRows] = await Promise.all([
      getUsagePreference(userId),
      prisma.userArenaSummary.findUnique({
        where: { userId },
      }),
      prisma.userAchievement.findMany({
        where: { userId },
        select: {
          code: true,
          awardCount: true,
          firstAwardedAt: true,
          lastAwardedAt: true,
          state: true,
          updatedAt: true,
        },
      }),
    ]);

    const currentDate = new Date();
    const storedRecords = toStoredAchievementRecords(storedRows);
    const metrics = buildStoredSummaryMetrics({
      timezone: preference.timezone,
      publicProfileEnabled: preference.publicProfileEnabled ?? false,
      publicProfileUpdatedAt: preference.updatedAt ?? null,
      totalTokens: tokenCountToNumber(summary?.totalTokens),
      totalEstimatedCostUsd: summary?.totalEstimatedCostUsd ?? 0,
      totalActiveSeconds: summary?.totalActiveSeconds ?? 0,
      totalSessions: summary?.totalSessions ?? 0,
      totalActiveDays: summary?.totalActiveDays ?? 0,
      now: currentDate,
    });
    const pageData = buildAchievementsPageDataFromStatuses({
      metrics,
      achievements: mergeAchievementRecords(
        buildAchievementStatuses(metrics),
        new Map(storedRecords.map((record) => [record.code, record])),
      ),
    });
    const hasNewAchievement = summary
      ? storedRows.some((row) => row.updatedAt > summary.computedAt)
      : false;
    const data = buildAchievementNotificationData(pageData);

    if (summary && !hasNewAchievement) {
      data.score = summary.score;
      data.level = summary.level;
    }

    const isFresh =
      summary !== null &&
      !hasNewAchievement &&
      currentDate.getTime() - summary.computedAt.getTime() <
        ACHIEVEMENT_SUMMARY_FRESH_MS;

    if (isFresh) {
      rememberAchievementNotificationData(userId, data);
    }

    return { data, needsRefresh: !isFresh };
  })().finally(() => {
    pendingStoredSummaries.delete(userId);
  });

  pendingStoredSummaries.set(userId, promise);
  return promise;
}

export async function getAchievementNotificationData(
  userId: string,
): Promise<AchievementNotificationData> {
  const inflight = pendingNotificationComputations.get(userId);
  if (inflight) {
    return inflight;
  }

  const promise = (async () => {
    const data = buildAchievementNotificationData(
      await loadAchievementsPageData(userId),
    );
    rememberAchievementNotificationData(userId, data);
    return data;
  })().finally(() => {
    pendingNotificationComputations.delete(userId);
  });

  pendingNotificationComputations.set(userId, promise);
  return promise;
}

/** Reset summary caches and rate limiter for isolated unit tests. */
export function resetAchievementSummaryState() {
  achievementSummaryRateLimiter.reset();
  notificationSummaryCache.clear();
  pendingStoredSummaries.clear();
  pendingNotificationComputations.clear();
}
