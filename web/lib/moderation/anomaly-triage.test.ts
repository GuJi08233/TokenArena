import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRuntimeSettings: vi.fn(),
  evaluateWithDecisionModels: vi.fn(),
  applyLeaderboardExclusionAndRecompute: vi.fn(),
  prisma: {
    $queryRaw: vi.fn(),
    usageAnomalyReview: {
      create: vi.fn(),
    },
  },
}));

vi.mock("@/lib/system-settings", () => ({
  getRuntimeSettings: mocks.getRuntimeSettings,
}));

vi.mock("./decision-client", () => ({
  evaluateWithDecisionModels: mocks.evaluateWithDecisionModels,
}));

vi.mock("@/lib/leaderboard/exclusions", () => ({
  applyLeaderboardExclusionAndRecompute:
    mocks.applyLeaderboardExclusionAndRecompute,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import {
  evaluateIngestAnomalyInBackground,
  extractUserTelemetryFeatures,
  type IngestAnomalyPayload,
  shouldAutoArchiveNewReview,
  shouldTriggerAnomalyTriage,
} from "./anomaly-triage";

function makeBucket(
  overrides: Partial<IngestAnomalyPayload["buckets"][number]> = {},
): IngestAnomalyPayload["buckets"][number] {
  return {
    source: "codex",
    model: "gpt-5",
    projectKey: "proj-1",
    projectLabel: "proj-1",
    bucketStart: "2026-04-01T10:00:00.000Z",
    inputTokens: 100_000,
    outputTokens: 10_000,
    reasoningTokens: 0,
    cachedTokens: 50_000,
    cacheCreationTokens: 0,
    totalTokens: 160_000,
    ...overrides,
  };
}

function makePayload(
  overrides: Partial<IngestAnomalyPayload> = {},
): IngestAnomalyPayload {
  return {
    schemaVersion: 2,
    device: {
      deviceId: "device-1234",
      hostname: "devbox",
    },
    buckets: [makeBucket()],
    sessions: [],
    syncAchievements: true,
    ...overrides,
  };
}

describe("anomaly-triage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.$queryRaw
      .mockResolvedValueOnce([{ accountAgeDays: 45, existingDeviceCount: 2 }])
      .mockResolvedValueOnce([{ dailyTotal: BigInt(1_000_000) }])
      .mockResolvedValueOnce([{ cnt: BigInt(12) }])
      .mockResolvedValueOnce([{ cnt: BigInt(0) }]);
    mocks.prisma.usageAnomalyReview.create.mockResolvedValue({
      id: "review-1",
    });
  });

  describe("shouldTriggerAnomalyTriage", () => {
    it("does not trigger on normal small batches", () => {
      expect(shouldTriggerAnomalyTriage(makePayload())).toEqual({
        triggered: false,
        reason: null,
      });
    });

    it("triggers when batch totalTokens >= 50M", () => {
      const result = shouldTriggerAnomalyTriage(
        makePayload({
          buckets: [
            makeBucket({ inputTokens: 50_000_000, totalTokens: 50_000_000 }),
          ],
        }),
      );
      expect(result.triggered).toBe(true);
      expect(result.reason).toContain("batch_total_tokens_ge_50m");
    });

    it("triggers when max bucket output+reasoning >= 5M", () => {
      const result = shouldTriggerAnomalyTriage(
        makePayload({
          buckets: [
            makeBucket({
              outputTokens: 3_000_000,
              reasoningTokens: 2_500_000,
              totalTokens: 6_000_000,
            }),
          ],
        }),
      );
      expect(result.triggered).toBe(true);
      expect(result.reason).toContain("bucket_generation_tokens_ge_5m");
    });

    it("triggers when zeroInputHighOutputCount >= 3", () => {
      const result = shouldTriggerAnomalyTriage(
        makePayload({
          buckets: [
            makeBucket({
              bucketStart: "2026-04-01T10:00:00.000Z",
              inputTokens: 0,
              cachedTokens: 0,
              outputTokens: 200_000,
              totalTokens: 200_000,
            }),
            makeBucket({
              bucketStart: "2026-04-01T10:30:00.000Z",
              inputTokens: 0,
              cachedTokens: 0,
              outputTokens: 200_000,
              totalTokens: 200_000,
            }),
            makeBucket({
              bucketStart: "2026-04-01T11:00:00.000Z",
              inputTokens: 0,
              cachedTokens: 0,
              outputTokens: 200_000,
              totalTokens: 200_000,
            }),
          ],
        }),
      );
      expect(result.triggered).toBe(true);
      expect(result.reason).toContain("zero_input_high_output_ge_3");
    });

    it("triggers when bucketCount >= 30", () => {
      const buckets = Array.from({ length: 30 }, (_, idx) =>
        makeBucket({
          bucketStart: new Date(
            Date.UTC(2026, 3, 1, 0, 0, 0) + idx * 30 * 60 * 1000,
          ).toISOString(),
        }),
      );
      const result = shouldTriggerAnomalyTriage(makePayload({ buckets }));
      expect(result.triggered).toBe(true);
      expect(result.reason).toContain("batch_bucket_count_ge_30");
    });
  });

  describe("extractUserTelemetryFeatures", () => {
    it("computes structural, ratio, consecutive-run, and SQL history features", async () => {
      const payload = makePayload({
        buckets: [
          makeBucket({
            bucketStart: "2026-04-01T10:00:00.000Z",
            inputTokens: 1_000_000,
            outputTokens: 9_000_000,
            cachedTokens: 0,
            totalTokens: 10_000_000,
          }),
          makeBucket({
            bucketStart: "2026-04-01T10:30:00.000Z",
            inputTokens: 1_000_000,
            outputTokens: 9_000_000,
            cachedTokens: 0,
            totalTokens: 10_000_000,
          }),
        ],
      });

      const features = await extractUserTelemetryFeatures(
        "user-1",
        payload,
        new Date("2026-04-01T12:00:00.000Z"),
      );

      expect(features.accountAgeDays).toBe(45);
      expect(features.existingDeviceCount).toBe(2);
      expect(features.prev14dDailyMedianTokens).toBe(1_000_000);
      expect(features.prev14dActiveDays).toBe(1);
      expect(features.otherRecentNormalBucketCount).toBe(12);
      expect(features.exactMillionRoundRatio).toBe(1);
      expect(features.identicalBucketValueRatio).toBe(1);
      expect(features.zeroCacheRatio).toBe(1);
      expect(features.maxConsecutive30mBuckets).toBe(2);
      expect(features.impliedOutputTokensPerSec).toBe(5000);
      expect(features.outputToInputRatio).toBe(9);
      expect(features.dailyJumpVs14dMedian).toBe(20);
      expect(features.sampleBuckets).toHaveLength(2);
    });
  });

  describe("evaluateIngestAnomalyInBackground", () => {
    it("does nothing when moderation is disabled", async () => {
      mocks.getRuntimeSettings.mockResolvedValue({
        moderation: {
          enabled: false,
          mode: "shadow",
          apiBaseUrl: "https://api.example",
          apiKey: "secret",
          models: ["m1"],
          quarantineThreshold: 0.8,
          minVotes: 2,
        },
      });

      await evaluateIngestAnomalyInBackground(
        "user-1",
        makePayload({
          buckets: [makeBucket({ totalTokens: 80_000_000 })],
        }),
      );

      expect(mocks.evaluateWithDecisionModels).not.toHaveBeenCalled();
      expect(mocks.prisma.usageAnomalyReview.create).not.toHaveBeenCalled();
    });

    it("records a shadow review without creating an exclusion in shadow mode", async () => {
      mocks.getRuntimeSettings.mockResolvedValue({
        moderation: {
          enabled: true,
          mode: "shadow",
          apiBaseUrl: "https://api.example",
          apiKey: "secret",
          models: ["m1", "m2"],
          quarantineThreshold: 0.8,
          minVotes: 2,
        },
      });
      mocks.evaluateWithDecisionModels.mockResolvedValue({
        consensusVerdict: "suspected_fraud",
        maxQuarantineProb: 0.96,
        votesQuarantine: 2,
        modelCount: 2,
        results: [],
      });

      await evaluateIngestAnomalyInBackground(
        "user-1",
        makePayload({
          buckets: [makeBucket({ totalTokens: 60_000_000 })],
        }),
      );

      expect(mocks.prisma.usageAnomalyReview.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: "user-1",
            source: "codex",
            status: "shadow",
            consensusVerdict: "suspected_fraud",
            votesQuarantine: 2,
          }),
        }),
      );
      expect(
        mocks.applyLeaderboardExclusionAndRecompute,
      ).not.toHaveBeenCalled();
    });

    it("quarantines and applies scoped leaderboard exclusion in enforce mode when votes >= minVotes", async () => {
      mocks.getRuntimeSettings.mockResolvedValue({
        moderation: {
          enabled: true,
          mode: "enforce",
          apiBaseUrl: "https://api.example",
          apiKey: "secret",
          models: ["m1", "m2", "m3"],
          quarantineThreshold: 0.8,
          minVotes: 2,
        },
      });
      mocks.evaluateWithDecisionModels.mockResolvedValue({
        consensusVerdict: "suspected_fraud",
        maxQuarantineProb: 0.95,
        votesQuarantine: 2,
        modelCount: 3,
        results: [],
      });

      await evaluateIngestAnomalyInBackground(
        "user-1",
        makePayload({
          buckets: [
            makeBucket({
              bucketStart: "2026-04-01T10:00:00.000Z",
              outputTokens: 6_000_000,
              totalTokens: 6_500_000,
            }),
            makeBucket({
              bucketStart: "2026-04-01T10:30:00.000Z",
              outputTokens: 6_000_000,
              totalTokens: 6_500_000,
            }),
          ],
        }),
      );

      expect(mocks.prisma.usageAnomalyReview.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "quarantined",
            source: "codex",
          }),
        }),
      );
      expect(mocks.applyLeaderboardExclusionAndRecompute).toHaveBeenCalledWith({
        userId: "user-1",
        source: "codex",
        windowStart: new Date("2026-04-01T10:00:00.000Z"),
        windowEnd: new Date("2026-04-01T10:30:00.000Z"),
        reason: expect.stringContaining("Auto-quarantined"),
        reviewId: "review-1",
        createdById: null,
      });
    });

    it("swallows errors so ingest background execution never throws", async () => {
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      mocks.getRuntimeSettings.mockRejectedValue(new Error("DB down"));

      await expect(
        evaluateIngestAnomalyInBackground(
          "user-1",
          makePayload({ buckets: [makeBucket({ totalTokens: 60_000_000 })] }),
        ),
      ).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("auto-archives clearly benign approved and low-risk shadow reviews on creation", () => {
      expect(
        shouldAutoArchiveNewReview({
          status: "approved",
          consensusVerdict: "legitimate",
          votesQuarantine: 0,
          maxQuarantineProb: 0.05,
        }),
      ).toBe(true);
      expect(
        shouldAutoArchiveNewReview({
          status: "shadow",
          consensusVerdict: "legitimate",
          votesQuarantine: 0,
          maxQuarantineProb: 0.12,
        }),
      ).toBe(true);
      expect(
        shouldAutoArchiveNewReview({
          status: "shadow",
          consensusVerdict: "legitimate",
          votesQuarantine: 0,
          maxQuarantineProb: 0.45,
        }),
      ).toBe(false);
      expect(
        shouldAutoArchiveNewReview({
          status: "pending_review",
          consensusVerdict: "parser_bug",
          votesQuarantine: 1,
          maxQuarantineProb: 0.6,
        }),
      ).toBe(false);
      expect(
        shouldAutoArchiveNewReview({
          status: "quarantined",
          consensusVerdict: "suspected_fraud",
          votesQuarantine: 2,
          maxQuarantineProb: 0.95,
        }),
      ).toBe(false);
    });
  });
});
