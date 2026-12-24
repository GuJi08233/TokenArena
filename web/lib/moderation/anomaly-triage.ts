import { createHash } from "node:crypto";
import { startOfShanghaiDay } from "@/lib/leaderboard/date";
import {
  applyLeaderboardExclusionAndRecompute,
  extendReviewExclusionWindowAndRecompute,
  isSubstantiallyOverlappingWindow,
} from "@/lib/leaderboard/exclusions";
import { prisma } from "@/lib/prisma";
import { toUtcTimestampLiteral } from "@/lib/sql-timestamp";
import {
  type RuntimeSettings,
  readModerationSettings,
} from "@/lib/system-settings";
import { computeMergedActiveSeconds } from "@/lib/usage/session-metrics";
import {
  Prisma,
  type UsageAnomalyReviewStatus,
} from "../../generated/prisma/client";
import {
  type DecisionModelConsensus,
  evaluateWithDecisionModels,
} from "./decision-client";
import type { ReviewWindow } from "./window";

export type AnomalyTriageTriggerResult = {
  triggered: boolean;
  reason: string | null;
};

export type SampleBucketFeature = {
  source: string;
  model: string;
  bucketStart: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
};

export type UserTelemetryFeatures = {
  max30mGenerationTokens: number;
  max1hGenerationTokens: number;
  prev7dTotalTokens: number;
  prev30dDailyMedianTokens: number;
  prev30dActiveDays: number;
  accountAgeDays: number;
  existingDeviceCount: number;
  prev14dDailyMedianTokens: number;
  prev14dActiveDays: number;
  otherRecentNormalBucketCount: number;
  bucketCount: number;
  sessionCount: number;
  batchTotalTokens: number;
  batchInputTokens: number;
  batchOutputTokens: number;
  batchReasoningTokens: number;
  batchCachedTokens: number;
  batchCacheCreationTokens: number;
  sources: string[];
  models: string[];
  windowStart: string | null;
  windowEnd: string | null;
  exactMillionRoundRatio: number;
  identicalBucketValueRatio: number;
  zeroCacheRatio: number;
  zeroUncachedInputRatio: number;
  zeroInputHighOutputCount: number;
  crossDeviceExactDupCount: number;
  crossDeviceExactDupRowCount: number;
  crossDeviceExactDupDeviceCount: number;
  crossDeviceExactDupSameHostnameCount: number;
  crossDeviceExactDupSameHostnameDeviceCount: number;
  crossDeviceExactDupOtherHostnameDeviceCount: number;
  medianIngestLagHours: number;
  impliedOutputTokensPerSec: number;
  bucketSlotOutputTokensPerSec: number;
  cachedToInputRatio: number;
  outputToInputRatio: number;
  dailyJumpVs14dMedian: number | null;
  maxConsecutive30mBuckets: number;
  rawVsMergedActiveSecondsRatio: number;
  sampleBuckets: SampleBucketFeature[];
};

export const ANOMALY_TRIGGER_BATCH_TOTAL_TOKENS = 50_000_000;
export const ANOMALY_TRIGGER_BUCKET_GENERATION_TOKENS = 5_000_000;
export const ANOMALY_TRIGGER_ZERO_INPUT_HIGH_OUTPUT_MIN_GEN = 100_000;
export const ANOMALY_TRIGGER_ZERO_INPUT_HIGH_OUTPUT_COUNT = 3;
export const ANOMALY_TRIGGER_BUCKET_COUNT = 30;
export const BENIGN_SHADOW_MAX_QUARANTINE_PROB = 0.3;
const REPEAT_OFFENDER_AUTO_QUARANTINE_MIN_WINDOWS = 3;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const BUCKET_SLOT_SECONDS = 30 * 60;
const BUCKET_SLOT_MS = BUCKET_SLOT_SECONDS * 1000;

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function isZeroInputHighOutputBucket(
  bucket: ReviewWindow["buckets"][number],
): boolean {
  const promptTokens =
    bucket.inputTokens +
    bucket.cachedTokens +
    (bucket.cacheCreationTokens ?? 0);
  const generationTokens = bucket.outputTokens + bucket.reasoningTokens;
  return (
    promptTokens === 0 &&
    generationTokens >= ANOMALY_TRIGGER_ZERO_INPUT_HIGH_OUTPUT_MIN_GEN
  );
}

