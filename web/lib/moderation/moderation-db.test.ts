import { randomUUID } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({ decide: vi.fn(), settings: vi.fn() }));
vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: async () => ({
    ok: true,
    session: { user: { id: "test-admin" } },
  }),
}));
vi.mock("@/lib/system-settings", () => ({
  readModerationSettings: async () => (await mocks.settings()).moderation,
}));
vi.mock("./decision-client", () => ({
  evaluateWithDecisionModels: mocks.decide,
}));

// Run on its own against a disposable, migrated database (see ingest-db.test.ts).
vi.mock("@/lib/prisma", async () => {
  const connectionString = process.env.VERIFY_DATABASE_URL;
  if (!connectionString) return { prisma: {} };
  const [{ PrismaPg }, { PrismaClient }] = await Promise.all([
    import("@prisma/adapter-pg"),
    import("../../generated/prisma/client"),
  ]);
  return {
    prisma: new PrismaClient({ adapter: new PrismaPg({ connectionString }) }),
  };
});

vi.mock("@/lib/pricing/catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pricing/catalog")>()),
  getPricingCatalog: async () =>
    new Map([
      [
        "openai",
        {
          id: "openai",
          name: "OpenAI",
          modelsByLower: new Map([
            [
              "gpt-5",
              {
                id: "gpt-5",
                name: "GPT-5",
                cost: { input: 3, output: 15 },
              },
            ],
          ]),
        },
      ],
    ]),
}));

import { POST as moderate } from "@/app/api/admin/moderation/reviews/[id]/route";
import {
  applyLeaderboardExclusionAndRecompute,
  revokeLeaderboardExclusionAndRecompute,
} from "@/lib/leaderboard/exclusions";
import { getLeaderboardPageData } from "@/lib/leaderboard/queries";
import { prisma } from "@/lib/prisma";
import { ingestRequestSchema } from "@/lib/usage/contracts";
import {
  deleteUsageDeviceSnapshot,
  ingestUsagePayload,
} from "@/lib/usage/ingest";
import { withUsageWrite } from "@/lib/usage/write-transaction";
import { loadReviewWindow } from "./window";
import { claimModerationJob, processModerationJob } from "./worker";

const userId = `verify-${randomUUID()}`;
const bucket = {
  source: "codex",
  model: "gpt-5",
  projectKey: "one",
  projectLabel: "One",
  bucketStart: "2026-04-01T10:00:00.000Z",
  inputTokens: 1_000_000,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  cacheCreationTokens: 0,
  totalTokens: 1_000_000,
};

function upload(
  deviceId: string,
  buckets: (typeof bucket)[],
  sessions: unknown[] = [],
) {
  return ingestUsagePayload({
    userId,
    payload: ingestRequestSchema.parse({
      schemaVersion: 2,
      device: { deviceId, hostname: "private-host" },
      buckets,
      sessions,
      syncAchievements: false,
    }),
  });
}

