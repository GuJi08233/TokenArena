import "server-only";

import { achievementDefinitionMap } from "@/lib/achievements/catalog";
import { getArenaSummaryForProfile } from "@/lib/achievements/queries";
import type {
  AchievementCode,
  AchievementTier,
} from "@/lib/achievements/types";
import { normalizeUsername } from "@/lib/auth-username";
import { getShanghaiDateKey } from "@/lib/leaderboard/date";
import { getPricingCatalog, type PricingCatalog } from "@/lib/pricing/catalog";
import {
  estimateCostUsd,
  type PricingModelMatch,
  resolveOfficialPricingMatch,
} from "@/lib/pricing/resolve";
import { prisma } from "@/lib/prisma";
import { SlidingWindowRateLimiter } from "@/lib/rate-limit";
import {
  getHeatmapLevel,
  getHeatmapLevelThresholds,
} from "@/lib/social/heatmap-levels";
import {
  createBoundedTtlCache,
  PUBLIC_SVG_IP_RATE_LIMIT,
  PUBLIC_SVG_USERNAME_RATE_LIMIT,
} from "@/lib/social/route-guards";
import { toUtcTimestampLiteral } from "@/lib/sql-timestamp";
import { tokenCountToNumber } from "@/lib/token-counts";
import { getCacheHitRate } from "@/lib/usage/format";
import {
  getLeaderboardEligibleSourceFilter,
  getUsageSourceLabel,
  LEADERBOARD_ELIGIBLE_TOOL_SOURCES,
  normalizeUsageSource,
} from "@/lib/usage/sources";
import { Prisma } from "../../generated/prisma/client";
import {
  ANNUAL_SUMMARY_MIN_YEAR,
  getAnnualReferenceEndDateKey,
  getCurrentShanghaiYear,
  getDefaultAnnualSummaryYear,
  parseAnnualSummaryYear,
  resolveAnnualSummaryWindow,
} from "./date";
import {
  buildAnnualComparisons,
  buildAnnualRhythm,
  computeAnnualStreaks,
  computeTopPercentile,
  resolveAnnualPersona,
} from "./metrics";
import type {
  AnnualSummaryData,
  AnnualSummaryHighlightedAchievement,
  AnnualSummaryModelItem,
  AnnualSummaryMonthItem,
  AnnualSummaryPeakDay,
  AnnualSummaryPeakMonth,
  AnnualSummaryToolItem,
} from "./types";

const ANNUAL_CARD_SVG_CACHE_TTL_MS = 60_000;
const ANNUAL_CARD_SVG_CACHE_MAX_ENTRIES = 1024;
const TOP_LIST_LIMIT = 5;
const HIGHLIGHTED_ACHIEVEMENTS_LIMIT = 5;

const TIER_PRIORITY: Record<AchievementTier, number> = {
  bronze: 0,
  silver: 1,
  gold: 2,
  special: 3,
};

const annualUserSelect = {
  id: true,
  username: true,
  name: true,
  image: true,
  usagePreference: {
    select: {
      bio: true,
      publicProfileEnabled: true,
    },
  },
} as const;

type LoadedAnnualUser = {
  id: string;
  username: string;
  name: string | null;
  image: string | null;
  usagePreference: {
    bio: string | null;
    publicProfileEnabled: boolean;
  } | null;
};

type RhythmSqlRow = {
  hour: number | bigint;
  isWeekend: boolean;
  totalTokens: bigint | number | null;
};

type AnnualRankSqlRow = {
  rank: bigint | number | null;
  totalRankedUsers: bigint | number | null;
};

type AvailableYearSqlRow = {
  year: number | bigint;
};

export const annualCardSvgIpRateLimiter = new SlidingWindowRateLimiter(
  PUBLIC_SVG_IP_RATE_LIMIT,
);

export const annualCardSvgUsernameRateLimiter = new SlidingWindowRateLimiter(
  PUBLIC_SVG_USERNAME_RATE_LIMIT,
);

export const annualCardSvgCache = createBoundedTtlCache<string | null>({
  maxEntries: ANNUAL_CARD_SVG_CACHE_MAX_ENTRIES,
  ttlMs: ANNUAL_CARD_SVG_CACHE_TTL_MS,
});

/** Reset annual SVG route rate limiters and TTL cache for isolated unit tests. */
export function resetAnnualCardSvgGuards() {
  annualCardSvgIpRateLimiter.reset();
  annualCardSvgUsernameRateLimiter.reset();
  annualCardSvgCache.clear();
}

