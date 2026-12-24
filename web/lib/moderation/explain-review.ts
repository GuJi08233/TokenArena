import {
  type ModerationVerdict,
  sanitizeProviderError,
} from "./decision-client";

export type KnownTriggerReasonCode =
  | "batch_total_tokens_ge_50m"
  | "bucket_generation_tokens_ge_5m"
  | "slot_generation_tokens_ge_5m"
  | "hour_generation_tokens_ge_10m"
  | "multiple_device_copies"
  | "retained_quarantine"
  | "zero_input_high_output_ge_3"
  | "batch_bucket_count_ge_30"
  | "cross_device_exact_dup"
  | "massive_zero_output_cache"
  | "extreme_sustained_generation";

export type ReviewSignalSeverity = "risk" | "warn" | "ok";

export type ReviewSignalCode =
  | "cross_device_dup"
  | "cross_device_dup_same_host"
  | "cross_device_dup_migration"
  | "impossible_speed"
  | "identical_buckets"
  | "zero_input_high_output"
  | "round_million_tokens"
  | "inverted_output_ratio"
  | "massive_zero_output_cache"
  | "possible_int_overflow"
  | "future_timestamp"
  | "daily_spike"
  | "high_speed_parallel"
  | "evaluation_failed"
  | "likely_backfill"
  | "unsplit_cache_proxy"
  | "legacy_cache_double_count"
  | "established_normal_account"
  | "clean_multi_device";

export type ReviewDiagnosticSignal = {
  severity: ReviewSignalSeverity;
  code: ReviewSignalCode;
  params: Record<string, string | number>;
};

export type ParsedModelBreakdownItem = {
  model: string;
  ok: boolean;
  verdict: ModerationVerdict;
  shouldQuarantineProb: number | null;
  isMaliciousSpoofingProb: number | null;
  riskSeverity: number | null;
  latencyMs: number | null;
  error: string | null;
};

export type ParsedReviewMetrics = {
  batchTotalTokens: number | null;
  batchInputTokens: number | null;
  batchOutputTokens: number | null;
  batchReasoningTokens: number | null;
  batchCachedTokens: number | null;
  bucketCount: number | null;
  impliedOutputTokensPerSec: number | null;
  accountAgeDays: number | null;
  existingDeviceCount: number | null;
  deviceHostname: string | null;
  models: string[];
  sources: string[];
  windowStart: string | null;
  windowEnd: string | null;
};

export type ReviewExplanation = {
  verdict: ModerationVerdict;
  knownTriggerReasons: KnownTriggerReasonCode[];
  unknownTriggerReasons: string[];
  signals: ReviewDiagnosticSignal[];
  metrics: ParsedReviewMetrics;
  modelBreakdown: ParsedModelBreakdownItem[];
};

const KNOWN_TRIGGER_REASON_SET = new Set<string>([
  "batch_total_tokens_ge_50m",
  "bucket_generation_tokens_ge_5m",
  "slot_generation_tokens_ge_5m",
  "hour_generation_tokens_ge_10m",
  "multiple_device_copies",
  "retained_quarantine",
  "zero_input_high_output_ge_3",
  "batch_bucket_count_ge_30",
  "cross_device_exact_dup",
  "massive_zero_output_cache",
  "extreme_sustained_generation",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function readNumber(
  record: Record<string, unknown> | null,
  key: string,
): number | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readStringArray(
  record: Record<string, unknown> | null,
  key: string,
): string[] {
  if (!record || !Array.isArray(record[key])) return [];
  return record[key]
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function readString(
  record: Record<string, unknown> | null,
  key: string,
): string | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

export function normalizeReviewVerdict(raw: unknown): ModerationVerdict {
  if (typeof raw !== "string") {
    return "uncertain";
  }
  const lower = raw.trim().toLowerCase();
  if (lower === "suspected_fraud" || lower === "quarantine") {
    return "suspected_fraud";
  }
  if (lower === "parser_bug") {
    return "parser_bug";
  }
  if (lower === "legitimate") {
    return "legitimate";
  }
  return "uncertain";
}

export function formatCompactTokenCount(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  }
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 1_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(value));
}

export function parseProviderResults(raw: unknown): ParsedModelBreakdownItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const items: ParsedModelBreakdownItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rec = asRecord(raw[i]);
    if (!rec) continue;

    const model = readString(rec, "model") ?? `model-${i + 1}`;
    const error = sanitizeProviderError(readString(rec, "error"));
    const ok = typeof rec.ok === "boolean" ? rec.ok : error === null;
    const shouldQuarantineProb =
      readNumber(rec, "shouldQuarantineProb") ??
      readNumber(rec, "quarantineProb") ??
      readNumber(rec, "probability");
    const isMaliciousSpoofingProb = readNumber(rec, "isMaliciousSpoofingProb");
    const riskSeverity = readNumber(rec, "riskSeverity");
    const latencyMs = readNumber(rec, "latencyMs");

    items.push({
      model,
      ok,
      verdict: normalizeReviewVerdict(rec.verdict),
      shouldQuarantineProb,
      isMaliciousSpoofingProb,
      riskSeverity,
      latencyMs,
      error,
    });
  }

  return items;
}