// 部分时区的半小时桶从 :15 或 :45 开始，按桶起点计算滑动窗口。
function generationPeaks(buckets: SampleBucketFeature[]) {
  const slots = new Map<number, number>();
  for (const bucket of buckets) {
    const start = Date.parse(bucket.bucketStart);
    slots.set(
      start,
      (slots.get(start) ?? 0) + bucket.outputTokens + bucket.reasoningTokens,
    );
  }
  const ordered = [...slots].sort(([a], [b]) => a - b);
  function peak(duration: number) {
    let max = 0,
      sum = 0,
      left = 0;
    for (const [end, value] of ordered) {
      sum += value;
      while (end - ordered[left][0] >= duration) sum -= ordered[left++][1];
      max = Math.max(max, sum);
    }
    return max;
  }
  return {
    max30mGenerationTokens: peak(BUCKET_SLOT_MS),
    max1hGenerationTokens: peak(MS_PER_HOUR),
  };
}

export function shouldTriggerAnomalyTriage(payload: {
  buckets: ReviewWindow["buckets"];
  duplicates?: Pick<
    NonNullable<ReviewWindow["duplicates"]>,
    "crossDeviceExactDupCount" | "crossDeviceExactDupDeviceCount"
  >;
}): AnomalyTriageTriggerResult {
  const buckets = payload.buckets;
  if (buckets.length === 0) {
    return { triggered: false, reason: null };
  }

  let batchTotalTokens = 0;
  let maxBucketGenerationTokens = 0;
  let zeroInputHighOutputCount = 0;

  for (const bucket of buckets) {
    batchTotalTokens += bucket.totalTokens;
    const gen = bucket.outputTokens + bucket.reasoningTokens;
    if (gen > maxBucketGenerationTokens) {
      maxBucketGenerationTokens = gen;
    }
    if (isZeroInputHighOutputBucket(bucket)) {
      zeroInputHighOutputCount += 1;
    }
  }

  const reasons: string[] = [];
  if (batchTotalTokens >= ANOMALY_TRIGGER_BATCH_TOTAL_TOKENS) {
    reasons.push("batch_total_tokens_ge_50m");
  }
  if (maxBucketGenerationTokens >= ANOMALY_TRIGGER_BUCKET_GENERATION_TOKENS) {
    reasons.push("bucket_generation_tokens_ge_5m");
  }
  if (
    zeroInputHighOutputCount >= ANOMALY_TRIGGER_ZERO_INPUT_HIGH_OUTPUT_COUNT
  ) {
    reasons.push("zero_input_high_output_ge_3");
  }
  if (buckets.length >= ANOMALY_TRIGGER_BUCKET_COUNT) {
    reasons.push("batch_bucket_count_ge_30");
  }

  if (
    payload.duplicates &&
    payload.duplicates.crossDeviceExactDupCount >= 3 &&
    payload.duplicates.crossDeviceExactDupDeviceCount >= 3
  ) {
    reasons.push("multiple_device_copies");
  }
  const peaks = generationPeaks(buckets);
  if (
    maxBucketGenerationTokens < ANOMALY_TRIGGER_BUCKET_GENERATION_TOKENS &&
    peaks.max30mGenerationTokens >= ANOMALY_TRIGGER_BUCKET_GENERATION_TOKENS
  ) {
    reasons.push("slot_generation_tokens_ge_5m");
  }
  if (
    peaks.max1hGenerationTokens >=
    2 * ANOMALY_TRIGGER_BUCKET_GENERATION_TOKENS
  ) {
    reasons.push("hour_generation_tokens_ge_10m");
  }
  if (reasons.length === 0) {
    return { triggered: false, reason: null };
  }

  return {
    triggered: true,
    reason: reasons.join(","),
  };
}

function computeMaxConsecutive30mBuckets(timestampsMs: number[]): number {
  if (timestampsMs.length === 0) return 0;
  const uniqueSorted = Array.from(new Set(timestampsMs)).sort((a, b) => a - b);
  let best = 1;
  let current = 1;
  for (let i = 1; i < uniqueSorted.length; i += 1) {
    if (uniqueSorted[i] - uniqueSorted[i - 1] === BUCKET_SLOT_MS) {
      current += 1;
      if (current > best) best = current;
    } else {
      current = 1;
    }
  }
  return best;
}

type HistorySummaryRow = {
  accountAgeDays: number | null;
  existingDeviceCount: bigint | number | null;
};

type DailyTotalRow = {
  statDate: Date;
  dailyTotal: bigint | number | null;
};

type CountRow = {
  cnt: bigint | number | null;
};