function parseShanghaiMonth(dateKey: string): number {
  return Number(dateKey.slice(5, 7));
}

function isTimestampInWindow(
  value: Date | null | undefined,
  startUtc: Date,
  endUtcExclusive: Date,
): value is Date {
  if (!value) {
    return false;
  }
  const time = value.getTime();
  return time >= startUtc.getTime() && time < endUtcExclusive.getTime();
}

async function fetchAvailableYears(userId: string): Promise<number[]> {
  const rows = await prisma.$queryRaw<AvailableYearSqlRow[]>(Prisma.sql`
    SELECT DISTINCT EXTRACT(YEAR FROM ("statDate" + INTERVAL '8 hours'))::int AS year
    FROM leaderboard_user_day
    WHERE "userId" = ${userId}
      AND ("totalTokens" > 0 OR "sessions" > 0)
    ORDER BY year DESC
  `);

  return rows.map((row) => Number(row.year));
}

async function fetchAnnualRhythmRows(input: {
  userId: string;
  startUtc: Date;
  endUtcExclusive: Date;
}): Promise<RhythmSqlRow[]> {
  if (LEADERBOARD_ELIGIBLE_TOOL_SOURCES.length === 0) {
    return [];
  }

  const startIso = toUtcTimestampLiteral(input.startUtc);
  const endIso = toUtcTimestampLiteral(input.endUtcExclusive);

  return prisma.$queryRaw<RhythmSqlRow[]>(Prisma.sql`
    WITH per_device AS (
      SELECT
        b."source",
        b."model",
        b."bucketStart",
        b."inputTokens",
        b."outputTokens",
        b."reasoningTokens",
        b."cachedTokens",
        b."cacheCreationTokens",
        b."totalTokens",
        COUNT(*) AS copies
      FROM "UsageBucket" b
      WHERE b."userId" = ${input.userId}
        AND b."source" IN (${Prisma.join(LEADERBOARD_ELIGIBLE_TOOL_SOURCES)})
        AND b."bucketStart" >= ${startIso}::timestamp(3)
        AND b."bucketStart" < ${endIso}::timestamp(3)
        AND NOT EXISTS (
          SELECT 1
          FROM "leaderboard_exclusion" e
          WHERE e."active" = true
            AND e."userId" = b."userId"
            AND (e."source" IS NULL OR e."source" = b."source")
            AND (e."windowStart" IS NULL OR b."bucketStart" >= e."windowStart")
            AND (e."windowEnd" IS NULL OR b."bucketStart" <= e."windowEnd")
        )
      GROUP BY
        b."source",
        b."model",
        b."bucketStart",
        b."inputTokens",
        b."outputTokens",
        b."reasoningTokens",
        b."cachedTokens",
        b."cacheCreationTokens",
        b."totalTokens",
        b."deviceId"
    ),
    deduped AS (
      SELECT
        "bucketStart",
        "totalTokens",
        MAX(copies) AS n
      FROM per_device
      GROUP BY
        "source",
        "model",
        "bucketStart",
        "inputTokens",
        "outputTokens",
        "reasoningTokens",
        "cachedTokens",
        "cacheCreationTokens",
        "totalTokens"
    )
    SELECT
      EXTRACT(HOUR FROM ("bucketStart" + INTERVAL '8 hours'))::int AS hour,
      (EXTRACT(DOW FROM ("bucketStart" + INTERVAL '8 hours')) IN (0, 6)) AS "isWeekend",
      LEAST(SUM("totalTokens"::numeric * n), 9223372036854775807)::bigint AS "totalTokens"
    FROM deduped
    GROUP BY 1, 2
  `);
}