describe.skipIf(!process.env.VERIFY_DATABASE_URL)(
  "scoring and moderation in PostgreSQL",
  () => {
    let initialized = false;
    beforeAll(async () => {
      if (await prisma.user.count())
        throw new Error("Requires an empty scratch database");
      await prisma.user.create({
        data: {
          id: userId,
          name: userId,
          username: userId,
          email: `${userId}@example.invalid`,
          usagePreference: {
            create: {
              projectHashSalt: "test",
              publicProfileEnabled: true,
              timezone: "UTC",
            },
          },
        },
      });
      initialized = true;
    });

    beforeEach(async () => {
      if (!initialized) throw new Error("Missing scratch database");
      await prisma.moderationJob.deleteMany({ where: { userId } });
      await prisma.leaderboardExclusion.deleteMany({ where: { userId } });
      await prisma.usageAnomalyReview.deleteMany({ where: { userId } });
      await prisma.usageBucket.deleteMany({ where: { userId } });
      await prisma.usageSession.deleteMany({ where: { userId } });
      await prisma.leaderboardUserDay.deleteMany({ where: { userId } });
      await prisma.leaderboardSnapshot.deleteMany({});
      mocks.settings.mockReset().mockResolvedValue({
        moderation: {
          enabled: true,
          mode: "enforce",
          apiBaseUrl: "https://example.invalid",
          apiKey: "test",
          models: ["mock"],
          minVotes: 1,
          quarantineThreshold: 0.9,
        },
      });
      mocks.decide.mockReset().mockResolvedValue({
        consensusVerdict: "legitimate",
        modelCount: 1,
        succeededModels: 1,
        results: [],
        votesQuarantine: 0,
        maxQuarantineProb: 0.01,
      });
    });

    async function ready() {
      await prisma.moderationJob.updateMany({
        where: { userId },
        data: { availableAt: new Date(0) },
      });
      const job = await claimModerationJob();
      if (!job) throw new Error("Expected a queued job");
      return job;
    }

    async function runRetries(rounds: number) {
      for (let i = 0; i < rounds; i++) {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- 后一轮必须领取前一轮提交的重试任务
        await processModerationJob(await ready());
      }
    }

    afterAll(async () => {
      if (initialized) {
        await prisma.leaderboardSnapshot.deleteMany({});
        await prisma.user.delete({ where: { id: userId } });
      }
      await prisma.$disconnect();
    });

    it("counts a migrated log once on both global and following boards and restores the same amounts after review", async () => {
      await upload("old-device", [bucket]);
      await upload("new-device", [bucket]);
      const boards = async () => {
        const rows = await Promise.all(
          (["total_tokens", "estimated_cost"] as const).map((metric) =>
            getLeaderboardPageData({
              metric,
              period: "all_time",
              viewerUserId: userId,
            }),
          ),
        );
        return rows.flatMap((row) =>
          [row.global, row.following].map((board) =>
            board?.entries.map(({ totalTokens, estimatedCostUsd }) => [
              totalTokens,
              estimatedCostUsd,
            ]),
          ),
        );
      };
      const once = Array(4).fill([[1_000_000, 3]]);
      expect(await boards()).toEqual(once);
      const exclusion = await applyLeaderboardExclusionAndRecompute({
        userId,
        source: bucket.source,
        windowStart: new Date(bucket.bucketStart),
        windowEnd: new Date(bucket.bucketStart),
        reason: "test",
      });
      expect(await boards()).toEqual([[], [], [], []]);
      await revokeLeaderboardExclusionAndRecompute(exclusion.id);
      expect(await boards()).toEqual(once);
      await upload("new-device", [bucket, { ...bucket, projectKey: "two" }]);
      await prisma.leaderboardSnapshot.deleteMany({});
      expect(await boards()).toEqual(Array(4).fill([[2_000_000, 6]]));
      await deleteUsageDeviceSnapshot({ userId, deviceId: "new-device" });
      await prisma.leaderboardSnapshot.deleteMany({});
      expect(await boards()).toEqual(once);
    });

    const split = [0, 30].map((min) => ({
      ...bucket,
      bucketStart: new Date(Date.UTC(2026, 3, 1, 10, min)).toISOString(),
      inputTokens: 26_000_000 + min,
      totalTokens: 1,
    }));
    it("merges committed source days, ignores reported totals, and reuses completed decisions on resume", async () => {
      await upload("first-device", [split[1]]);
      await upload("first-device", [split[0]]);
      await upload("first-device", [split[0]]);
      await upload("new-device", split);
      expect(await prisma.moderationJob.count()).toBe(1);
      const job = await ready();
      expect(job.statDate.toISOString()).toBe("2026-03-31T16:00:00.000Z");
      expect(await claimModerationJob()).toBeNull();
      await processModerationJob(job);
      expect(await prisma.moderationJob.count()).toBe(0);
      const features = mocks.decide.mock.calls[0][1];
      expect(features).toMatchObject({
        bucketCount: 2,
        batchTotalTokens: 52_000_030,
        crossDeviceExactDupCount: 2,
        crossDeviceExactDupDeviceCount: 1,
        crossDeviceExactDupSameHostnameCount: 2,
      });
      expect(JSON.stringify(features)).not.toMatch(
        /private-host|first-device|new-device/,
      );
      await upload("first-device", split);
      await processModerationJob(await ready());
      expect(mocks.decide).toHaveBeenCalledOnce();
      expect(await prisma.usageAnomalyReview.count()).toBe(1);
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

    it("gets the same local decision for a single upload and separately processed chunks", async () => {
      mocks.settings.mockResolvedValue({
        moderation: {
          enabled: true,
          mode: "enforce",
          apiKey: "",
          models: [],
          minVotes: 1,
        },
      });
      await upload("first-device", split);
      await processModerationJob(await ready());
      const result = await prisma.usageAnomalyReview.findFirstOrThrow();
      await prisma.usageAnomalyReview.delete({ where: { id: result.id } });
      await deleteUsageDeviceSnapshot({ userId, deviceId: "first-device" });
      await upload("first-device", [split[1]]);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      await upload("first-device", [split[0]]);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        inputHash: result.inputHash,
        status: result.status,
        triggeredReason: result.triggeredReason,
        windowStart: result.windowStart,
        windowEnd: result.windowEnd,
      });
    });

    it("does not quarantine parallel generation when sessions arrive after the buckets", async () => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      const usage = [
        { ...bucket, inputTokens: 20_000_000, outputTokens: 10_000_000 },
      ];
      const sessions = [1, 2, 3].map((id) => ({
        source: bucket.source,
        projectKey: "one",
        projectLabel: "One",
        sessionHash: `agent-${id}`,
        firstMessageAt: bucket.bucketStart,
        lastMessageAt: "2026-04-01T10:30:00.000Z",
        durationSeconds: 1800,
        activeSeconds: 3600,
        messageCount: 30,
        userMessageCount: 10,
      }));
      await upload("first-device", usage);
      await processModerationJob(await ready());
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
      await upload("first-device", [], sessions);
      await processModerationJob(await ready());
      const result = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect(result).toMatchObject({
        status: "pending_review",
        featuresJson: { sessionCount: 3, rawVsMergedActiveSecondsRatio: 3 },
      });
      expect(await prisma.leaderboardUserDay.findFirst()).toMatchObject({
        activeSeconds: 1800,
      });
      await prisma.usageAnomalyReview.delete({ where: { id: result.id } });
      await deleteUsageDeviceSnapshot({ userId, deviceId: "first-device" });
      await upload("first-device", usage, sessions);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { inputHash: result.inputHash, status: result.status },
      ]);
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

    it("recovers expired leases, rejects stale completions and rechecks newer revisions", async () => {
      await upload("first-device", split);
      const expired = await ready();
      await prisma.moderationJob.updateMany({
        data: { leaseUntil: new Date(0) },
      });
      const job = await ready();
      expect(job.leaseId).not.toBe(expired.leaseId);
      await processModerationJob(expired);
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      expect(await claimModerationJob()).toBeNull();
      mocks.decide.mockImplementationOnce(async () => {
        await upload("first-device", [bucket]);
        throw new Error("network interrupted");
      });
      await processModerationJob(job);
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      expect(await prisma.moderationJob.count()).toBe(1);
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.count()).toBe(0);
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
    });

    it("does not invalidate a running review when another tool uploads on the same day", async () => {
      await upload("first-device", split);
      const job = await ready();
      await upload("first-device", [{ ...bucket, source: "dsh" }]);
      await processModerationJob(job);
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { source: "codex", status: "approved" },
      ]);
      expect(await prisma.moderationJob.findMany()).toMatchObject([
        { source: "dsh", revision: 1 },
      ]);
    });

    it("retries database failures without spending any provider attempts", async () => {
      await upload("first-device", split);
      mocks.settings.mockRejectedValueOnce(new Error("settings unavailable"));
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.findFirst()).toMatchObject({
        attempts: 1,
        lastError: "worker",
        leaseId: null,
      });
      expect(mocks.decide).not.toHaveBeenCalled();
      mocks.decide.mockRejectedValue(new Error("down"));
      await runRetries(5);
      expect(mocks.decide).toHaveBeenCalledTimes(5);
      expect(await prisma.moderationJob.count()).toBe(0);
    });

    it("persists uncertainty on model outage, retries and updates the same review", async () => {
      await upload("first-device", split);
      mocks.decide.mockRejectedValueOnce(new Error("outage"));
      await processModerationJob(await ready());
      const first = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect(first).toMatchObject({
        status: "pending_review",
        consensusVerdict: "uncertain",
      });
      expect(await prisma.moderationJob.findFirst()).toMatchObject({
        attempts: 1,
        lastError: "provider",
        leaseId: null,
      });
      expect(await claimModerationJob()).toBeNull();
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.count()).toBe(0);
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { id: first.id, status: "approved" },
      ]);
    });

    it("discards in-flight enforcement when an admin switches to observation", async () => {
      await upload("first-device", split);
      const settings = await mocks.settings();
      mocks.decide.mockImplementationOnce(async () => {
        mocks.settings.mockResolvedValue({
          moderation: { ...settings.moderation, mode: "shadow" },
        });
        return {
          consensusVerdict: "suspected_fraud",
          modelCount: 1,
          succeededModels: 1,
          results: [],
          votesQuarantine: 1,
          maxQuarantineProb: 1,
        };
      });
      await processModerationJob(await ready());
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "shadow",
      });
    });

    it("archives an obsolete pending review even when corrected data is migrated to another device", async () => {
      await upload("first-device", split);
      mocks.decide.mockRejectedValueOnce(new Error("outage"));
      await processModerationJob(await ready());
      const corrected = [
        bucket,
        split[1],
        { ...bucket, bucketStart: "2026-04-01T11:00:00.000Z" },
      ];
      await upload("first-device", corrected);
      await upload("new-device", corrected);
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.count()).toBe(0);
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { status: "pending_review", archivedAt: expect.any(Date) },
      ]);
      expect(mocks.decide).toHaveBeenCalledOnce();
    });

    it("retires a deleted window and surfaces it again when the same data returns", async () => {
      await upload("first-device", split);
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.count()).toBe(0);
      await deleteUsageDeviceSnapshot({ userId, deviceId: "first-device" });
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { status: "pending_review", archivedAt: expect.any(Date) },
      ]);
      await upload("first-device", split);
      await processModerationJob(await ready());
      expect(
        await prisma.usageAnomalyReview.count({
          where: { status: "pending_review", archivedAt: null },
        }),
      ).toBe(1);
    });

    it("preserves manual approval during a provider retry and later identical uploads", async () => {
      await upload("first-device", split);
      mocks.decide.mockRejectedValueOnce(new Error("outage"));
      await processModerationJob(await ready());
      const { id } = await prisma.usageAnomalyReview.findFirstOrThrow();
      mocks.decide.mockImplementationOnce(async () => {
        const response = await moderate(
          new Request("https://example.invalid", {
            method: "POST",
            body: JSON.stringify({ action: "approve" }),
          }),
          { params: Promise.resolve({ id }) },
        );
        expect(response.status).toBe(200);
        return {
          consensusVerdict: "suspected_fraud",
          modelCount: 1,
          succeededModels: 1,
          results: [],
          votesQuarantine: 1,
          maxQuarantineProb: 1,
        };
      });
      await processModerationJob(await ready());
      const settings = await mocks.settings();
      mocks.settings.mockResolvedValue({
        moderation: { ...settings.moderation, models: ["replacement"] },
      });
      await upload("first-device", split);
      await processModerationJob(await ready());
      expect(mocks.decide).toHaveBeenCalledTimes(2);
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { id, status: "approved", reviewedById: "test-admin" },
      ]);
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

    it("discards an in-flight verdict if an admin excluded part of the reviewed day", async () => {
      await upload("first-device", split);
      mocks.decide.mockImplementationOnce(async () => {
        await applyLeaderboardExclusionAndRecompute({
          userId,
          source: bucket.source,
          windowStart: new Date(split[0].bucketStart),
          windowEnd: new Date(split[0].bucketStart),
          reason: "manual",
        });
        return {
          consensusVerdict: "suspected_fraud",
          modelCount: 1,
          succeededModels: 1,
          results: [],
          votesQuarantine: 1,
          maxQuarantineProb: 1,
        };
      });
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.count()).toBe(0);
      expect(await prisma.leaderboardExclusion.count()).toBe(1);
      expect(await prisma.leaderboardModelDay.findFirst()).toMatchObject({
        totalTokens: BigInt(split[1].inputTokens),
      });
      expect(mocks.decide).toHaveBeenCalledOnce();
    });

    it("limits provider retries and does not restart the backoff for a resumed upload", async () => {
      await upload("first-device", split);
      mocks.decide.mockRejectedValue(new Error("down"));
      await processModerationJob(await ready());
      const previous = await prisma.moderationJob.findFirstOrThrow();
      await upload("first-device", split);
      expect(await prisma.moderationJob.findFirst()).toMatchObject({
        attempts: 1,
        availableAt: previous.availableAt,
      });
      await runRetries(4);
      expect(mocks.decide).toHaveBeenCalledTimes(5);
      expect(await prisma.moderationJob.count()).toBe(0);
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { status: "pending_review", archivedAt: null },
      ]);
      await upload("first-device", split);
      await processModerationJob(await ready());
      expect(mocks.decide).toHaveBeenCalledTimes(5);
      expect(await prisma.moderationJob.count()).toBe(0);
      await upload("first-device", [{ ...split[0], inputTokens: 28_000_000 }]);
      await processModerationJob(await ready());
      expect(mocks.decide).toHaveBeenCalledTimes(6);
      expect(await prisma.moderationJob.count()).toBe(1);
    });

    it("keeps different sources and Shanghai days separate, including partial exclusions", async () => {
      const justBefore = { ...bucket, bucketStart: "2026-04-01T15:30:00Z" };
      const nextDay = { ...bucket, bucketStart: "2026-04-01T16:00:00Z" };
      await upload("first-device", [
        justBefore,
        nextDay,
        { ...justBefore, source: "dsh" },
        { ...justBefore, source: "custom" },
      ]);
      expect(await prisma.moderationJob.count()).toBe(3);
      await applyLeaderboardExclusionAndRecompute({
        userId,
        source: "codex",
        windowStart: new Date(justBefore.bucketStart),
        windowEnd: new Date(justBefore.bucketStart),
        reason: "test",
      });
      const days = await prisma.leaderboardModelDay.findMany({
        orderBy: { statDate: "asc" },
      });
      expect(days).toMatchObject([{ source: "dsh" }, { source: "codex" }]);
      expect(await prisma.leaderboardUserDay.findMany()).toMatchObject([
        { totalTokens: BigInt(1_000_000) },
        { totalTokens: BigInt(1_000_000) },
      ]);
    });

    it("applies hard rules locally and atomically rolls back a failed restoration", async () => {
      mocks.settings.mockResolvedValue({
        moderation: {
          enabled: true,
          mode: "enforce",
          apiKey: "",
          models: [],
          minVotes: 1,
        },
      });
      await upload("first-device", [
        { ...bucket, inputTokens: 0, cachedTokens: 500_000_000 },
      ]);
      const job = await ready();
      await processModerationJob(job);
      expect(mocks.decide).not.toHaveBeenCalled();
      const review = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect(review.status).toBe("quarantined");
      const exclusion = await prisma.leaderboardExclusion.findFirstOrThrow({
        where: { reviewId: review.id },
      });
      expect(await prisma.leaderboardUserDay.count()).toBe(0);
      expect(await prisma.leaderboardModelDay.count()).toBe(0);
      expect(await loadReviewWindow(job)).toBeNull();
      await expect(
        withUsageWrite(userId, async (tx) => {
          await revokeLeaderboardExclusionAndRecompute(exclusion.id, tx);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(
        await prisma.leaderboardExclusion.count({ where: { active: true } }),
      ).toBe(1);
      expect(await prisma.leaderboardModelDay.count()).toBe(0);
      const response = await moderate(
        new Request("https://example.invalid", {
          method: "POST",
          body: JSON.stringify({ action: "approve" }),
        }),
        { params: Promise.resolve({ id: review.id }) },
      );
      expect(response.status).toBe(200);
      expect(await prisma.leaderboardModelDay.findFirst()).toMatchObject({
        totalTokens: BigInt(500_000_000),
      });
      await upload("first-device", [
        { ...bucket, inputTokens: 0, cachedTokens: 500_000_000 },
      ]);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findMany()).toMatchObject([
        { id: review.id, status: "approved", reviewedById: "test-admin" },
      ]);
      expect(
        await prisma.leaderboardExclusion.count({ where: { active: true } }),
      ).toBe(0);
      expect(await prisma.leaderboardUserDay.findFirst()).toMatchObject({
        totalTokens: BigInt(500_000_000),
      });
    });
  },
);