export async function extractUserTelemetryFeatures(
  userId: string,
  payload: ReviewWindow,
  now = new Date(),
): Promise<UserTelemetryFeatures> {
  const buckets = payload.buckets;
  const sessions = payload.sessions;
  const nowMs = now.getTime();

  let batchTotalTokens = 0;
  let batchInputTokens = 0;
  let batchOutputTokens = 0;
  let batchReasoningTokens = 0;
  let batchCachedTokens = 0;
  let batchCacheCreationTokens = 0;

  let exactMillionRoundCount = 0;
  let zeroCacheCount = 0;
  let zeroUncachedInputCount = 0;
  let zeroInputHighOutputCount = 0;

  const valueTupleCounts = new Map<string, number>();
  const sourceSet = new Set<string>();
  const modelSet = new Set<string>();
  const bucketTimestampsMs: number[] = [];
  const ingestLagHours: number[] = [];

  for (const bucket of buckets) {
    const cacheCreation = bucket.cacheCreationTokens ?? 0;
    batchTotalTokens += bucket.totalTokens;
    batchInputTokens += bucket.inputTokens;
    batchOutputTokens += bucket.outputTokens;
    batchReasoningTokens += bucket.reasoningTokens;
    batchCachedTokens += bucket.cachedTokens;
    batchCacheCreationTokens += cacheCreation;

    sourceSet.add(bucket.source);
    modelSet.add(bucket.model);

    const tsMs = Date.parse(bucket.bucketStart);
    if (Number.isFinite(tsMs)) {
      bucketTimestampsMs.push(tsMs);
      ingestLagHours.push((nowMs - tsMs) / MS_PER_HOUR);
    }

    if (
      (bucket.totalTokens >= 1_000_000 &&
        bucket.totalTokens % 1_000_000 === 0) ||
      (bucket.outputTokens >= 1_000_000 &&
        bucket.outputTokens % 1_000_000 === 0)
    ) {
      exactMillionRoundCount += 1;
    }

    if (bucket.cachedTokens === 0 && cacheCreation === 0) {
      zeroCacheCount += 1;
    }

    if (bucket.inputTokens === 0 && bucket.totalTokens > 0) {
      zeroUncachedInputCount += 1;
    }

    if (isZeroInputHighOutputBucket(bucket)) {
      zeroInputHighOutputCount += 1;
    }

    const tupleKey = `${bucket.inputTokens}:${bucket.outputTokens}:${bucket.reasoningTokens}:${bucket.cachedTokens}:${cacheCreation}:${bucket.totalTokens}`;
    valueTupleCounts.set(tupleKey, (valueTupleCounts.get(tupleKey) ?? 0) + 1);
  }

  let maxIdenticalTupleCount = 0;
  for (const count of valueTupleCounts.values()) {
    if (count > maxIdenticalTupleCount) {
      maxIdenticalTupleCount = count;
    }
  }

  // Only treat tuples as duplicated when at least two buckets share the exact
  // same token counts; otherwise distinct 2-bucket batches compute `1 / 2 = 0.5`
  // and falsely trip copy-paste synthetic bucket detection.
  const identicalBucketValueRatio =
    buckets.length > 1 && maxIdenticalTupleCount > 1
      ? round4(maxIdenticalTupleCount / buckets.length)
      : 0;
  const exactMillionRoundRatio =
    buckets.length > 0 ? round4(exactMillionRoundCount / buckets.length) : 0;
  const zeroCacheRatio =
    buckets.length > 0 ? round4(zeroCacheCount / buckets.length) : 0;
  const zeroUncachedInputRatio =
    buckets.length > 0 ? round4(zeroUncachedInputCount / buckets.length) : 0;

  const minTsMs = bucketTimestampsMs.length
    ? bucketTimestampsMs.reduce((a, b) => Math.min(a, b))
    : null;
  const maxTsMs = bucketTimestampsMs.length
    ? bucketTimestampsMs.reduce((a, b) => Math.max(a, b))
    : null;
  const windowStartDate = minTsMs !== null ? new Date(minTsMs) : null;
  const windowEndDate = maxTsMs !== null ? new Date(maxTsMs) : null;

  const historyEnd = startOfShanghaiDay(windowStartDate ?? now);
  const cutoff = (days: number) =>
    new Date(historyEnd.getTime() - days * MS_PER_DAY);
  const historyEndLiteral = toUtcTimestampLiteral(historyEnd);
  const sources = Array.from(sourceSet);
  const [accountRows, dailyRows, normalBucketRows] = await Promise.all([
    prisma.$queryRaw<HistorySummaryRow[]>(Prisma.sql`
        SELECT
          GREATEST(0, EXTRACT(EPOCH FROM (${toUtcTimestampLiteral(now)}::timestamp(3) - u."createdAt")) / 86400.0) AS "accountAgeDays",
          (SELECT COUNT(*) FROM "Device" d WHERE d."userId" = u."id") AS "existingDeviceCount"
        FROM "user" u
        WHERE u."id" = ${userId}
        LIMIT 1
      `),
    prisma.$queryRaw<DailyTotalRow[]>(Prisma.sql`
        SELECT "statDate", "totalTokens" AS "dailyTotal" FROM "leaderboard_user_day"
        WHERE "userId" = ${userId}
          AND "statDate" >= ${toUtcTimestampLiteral(cutoff(30))}::timestamp(3)
          AND "statDate" < ${historyEndLiteral}::timestamp(3)
          AND "totalTokens" > 0
      `),
    prisma.$queryRaw<CountRow[]>(Prisma.sql`
        SELECT SUM("normalBucketCount") AS "cnt" FROM "leaderboard_model_day"
        WHERE "userId" = ${userId}
          AND "statDate" >= ${toUtcTimestampLiteral(cutoff(14))}::timestamp(3)
          AND "statDate" < ${historyEndLiteral}::timestamp(3)
      `),
  ]);

  const accountAgeDays = round2(Number(accountRows[0]?.accountAgeDays ?? 0));
  const existingDeviceCount = Number(accountRows[0]?.existingDeviceCount ?? 0);

  const totalsFor = (days: number) => {
    const from = cutoff(days);
    const totals: number[] = [];
    for (const row of dailyRows) {
      if (row.statDate >= from) totals.push(Number(row.dailyTotal));
    }
    return totals;
  };
  const prevDailyTotals = totalsFor(14);
  const month = totalsFor(30);
  const maxPossiblePriorDays = Math.min(
    14,
    Math.max(0, Math.floor(accountAgeDays)),
  );
  const prev14dActiveDays = Math.min(
    maxPossiblePriorDays,
    prevDailyTotals.length,
  );
  const prev14dDailyMedianTokens = Math.round(median(prevDailyTotals));
  const otherRecentNormalBucketCount = Number(normalBucketRows[0]?.cnt ?? 0);
  const parsedSessions = sessions.map((s) => ({
    firstMessageAt: new Date(s.firstMessageAt),
    lastMessageAt: new Date(s.lastMessageAt),
    activeSeconds: s.activeSeconds,
  }));
  const overlappingSessions =
    minTsMs !== null && maxTsMs !== null
      ? parsedSessions.filter((s) => {
          const start = s.firstMessageAt.getTime();
          const end = s.lastMessageAt.getTime();
          return (
            Number.isFinite(start) &&
            Number.isFinite(end) &&
            end >= minTsMs - BUCKET_SLOT_MS &&
            start <= maxTsMs + BUCKET_SLOT_MS
          );
        })
      : parsedSessions;
  const rawActiveSeconds = overlappingSessions.reduce(
    (sum, s) => sum + s.activeSeconds,
    0,
  );
  const mergedActiveSeconds =
    overlappingSessions.length > 0
      ? computeMergedActiveSeconds(overlappingSessions)
      : 0;
  const rawVsMergedActiveSecondsRatio =
    mergedActiveSeconds > 0
      ? round4(rawActiveSeconds / mergedActiveSeconds)
      : 1;

  const uniqueBucketSlotCount = new Set(bucketTimestampsMs).size;
  const bucketSlotSeconds = Math.max(
    1,
    uniqueBucketSlotCount * BUCKET_SLOT_SECONDS,
  );
  const effectiveSeconds =
    mergedActiveSeconds > 0 ? mergedActiveSeconds : bucketSlotSeconds;

  const batchGenerationTokens = batchOutputTokens + batchReasoningTokens;
  const impliedOutputTokensPerSec = round2(
    batchGenerationTokens / effectiveSeconds,
  );
  const bucketSlotOutputTokensPerSec = round2(
    batchGenerationTokens / bucketSlotSeconds,
  );

  const cachedToInputRatio =
    batchInputTokens > 0 ? round4(batchCachedTokens / batchInputTokens) : 0;

  const promptTokens =
    batchInputTokens + batchCachedTokens + batchCacheCreationTokens;
  const outputToInputRatio =
    promptTokens > 0
      ? round4(batchGenerationTokens / promptTokens)
      : batchGenerationTokens > 0
        ? 999
        : 0;

  const dailyJumpVs14dMedian =
    prev14dDailyMedianTokens > 0
      ? round2(batchTotalTokens / prev14dDailyMedianTokens)
      : null;

  const sampleBuckets: SampleBucketFeature[] = [...buckets]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 4)
    .map((b) => ({
      source: b.source,
      model: b.model,
      bucketStart: b.bucketStart,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      reasoningTokens: b.reasoningTokens,
      cachedTokens: b.cachedTokens,
      cacheCreationTokens: b.cacheCreationTokens ?? 0,
      totalTokens: b.totalTokens,
    }));

  return {
    ...generationPeaks(buckets),
    prev7dTotalTokens: totalsFor(7).reduce((sum, value) => sum + value, 0),
    prev30dDailyMedianTokens: Math.round(median(month)),
    prev30dActiveDays: month.length,
    accountAgeDays,
    existingDeviceCount,
    prev14dDailyMedianTokens,
    prev14dActiveDays,
    otherRecentNormalBucketCount,
    bucketCount: buckets.length,
    sessionCount: sessions.length,
    batchTotalTokens,
    batchInputTokens,
    batchOutputTokens,
    batchReasoningTokens,
    batchCachedTokens,
    batchCacheCreationTokens,
    sources,
    models: Array.from(modelSet).slice(0, 10),
    windowStart: windowStartDate?.toISOString() ?? null,
    windowEnd: windowEndDate?.toISOString() ?? null,
    exactMillionRoundRatio,
    identicalBucketValueRatio,
    zeroCacheRatio,
    zeroUncachedInputRatio,
    zeroInputHighOutputCount,
    ...(payload.duplicates ?? {
      crossDeviceExactDupCount: 0,
      crossDeviceExactDupRowCount: 0,
      crossDeviceExactDupDeviceCount: 0,
      crossDeviceExactDupSameHostnameCount: 0,
      crossDeviceExactDupSameHostnameDeviceCount: 0,
      crossDeviceExactDupOtherHostnameDeviceCount: 0,
    }),
    medianIngestLagHours: round2(median(ingestLagHours)),
    impliedOutputTokensPerSec,
    bucketSlotOutputTokensPerSec,
    cachedToInputRatio,
    outputToInputRatio,
    dailyJumpVs14dMedian,
    maxConsecutive30mBuckets:
      computeMaxConsecutive30mBuckets(bucketTimestampsMs),
    rawVsMergedActiveSecondsRatio,
    sampleBuckets,
  };
}