async function fetchAnnualGlobalRanking(input: {
  userId: string;
  startUtc: Date;
  endUtcExclusive: Date;
}): Promise<{ globalRank: number | null; totalRankedUsers: number }> {
  const startIso = toUtcTimestampLiteral(input.startUtc);
  const endIso = toUtcTimestampLiteral(input.endUtcExclusive);

  const rows = await prisma.$queryRaw<AnnualRankSqlRow[]>(Prisma.sql`
    WITH sums AS (
      SELECT
        l."userId",
        -- Clamped so one account's reported totals cannot overflow the cast
        -- and fail the ranking for every user.
        LEAST(SUM(l."totalTokens"), 9223372036854775807)::bigint AS total
      FROM leaderboard_user_day l
      INNER JOIN "UsagePreference" up ON up."userId" = l."userId"
      WHERE up."publicProfileEnabled" = true
        AND l."statDate" >= ${startIso}::timestamp(3)
        AND l."statDate" < ${endIso}::timestamp(3)
      GROUP BY l."userId"
      HAVING SUM(l."totalTokens") > 0
    ),
    ranked AS (
      SELECT
        "userId",
        ROW_NUMBER() OVER (ORDER BY total DESC, "userId" ASC) AS rank
      FROM sums
    )
    SELECT
      (SELECT rank FROM ranked WHERE "userId" = ${input.userId}) AS rank,
      (SELECT COUNT(*)::bigint FROM sums) AS "totalRankedUsers"
  `);

  const row = rows[0];
  const globalRank = row?.rank != null ? Number(row.rank) : null;
  const totalRankedUsers =
    row?.totalRankedUsers != null ? Number(row.totalRankedUsers) : 0;

  return { globalRank, totalRankedUsers };
}

function buildHighlightedAchievements(input: {
  awards: Array<{ code: string; awardedAt: Date }>;
  userAchievements: Array<{
    code: string;
    firstAwardedAt: Date | null;
    lastAwardedAt: Date | null;
  }>;
  startUtc: Date;
  endUtcExclusive: Date;
}): {
  achievementsUnlockedInYear: number;
  highlightedAchievements: AnnualSummaryHighlightedAchievement[];
} {
  const latestByCode = new Map<string, Date>();

  for (const award of input.awards) {
    if (!achievementDefinitionMap.has(award.code as AchievementCode)) {
      continue;
    }
    const existing = latestByCode.get(award.code);
    if (!existing || award.awardedAt.getTime() > existing.getTime()) {
      latestByCode.set(award.code, award.awardedAt);
    }
  }

  for (const row of input.userAchievements) {
    if (!achievementDefinitionMap.has(row.code as AchievementCode)) {
      continue;
    }
    const inWindowDate = isTimestampInWindow(
      row.lastAwardedAt,
      input.startUtc,
      input.endUtcExclusive,
    )
      ? row.lastAwardedAt
      : isTimestampInWindow(
            row.firstAwardedAt,
            input.startUtc,
            input.endUtcExclusive,
          )
        ? row.firstAwardedAt
        : null;

    if (!inWindowDate) {
      continue;
    }

    const existing = latestByCode.get(row.code);
    if (!existing || inWindowDate.getTime() > existing.getTime()) {
      latestByCode.set(row.code, inWindowDate);
    }
  }

  const ranked = Array.from(latestByCode.entries())
    .flatMap(([code, awardedAt]) => {
      const def = achievementDefinitionMap.get(code as AchievementCode);
      if (!def) {
        return [];
      }
      return [
        {
          code: def.code,
          tier: def.tier,
          iconKey: def.iconKey,
          awardedAt: awardedAt.toISOString(),
          awardedAtMs: awardedAt.getTime(),
          tierPriority: TIER_PRIORITY[def.tier] ?? 0,
        },
      ];
    })
    .sort((left, right) => {
      if (right.tierPriority !== left.tierPriority) {
        return right.tierPriority - left.tierPriority;
      }
      if (right.awardedAtMs !== left.awardedAtMs) {
        return right.awardedAtMs - left.awardedAtMs;
      }
      return left.code.localeCompare(right.code);
    });

  return {
    achievementsUnlockedInYear: ranked.length,
    highlightedAchievements: ranked
      .slice(0, HIGHLIGHTED_ACHIEVEMENTS_LIMIT)
      .map(({ code, tier, iconKey, awardedAt }) => ({
        code,
        tier,
        iconKey,
        awardedAt,
      })),
  };
}

function priceModelDayRow(
  row: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    cacheCreationTokens: number;
  },
  catalog: PricingCatalog | null,
  matchCache: Map<string, PricingModelMatch | null>,
): number | null {
  if (!catalog) {
    return null;
  }

  let match = matchCache.get(row.model);
  if (match === undefined) {
    match = resolveOfficialPricingMatch(catalog, row.model);
    matchCache.set(row.model, match);
  }

  const estimate = estimateCostUsd(
    {
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
      cachedTokens: row.cachedTokens,
      cacheCreationTokens: row.cacheCreationTokens,
    },
    match?.cost,
  );

  return estimate ? estimate.totalUsd : null;
}

