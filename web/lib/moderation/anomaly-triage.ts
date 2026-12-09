import { applyLeaderboardExclusionAndRecompute } from "@/lib/leaderboard/exclusions";
import { prisma } from "@/lib/prisma";
import { getRuntimeSettings } from "@/lib/system-settings";
import type { ingestRequestSchema } from "@/lib/usage/contracts";
import { computeMergedActiveSeconds } from "@/lib/usage/session-metrics";
import {
  Prisma,
  type UsageAnomalyReviewStatus,
} from "../../generated/prisma/client";
import { evaluateWithDecisionModels } from "./decision-client";

export type IngestAnomalyPayload = ReturnType<typeof ingestRequestSchema.parse>;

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
  bucket: IngestAnomalyPayload["buckets"][number],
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

export function shouldTriggerAnomalyTriage(
  payload: Pick<IngestAnomalyPayload, "buckets">,
): AnomalyTriageTriggerResult {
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
  dailyTotal: bigint | number | null;
};

type CountRow = {
  cnt: bigint | number | null;
};

export async function extractUserTelemetryFeatures(
  userId: string,
  payload: IngestAnomalyPayload,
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

  const minTsMs =
    bucketTimestampsMs.length > 0 ? Math.min(...bucketTimestampsMs) : null;
  const maxTsMs =
    bucketTimestampsMs.length > 0 ? Math.max(...bucketTimestampsMs) : null;
  const windowStartDate = minTsMs !== null ? new Date(minTsMs) : null;
  const windowEndDate = maxTsMs !== null ? new Date(maxTsMs) : null;

  const historyEnd = new Date(nowMs);
  const historyStart = new Date(nowMs - 14 * MS_PER_DAY);
  const historyIngestCutoff = new Date(nowMs - MS_PER_DAY);

  const dupTuples = buckets
    .filter((b) => b.totalTokens > 0)
    .slice(0, 100)
    .map(
      (b) =>
        Prisma.sql`(${b.source}::text, ${b.model}::text, ${new Date(b.bucketStart)}::timestamp(3), ${BigInt(b.totalTokens)}::bigint)`,
    );

  const [accountRows, dailyRows, normalBucketRows, crossDeviceDupRows] =
    await Promise.all([
      prisma.$queryRaw<HistorySummaryRow[]>(Prisma.sql`
        SELECT
          GREATEST(0, EXTRACT(EPOCH FROM (${now}::timestamp(3) - u."createdAt")) / 86400.0) AS "accountAgeDays",
          (SELECT COUNT(*) FROM "Device" d WHERE d."userId" = u."id") AS "existingDeviceCount"
        FROM "user" u
        WHERE u."id" = ${userId}
        LIMIT 1
      `),
      prisma.$queryRaw<DailyTotalRow[]>(Prisma.sql`
        SELECT SUM(b."totalTokens")::bigint AS "dailyTotal"
        FROM "UsageBucket" b
        WHERE b."userId" = ${userId}
          AND b."bucketStart" >= ${historyStart}
          AND b."bucketStart" < ${historyEnd}
          AND b."createdAt" < ${historyIngestCutoff}
          ${
            windowStartDate && windowEndDate
              ? Prisma.sql`AND NOT (b."bucketStart" >= ${windowStartDate} AND b."bucketStart" <= ${windowEndDate})`
              : Prisma.empty
          }
        GROUP BY DATE_TRUNC('day', b."bucketStart")
      `),
      prisma.$queryRaw<CountRow[]>(Prisma.sql`
        SELECT COUNT(*)::bigint AS "cnt"
        FROM "UsageBucket" b
        WHERE b."userId" = ${userId}
          AND b."bucketStart" >= ${historyStart}
          AND b."bucketStart" <= ${historyEnd}
          AND b."createdAt" < ${historyIngestCutoff}
          AND b."totalTokens" > 0
          AND b."totalTokens" < 20000000
          AND (b."outputTokens" + b."reasoningTokens") < 2000000
          ${
            windowStartDate && windowEndDate
              ? Prisma.sql`AND NOT (b."bucketStart" >= ${windowStartDate} AND b."bucketStart" <= ${windowEndDate})`
              : Prisma.empty
          }
      `),
      dupTuples.length > 0
        ? prisma.$queryRaw<CountRow[]>(Prisma.sql`
            SELECT COUNT(*)::bigint AS "cnt"
            FROM "UsageBucket" b
            WHERE b."userId" = ${userId}
              AND b."deviceId" <> ${payload.device.deviceId}
              AND (b."source", b."model", b."bucketStart", b."totalTokens") IN (${Prisma.join(dupTuples)})
          `)
        : Promise.resolve([{ cnt: BigInt(0) }] as CountRow[]),
    ]);

  const accountAgeDays = round2(Number(accountRows[0]?.accountAgeDays ?? 0));
  const existingDeviceCount = Number(accountRows[0]?.existingDeviceCount ?? 0);

  const prevDailyTotals: number[] = [];
  for (const row of dailyRows) {
    const total = Number(row.dailyTotal ?? 0);
    if (Number.isFinite(total) && total > 0) {
      prevDailyTotals.push(total);
    }
  }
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
  const crossDeviceExactDupCount = Number(crossDeviceDupRows[0]?.cnt ?? 0);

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
    sources: Array.from(sourceSet),
    models: Array.from(modelSet).slice(0, 10),
    windowStart: windowStartDate?.toISOString() ?? null,
    windowEnd: windowEndDate?.toISOString() ?? null,
    exactMillionRoundRatio,
    identicalBucketValueRatio,
    zeroCacheRatio,
    zeroUncachedInputRatio,
    zeroInputHighOutputCount,
    crossDeviceExactDupCount,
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

function resolveBatchExclusionScope(payload: IngestAnomalyPayload): {
  source: string | null;
  windowStart: Date | null;
  windowEnd: Date | null;
} {
  const sources = new Set<string>();
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;

  for (const bucket of payload.buckets) {
    sources.add(bucket.source);
    const ts = Date.parse(bucket.bucketStart);
    if (Number.isFinite(ts)) {
      if (ts < minMs) minMs = ts;
      if (ts > maxMs) maxMs = ts;
    }
  }

  return {
    source: sources.size === 1 ? Array.from(sources)[0] : null,
    windowStart: Number.isFinite(minMs) ? new Date(minMs) : null,
    windowEnd: Number.isFinite(maxMs) ? new Date(maxMs) : null,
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
    return "cross_device_exact_dup";
  }

  if (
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

export async function evaluateIngestAnomalyInBackground(
  userId: string,
  payload: IngestAnomalyPayload,
): Promise<void> {
  try {
    const settings = await getRuntimeSettings();
    const { moderation } = settings;

    if (!moderation.enabled || !moderation.apiBaseUrl || !moderation.apiKey) {
      return;
    }

    const trigger = shouldTriggerAnomalyTriage(payload);
    if (!trigger.triggered || !trigger.reason) {
      return;
    }

    let priorFraudQuarantineCount = 0;
    if (moderation.mode === "enforce") {
      if (typeof prisma.leaderboardExclusion?.findFirst === "function") {
        const existingWholeAccountExclusion =
          await prisma.leaderboardExclusion.findFirst({
            where: {
              userId,
              active: true,
              source: null,
              windowStart: null,
              windowEnd: null,
            },
            select: { id: true },
          });
        if (existingWholeAccountExclusion) {
          return;
        }
      }

      if (typeof prisma.usageAnomalyReview?.count === "function") {
        priorFraudQuarantineCount = await prisma.usageAnomalyReview.count({
          where: {
            userId,
            status: "quarantined",
            consensusVerdict: "suspected_fraud",
          },
        });
      }
    }

    const features = await extractUserTelemetryFeatures(userId, payload);
    const hardAutoQuarantineReason = detectHardAutoQuarantineReason(features);
    const consensus = await evaluateWithDecisionModels(
      {
        apiBaseUrl: moderation.apiBaseUrl,
        apiKey: moderation.apiKey,
        models: moderation.models,
        quarantineThreshold: moderation.quarantineThreshold,
      },
      features,
    );

    const succeededModels =
      typeof consensus.succeededModels === "number"
        ? consensus.succeededModels
        : consensus.results.length > 0
          ? consensus.results.filter((r) => r.ok).length
          : consensus.modelCount;
    const fraudVerdictCount =
      typeof consensus.fraudVerdictCount === "number"
        ? consensus.fraudVerdictCount
        : consensus.results.filter(
            (r) => r.ok && r.verdict === "suspected_fraud",
          ).length;
    const avgRiskSeverity =
      typeof consensus.avgRiskSeverity === "number"
        ? consensus.avgRiskSeverity
        : 0;

    const scope = resolveBatchExclusionScope(payload);
    const { status, shouldExclude } = resolveReviewStatus({
      mode: moderation.mode,
      votesQuarantine: consensus.votesQuarantine,
      minVotes: moderation.minVotes,
      consensusVerdict: consensus.consensusVerdict,
      succeededModels,
      modelCount: consensus.modelCount,
      hardAutoQuarantineReason,
      fraudVerdictCount,
      avgRiskSeverity,
      maxQuarantineProb: consensus.maxQuarantineProb,
      batchTotalTokens: features.batchTotalTokens,
      priorFraudQuarantineCount,
    });

    const autoArchive = shouldAutoArchiveNewReview({
      status,
      consensusVerdict: consensus.consensusVerdict,
      votesQuarantine: consensus.votesQuarantine,
      maxQuarantineProb: consensus.maxQuarantineProb,
      succeededModels,
    });

    const triggeredReason = hardAutoQuarantineReason
      ? `${trigger.reason},${hardAutoQuarantineReason}`
      : trigger.reason;

    const canDeduplicate =
      Boolean(scope.windowStart && scope.windowEnd) &&
      typeof prisma.usageAnomalyReview?.findFirst === "function" &&
      typeof prisma.usageAnomalyReview?.update === "function";

    const existingActiveReview = canDeduplicate
      ? await prisma.usageAnomalyReview.findFirst({
          where: {
            userId,
            source: scope.source,
            windowStart: scope.windowStart,
            windowEnd: scope.windowEnd,
            archivedAt: null,
          },
          orderBy: { createdAt: "desc" },
        })
      : null;

    let reviewId: string;
    let shouldApplyExclusion = shouldExclude;

    if (existingActiveReview) {
      const finalStatus: UsageAnomalyReviewStatus =
        existingActiveReview.status === "quarantined" ? "quarantined" : status;
      const finalArchivedAt =
        finalStatus === "quarantined" || finalStatus === "pending_review"
          ? null
          : autoArchive
            ? new Date()
            : null;

      const updated = await prisma.usageAnomalyReview.update({
        where: { id: existingActiveReview.id },
        data: {
          triggeredReason,
          status: finalStatus,
          consensusVerdict: consensus.consensusVerdict,
          maxQuarantineProb: consensus.maxQuarantineProb,
          votesQuarantine: consensus.votesQuarantine,
          modelCount: consensus.modelCount,
          featuresJson: features as unknown as Prisma.InputJsonValue,
          providerResultsJson:
            consensus.results as unknown as Prisma.InputJsonValue,
          archivedAt: finalArchivedAt,
        },
      });
      reviewId = updated.id;
      shouldApplyExclusion =
        shouldExclude && existingActiveReview.status !== "quarantined";
    } else {
      const review = await prisma.usageAnomalyReview.create({
        data: {
          userId,
          source: scope.source,
          windowStart: scope.windowStart,
          windowEnd: scope.windowEnd,
          triggeredReason,
          status,
          consensusVerdict: consensus.consensusVerdict,
          maxQuarantineProb: consensus.maxQuarantineProb,
          votesQuarantine: consensus.votesQuarantine,
          modelCount: consensus.modelCount,
          featuresJson: features as unknown as Prisma.InputJsonValue,
          providerResultsJson:
            consensus.results as unknown as Prisma.InputJsonValue,
          archivedAt: autoArchive ? new Date() : null,
        },
      });
      reviewId = review.id;
    }

    if (shouldApplyExclusion) {
      await applyLeaderboardExclusionAndRecompute({
        userId,
        source: scope.source,
        windowStart: scope.windowStart,
        windowEnd: scope.windowEnd,
        reason: `Auto-quarantined (${consensus.consensusVerdict}): ${triggeredReason}`,
        reviewId,
        createdById: null,
      });
    }
  } catch (error) {
    console.error(
      "[moderation] evaluateIngestAnomalyInBackground failed:",
      error,
    );
  }
}
