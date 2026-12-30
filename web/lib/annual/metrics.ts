import {
  computeCurrentStreak,
  previousDateKey,
} from "@/lib/achievements/evaluate";
import type {
  AnnualChronotypeId,
  AnnualPersonaId,
  AnnualSummaryComparisons,
  AnnualSummaryHourlyBucket,
  AnnualSummaryRhythm,
  AnnualSummaryStreaks,
  AnnualSummaryTotals,
} from "./types";

const ISO_DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TOKENS_PER_NOVEL = 120_000;
const OUTPUT_TOKENS_PER_CODE_LINE = 12;

export interface AnnualRhythmBucketRow {
  hour: number;
  isWeekend: boolean;
  totalTokens: number;
}

export interface ResolveAnnualPersonaInput {
  totalTokens: number;
  reasoningShare: number;
  cacheHitRate: number;
  chronotype: AnnualChronotypeId;
  hourly?: readonly AnnualSummaryHourlyBucket[];
  distinctModelCount: number;
  distinctToolCount: number;
  activeDays: number;
  longestStreak: number;
}

function isNightHour(hour: number): boolean {
  return hour === 23 || (hour >= 0 && hour <= 4);
}

/**
 * Compute longest consecutive streak, current streak (anchored at
 * `referenceEndDateKey`), and first/last active dates from `YYYY-MM-DD` keys.
 */
export function computeAnnualStreaks(
  activeDateKeys: readonly string[],
  referenceEndDateKey: string,
): AnnualSummaryStreaks {
  const sorted = Array.from(
    new Set(activeDateKeys.filter((key) => ISO_DATE_KEY_PATTERN.test(key))),
  ).sort();

  if (sorted.length === 0) {
    return {
      longestStreak: 0,
      longestStreakStart: null,
      longestStreakEnd: null,
      currentStreak: 0,
      firstActiveDate: null,
      lastActiveDate: null,
    };
  }

  let longestStreak = 1;
  let longestStreakStart = sorted[0];
  let longestStreakEnd = sorted[0];
  let runStart = sorted[0];
  let runLength = 1;

  for (let index = 1; index < sorted.length; index += 1) {
    const current = sorted[index];
    const previous = sorted[index - 1];

    if (previousDateKey(current) === previous) {
      runLength += 1;
    } else {
      runStart = current;
      runLength = 1;
    }

    if (runLength > longestStreak) {
      longestStreak = runLength;
      longestStreakStart = runStart;
      longestStreakEnd = current;
    }
  }

  const currentStreak = ISO_DATE_KEY_PATTERN.test(referenceEndDateKey)
    ? computeCurrentStreak({
        activeDayKeys: sorted,
        todayKey: referenceEndDateKey,
        yesterdayKey: previousDateKey(referenceEndDateKey),
      })
    : 0;

  return {
    longestStreak,
    longestStreakStart,
    longestStreakEnd,
    currentStreak,
    firstActiveDate: sorted[0],
    lastActiveDate: sorted[sorted.length - 1],
  };
}

/**
 * Map a 24-hour token histogram (Asia/Shanghai local hours `0..23`) into one of
 * four equal 6-hour chronotype bands:
 * - `early_bird`: 05:00-10:59
 * - `day_architect`: 11:00-16:59
 * - `evening_sprinter`: 17:00-22:59
 * - `night_owl`: 23:00-04:59
 */
export function resolveAnnualChronotype(
  hourly: readonly AnnualSummaryHourlyBucket[],
): AnnualChronotypeId {
  const totals: Record<AnnualChronotypeId, number> = {
    early_bird: 0,
    day_architect: 0,
    evening_sprinter: 0,
    night_owl: 0,
  };

  let grandTotal = 0;

  for (const bucket of hourly) {
    const hour = Math.trunc(bucket.hour);
    if (hour < 0 || hour > 23) {
      continue;
    }

    const tokens = Math.max(0, bucket.totalTokens);
    grandTotal += tokens;

    if (hour >= 5 && hour <= 10) {
      totals.early_bird += tokens;
    } else if (hour >= 11 && hour <= 16) {
      totals.day_architect += tokens;
    } else if (hour >= 17 && hour <= 22) {
      totals.evening_sprinter += tokens;
    } else {
      totals.night_owl += tokens;
    }
  }

  if (grandTotal <= 0) {
    return "day_architect";
  }

  const orderedCandidates: AnnualChronotypeId[] = [
    "day_architect",
    "evening_sprinter",
    "early_bird",
    "night_owl",
  ];

  let winner: AnnualChronotypeId = "day_architect";
  let bestTokens = -1;

  for (const candidate of orderedCandidates) {
    if (totals[candidate] > bestTokens) {
      bestTokens = totals[candidate];
      winner = candidate;
    }
  }

  return winner;
}