async function buildAnnualSummaryForLoadedUser(input: {
  user: LoadedAnnualUser;
  year: number;
  now: Date;
}): Promise<AnnualSummaryData | null> {
  const validYear = parseAnnualSummaryYear(input.year, input.now);
  if (validYear === null) {
    return null;
  }

  const window = resolveAnnualSummaryWindow(validYear, input.now);
  const currentShanghaiYear = getCurrentShanghaiYear(input.now);
  const defaultYear = getDefaultAnnualSummaryYear(input.now);
  const eligibleSources = getLeaderboardEligibleSourceFilter();

  const [
    userDays,
    modelDays,
    catalog,
    dbYears,
    rhythmRows,
    rankingRaw,
    arenaSummary,
    yearAwards,
    yearUserAchievements,
  ] = await Promise.all([
    prisma.leaderboardUserDay.findMany({
      where: {
        userId: input.user.id,
        statDate: {
          gte: window.startUtc,
          lt: window.endUtcExclusive,
        },
      },
      orderBy: { statDate: "asc" },
      select: {
        statDate: true,
        inputTokens: true,
        outputTokens: true,
        reasoningTokens: true,
        cachedTokens: true,
        cacheCreationTokens: true,
        totalTokens: true,
        activeSeconds: true,
        sessions: true,
        messages: true,
        userMessages: true,
      },
    }),
    prisma.leaderboardModelDay.findMany({
      where: {
        userId: input.user.id,
        source: eligibleSources,
        statDate: {
          gte: window.startUtc,
          lt: window.endUtcExclusive,
        },
      },
      select: {
        statDate: true,
        source: true,
        model: true,
        inputTokens: true,
        outputTokens: true,
        reasoningTokens: true,
        cachedTokens: true,
        cacheCreationTokens: true,
        totalTokens: true,
      },
    }),
    getPricingCatalog().catch(() => null),
    fetchAvailableYears(input.user.id).catch(() => []),
    fetchAnnualRhythmRows({
      userId: input.user.id,
      startUtc: window.startUtc,
      endUtcExclusive: window.endUtcExclusive,
    }).catch(() => []),
    fetchAnnualGlobalRanking({
      userId: input.user.id,
      startUtc: window.startUtc,
      endUtcExclusive: window.endUtcExclusive,
    }).catch(() => ({ globalRank: null, totalRankedUsers: 0 })),
    getArenaSummaryForProfile(input.user.id).catch(() => ({
      score: 0,
      level: 0,
      totalActiveDays: null,
    })),
    prisma.achievementAward
      .findMany({
        where: {
          userId: input.user.id,
          awardedAt: {
            gte: window.startUtc,
            lt: window.endUtcExclusive,
          },
        },
        orderBy: { awardedAt: "desc" },
        select: {
          code: true,
          awardedAt: true,
        },
      })
      .catch(() => []),
    prisma.userAchievement
      .findMany({
        where: {
          userId: input.user.id,
          awardCount: { gt: 0 },
          OR: [
            {
              firstAwardedAt: {
                gte: window.startUtc,
                lt: window.endUtcExclusive,
              },
            },
            {
              lastAwardedAt: {
                gte: window.startUtc,
                lt: window.endUtcExclusive,
              },
            },
          ],
        },
        select: {
          code: true,
          firstAwardedAt: true,
          lastAwardedAt: true,
        },
      })
      .catch(() => []),
  ]);

  const monthly: AnnualSummaryMonthItem[] = Array.from(
    { length: 12 },
    (_, index) => ({
      month: index + 1,
      totalTokens: 0,
      activeDays: 0,
      activeSeconds: 0,
      estimatedCostUsd: null,
    }),
  );
  const monthlyCost = Array.from({ length: 12 }, () => ({
    sum: 0,
    priced: false,
  }));

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let activeDays = 0;
  let totalActiveSeconds = 0;
  let totalSessions = 0;
  let totalMessages = 0;
  let totalUserMessages = 0;

  const activeDateKeys: string[] = [];
  const tokenDays: Array<{ date: string; totalTokens: number }> = [];
  let peakDay: AnnualSummaryPeakDay | null = null;

  for (const day of userDays) {
    const dateKey = getShanghaiDateKey(day.statDate);
    const month = parseShanghaiMonth(dateKey);
    const dayInput = Math.max(0, tokenCountToNumber(day.inputTokens));
    const dayOutput = Math.max(0, tokenCountToNumber(day.outputTokens));
    const dayReasoning = Math.max(0, tokenCountToNumber(day.reasoningTokens));
    const dayCached = Math.max(0, tokenCountToNumber(day.cachedTokens));
    const dayCacheCreation = Math.max(
      0,
      tokenCountToNumber(day.cacheCreationTokens),
    );
    const dayTotal = Math.max(0, tokenCountToNumber(day.totalTokens));
    const dayActiveSeconds = Math.max(0, day.activeSeconds);
    const daySessions = Math.max(0, day.sessions);
    const dayMessages = Math.max(0, day.messages);
    const dayUserMessages = Math.max(0, day.userMessages);

    inputTokens += dayInput;
    outputTokens += dayOutput;
    reasoningTokens += dayReasoning;
    cachedTokens += dayCached;
    cacheCreationTokens += dayCacheCreation;
    totalTokens += dayTotal;
    totalActiveSeconds += dayActiveSeconds;
    totalSessions += daySessions;
    totalMessages += dayMessages;
    totalUserMessages += dayUserMessages;

    const isActive = dayTotal > 0 || daySessions > 0 || dayActiveSeconds > 0;

    if (isActive) {
      activeDays += 1;
      activeDateKeys.push(dateKey);
    }

    if (month >= 1 && month <= 12) {
      const bucket = monthly[month - 1];
      bucket.totalTokens += dayTotal;
      bucket.activeSeconds += dayActiveSeconds;
      if (isActive) {
        bucket.activeDays += 1;
      }
    }

    if (dayTotal > 0) {
      tokenDays.push({ date: dateKey, totalTokens: dayTotal });

      if (
        !peakDay ||
        dayTotal > peakDay.totalTokens ||
        (dayTotal === peakDay.totalTokens &&
          dayActiveSeconds > peakDay.activeSeconds)
      ) {
        peakDay = {
          date: dateKey,
          totalTokens: dayTotal,
          activeSeconds: dayActiveSeconds,
          sessions: daySessions,
        };
      }
    }
  }

  const pricingMatchCache = new Map<string, PricingModelMatch | null>();
  const modelAggregates = new Map<
    string,
    {
      totalTokens: number;
      costSum: number;
      hasCost: boolean;
      sourceTokens: Map<string, number>;
    }
  >();
  const toolAggregates = new Map<
    string,
    {
      totalTokens: number;
      costSum: number;
      hasCost: boolean;
    }
  >();

  let totalCostSum = 0;
  let hasPricedTotal = false;
  let totalModelTokens = 0;

  for (const row of modelDays) {
    const normalizedSource = normalizeUsageSource(row.source);
    const rowInput = Math.max(0, tokenCountToNumber(row.inputTokens));
    const rowOutput = Math.max(0, tokenCountToNumber(row.outputTokens));
    const rowReasoning = Math.max(0, tokenCountToNumber(row.reasoningTokens));
    const rowCached = Math.max(0, tokenCountToNumber(row.cachedTokens));
    const rowCacheCreation = Math.max(
      0,
      tokenCountToNumber(row.cacheCreationTokens),
    );
    const rowTotal = Math.max(0, tokenCountToNumber(row.totalTokens));
    const rowCost = priceModelDayRow(
      {
        model: row.model,
        inputTokens: rowInput,
        outputTokens: rowOutput,
        reasoningTokens: rowReasoning,
        cachedTokens: rowCached,
        cacheCreationTokens: rowCacheCreation,
      },
      catalog,
      pricingMatchCache,
    );

    if (rowCost !== null) {
      totalCostSum += rowCost;
      hasPricedTotal = true;

      const month = parseShanghaiMonth(getShanghaiDateKey(row.statDate));
      if (month >= 1 && month <= 12) {
        monthlyCost[month - 1].sum += rowCost;
        monthlyCost[month - 1].priced = true;
      }
    }

    if (rowTotal <= 0) {
      continue;
    }

    totalModelTokens += rowTotal;

    let modelEntry = modelAggregates.get(row.model);
    if (!modelEntry) {
      modelEntry = {
        totalTokens: 0,
        costSum: 0,
        hasCost: false,
        sourceTokens: new Map(),
      };
      modelAggregates.set(row.model, modelEntry);
    }
    modelEntry.totalTokens += rowTotal;
    modelEntry.sourceTokens.set(
      normalizedSource,
      (modelEntry.sourceTokens.get(normalizedSource) ?? 0) + rowTotal,
    );
    if (rowCost !== null) {
      modelEntry.costSum += rowCost;
      modelEntry.hasCost = true;
    }

    let toolEntry = toolAggregates.get(normalizedSource);
    if (!toolEntry) {
      toolEntry = { totalTokens: 0, costSum: 0, hasCost: false };
      toolAggregates.set(normalizedSource, toolEntry);
    }
    toolEntry.totalTokens += rowTotal;
    if (rowCost !== null) {
      toolEntry.costSum += rowCost;
      toolEntry.hasCost = true;
    }
  }

  let peakMonth: AnnualSummaryPeakMonth | null = null;
  for (let index = 0; index < monthly.length; index += 1) {
    if (monthlyCost[index].priced) {
      monthly[index].estimatedCostUsd = monthlyCost[index].sum;
    }

    const item = monthly[index];
    if (
      item.totalTokens > 0 &&
      (!peakMonth || item.totalTokens > peakMonth.totalTokens)
    ) {
      peakMonth = {
        month: item.month,
        totalTokens: item.totalTokens,
        activeDays: item.activeDays,
      };
    }
  }

  const heatmapThresholds = getHeatmapLevelThresholds(
    tokenDays.map((day) => day.totalTokens),
  );
  const heatmap = tokenDays.map((day) => ({
    date: day.date,
    totalTokens: day.totalTokens,
    level: getHeatmapLevel(day.totalTokens, heatmapThresholds),
  }));

  const shareDenominator =
    totalModelTokens > 0 ? totalModelTokens : totalTokens;

  const topModels: AnnualSummaryModelItem[] = Array.from(
    modelAggregates.entries(),
  )
    .sort((left, right) => {
      if (right[1].totalTokens !== left[1].totalTokens) {
        return right[1].totalTokens - left[1].totalTokens;
      }
      return left[0].localeCompare(right[0]);
    })
    .slice(0, TOP_LIST_LIMIT)
    .map(([model, aggregate]) => {
      let primarySource = "";
      let primarySourceTokens = -1;
      for (const [source, tokens] of aggregate.sourceTokens.entries()) {
        if (
          tokens > primarySourceTokens ||
          (tokens === primarySourceTokens && source < primarySource)
        ) {
          primarySourceTokens = tokens;
          primarySource = source;
        }
      }

      return {
        model,
        source: primarySource,
        totalTokens: aggregate.totalTokens,
        share:
          shareDenominator > 0 ? aggregate.totalTokens / shareDenominator : 0,
        estimatedCostUsd: aggregate.hasCost ? aggregate.costSum : null,
      };
    });

  const topTools: AnnualSummaryToolItem[] = Array.from(toolAggregates.entries())
    .sort((left, right) => {
      if (right[1].totalTokens !== left[1].totalTokens) {
        return right[1].totalTokens - left[1].totalTokens;
      }
      return left[0].localeCompare(right[0]);
    })
    .slice(0, TOP_LIST_LIMIT)
    .map(([source, aggregate]) => ({
      source,
      label: getUsageSourceLabel(source),
      totalTokens: aggregate.totalTokens,
      share:
        shareDenominator > 0 ? aggregate.totalTokens / shareDenominator : 0,
      estimatedCostUsd: aggregate.hasCost ? aggregate.costSum : null,
    }));

  const activeRatio =
    window.elapsedDays > 0 ? Math.min(1, activeDays / window.elapsedDays) : 0;
  const cacheHitRate =
    getCacheHitRate({
      inputTokens,
      cachedTokens,
      cacheCreationTokens,
    }) ?? 0;
  const reasoningShare = totalTokens > 0 ? reasoningTokens / totalTokens : 0;
  const outputShare = totalTokens > 0 ? outputTokens / totalTokens : 0;

  const totals = {
    totalTokens,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens,
    cacheCreationTokens,
    estimatedCostUsd: hasPricedTotal ? totalCostSum : null,
    activeDays,
    activeRatio,
    totalActiveSeconds,
    totalSessions,
    totalMessages,
    totalUserMessages,
    cacheHitRate,
    reasoningShare,
    outputShare,
  };

  const referenceEndDateKey = getAnnualReferenceEndDateKey(window, input.now);
  const streaks = computeAnnualStreaks(activeDateKeys, referenceEndDateKey);

  const rhythm = buildAnnualRhythm(
    rhythmRows.map((row) => ({
      hour: Number(row.hour),
      isWeekend: Boolean(row.isWeekend),
      totalTokens: Math.max(0, tokenCountToNumber(row.totalTokens)),
    })),
  );

  const ranking = {
    globalRank: rankingRaw.globalRank,
    totalRankedUsers: rankingRaw.totalRankedUsers,
    topPercentile: computeTopPercentile(
      rankingRaw.globalRank,
      rankingRaw.totalRankedUsers,
    ),
  };

  const { achievementsUnlockedInYear, highlightedAchievements } =
    buildHighlightedAchievements({
      awards: yearAwards,
      userAchievements: yearUserAchievements,
      startUtc: window.startUtc,
      endUtcExclusive: window.endUtcExclusive,
    });

  const distinctModelCount = modelAggregates.size;
  const distinctToolCount = toolAggregates.size;

  const persona = resolveAnnualPersona({
    totalTokens: totals.totalTokens,
    reasoningShare: totals.reasoningShare,
    cacheHitRate: totals.cacheHitRate,
    chronotype: rhythm.chronotype,
    hourly: rhythm.hourly,
    distinctModelCount,
    distinctToolCount,
    activeDays: totals.activeDays,
    longestStreak: streaks.longestStreak,
  });

  const comparisons = buildAnnualComparisons(totals);

  const availableYears = Array.from(
    new Set([...dbYears, defaultYear, validYear]),
  )
    .filter(
      (candidate) =>
        Number.isInteger(candidate) &&
        candidate >= ANNUAL_SUMMARY_MIN_YEAR &&
        candidate <= currentShanghaiYear,
    )
    .sort((left, right) => right - left);

  const hasData =
    totals.totalTokens > 0 || totals.totalSessions > 0 || totals.activeDays > 0;

  return {
    year: validYear,
    generatedAt: input.now.toISOString(),
    isYearInProgress: window.isYearInProgress,
    totalDaysInYear: window.totalDaysInYear,
    elapsedDays: window.elapsedDays,
    availableYears,
    hasData,
    user: {
      id: input.user.id,
      username: input.user.username,
      name: input.user.name,
      image: input.user.image,
      bio: input.user.usagePreference?.bio ?? null,
      publicProfileEnabled:
        input.user.usagePreference?.publicProfileEnabled ?? false,
    },
    totals,
    streaks,
    peakDay,
    peakMonth,
    monthly,
    heatmap,
    topModels,
    topTools,
    distinctModelCount,
    distinctToolCount,
    rhythm,
    ranking,
    arena: {
      level: arenaSummary.level,
      totalScore: arenaSummary.score,
      achievementsUnlockedInYear,
      highlightedAchievements,
    },
    persona,
    comparisons,
  };
}