export function detectHardAutoQuarantineReason(
  features: Pick<
    UserTelemetryFeatures,
    | "batchCachedTokens"
    | "batchInputTokens"
    | "batchOutputTokens"
    | "batchReasoningTokens"
    | "crossDeviceExactDupCount"
    | "bucketSlotOutputTokensPerSec"
  > &
    Partial<
      Pick<
        UserTelemetryFeatures,
        | "crossDeviceExactDupDeviceCount"
        | "crossDeviceExactDupOtherHostnameDeviceCount"
        | "exactMillionRoundRatio"
        | "identicalBucketValueRatio"
        | "zeroInputHighOutputCount"
        | "outputToInputRatio"
        | "sessionCount"
        | "rawVsMergedActiveSecondsRatio"
      >
    >,
): string | null {
  const generationTokens =
    features.batchOutputTokens + features.batchReasoningTokens;

  if (
    features.batchCachedTokens >= 500_000_000 &&
    features.batchInputTokens === 0 &&
    generationTokens < 1_000
  ) {
    return "massive_zero_output_cache";
  }

  if (features.crossDeviceExactDupCount >= 3) {
    const otherDevices = features.crossDeviceExactDupDeviceCount ?? 0;
    const otherHostnameDevices =
      features.crossDeviceExactDupOtherHostnameDeviceCount ?? 0;
    const hasSyntheticRedFlag =
      (features.exactMillionRoundRatio ?? 0) >= 0.5 ||
      (features.identicalBucketValueRatio ?? 0) >= 0.5 ||
      (features.zeroInputHighOutputCount ?? 0) >= 3 ||
      ((features.outputToInputRatio ?? 0) > 1.0 &&
        generationTokens >= 1_000_000);

    // Exact cross-device bucket copies are deduplicated automatically on
    // leaderboards, so container rebuilds or one-time machine migrations
    // (1–2 overlapping devices, especially sharing hostname like `localhost`)
    // should not blindly wipe out the user's entire source window. Reserve
    // deterministic hard auto-quarantine for unmistakable multi-device cloning
    // farms or synthetic replay payloads.
    const isMultiHostCloningFarm =
      otherDevices >= 3 && otherHostnameDevices >= 2;
    const isExtremeCloningFarm = otherDevices >= 5;

    if (isMultiHostCloningFarm || isExtremeCloningFarm || hasSyntheticRedFlag) {
      return "cross_device_exact_dup";
    }
  }

  if (
    // 会话可能在后续批次送达。缺少会话或存在并行时，不以合计速率直接隔离。
    (features.sessionCount ?? 0) > 0 &&
    (features.rawVsMergedActiveSecondsRatio ?? 1) <= 1 &&
    features.bucketSlotOutputTokensPerSec > 5_000 &&
    generationTokens >= 5_000_000
  ) {
    return "extreme_sustained_generation";
  }

  return null;
}

