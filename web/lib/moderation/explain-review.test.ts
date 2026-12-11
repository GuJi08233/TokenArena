import { describe, expect, it } from "vitest";
import {
  extractReviewExplanation,
  formatCompactTokenCount,
  normalizeReviewVerdict,
  parseProviderResults,
} from "./explain-review";

describe("explain-review", () => {
  it("normalizes legacy and current review verdicts", () => {
    expect(normalizeReviewVerdict("suspected_fraud")).toBe("suspected_fraud");
    expect(normalizeReviewVerdict("quarantine")).toBe("suspected_fraud");
    expect(normalizeReviewVerdict("parser_bug")).toBe("parser_bug");
    expect(normalizeReviewVerdict("legitimate")).toBe("legitimate");
    expect(normalizeReviewVerdict("unknown_value")).toBe("uncertain");
    expect(normalizeReviewVerdict(null)).toBe("uncertain");
  });

  it("formats token counts compactly", () => {
    expect(formatCompactTokenCount(850)).toBe("850");
    expect(formatCompactTokenCount(12_400)).toBe("12.4K");
    expect(formatCompactTokenCount(68_500_000)).toBe("68.5M");
    expect(formatCompactTokenCount(2_150_000_000)).toBe("2.15B");
  });

  it("extracts risk, warning, and benign signals with metrics and model breakdown", () => {
    const fraud = extractReviewExplanation({
      triggeredReason:
        "batch_total_tokens_ge_50m,zero_input_high_output_ge_3,custom_rule",
      consensusVerdict: "suspected_fraud",
      windowStart: "2026-12-08T10:00:00.000Z",
      windowEnd: "2026-12-08T11:30:00.000Z",
      featuresJson: {
        batchTotalTokens: 85_000_000,
        batchInputTokens: 10_000_000,
        batchOutputTokens: 70_000_000,
        batchReasoningTokens: 5_000_000,
        batchCachedTokens: 0,
        bucketCount: 10,
        impliedOutputTokensPerSec: 4500,
        crossDeviceExactDupCount: 4,
        identicalBucketValueRatio: 0.7,
        zeroInputHighOutputCount: 5,
        exactMillionRoundRatio: 0.8,
        outputToInputRatio: 7.5,
        dailyJumpVs14dMedian: 25,
        models: ["claude-opus-4-6", "gpt-5.4"],
        sources: ["claude-code"],
        sampleBuckets: [{ totalTokens: 2_147_483_647 }],
      },
      providerResultsJson: [
        {
          model: "drex-max-v1.2",
          ok: true,
          verdict: "suspected_fraud",
          shouldQuarantineProb: 0.96,
          isMaliciousSpoofingProb: 0.95,
          riskSeverity: 4,
          latencyMs: 420,
        },
        {
          model: "jev-1.14.0",
          ok: false,
          verdict: "uncertain",
          shouldQuarantineProb: 0,
          error: "Timeout",
        },
      ],
    });

    expect(fraud.verdict).toBe("suspected_fraud");
    expect(fraud.knownTriggerReasons).toEqual([
      "batch_total_tokens_ge_50m",
      "zero_input_high_output_ge_3",
    ]);
    expect(fraud.unknownTriggerReasons).toEqual(["custom_rule"]);
    expect(fraud.signals.map((s) => s.code)).toEqual([
      "cross_device_dup",
      "impossible_speed",
      "identical_buckets",
      "zero_input_high_output",
      "round_million_tokens",
      "inverted_output_ratio",
      "possible_int_overflow",
      "daily_spike",
    ]);
    expect(fraud.modelBreakdown).toEqual([
      {
        model: "drex-max-v1.2",
        ok: true,
        verdict: "suspected_fraud",
        shouldQuarantineProb: 0.96,
        isMaliciousSpoofingProb: 0.95,
        riskSeverity: 4,
        latencyMs: 420,
        error: null,
      },
      {
        model: "jev-1.14.0",
        ok: false,
        verdict: "uncertain",
        shouldQuarantineProb: 0,
        isMaliciousSpoofingProb: null,
        riskSeverity: null,
        latencyMs: null,
        error: "Timeout",
      },
    ]);
  });

  it("extracts benign backfill, proxy, and established-account context signals", () => {
    const benign = extractReviewExplanation({
      triggeredReason: "batch_bucket_count_ge_30",
      consensusVerdict: "legitimate",
      featuresJson: {
        accountAgeDays: 45,
        existingDeviceCount: 2,
        crossDeviceExactDupCount: 0,
        prev14dActiveDays: 10,
        otherRecentNormalBucketCount: 120,
        bucketCount: 36,
        batchTotalTokens: 60_000_000,
        batchInputTokens: 58_000_000,
        batchOutputTokens: 2_000_000,
        batchCachedTokens: 58_000_000,
        medianIngestLagHours: 72,
        zeroCacheRatio: 0.9,
        cachedToInputRatio: 1.0,
        impliedOutputTokensPerSec: 120,
      },
      providerResultsJson: [
        { model: "legacy", verdict: "legitimate", quarantineProb: 0.04 },
      ],
    });

    expect(benign.signals.map((s) => s.code)).toEqual([
      "likely_backfill",
      "unsplit_cache_proxy",
      "legacy_cache_double_count",
      "established_normal_account",
      "clean_multi_device",
    ]);
    expect(benign.modelBreakdown[0]?.shouldQuarantineProb).toBe(0.04);
  });

  it("handles future timestamps and non-array provider results safely", () => {
    const result = extractReviewExplanation({
      triggeredReason: "",
      consensusVerdict: "parser_bug",
      featuresJson: {
        medianIngestLagHours: -5.2,
        impliedOutputTokensPerSec: 2100,
      },
      providerResultsJson: null,
    });
    expect(result.signals.map((s) => s.code)).toEqual([
      "future_timestamp",
      "high_speed_parallel",
    ]);
    expect(parseProviderResults(null)).toEqual([]);
  });

  it("suppresses established_normal_account for new accounts and detects massive cache-only and all-failed reviews", () => {
    const cfHtml =
      'HTTP 429: <!doctype html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->';
    const result = extractReviewExplanation({
      triggeredReason: "batch_total_tokens_ge_50m",
      consensusVerdict: "uncertain",
      featuresJson: {
        accountAgeDays: 1.2,
        prev14dActiveDays: 15,
        otherRecentNormalBucketCount: 520,
        batchTotalTokens: 3_205_000_000,
        batchInputTokens: 0,
        batchOutputTokens: 0,
        batchReasoningTokens: 0,
        batchCachedTokens: 3_205_000_000,
      },
      providerResultsJson: [
        { model: "m1", ok: false, verdict: "uncertain", error: cfHtml },
        { model: "m2", ok: false, verdict: "uncertain", error: cfHtml },
      ],
    });

    expect(result.signals.map((s) => s.code)).not.toContain(
      "established_normal_account",
    );
    expect(result.signals.map((s) => s.code)).toEqual([
      "massive_zero_output_cache",
      "evaluation_failed",
    ]);
    expect(result.modelBreakdown[0]?.error).toBe(
      "HTTP 429 (HTML rate-limit page)",
    );
  });

  it("recognizes hard auto-quarantine triggers and downgrades organic same-host or single-migration duplicates to warn signals", () => {
    const sameHost = extractReviewExplanation({
      triggeredReason:
        "batch_total_tokens_ge_50m,batch_bucket_count_ge_30,cross_device_exact_dup,massive_zero_output_cache,extreme_sustained_generation",
      consensusVerdict: "legitimate",
      featuresJson: {
        deviceHostname: "localhost",
        batchTotalTokens: 1_321_280_520,
        batchInputTokens: 3_855_662,
        batchOutputTokens: 2_581_195,
        batchCachedTokens: 1_300_891_852,
        bucketCount: 62,
        impliedOutputTokensPerSec: 23.9,
        outputToInputRatio: 0.002,
        exactMillionRoundRatio: 0,
        identicalBucketValueRatio: 0,
        zeroInputHighOutputCount: 0,
        crossDeviceExactDupCount: 46,
        crossDeviceExactDupDeviceCount: 1,
        crossDeviceExactDupSameHostnameCount: 46,
        crossDeviceExactDupOtherHostnameDeviceCount: 0,
      },
      providerResultsJson: [],
    });

    expect(sameHost.knownTriggerReasons).toEqual([
      "batch_total_tokens_ge_50m",
      "batch_bucket_count_ge_30",
      "cross_device_exact_dup",
      "massive_zero_output_cache",
      "extreme_sustained_generation",
    ]);
    expect(sameHost.unknownTriggerReasons).toEqual([]);
    expect(sameHost.metrics.deviceHostname).toBe("localhost");
    expect(sameHost.signals).toEqual([
      {
        severity: "warn",
        code: "cross_device_dup_same_host",
        params: { count: 46, devices: 1, hostname: "localhost" },
      },
    ]);

    const migration = extractReviewExplanation({
      triggeredReason: "batch_bucket_count_ge_30",
      consensusVerdict: "legitimate",
      featuresJson: {
        deviceHostname: "New-MacBook",
        batchTotalTokens: 120_000_000,
        batchInputTokens: 5_000_000,
        batchOutputTokens: 500_000,
        batchCachedTokens: 114_500_000,
        bucketCount: 35,
        impliedOutputTokensPerSec: 18,
        outputToInputRatio: 0.004,
        exactMillionRoundRatio: 0,
        identicalBucketValueRatio: 0,
        zeroInputHighOutputCount: 0,
        crossDeviceExactDupCount: 25,
        crossDeviceExactDupDeviceCount: 1,
        crossDeviceExactDupSameHostnameCount: 0,
        crossDeviceExactDupOtherHostnameDeviceCount: 1,
      },
      providerResultsJson: [],
    });

    expect(migration.signals).toEqual([
      {
        severity: "warn",
        code: "cross_device_dup_migration",
        params: { count: 25 },
      },
    ]);
  });
});