export async function getAnnualSummaryForUser(input: {
  userId: string;
  year: number;
  now?: Date;
}): Promise<AnnualSummaryData | null> {
  const now = input.now ?? new Date();
  const validYear = parseAnnualSummaryYear(input.year, now);
  if (validYear === null) {
    return null;
  }

  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: annualUserSelect,
  });

  if (!user) {
    return null;
  }

  return buildAnnualSummaryForLoadedUser({
    user,
    year: validYear,
    now,
  });
}

export async function getPublicAnnualSummaryByUsername(input: {
  username: string;
  year: number;
  viewerUserId?: string | null;
  viewerIsAdmin?: boolean;
  now?: Date;
}): Promise<AnnualSummaryData | null> {
  const now = input.now ?? new Date();
  const validYear = parseAnnualSummaryYear(input.year, now);
  if (validYear === null) {
    return null;
  }

  const user = await prisma.user.findUnique({
    where: { username: normalizeUsername(input.username) },
    select: annualUserSelect,
  });

  if (!user) {
    return null;
  }

  const publicProfileEnabled =
    user.usagePreference?.publicProfileEnabled ?? false;
  const isSelf = Boolean(input.viewerUserId && input.viewerUserId === user.id);

  if (!publicProfileEnabled && !isSelf && !input.viewerIsAdmin) {
    return null;
  }

  return buildAnnualSummaryForLoadedUser({
    user,
    year: validYear,
    now,
  });
}