function hasLikelyIntegerOverflow(
  features: Record<string, unknown> | null,
): boolean {
  if (!features || !Array.isArray(features.sampleBuckets)) {
    return false;
  }

  for (const rawBucket of features.sampleBuckets) {
    const bucket = asRecord(rawBucket);
    if (!bucket) continue;
    for (const key of [
      "totalTokens",
      "inputTokens",
      "outputTokens",
      "reasoningTokens",
      "cachedTokens",
    ]) {
      const value = readNumber(bucket, key);
      if (value !== null && value >= 2_000_000_000) {
        return true;
      }
    }
  }

  return false;
}

export function extractReviewExplanation(input: {
  triggeredReason: string;
  consensusVerdict: string;
  featuresJson: unknown;
  providerResultsJson: unknown;
  windowStart?: string | null;
  windowEnd?: string | null;
}): ReviewExplanation {
  const verdict = normalizeReviewVerdict(input.consensusVerdict);

  const knownTriggerReasons: KnownTriggerReasonCode[] = [];
  const unknownTriggerReasons: string[] = [];
  for (const part of input.triggeredReason
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (KNOWN_TRIGGER_REASON_SET.has(part)) {
      knownTriggerReasons.push(part as KnownTriggerReasonCode);
    } else {
      unknownTriggerReasons.push(part);
    }
  }

  const features = asRecord(input.featuresJson);
  const batchTotalTokens =
    readNumber(features, "batchTotalTokens") ??
    readNumber(features, "totalTokens");
  const batchInputTokens = readNumber(features, "batchInputTokens");
  const batchOutputTokens = readNumber(features, "batchOutputTokens");
  const batchReasoningTokens = readNumber(features, "batchReasoningTokens");
  const batchCachedTokens = readNumber(features, "batchCachedTokens");
  const bucketCount = readNumber(features, "bucketCount");
  const impliedOutputTokensPerSec = readNumber(
    features,
    "impliedOutputTokensPerSec",
  );
  const accountAgeDays = readNumber(features, "accountAgeDays");
  const existingDeviceCount = readNumber(features, "existingDeviceCount");
  const deviceHostname = readString(features, "deviceHostname");
  const crossDeviceExactDupCount = readNumber(
    features,
    "crossDeviceExactDupCount",
  );
  const crossDeviceExactDupDeviceCount = readNumber(
    features,
    "crossDeviceExactDupDeviceCount",
  );
  const crossDeviceExactDupSameHostnameCount = readNumber(
    features,
    "crossDeviceExactDupSameHostnameCount",
  );
  const crossDeviceExactDupOtherHostnameDeviceCount = readNumber(
    features,
    "crossDeviceExactDupOtherHostnameDeviceCount",
  );
  const identicalBucketValueRatio = readNumber(
    features,
    "identicalBucketValueRatio",
  );
  const zeroInputHighOutputCount = readNumber(
    features,
    "zeroInputHighOutputCount",
  );
  const exactMillionRoundRatio = readNumber(features, "exactMillionRoundRatio");
  const outputToInputRatio = readNumber(features, "outputToInputRatio");
  const medianIngestLagHours = readNumber(features, "medianIngestLagHours");
  const zeroCacheRatio = readNumber(features, "zeroCacheRatio");
  const cachedToInputRatio = readNumber(features, "cachedToInputRatio");
  const dailyJumpVs14dMedian = readNumber(features, "dailyJumpVs14dMedian");
  const prev14dActiveDays = readNumber(features, "prev14dActiveDays");
  const otherRecentNormalBucketCount = readNumber(
    features,
    "otherRecentNormalBucketCount",
  );

  const signals: ReviewDiagnosticSignal[] = [];

  const generationTokens =
    (batchOutputTokens ?? 0) + (batchReasoningTokens ?? 0);
  const hasSyntheticSpoofingFlag =
    (impliedOutputTokensPerSec !== null && impliedOutputTokensPerSec > 1_500) ||
    (identicalBucketValueRatio !== null &&
      identicalBucketValueRatio >= 0.5 &&
      (bucketCount ?? 0) >= 3) ||
    (zeroInputHighOutputCount !== null && zeroInputHighOutputCount >= 3) ||
    (exactMillionRoundRatio !== null &&
      exactMillionRoundRatio >= 0.5 &&
      (batchTotalTokens ?? 0) >= 10_000_000) ||
    (outputToInputRatio !== null &&
      outputToInputRatio > 1.0 &&
      generationTokens >= 1_000_000);

  // Risk signals (aligned with decision-client DOMAIN_BASELINES).
  if (crossDeviceExactDupCount !== null && crossDeviceExactDupCount > 0) {
    const count = Math.round(crossDeviceExactDupCount);
    const dupDevices =
      crossDeviceExactDupDeviceCount !== null
        ? Math.max(1, Math.round(crossDeviceExactDupDeviceCount))
        : null;
    const isBenignSameHostOverlap =
      !hasSyntheticSpoofingFlag &&
      dupDevices !== null &&
      dupDevices <= 2 &&
      (crossDeviceExactDupOtherHostnameDeviceCount === 0 ||
        (crossDeviceExactDupSameHostnameCount !== null &&
          crossDeviceExactDupSameHostnameCount > 0));
    const isLikelySingleMigration =
      !hasSyntheticSpoofingFlag &&
      dupDevices === 1 &&
      crossDeviceExactDupOtherHostnameDeviceCount === 1;

    if (isBenignSameHostOverlap) {
      signals.push({
        severity: "warn",
        code: "cross_device_dup_same_host",
        params: {
          count,
          devices: dupDevices,
          hostname: deviceHostname ?? "—",
        },
      });
    } else if (isLikelySingleMigration) {
      signals.push({
        severity: "warn",
        code: "cross_device_dup_migration",
        params: { count },
      });
    } else {
      signals.push({
        severity: "risk",
        code: "cross_device_dup",
        params: { count },
      });
    }
  }

  if (impliedOutputTokensPerSec !== null && impliedOutputTokensPerSec > 3_000) {
    signals.push({
      severity: "risk",
      code: "impossible_speed",
      params: { speed: Math.round(impliedOutputTokensPerSec) },
    });
  }

  if (
    identicalBucketValueRatio !== null &&
    identicalBucketValueRatio >= 0.5 &&
    (bucketCount ?? 0) >= 3
  ) {
    signals.push({
      severity: "risk",
      code: "identical_buckets",
      params: { pct: Math.round(identicalBucketValueRatio * 100) },
    });
  }

  if (zeroInputHighOutputCount !== null && zeroInputHighOutputCount >= 3) {
    signals.push({
      severity: "risk",
      code: "zero_input_high_output",
      params: { count: Math.round(zeroInputHighOutputCount) },
    });
  }

  if (
    exactMillionRoundRatio !== null &&
    exactMillionRoundRatio >= 0.5 &&
    (batchTotalTokens ?? 0) >= 10_000_000
  ) {
    signals.push({
      severity: "risk",
      code: "round_million_tokens",
      params: { pct: Math.round(exactMillionRoundRatio * 100) },
    });
  }

  if (
    outputToInputRatio !== null &&
    outputToInputRatio > 1.0 &&
    generationTokens >= 1_000_000
  ) {
    signals.push({
      severity: "risk",
      code: "inverted_output_ratio",
      params: {
        ratio:
          outputToInputRatio >= 100
            ? ">100"
            : outputToInputRatio.toFixed(2).replace(/\.?0+$/, ""),
      },
    });
  }

  if (
    batchCachedTokens !== null &&
    batchCachedTokens >= 500_000_000 &&
    (batchInputTokens ?? 0) === 0 &&
    generationTokens < 1_000
  ) {
    signals.push({
      severity: "risk",
      code: "massive_zero_output_cache",
      params: { cached: formatCompactTokenCount(batchCachedTokens) },
    });
  }

  // Warning signals (parser bug or unusual jump).
  if (hasLikelyIntegerOverflow(features)) {
    signals.push({
      severity: "warn",
      code: "possible_int_overflow",
      params: {},
    });
  }

  if (medianIngestLagHours !== null && medianIngestLagHours < -1) {
    signals.push({
      severity: "warn",
      code: "future_timestamp",
      params: {
        hours: Math.max(1, Math.round(Math.abs(medianIngestLagHours))),
      },
    });
  }

  if (dailyJumpVs14dMedian !== null && dailyJumpVs14dMedian >= 10) {
    signals.push({
      severity: "warn",
      code: "daily_spike",
      params: {
        jump:
          dailyJumpVs14dMedian >= 100
            ? Math.round(dailyJumpVs14dMedian)
            : Number(dailyJumpVs14dMedian.toFixed(1)),
      },
    });
  }

  if (
    impliedOutputTokensPerSec !== null &&
    impliedOutputTokensPerSec > 1_500 &&
    impliedOutputTokensPerSec <= 3_000
  ) {
    signals.push({
      severity: "warn",
      code: "high_speed_parallel",
      params: { speed: Math.round(impliedOutputTokensPerSec) },
    });
  }

  // Benign / mitigating context signals.
  if (
    medianIngestLagHours !== null &&
    medianIngestLagHours >= 24 &&
    (bucketCount ?? 0) >= 10
  ) {
    signals.push({
      severity: "ok",
      code: "likely_backfill",
      params: { days: Math.max(1, Math.round(medianIngestLagHours / 24)) },
    });
  }

  if (
    zeroCacheRatio !== null &&
    zeroCacheRatio >= 0.8 &&
    (batchInputTokens ?? 0) >= 10_000_000 &&
    (impliedOutputTokensPerSec ?? 0) <= 1_500
  ) {
    signals.push({
      severity: "ok",
      code: "unsplit_cache_proxy",
      params: { speed: Math.round(impliedOutputTokensPerSec ?? 0) },
    });
  }

  if (
    cachedToInputRatio !== null &&
    (batchCachedTokens ?? 0) > 0 &&
    cachedToInputRatio >= 0.85 &&
    cachedToInputRatio <= 1.15
  ) {
    signals.push({
      severity: "ok",
      code: "legacy_cache_double_count",
      params: {},
    });
  }

  if (
    accountAgeDays !== null &&
    accountAgeDays >= 7 &&
    prev14dActiveDays !== null &&
    prev14dActiveDays >= 3 &&
    otherRecentNormalBucketCount !== null &&
    otherRecentNormalBucketCount >= 10
  ) {
    signals.push({
      severity: "ok",
      code: "established_normal_account",
      params: {
        age: Math.max(1, Math.round(accountAgeDays)),
        days: Math.min(14, Math.round(prev14dActiveDays)),
        normalCount: Math.round(otherRecentNormalBucketCount),
      },
    });
  }

  if (
    existingDeviceCount !== null &&
    existingDeviceCount > 1 &&
    (crossDeviceExactDupCount ?? 0) === 0
  ) {
    signals.push({
      severity: "ok",
      code: "clean_multi_device",
      params: { devices: Math.round(existingDeviceCount) },
    });
  }

  const modelBreakdown = parseProviderResults(input.providerResultsJson);
  if (modelBreakdown.length > 0 && modelBreakdown.every((item) => !item.ok)) {
    signals.push({
      severity: "warn",
      code: "evaluation_failed",
      params: { total: modelBreakdown.length },
    });
  }

  return {
    verdict,
    knownTriggerReasons,
    unknownTriggerReasons,
    signals,
    metrics: {
      batchTotalTokens,
      batchInputTokens,
      batchOutputTokens,
      batchReasoningTokens,
      batchCachedTokens,
      bucketCount,
      impliedOutputTokensPerSec,
      accountAgeDays,
      existingDeviceCount,
      deviceHostname,
      models: readStringArray(features, "models"),
      sources: readStringArray(features, "sources"),
      windowStart: input.windowStart ?? readString(features, "windowStart"),
      windowEnd: input.windowEnd ?? readString(features, "windowEnd"),
    },
    modelBreakdown,
  };
}