export function resolveReviewStatus(input: {
  mode: "shadow" | "enforce";
  votesQuarantine: number;
  minVotes: number;
  consensusVerdict: string;
  succeededModels?: number;
  modelCount?: number;
  hardAutoQuarantineReason?: string | null;
  fraudVerdictCount?: number;
  avgRiskSeverity?: number;
  maxQuarantineProb?: number;
  batchTotalTokens?: number;
  priorFraudQuarantineCount?: number;
}): { status: UsageAnomalyReviewStatus; shouldExclude: boolean } {
  if (input.mode === "shadow") {
    return { status: "shadow", shouldExclude: false };
  }

  if (input.hardAutoQuarantineReason) {
    return { status: "quarantined", shouldExclude: true };
  }

  if (input.votesQuarantine >= input.minVotes) {
    return { status: "quarantined", shouldExclude: true };
  }

  const requiredQuorum =
    input.modelCount !== undefined && input.modelCount > 0
      ? Math.min(input.minVotes, input.modelCount)
      : 1;
  const evaluationIncomplete =
    typeof input.succeededModels === "number" &&
    (input.succeededModels === 0 || input.succeededModels < requiredQuorum);

  if (evaluationIncomplete) {
    return { status: "pending_review", shouldExclude: false };
  }

  const activeModelCount = input.succeededModels ?? input.modelCount ?? 1;
  const strictMajorityCount = Math.floor(Math.max(1, activeModelCount) / 2) + 1;

  if (
    activeModelCount >= 2 &&
    input.consensusVerdict === "suspected_fraud" &&
    (input.fraudVerdictCount ?? 0) >= strictMajorityCount &&
    (input.votesQuarantine >= 1 ||
      (input.maxQuarantineProb ?? 0) >= 0.7 ||
      (input.avgRiskSeverity ?? 0) >= 2.5)
  ) {
    return { status: "quarantined", shouldExclude: true };
  }

  if (
    input.consensusVerdict === "parser_bug" &&
    ((input.batchTotalTokens ?? 0) >= 200_000_000 ||
      (input.maxQuarantineProb ?? 0) >= 0.5 ||
      input.votesQuarantine >= 1)
  ) {
    return { status: "quarantined", shouldExclude: true };
  }

  if (
    (input.priorFraudQuarantineCount ?? 0) >=
      REPEAT_OFFENDER_AUTO_QUARANTINE_MIN_WINDOWS &&
    (input.votesQuarantine >= 1 ||
      input.consensusVerdict === "suspected_fraud" ||
      input.consensusVerdict === "parser_bug")
  ) {
    return { status: "quarantined", shouldExclude: true };
  }

  if (input.consensusVerdict === "legitimate" && input.votesQuarantine === 0) {
    return { status: "approved", shouldExclude: false };
  }

  if (
    input.consensusVerdict === "parser_bug" &&
    input.votesQuarantine === 0 &&
    (input.maxQuarantineProb ?? 0) < 0.5 &&
    (input.batchTotalTokens ?? 0) < 200_000_000
  ) {
    return { status: "approved", shouldExclude: false };
  }

  return { status: "pending_review", shouldExclude: false };
}

