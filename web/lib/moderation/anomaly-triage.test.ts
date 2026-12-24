import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRuntimeSettings: vi.fn(),
  evaluateWithDecisionModels: vi.fn(),
  applyLeaderboardExclusionAndRecompute: vi.fn(),
  extendReviewExclusionWindowAndRecompute: vi.fn(),
  prisma: {
    $queryRaw: vi.fn(),
    leaderboardExclusion: {
      findFirst: vi.fn(),
    },
    usageAnomalyReview: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
  },
}));

vi.mock("@/lib/system-settings", () => ({
  readModerationSettings: async () =>
    (await mocks.getRuntimeSettings()).moderation,
}));

vi.mock("./decision-client", () => ({
  evaluateWithDecisionModels: mocks.evaluateWithDecisionModels,
}));

vi.mock("@/lib/leaderboard/exclusions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/leaderboard/exclusions")>();
  return {
    ...actual,
    applyLeaderboardExclusionAndRecompute:
      mocks.applyLeaderboardExclusionAndRecompute,
    extendReviewExclusionWindowAndRecompute:
      mocks.extendReviewExclusionWindowAndRecompute,
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import type { ingestRequestSchema } from "@/lib/usage/contracts";
import type { Prisma } from "../../generated/prisma/client";
import {
  detectHardAutoQuarantineReason,
  extractUserTelemetryFeatures,
  persistAnomalyReview,
  prepareAnomalyReview,
  resolveReviewStatus,
  shouldAutoArchiveNewReview,
  shouldTriggerAnomalyTriage,
} from "./anomaly-triage";

type IngestAnomalyPayload = ReturnType<typeof ingestRequestSchema.parse>;

async function evaluateWindow(
  userId: string,
  payload: IngestAnomalyPayload,
  heldReviewIds: string[] = [],
) {
  const review = await prepareAnomalyReview(userId, {
    ...payload,
    holds: heldReviewIds.map((reviewId) => ({ reviewId, createdById: null })),
  });
  if (review)
    await persistAnomalyReview(
      mocks.prisma as unknown as Prisma.TransactionClient,
      review,
    );
}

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
    vi.resetAllMocks();
    mocks.prisma.$queryRaw
      .mockResolvedValueOnce([{ accountAgeDays: 45, existingDeviceCount: 2 }])
      .mockResolvedValueOnce([
        {
          statDate: new Date("2026-03-30T16:00:00.000Z"),
          dailyTotal: BigInt(1_000_000),
        },
      ])
      .mockResolvedValueOnce([{ cnt: BigInt(12) }]);
    mocks.prisma.leaderboardExclusion.findFirst.mockResolvedValue(null);
    mocks.prisma.usageAnomalyReview.count.mockResolvedValue(0);
    mocks.prisma.usageAnomalyReview.findFirst.mockResolvedValue(null);
    mocks.prisma.usageAnomalyReview.findMany.mockResolvedValue([]);
    mocks.prisma.usageAnomalyReview.create.mockResolvedValue({
      id: "review-1",
    });
    mocks.prisma.usageAnomalyReview.update.mockResolvedValue({
      id: "review-existing",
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

    it("combines parallel projects in rolling half-hour and hour windows", () => {
      const buckets = [0, 15, 30, 45].map((offset) =>
        makeBucket({
          outputTokens: 2_500_000,
          bucketStart: new Date(Date.UTC(2026, 3, 1, 10, offset)).toISOString(),
        }),
      );
      expect(shouldTriggerAnomalyTriage({ buckets }).reason).toBe(
        "slot_generation_tokens_ge_5m,hour_generation_tokens_ge_10m",
      );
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
      expect(features.zeroUncachedInputRatio).toBe(0);
      expect(features.sampleBuckets).toHaveLength(2);
    });

    it("clamps prev14dActiveDays by accountAgeDays and tracks zeroUncachedInputRatio", async () => {
      mocks.prisma.$queryRaw.mockReset();
      mocks.prisma.$queryRaw
        .mockResolvedValueOnce([
          { accountAgeDays: 1.2, existingDeviceCount: 1 },
        ])
        .mockResolvedValueOnce(
          Array.from({ length: 15 }, () => ({
            statDate: new Date("2026-03-30T16:00:00.000Z"),
            dailyTotal: BigInt(500_000),
          })),
        )
        .mockResolvedValueOnce([{ cnt: BigInt(0) }]);

      const payload = makePayload({
        buckets: [
          makeBucket({
            inputTokens: 0,
            cachedTokens: 7_000_000,
            outputTokens: 3_000_000,
            totalTokens: 10_000_000,
          }),
          makeBucket({
            bucketStart: "2026-04-01T10:30:00.000Z",
            inputTokens: 0,
            cachedTokens: 7_000_000,
            outputTokens: 3_000_000,
            totalTokens: 10_000_000,
          }),
        ],
      });

      const features = await extractUserTelemetryFeatures(
        "user-1",
        payload,
        new Date("2026-04-01T12:00:00.000Z"),
      );

      expect(features.prev14dActiveDays).toBe(1);
      expect(features.zeroUncachedInputRatio).toBe(1);
    });

    it("ignores non-overlapping sessions from other dates when computing impliedOutputTokensPerSec", async () => {
      mocks.prisma.$queryRaw.mockReset();
      mocks.prisma.$queryRaw
        .mockResolvedValueOnce([{ accountAgeDays: 30, existingDeviceCount: 1 }])
        .mockResolvedValueOnce([
          {
            statDate: new Date("2026-03-30T16:00:00.000Z"),
            dailyTotal: BigInt(5_000_000),
          },
        ])
        .mockResolvedValueOnce([{ cnt: BigInt(20) }]);

      const payload = makePayload({
        buckets: [
          makeBucket({
            bucketStart: "2026-04-01T10:00:00.000Z",
            outputTokens: 360_000,
            totalTokens: 1_000_000,
          }),
        ],
        sessions: [
          {
            source: "codex",
            projectKey: "proj-1",
            projectLabel: "proj-1",
            sessionHash: "unrelated-old-session",
            firstMessageAt: "2026-03-10T01:00:00.000Z",
            lastMessageAt: "2026-03-10T01:00:02.000Z",
            durationSeconds: 2,
            activeSeconds: 2,
            messageCount: 2,
            userMessageCount: 1,
          },
        ],
      });

      const features = await extractUserTelemetryFeatures(
        "user-1",
        payload,
        new Date("2026-04-01T12:00:00.000Z"),
      );

      // 360_000 / 1800s = 200 tok/s (not inflated to 180,000 tok/s by the 2s unrelated session).
      expect(features.impliedOutputTokensPerSec).toBe(200);
      expect(features.bucketSlotOutputTokensPerSec).toBe(200);
    });

    it("reports identicalBucketValueRatio as 0 when all buckets have distinct token tuples", async () => {
      mocks.prisma.$queryRaw.mockReset();
      mocks.prisma.$queryRaw
        .mockResolvedValueOnce([
          { accountAgeDays: 173, existingDeviceCount: 3 },
        ])
        .mockResolvedValueOnce([
          {
            statDate: new Date("2026-03-30T16:00:00.000Z"),
            dailyTotal: BigInt(319_722_108),
          },
        ])
        .mockResolvedValueOnce([{ cnt: BigInt(262) }]);

      const payload = makePayload({
        buckets: [
          makeBucket({
            bucketStart: "2026-12-09T03:30:00.000Z",
            inputTokens: 1_111_290,
            outputTokens: 96_660,
            reasoningTokens: 118_517,
            cachedTokens: 52_991_744,
            totalTokens: 54_318_211,
          }),
          makeBucket({
            bucketStart: "2026-12-09T04:00:00.000Z",
            inputTokens: 295_030,
            outputTokens: 4_740,
            reasoningTokens: 6_703,
            cachedTokens: 7_102_080,
            totalTokens: 7_408_553,
          }),
        ],
      });

      const features = await extractUserTelemetryFeatures(
        "user-1",
        payload,
        new Date("2026-12-09T04:05:00.000Z"),
      );

      expect(features.identicalBucketValueRatio).toBe(0);
    });

    it("compares the reviewed day with the preceding 7, 14 and 30 eligible days without sending device identifiers", async () => {
      mocks.prisma.$queryRaw
        .mockReset()
        .mockResolvedValueOnce([{ accountAgeDays: 45, existingDeviceCount: 3 }])
        .mockResolvedValueOnce(
          [1, 10, 21].map((day) => ({
            statDate: new Date(
              Date.parse("2026-03-31T16:00:00Z") - day * 86_400_000,
            ),
            dailyTotal: BigInt(day * 100),
          })),
        )
        .mockResolvedValueOnce([{ cnt: BigInt(20) }]);
      const features = await extractUserTelemetryFeatures(
        "user",
        makePayload(),
        new Date("2026-12-10T00:00:00Z"),
      );
      expect(features).toMatchObject({
        prev7dTotalTokens: 100,
        prev14dDailyMedianTokens: 550,
        prev30dDailyMedianTokens: 1000,
        prev30dActiveDays: 3,
      });
      expect(features).not.toHaveProperty("deviceId");
      expect(features).not.toHaveProperty("deviceHostname");
      expect(mocks.prisma.$queryRaw.mock.calls[1][0].values).toContain(
        "2026-03-31T16:00:00.000Z",
      );
    });
  });

  describe("evaluateWindow", () => {
    it("does not escalate volume alone when moderation is disabled", async () => {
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

      await evaluateWindow(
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

      await evaluateWindow(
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

      await evaluateWindow(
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
      expect(mocks.applyLeaderboardExclusionAndRecompute).toHaveBeenCalledWith(
        {
          userId: "user-1",
          source: "codex",
          windowStart: new Date("2026-04-01T10:00:00.000Z"),
          windowEnd: new Date("2026-04-01T10:30:00.000Z"),
          reason: expect.stringContaining("Auto-quarantined"),
          reviewId: "review-1",
          createdById: null,
        },
        mocks.prisma,
      );
    });

    it("propagates infrastructure failures to the durable worker", async () => {
      mocks.getRuntimeSettings.mockRejectedValue(new Error("DB down"));
      await expect(
        evaluateWindow(
          "user",
          makePayload({ buckets: [makeBucket({ totalTokens: 60_000_000 })] }),
        ),
      ).rejects.toThrow("DB down");
    });

    it.each([
      [false, "enforce", "shadow"],
      [true, "shadow", "shadow"],
      [true, "enforce", "quarantined"],
    ])("runs local rules without credentials (enabled %s, mode %s)", async (enabled, mode, status) => {
      mocks.getRuntimeSettings.mockResolvedValue({
        moderation: {
          enabled,
          mode,
          apiBaseUrl: "",
          apiKey: "",
          models: [],
          minVotes: 1,
        },
      });
      await evaluateWindow(
        "user",
        makePayload({
          buckets: [
            makeBucket({
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 500_000_000,
              totalTokens: 500_000_000,
            }),
          ],
        }),
      );
      expect(mocks.evaluateWithDecisionModels).not.toHaveBeenCalled();
      expect(mocks.prisma.usageAnomalyReview.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status,
          triggeredReason: expect.stringContaining("massive_zero_output_cache"),
          modelCount: 0,
        }),
      });
      expect(mocks.applyLeaderboardExclusionAndRecompute).toHaveBeenCalledTimes(
        status === "quarantined" ? 1 : 0,
      );
    });

    it("leaves uncertain local findings for people when credentials are absent", async () => {
      mocks.getRuntimeSettings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      const review = await prepareAnomalyReview(
        "user",
        makePayload({ buckets: [makeBucket({ outputTokens: 5_000_000 })] }),
      );
      expect(review).toMatchObject({
        shouldExclude: false,
        incomplete: false,
        data: { status: "pending_review", consensusVerdict: "uncertain" },
      });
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
      expect(
        shouldAutoArchiveNewReview({
          status: "approved",
          consensusVerdict: "uncertain",
          votesQuarantine: 0,
          maxQuarantineProb: 0,
          succeededModels: 0,
        }),
      ).toBe(false);
    });

    it("does not use parallel throughput alone for deterministic quarantine", () => {
      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 0,
          batchInputTokens: 20_000_000,
          batchOutputTokens: 10_000_000,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 0,
          bucketSlotOutputTokensPerSec: 5556,
          sessionCount: 8,
          rawVsMergedActiveSecondsRatio: 8,
        }),
      ).toBeNull();
    });

    it("routes failed, insufficient-quorum, and uncertain evaluations to pending_review instead of approving", () => {
      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "uncertain",
          succeededModels: 0,
          modelCount: 3,
        }),
      ).toEqual({ status: "pending_review", shouldExclude: false });

      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "legitimate",
          succeededModels: 1,
          modelCount: 3,
        }),
      ).toEqual({ status: "pending_review", shouldExclude: false });

      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "uncertain",
          succeededModels: 3,
          modelCount: 3,
        }),
      ).toEqual({ status: "pending_review", shouldExclude: false });

      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "legitimate",
          succeededModels: 2,
          modelCount: 3,
        }),
      ).toEqual({ status: "approved", shouldExclude: false });
    });

    it("deduplicates active reviews for the same window and preserves quarantined status", async () => {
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
      mocks.prisma.usageAnomalyReview.findMany.mockResolvedValueOnce([
        {
          id: "review-existing",
          status: "quarantined",
          windowStart: new Date("2026-04-01T10:00:00.000Z"),
          windowEnd: new Date("2026-04-01T10:00:00.000Z"),
        },
      ]);
      mocks.evaluateWithDecisionModels.mockResolvedValue({
        consensusVerdict: "suspected_fraud",
        maxQuarantineProb: 0.92,
        votesQuarantine: 2,
        modelCount: 3,
        succeededModels: 3,
        failedModels: 0,
        results: [],
      });

      await evaluateWindow(
        "user-1",
        makePayload({
          buckets: [
            makeBucket({
              bucketStart: "2026-04-01T10:00:00.000Z",
              outputTokens: 6_000_000,
              totalTokens: 6_500_000,
            }),
          ],
        }),
        ["review-existing"],
      );

      expect(mocks.prisma.usageAnomalyReview.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "review-existing" },
          data: expect.objectContaining({
            status: "quarantined",
            archivedAt: null,
          }),
        }),
      );
      expect(mocks.prisma.usageAnomalyReview.create).not.toHaveBeenCalled();
      expect(
        mocks.applyLeaderboardExclusionAndRecompute,
      ).not.toHaveBeenCalled();
    });

    it("widens only the linked automatic exclusion when its reviewed window expands", async () => {
      mocks.getRuntimeSettings.mockResolvedValue({
        moderation: {
          enabled: true,
          mode: "enforce",
          apiBaseUrl: "https://api.example",
          apiKey: "secret",
          models: ["drex-latest"],
          quarantineThreshold: 0.85,
          minVotes: 1,
        },
      });
      mocks.prisma.usageAnomalyReview.findMany.mockResolvedValueOnce([
        {
          id: "review-backfill-1",
          status: "quarantined",
          windowStart: new Date("2026-11-14T17:30:00.000Z"),
          windowEnd: new Date("2026-12-10T14:30:00.000Z"),
        },
      ]);
      mocks.evaluateWithDecisionModels.mockResolvedValue({
        consensusVerdict: "suspected_fraud",
        maxQuarantineProb: 0.98,
        votesQuarantine: 1,
        modelCount: 1,
        succeededModels: 1,
        failedModels: 0,
        results: [],
      });

      await evaluateWindow(
        "user-1",
        makePayload({
          buckets: [
            makeBucket({
              source: "dsh",
              bucketStart: "2026-11-14T17:30:00.000Z",
              totalTokens: 30_000_000,
              cachedTokens: 29_900_000,
            }),
            makeBucket({
              source: "dsh",
              bucketStart: "2026-12-10T15:00:00.000Z",
              totalTokens: 30_000_000,
              cachedTokens: 29_900_000,
            }),
          ],
        }),
        ["review-backfill-1"],
      );

      expect(mocks.prisma.usageAnomalyReview.create).not.toHaveBeenCalled();
      expect(mocks.prisma.usageAnomalyReview.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "review-backfill-1" },
          data: expect.objectContaining({
            windowStart: new Date("2026-11-14T17:30:00.000Z"),
            windowEnd: new Date("2026-12-10T15:00:00.000Z"),
            status: "quarantined",
          }),
        }),
      );
      expect(
        mocks.extendReviewExclusionWindowAndRecompute,
      ).toHaveBeenCalledWith(
        {
          userId: "user-1",
          source: "dsh",
          reviewId: "review-backfill-1",
          reason: expect.stringContaining("suspected_fraud"),
          windowStart: new Date("2026-11-14T17:30:00.000Z"),
          windowEnd: new Date("2026-12-10T15:00:00.000Z"),
        },
        mocks.prisma,
      );
      expect(
        mocks.applyLeaderboardExclusionAndRecompute,
      ).not.toHaveBeenCalled();
    });

    it("detects deterministic hard auto-quarantine triggers without false-quarantining container or migration device-ID drift", () => {
      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 3_200_000_000,
          batchInputTokens: 0,
          batchOutputTokens: 0,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 0,
          bucketSlotOutputTokensPerSec: 0,
        }),
      ).toBe("massive_zero_output_cache");

      // Benign same-hostname container rebuild (e.g., localhost dsh re-sync)
      // or one-time laptop migration must NOT hard auto-quarantine.
      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 1_300_891_852,
          batchInputTokens: 3_855_662,
          batchOutputTokens: 2_581_195,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 46,
          crossDeviceExactDupDeviceCount: 1,
          crossDeviceExactDupOtherHostnameDeviceCount: 0,
          exactMillionRoundRatio: 0,
          identicalBucketValueRatio: 0,
          zeroInputHighOutputCount: 0,
          outputToInputRatio: 0.002,
          bucketSlotOutputTokensPerSec: 23.9,
        }),
      ).toBeNull();

      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 500_000_000,
          batchInputTokens: 2_000_000,
          batchOutputTokens: 1_000_000,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 30,
          crossDeviceExactDupDeviceCount: 1,
          crossDeviceExactDupOtherHostnameDeviceCount: 1,
          bucketSlotOutputTokensPerSec: 40,
        }),
      ).toBeNull();

      // Multi-host cloning farm (4+ total devices across distinct hostnames) DOES hard-quarantine.
      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 0,
          batchInputTokens: 1_000_000,
          batchOutputTokens: 100_000,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 3,
          crossDeviceExactDupDeviceCount: 3,
          crossDeviceExactDupOtherHostnameDeviceCount: 2,
          bucketSlotOutputTokensPerSec: 50,
        }),
      ).toBe("cross_device_exact_dup");

      // Extreme cloning farm (6+ total devices even on the same hostname) DOES hard-quarantine.
      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 0,
          batchInputTokens: 1_000_000,
          batchOutputTokens: 100_000,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 10,
          crossDeviceExactDupDeviceCount: 5,
          crossDeviceExactDupOtherHostnameDeviceCount: 0,
          bucketSlotOutputTokensPerSec: 50,
        }),
      ).toBe("cross_device_exact_dup");

      // Cross-device duplication combined with synthetic markers DOES hard-quarantine.
      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 0,
          batchInputTokens: 1_000_000,
          batchOutputTokens: 100_000,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 3,
          crossDeviceExactDupDeviceCount: 1,
          crossDeviceExactDupOtherHostnameDeviceCount: 0,
          exactMillionRoundRatio: 0.75,
          bucketSlotOutputTokensPerSec: 50,
        }),
      ).toBe("cross_device_exact_dup");

      expect(
        detectHardAutoQuarantineReason({
          batchCachedTokens: 0,
          batchInputTokens: 1_000_000,
          batchOutputTokens: 10_000_000,
          batchReasoningTokens: 0,
          crossDeviceExactDupCount: 0,
          bucketSlotOutputTokensPerSec: 6_000,
          sessionCount: 1,
          sessionGenerationMatches: true,
        }),
      ).toBe("extreme_sustained_generation");
    });

    it("auto-resolves strong fraud consensus, severe parser bugs, and minor parser bugs without manual review", () => {
      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "parser_bug",
          succeededModels: 3,
          modelCount: 3,
          hardAutoQuarantineReason: "massive_zero_output_cache",
        }),
      ).toEqual({ status: "quarantined", shouldExclude: true });

      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 1,
          minVotes: 2,
          consensusVerdict: "suspected_fraud",
          succeededModels: 3,
          modelCount: 3,
          fraudVerdictCount: 2,
          maxQuarantineProb: 0.91,
          avgRiskSeverity: 2.8,
        }),
      ).toEqual({ status: "quarantined", shouldExclude: true });

      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "parser_bug",
          succeededModels: 3,
          modelCount: 3,
          batchTotalTokens: 3_200_000_000,
          maxQuarantineProb: 0.56,
        }),
      ).toEqual({ status: "quarantined", shouldExclude: true });

      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "parser_bug",
          succeededModels: 3,
          modelCount: 3,
          batchTotalTokens: 60_000_000,
          maxQuarantineProb: 0.2,
        }),
      ).toEqual({ status: "approved", shouldExclude: false });

      // Regression: 1-of-2 split with 0 quarantine votes and low probability
      // (after 3rd model timed out) must never auto-quarantine.
      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "suspected_fraud",
          succeededModels: 2,
          modelCount: 3,
          fraudVerdictCount: 1,
          maxQuarantineProb: 0.33,
          avgRiskSeverity: 1.25,
        }),
      ).toEqual({ status: "pending_review", shouldExclude: false });

      // Weak fraud labels without quarantine votes or high risk severity stay in
      // manual review rather than bypassing quarantineThreshold.
      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "suspected_fraud",
          succeededModels: 3,
          modelCount: 3,
          fraudVerdictCount: 2,
          maxQuarantineProb: 0.35,
          avgRiskSeverity: 1.6,
        }),
      ).toEqual({ status: "pending_review", shouldExclude: false });

      // Unanimous 2/2 fraud consensus with strong risk still auto-quarantines.
      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 2,
          consensusVerdict: "suspected_fraud",
          succeededModels: 2,
          modelCount: 3,
          fraudVerdictCount: 2,
          maxQuarantineProb: 0.78,
          avgRiskSeverity: 2.9,
        }),
      ).toEqual({ status: "quarantined", shouldExclude: true });

      // Single-model mode honors the configured quarantineThreshold instead of
      // bypassing it via the multi-model majority fallback.
      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 0,
          minVotes: 1,
          consensusVerdict: "suspected_fraud",
          succeededModels: 1,
          modelCount: 1,
          fraudVerdictCount: 1,
          maxQuarantineProb: 0.72,
          avgRiskSeverity: 2.6,
        }),
      ).toEqual({ status: "pending_review", shouldExclude: false });

      expect(
        resolveReviewStatus({
          mode: "enforce",
          votesQuarantine: 1,
          minVotes: 1,
          consensusVerdict: "suspected_fraud",
          succeededModels: 1,
          modelCount: 1,
          fraudVerdictCount: 1,
          maxQuarantineProb: 0.92,
          avgRiskSeverity: 3.8,
        }),
      ).toEqual({ status: "quarantined", shouldExclude: true });
    });

    it("short-circuits evaluation when user already has an active whole-account exclusion", async () => {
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
      mocks.prisma.leaderboardExclusion.findFirst.mockResolvedValueOnce({
        id: "excl-whole-1",
      });

      await evaluateWindow(
        "user-1",
        makePayload({ buckets: [makeBucket({ totalTokens: 80_000_000 })] }),
      );

      expect(mocks.evaluateWithDecisionModels).not.toHaveBeenCalled();
      expect(mocks.prisma.usageAnomalyReview.create).not.toHaveBeenCalled();
    });

    it("keeps whole-account exclusion manual even after repeated fraud quarantines", async () => {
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
      mocks.prisma.usageAnomalyReview.count.mockResolvedValueOnce(10);
      mocks.evaluateWithDecisionModels.mockResolvedValue({
        consensusVerdict: "suspected_fraud",
        maxQuarantineProb: 0.94,
        votesQuarantine: 2,
        modelCount: 3,
        succeededModels: 3,
        failedModels: 0,
        avgRiskSeverity: 3.3,
        fraudVerdictCount: 3,
        results: [],
      });

      await evaluateWindow(
        "user-1",
        makePayload({
          buckets: [
            makeBucket({
              bucketStart: "2026-04-01T10:00:00.000Z",
              outputTokens: 6_000_000,
              totalTokens: 6_500_000,
            }),
          ],
        }),
      );

      expect(mocks.applyLeaderboardExclusionAndRecompute).toHaveBeenCalledWith(
        {
          userId: "user-1",
          source: "codex",
          windowStart: new Date("2026-04-01T10:00:00.000Z"),
          windowEnd: new Date("2026-04-01T10:00:00.000Z"),
          reason: expect.stringContaining("Auto-quarantined"),
          reviewId: "review-1",
          createdById: null,
        },
        mocks.prisma,
      );
    });
  });
});