/**
 * Normalize raw SQL `(hour, isWeekend, totalTokens)` aggregates into a full
 * 24-bucket hourly profile, peak hour, chronotype, and weekend share (`0..1`).
 */
export function buildAnnualRhythm(
  rows: readonly AnnualRhythmBucketRow[],
): AnnualSummaryRhythm {
  const hourly: AnnualSummaryHourlyBucket[] = Array.from(
    { length: 24 },
    (_, hour) => ({ hour, totalTokens: 0 }),
  );

  let totalTokens = 0;
  let weekendTokens = 0;

  for (const row of rows) {
    const hour = Math.trunc(row.hour);
    if (hour < 0 || hour > 23) {
      continue;
    }

    const tokens = Math.max(0, row.totalTokens);
    hourly[hour].totalTokens += tokens;
    totalTokens += tokens;

    if (row.isWeekend) {
      weekendTokens += tokens;
    }
  }

  let peakHour: number | null = null;
  let peakTokens = 0;

  for (const bucket of hourly) {
    if (bucket.totalTokens > peakTokens) {
      peakTokens = bucket.totalTokens;
      peakHour = bucket.hour;
    }
  }

  return {
    hourly,
    peakHour,
    chronotype: resolveAnnualChronotype(hourly),
    weekendShare: totalTokens > 0 ? weekendTokens / totalTokens : 0,
  };
}

function computeNightShare(
  hourly: readonly AnnualSummaryHourlyBucket[] | undefined,
): number {
  if (!hourly || hourly.length === 0) {
    return 0;
  }

  let total = 0;
  let night = 0;

  for (const bucket of hourly) {
    const tokens = Math.max(0, bucket.totalTokens);
    total += tokens;
    if (isNightHour(Math.trunc(bucket.hour))) {
      night += tokens;
    }
  }

  return total > 0 ? night / total : 0;
}

/**
 * Deterministically assign one of the 6 annual personas based on dominant usage
 * signature.
 */
export function resolveAnnualPersona(
  input: ResolveAnnualPersonaInput,
): AnnualPersonaId {
  if (input.totalTokens <= 0) {
    return "token_pioneer";
  }

  if (input.reasoningShare >= 0.18) {
    return "deep_thinker";
  }

  const nightShare = computeNightShare(input.hourly);
  if (input.chronotype === "night_owl" && nightShare >= 0.3) {
    return "night_voyager";
  }

  if (input.longestStreak >= 21 || input.activeDays >= 150) {
    return "marathon_builder";
  }

  if (
    (input.distinctModelCount >= 4 && input.distinctToolCount >= 2) ||
    input.distinctModelCount >= 6
  ) {
    return "polyglot_conductor";
  }

  if (input.cacheHitRate >= 0.7) {
    return "cache_alchemist";
  }

  return "token_pioneer";
}

export function buildAnnualComparisons(
  totals: Pick<
    AnnualSummaryTotals,
    "totalTokens" | "outputTokens" | "cachedTokens"
  >,
): AnnualSummaryComparisons {
  const safeTotal = Math.max(0, totals.totalTokens);
  const safeOutput = Math.max(0, totals.outputTokens);
  const safeCached = Math.max(0, totals.cachedTokens);

  return {
    novelEquivalents: Math.round((safeTotal / TOKENS_PER_NOVEL) * 10) / 10,
    codeLinesEstimated: Math.round(safeOutput / OUTPUT_TOKENS_PER_CODE_LINE),
    cacheSavedTokens: Math.round(safeCached),
  };
}

/**
 * Convert a 1-based global rank into a "Top X%" percentage (`0.1..100`).
 * Returns `null` when unranked or inputs are invalid.
 */
export function computeTopPercentile(
  rank: number | null,
  totalRankedUsers: number,
): number | null {
  if (
    rank === null ||
    !Number.isFinite(rank) ||
    !Number.isFinite(totalRankedUsers) ||
    rank <= 0 ||
    totalRankedUsers <= 0 ||
    rank > totalRankedUsers
  ) {
    return null;
  }

  const raw = (rank / totalRankedUsers) * 100;

  if (raw < 1) {
    return Math.max(0.1, Math.round(raw * 10) / 10);
  }

  if (raw < 10) {
    return Math.round(raw * 10) / 10;
  }

  return Math.min(100, Math.round(raw));
}