/**
 * Automatically archive clearly benign review rows on creation so the active
 * moderation inbox only surfaces actionable alerts, while preserving full audit
 * history under the Archived view.
 */
export function shouldAutoArchiveNewReview(input: {
  status: UsageAnomalyReviewStatus;
  consensusVerdict: string;
  votesQuarantine: number;
  maxQuarantineProb: number;
  succeededModels?: number;
}): boolean {
  if (input.succeededModels === 0) {
    return false;
  }
  if (input.status === "approved") {
    return (
      input.consensusVerdict === "legitimate" ||
      input.consensusVerdict === "parser_bug"
    );
  }
  if (
    input.status === "shadow" &&
    input.consensusVerdict === "legitimate" &&
    input.votesQuarantine === 0 &&
    input.maxQuarantineProb < BENIGN_SHADOW_MAX_QUARANTINE_PROB
  ) {
    return true;
  }
  return false;
}

const NO_MODEL_DECISION: DecisionModelConsensus = {
  consensusVerdict: "uncertain",
  maxQuarantineProb: 0,
  votesQuarantine: 0,
  modelCount: 0,
  succeededModels: 0,
  failedModels: 0,
  avgRiskSeverity: 0,
  fraudVerdictCount: 0,
  results: [],
};

const MAX_PROVIDER_ATTEMPTS = 5;

function reviewPolicy(moderation: RuntimeSettings["moderation"]) {
  const enforce = moderation.enabled && moderation.mode === "enforce";
  const useModels = Boolean(
    moderation.enabled &&
      moderation.apiBaseUrl &&
      moderation.apiKey &&
      moderation.models.length,
  );
  const policyHash = createHash("sha256")
    .update(
      JSON.stringify([
        moderation.enabled,
        enforce,
        useModels
          ? [
              moderation.apiBaseUrl,
              moderation.models,
              moderation.quarantineThreshold,
              moderation.minVotes,
            ]
          : null,
      ]),
    )
    .digest("hex");
  return { enforce, useModels, policyHash };
}

export async function isReviewPolicyCurrent(
  tx: Prisma.TransactionClient,
  policyHash: string,
) {
  return (
    reviewPolicy(await readModerationSettings(tx)).policyHash === policyHash
  );
}

// 模型调用始终在数据库事务外执行。重传相同的有效用量时，保留已有结论和人工决定。
export async function prepareAnomalyReview(
  userId: string,
  payload: ReviewWindow,
) {
  const trigger = shouldTriggerAnomalyTriage(payload);
  if (!trigger.reason) return null;
  const moderation = await readModerationSettings(prisma);
  const { enforce, useModels, policyHash } = reviewPolicy(moderation);
  // 先检查是否重传，再读取历史基线。更换审核策略只使模型缓存失效。
  const inputHash = createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
  const prior = await prisma.usageAnomalyReview.findFirst({
    where: { userId, inputHash },
    orderBy: { createdAt: "desc" },
    select: { reviewedAt: true, featuresJson: true },
  });
  const cached = prior?.featuresJson as {
    incomplete?: boolean;
    policyHash?: string;
    providerAttempts?: number;
  } | null;
  const samePolicy = cached?.policyHash === policyHash;
  const previousAttempts = samePolicy ? (cached.providerAttempts ?? 0) : 0;
  if (
    prior?.reviewedAt ||
    (samePolicy &&
      (!cached.incomplete || previousAttempts >= MAX_PROVIDER_ATTEMPTS))
  ) {
    return null;
  }
  if (
    await prisma.leaderboardExclusion.findFirst({
      where: {
        userId,
        active: true,
        source: null,
        windowStart: null,
        windowEnd: null,
      },
      select: { id: true },
    })
  )
    return null;
  const features = await extractUserTelemetryFeatures(userId, payload);
  if (
    !features.windowStart ||
    !features.windowEnd ||
    features.sources.length !== 1
  )
    return null;
  const windowStart = new Date(features.windowStart);
  const windowEnd = new Date(features.windowEnd);
  const source = features.sources[0];
  const hardAutoQuarantineReason = detectHardAutoQuarantineReason(features);
  // 仅用量大或桶多不构成异常。管理员关闭审核时仍记录结构性风险，不调用模型也不自动隔离。
  const structuralRisk =
    hardAutoQuarantineReason ||
    features.zeroInputHighOutputCount >=
      ANOMALY_TRIGGER_ZERO_INPUT_HIGH_OUTPUT_COUNT ||
    features.max30mGenerationTokens >=
      ANOMALY_TRIGGER_BUCKET_GENERATION_TOKENS ||
    (features.prev14dActiveDays >= 5 &&
      (features.dailyJumpVs14dMedian ?? 0) >= 10 &&
      features.identicalBucketValueRatio >= 0.5);
  if (!moderation.enabled && !structuralRisk) return null;

  let consensus = NO_MODEL_DECISION;
  if (useModels && !(enforce && hardAutoQuarantineReason)) {
    try {
      consensus = await evaluateWithDecisionModels(
        {
          apiBaseUrl: moderation.apiBaseUrl,
          apiKey: moderation.apiKey,
          models: moderation.models,
          quarantineThreshold: moderation.quarantineThreshold,
        },
        features,
      );
    } catch {
      // 先持久化规则和待审记录，由队列退避重试。
      consensus = {
        ...NO_MODEL_DECISION,
        modelCount: moderation.models.length,
        failedModels: moderation.models.length,
      };
    }
  }
  const succeededModels = consensus.succeededModels ?? consensus.modelCount;
  const priorFraudQuarantineCount = enforce
    ? await prisma.usageAnomalyReview.count({
        where: {
          userId,
          status: "quarantined",
          consensusVerdict: "suspected_fraud",
          windowEnd: { lt: startOfShanghaiDay(windowStart) },
        },
      })
    : 0;
  const { status, shouldExclude } = resolveReviewStatus({
    ...consensus,
    mode: enforce ? "enforce" : "shadow",
    minVotes: moderation.minVotes,
    succeededModels,
    hardAutoQuarantineReason,
    batchTotalTokens: features.batchTotalTokens,
    priorFraudQuarantineCount,
  });
  const incomplete =
    useModels &&
    !shouldExclude &&
    succeededModels < Math.min(moderation.minVotes, moderation.models.length);
  // 只对相同输入、相同策略的模型失败计数。数据库故障不应耗尽模型重试次数。
  const providerAttempts = incomplete ? previousAttempts + 1 : 0;
  const autoArchive =
    !incomplete &&
    shouldAutoArchiveNewReview({ ...consensus, status, succeededModels });
  const triggeredReason = hardAutoQuarantineReason
    ? `${trigger.reason},${hardAutoQuarantineReason}`
    : trigger.reason;
  return {
    userId,
    source,
    windowStart,
    windowEnd,
    policyHash,
    incomplete,
    retryProvider: incomplete && providerAttempts < MAX_PROVIDER_ATTEMPTS,
    shouldExclude,
    data: {
      inputHash,
      triggeredReason,
      status,
      consensusVerdict: consensus.consensusVerdict,
      maxQuarantineProb: consensus.maxQuarantineProb,
      votesQuarantine: consensus.votesQuarantine,
      modelCount: consensus.modelCount,
      featuresJson: {
        ...features,
        incomplete,
        providerAttempts,
        policyHash,
      } as Prisma.InputJsonValue,
      providerResultsJson: consensus.results as Prisma.InputJsonValue,
      archivedAt: autoArchive ? new Date() : null,
    },
  };
}

type PreparedReview = NonNullable<
  Awaited<ReturnType<typeof prepareAnomalyReview>>
>;

export async function persistAnomalyReview(
  tx: Prisma.TransactionClient,
  review: PreparedReview,
) {
  const { userId, source, windowStart, windowEnd, shouldExclude, data } =
    review;
  const candidates = await tx.usageAnomalyReview.findMany({
    where: {
      userId,
      source,
      windowStart: { lte: windowEnd },
      windowEnd: { gte: windowStart },
      OR: [{ archivedAt: null }, { inputHash: data.inputHash }],
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      id: true,
      status: true,
      windowStart: true,
      windowEnd: true,
      reviewedAt: true,
      inputHash: true,
    },
  });
  // 运行期间管理员可能已通过同一批数据。审核与隔离共用用户锁，不能覆盖人工决定。
  if (
    candidates.some((row) => row.reviewedAt && row.inputHash === data.inputHash)
  )
    return;
  const existing = candidates.find(
    (row) =>
      !row.reviewedAt &&
      (isSubstantiallyOverlappingWindow(
        row.windowStart,
        row.windowEnd,
        windowStart,
        windowEnd,
      ) ||
        (row.status !== "quarantined" &&
          row.windowStart &&
          row.windowEnd &&
          startOfShanghaiDay(row.windowStart).getTime() ===
            startOfShanghaiDay(windowStart).getTime() &&
          startOfShanghaiDay(row.windowEnd).getTime() ===
            startOfShanghaiDay(windowStart).getTime())),
  );
  const quarantined = existing?.status === "quarantined";
  const start =
    quarantined &&
    existing.windowStart &&
    (!shouldExclude || existing.windowStart < windowStart)
      ? existing.windowStart
      : windowStart;
  const end =
    quarantined &&
    existing.windowEnd &&
    (!shouldExclude || existing.windowEnd > windowEnd)
      ? existing.windowEnd
      : windowEnd;
  const values = { ...data, windowStart: start, windowEnd: end };
  const saved = existing
    ? await tx.usageAnomalyReview.update({
        where: { id: existing.id },
        data: quarantined
          ? { ...values, status: "quarantined", archivedAt: null }
          : values,
      })
    : await tx.usageAnomalyReview.create({
        data: { ...values, userId, source },
      });

  if (!shouldExclude) return;
  if (quarantined) {
    if (
      start.getTime() !== existing.windowStart?.getTime() ||
      end.getTime() !== existing.windowEnd?.getTime()
    ) {
      await extendReviewExclusionWindowAndRecompute(
        { reviewId: saved.id, windowStart: start, windowEnd: end },
        tx,
      );
    }
    return;
  }
  await applyLeaderboardExclusionAndRecompute(
    {
      userId,
      source,
      windowStart: start,
      windowEnd: end,
      reviewId: saved.id,
      createdById: null,
      reason: `Auto-quarantined (${data.consensusVerdict}): ${data.triggeredReason}`,
    },
    tx,
  );
}
