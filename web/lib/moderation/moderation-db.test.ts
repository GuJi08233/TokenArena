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

const mocks = vi.hoisted(() => ({
  decide: vi.fn(),
  settings: vi.fn(),
  afterCostRead: vi.fn(),
}));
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
    prisma: new PrismaClient({
      adapter: new PrismaPg({ connectionString }),
    }).$extends({
      query: {
        leaderboardModelDay: {
          async groupBy({ args, query }) {
            const result = await query(args);
            await mocks.afterCostRead();
            return result;
          },
        },
      },
    }),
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
import { autoArchiveStaleAnomalyReviews } from "./review-archive";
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
  hostname = "private-host",
) {
  return ingestUsagePayload({
    userId,
    payload: ingestRequestSchema.parse({
      schemaVersion: 2,
      device: { deviceId, hostname },
      buckets,
      sessions,
      syncAchievements: false,
    }),
  });
}

function act(
  review: { id: string; inputHash: string | null; updatedAt: Date },
  action = "approve",
) {
  return moderate(
    new Request("https://example.invalid", {
      method: "POST",
      body: JSON.stringify({
        action,
        inputHash: review.inputHash,
        updatedAt: review.updatedAt,
      }),
    }),
    { params: Promise.resolve({ id: review.id }) },
  );
}

function session(
  firstMessageAt: string,
  lastMessageAt: string,
  id = "session-one",
) {
  return {
    source: bucket.source,
    projectKey: bucket.projectKey,
    projectLabel: bucket.projectLabel,
    sessionHash: id,
    firstMessageAt,
    lastMessageAt,
    durationSeconds: 86400,
    activeSeconds: 60,
    messageCount: 5,
    userMessageCount: 2,
  };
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
      await prisma.device.deleteMany({ where: { userId } });
      await prisma.leaderboardUserDay.deleteMany({ where: { userId } });
      await prisma.leaderboardSnapshot.deleteMany({});
      mocks.afterCostRead.mockReset();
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
    const hard = { ...bucket, inputTokens: 0, cachedTokens: 500_000_000 };
    const second = { ...split[0], inputTokens: 27_000_000 };

    it("lets a running job finish through identical retries and serves the next source", async () => {
      const s = session(bucket.bucketStart, "2026-04-01T10:30:00Z");
      await upload("first-device", split, [s]);
      const job = await ready();
      await upload("first-device", [{ ...bucket, source: "dsh" }]);
      await prisma.moderationJob.updateMany({
        where: { source: "dsh" },
        data: { availableAt: new Date(1) },
      });
      await upload("first-device", [second, ...split], [s]);
      await upload("first-device", split, [s]);
      await processModerationJob(job);
      expect(await prisma.usageAnomalyReview.count()).toBe(1);
      const next = await claimModerationJob();
      expect(next?.source).toBe("dsh");
      if (next) await processModerationJob(next);
      expect(await prisma.moderationJob.count()).toBe(0);
    });

    it("moves a stale lease behind ready work even past the two-minute merge cap", async () => {
      await upload("first-device", split);
      await prisma.moderationJob.updateMany({
        data: { queuedAt: new Date(0) },
      });
      const job = await ready();
      await upload("first-device", [{ ...bucket, source: "dsh" }]);
      await prisma.moderationJob.updateMany({
        where: { source: "dsh" },
        data: { availableAt: new Date(Date.now() - 1000) },
      });
      await upload("first-device", [second]);
      await processModerationJob(job);
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      await upload("first-device", [split[0]]);
      expect((await claimModerationJob())?.source).toBe("dsh");
      expect((await claimModerationJob())?.source).toBe("codex");
    });

    it("counts only sessions active in occupied slots and detects sparse concurrency across midnight", async () => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      const start = "2026-04-01T16:00:00Z";
      const end = "2026-04-01T16:30:00Z";
      await upload(
        "first-device",
        [
          { ...bucket, bucketStart: start, outputTokens: 20_000_000 },
          { ...bucket, bucketStart: "2026-04-01T19:00:00Z" },
        ],
        [
          session(end, "2026-04-01T17:30:00Z", "in-gap"),
          session("2026-04-02T10:00:00Z", "2026-04-02T11:00:00Z", "too-late"),
          session(start, start, "empty"),
        ],
      );
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "pending_review",
        featuresJson: { sessionCount: 0 },
      });
      await upload(
        "first-device",
        [],
        [
          session("2026-04-01T15:00:00Z", end, "yesterday"),
          session(start, end, "parallel"),
        ],
      );
      await runRetries(2);
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "pending_review",
        featuresJson: { sessionCount: 2 },
      });
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

    it("keeps concurrent evidence after midnight when a previous day's review held the session start", async () => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      const yesterday = "2026-04-01T15:30:00Z";
      const midnight = "2026-04-01T16:00:00Z";
      const end = "2026-04-01T16:30:00Z";
      await upload(
        "first-device",
        [
          { ...hard, bucketStart: yesterday },
          { ...bucket, bucketStart: midnight, outputTokens: 12_000_000 },
        ],
        [
          session(yesterday, end, "overnight"),
          session(midnight, end, "parallel"),
        ],
      );
      await runRetries(2);
      expect(
        await prisma.usageAnomalyReview.findMany({
          orderBy: { windowStart: "asc" },
        }),
      ).toMatchObject([
        { status: "quarantined" },
        {
          status: "pending_review",
          featuresJson: { sessionCount: 2, hasConcurrentSessions: true },
        },
      ]);
      expect(await prisma.leaderboardExclusion.count()).toBe(1);
    });

    it("queues every old and new Shanghai day of a moved session and its deletion", async () => {
      const dates = async () =>
        (
          await prisma.moderationJob.findMany({ orderBy: { statDate: "asc" } })
        ).map((j) => j.statDate.toISOString().slice(0, 10));
      await upload(
        "first-device",
        [],
        [session("2026-04-01T15:55:00Z", "2026-04-02T16:01:00Z")],
      );
      expect(await dates()).toEqual(["2026-03-31", "2026-04-01", "2026-04-02"]);
      await prisma.moderationJob.deleteMany({ where: { userId } });
      await upload(
        "first-device",
        [],
        [session("2026-04-03T15:55:00Z", "2026-04-03T16:01:00Z")],
      );
      expect(await dates()).toEqual([
        "2026-03-31",
        "2026-04-01",
        "2026-04-02",
        "2026-04-03",
      ]);
      await prisma.moderationJob.deleteMany({ where: { userId } });
      await deleteUsageDeviceSnapshot({ userId, deviceId: "first-device" });
      expect(await dates()).toEqual(["2026-04-02", "2026-04-03"]);
    });

    it.each([
      0, 1,
    ])("does not use a later session with %i generated tokens as evidence for an uncovered spike", async (outputTokens) => {
      mocks.settings.mockResolvedValue({
        moderation: {
          enabled: true,
          mode: "enforce",
          apiKey: "",
          models: [],
          minVotes: 1,
        },
      });
      const later = "2026-04-01T12:00:00Z";
      await upload(
        "first-device",
        [
          { ...bucket, outputTokens: 20_000_000 },
          { ...bucket, bucketStart: later, outputTokens },
        ],
        [session(later, "2026-04-01T12:30:00Z")],
      );
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "pending_review",
      });
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

    it("does not turn rotating multiplicity winners on three devices into three OTHER devices", async () => {
      const varied = [1, 2, 3].map((n) => ({
        ...bucket,
        model: `gpt-${n}`,
        inputTokens: 10_000_000 + n,
      }));
      for (const [i, row] of varied.entries()) {
        await upload(
          `device-${i}`,
          [...varied, { ...row, projectKey: "another" }],
          [],
          `host-${i}`,
        );
      }
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "approved",
        featuresJson: {
          bucketCount: 6,
          crossDeviceExactDupDeviceCount: 2,
          crossDeviceExactDupOtherHostnameDeviceCount: 2,
        },
      });
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

    it("ignores exact copies of empty buckets beside real usage", async () => {
      const rows = [
        { ...bucket, inputTokens: 51_123_456 },
        ...[1, 2, 3].map((n) => ({
          ...bucket,
          inputTokens: 0,
          model: `empty-${n}`,
        })),
      ];
      await upload("first-device", rows);
      await upload("second-device", rows.slice(1));
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "approved",
        featuresJson: {
          crossDeviceExactDupCount: 0,
          identicalBucketValueRatio: 0,
        },
      });
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

    it("discards a model result after an empty hostname-only upload and reevaluates the affected evidence", async () => {
      await upload("first-device", split);
      await upload("second-device", split);
      const job = await ready();
      mocks.decide.mockImplementationOnce(async () => {
        await upload("first-device", [], [], "renamed");
        throw new Error("old decision");
      });
      await processModerationJob(job);
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "approved",
        featuresJson: { crossDeviceExactDupOtherHostnameDeviceCount: 1 },
      });
      await upload("first-device", [], [], "private-host");
      expect(await prisma.moderationJob.count()).toBe(1);
    });

    it("gives the first provider failure its own delay and resets backoff on new input", async () => {
      await upload("first-device", split);
      mocks.settings.mockRejectedValueOnce(new Error("database unavailable"));
      await processModerationJob(await ready());
      mocks.decide.mockRejectedValue(new Error("down"));
      const before = Date.now();
      await processModerationJob(await ready());
      const failure = await prisma.moderationJob.findFirstOrThrow();
      expect(failure.availableAt.getTime()).toBeGreaterThanOrEqual(
        before + 30_000,
      );
      expect(failure.availableAt.getTime()).toBeLessThanOrEqual(
        Date.now() + 30_000,
      );
      expect(failure.attempts).toBe(1);
      mocks.settings.mockRejectedValueOnce(
        new Error("intermittent database failure"),
      );
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.findFirst()).toMatchObject({
        attempts: 1,
        lastError: "worker",
      });
      const resumed = Date.now();
      await processModerationJob(await ready());
      const retry = await prisma.moderationJob.findFirstOrThrow();
      expect(retry.attempts).toBe(2);
      expect(retry.availableAt.getTime()).toBeGreaterThanOrEqual(
        resumed + 60_000,
      );
      expect(retry.availableAt.getTime()).toBeLessThanOrEqual(
        Date.now() + 60_000,
      );
      await upload("first-device", [second]);
      expect(await prisma.moderationJob.findFirst()).toMatchObject({
        attempts: 0,
        lastError: null,
      });
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.findFirst()).toMatchObject({
        attempts: 1,
        lastError: "provider",
      });
    });

    it("rejects the old approval before and after reassessing replaced quarantined usage", async () => {
      await upload("first-device", [hard]);
      await processModerationJob(await ready());
      const old = await prisma.usageAnomalyReview.findFirstOrThrow();
      await upload("first-device", [{ ...bucket, inputTokens: 52_123_456 }]);
      expect((await act(old)).status).toBe(409);
      expect(await prisma.leaderboardModelDay.count()).toBe(0);
      await processModerationJob(await ready());
      expect(mocks.decide).toHaveBeenCalledOnce();
      const current = await prisma.usageAnomalyReview.findFirstOrThrow({
        where: { status: "quarantined", archivedAt: null },
      });
      expect(current.inputHash).not.toBe(old.inputHash);
      expect(current.featuresJson).toMatchObject({
        batchTotalTokens: 52_123_456,
        retainedQuarantine: {
          inputHash: old.inputHash,
          triggeredReason: old.triggeredReason,
          featuresJson: { batchCachedTokens: 500_000_000 },
        },
      });
      expect((await act(old)).status).toBe(409);
      expect(await prisma.leaderboardUserDay.count()).toBe(0);
      expect((await act(current)).status).toBe(200);
      expect(await prisma.leaderboardModelDay.findFirst()).toMatchObject({
        totalTokens: BigInt(52_123_456),
      });
    });

    it("keeps a hold actionable when the replacement falls below every trigger", async () => {
      await upload("first-device", [hard]);
      await processModerationJob(await ready());
      const old = await prisma.usageAnomalyReview.findFirstOrThrow();
      await upload("first-device", [bucket]);
      await processModerationJob(await ready());
      const current = await prisma.usageAnomalyReview.findFirstOrThrow({
        where: { id: old.id },
      });
      expect(current.inputHash).not.toBe(old.inputHash);
      expect(current.status).toBe("quarantined");
      expect((await act(old)).status).toBe(409);
      expect(await prisma.leaderboardUserDay.count()).toBe(0);
      expect((await act(current)).status).toBe(200);
      expect(await prisma.leaderboardUserDay.findFirst()).toMatchObject({
        totalTokens: BigInt(bucket.inputTokens),
      });
    });

    it("binds a cleared hold to empty evidence and never accepts the old page", async () => {
      await upload("first-device", [hard]);
      await processModerationJob(await ready());
      const old = await prisma.usageAnomalyReview.findFirstOrThrow();
      await upload("first-device", [{ ...bucket, inputTokens: 0 }]);
      await processModerationJob(await ready());
      const cleared = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: old.id },
      });
      expect(cleared.inputHash).not.toBe(old.inputHash);
      expect(cleared.featuresJson).toMatchObject({
        batchTotalTokens: 0,
        bucketCount: 0,
      });
      expect((await act(old)).status).toBe(409);
      expect((await act(cleared)).status).toBe(200);
      expect(
        await prisma.leaderboardExclusion.count({ where: { active: true } }),
      ).toBe(0);
      expect(mocks.decide).not.toHaveBeenCalled();
    });

    it("does not lose a replacement review while an account exclusion masks a held day", async () => {
      await upload("first-device", [hard]);
      await processModerationJob(await ready());
      const old = await prisma.usageAnomalyReview.findFirstOrThrow();
      const account = await applyLeaderboardExclusionAndRecompute({
        userId,
        reason: "separate account exclusion",
        createdById: "other-admin",
      });
      await upload("first-device", split);
      await prisma.moderationJob.updateMany({
        where: { userId },
        data: { availableAt: new Date(0) },
      });
      const job = await claimModerationJob();
      if (job) await processModerationJob(job);
      expect(mocks.decide).not.toHaveBeenCalled();
      expect((await act(old)).status).toBe(409);
      await revokeLeaderboardExclusionAndRecompute(account.id);
      expect((await act(old)).status).toBe(409);
      expect(await prisma.moderationJob.count()).toBe(1);
      await processModerationJob(await ready());
      const current = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: old.id },
      });
      expect(current.inputHash).not.toBe(old.inputHash);
      expect((await act(current)).status).toBe(200);
    });

    it("does not transfer manual authorship to a replacement or cut short its provider retries", async () => {
      await upload("first-device", split);
      mocks.decide.mockRejectedValueOnce(new Error("first outage"));
      await processModerationJob(await ready());
      const first = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect((await act(first, "quarantine")).status).toBe(200);
      const manual = await prisma.leaderboardExclusion.findFirstOrThrow();
      await upload("first-device", [second]);
      mocks.decide.mockRejectedValueOnce(new Error("another outage"));
      await runRetries(2);
      expect(mocks.decide).toHaveBeenCalledTimes(3);
      const current = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: first.id },
      });
      expect(current).toMatchObject({
        status: "quarantined",
        reviewedAt: null,
        reviewedById: null,
        consensusVerdict: "legitimate",
        featuresJson: {
          retainedQuarantine: {
            reviewedById: "test-admin",
            inputHash: first.inputHash,
          },
        },
      });
      expect(await prisma.leaderboardExclusion.findMany()).toEqual([manual]);
    });

    it("rejects a stale decision when duplicate copies change signatures without changing aggregate counts", async () => {
      await upload("first-device", split);
      await upload("second-device", [split[0]]);
      await processModerationJob(await ready());
      const first = await prisma.usageAnomalyReview.findFirstOrThrow();
      await upload("second-device", [
        { ...split[0], inputTokens: 0 },
        split[1],
      ]);
      expect((await act(first, "quarantine")).status).toBe(409);
      await processModerationJob(await ready());
      expect(mocks.decide).toHaveBeenCalledTimes(2);
    });

    it("refreshes a changed automatic reason on the same exclusion", async () => {
      await upload("first-device", [hard]);
      await processModerationJob(await ready());
      const old = await prisma.leaderboardExclusion.findFirstOrThrow();
      await upload(
        "first-device",
        [{ ...bucket, outputTokens: 12_000_000 }],
        [
          {
            ...session(bucket.bucketStart, "2026-04-01T10:30:00Z"),
            outputTokens: 12_000_000,
          },
        ],
      );
      await processModerationJob(await ready());
      if (!old.reviewId) throw new Error("Expected a linked exclusion");
      const current = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: old.reviewId },
      });
      expect(current.triggeredReason).toContain("extreme_sustained_generation");
      expect(
        await prisma.leaderboardExclusion.findMany({ where: { active: true } }),
      ).toMatchObject([
        {
          id: old.id,
          reason: expect.stringContaining(current.triggeredReason),
          createdById: null,
        },
      ]);
    });

    it("preserves an independent manual hold and decision on an overlapping review", async () => {
      await upload("first-device", split);
      mocks.decide.mockRejectedValueOnce(new Error("outage"));
      await processModerationJob(await ready());
      const a = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect((await act(a, "quarantine")).status).toBe(200);
      const held = await prisma.usageAnomalyReview.findFirstOrThrow();
      await upload("first-device", [second]);
      await processModerationJob(await ready());
      const latest = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: a.id },
      });
      expect(latest.inputHash).not.toBe(held.inputHash);
      expect((await act(held)).status).toBe(409);
      const sibling = await prisma.usageAnomalyReview.create({
        data: {
          userId,
          source: a.source,
          windowStart: a.windowStart,
          windowEnd: a.windowEnd,
          status: "quarantined",
          triggeredReason: "manual",
          reviewedById: "other-admin",
          reviewedAt: new Date(),
          consensusVerdict: "uncertain",
          votesQuarantine: 0,
          modelCount: 0,
          maxQuarantineProb: 0,
          featuresJson: {},
          providerResultsJson: [],
        },
      });
      const independent = await applyLeaderboardExclusionAndRecompute({
        userId,
        source: a.source,
        windowStart: a.windowStart,
        windowEnd: a.windowEnd,
        reviewId: sibling.id,
        createdById: "other-admin",
        reason: "independent",
      });
      expect((await act(latest)).status).toBe(200);
      expect(
        await prisma.leaderboardExclusion.findMany({ where: { active: true } }),
      ).toMatchObject([{ id: independent.id }]);
      expect(
        await prisma.usageAnomalyReview.findUnique({
          where: { id: sibling.id },
        }),
      ).toMatchObject({ status: "quarantined", reviewedById: "other-admin" });
      expect(await prisma.leaderboardUserDay.count()).toBe(0);
    });

    it("keeps a manual scope separate when a newly flagged day extends beyond it", async () => {
      await upload("first-device", split);
      mocks.decide.mockRejectedValueOnce(new Error("outage"));
      await processModerationJob(await ready());
      const initial = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect((await act(initial, "quarantine")).status).toBe(200);
      const manual = await prisma.leaderboardExclusion.findFirstOrThrow();
      await upload("first-device", [
        { ...bucket, bucketStart: "2026-04-01T11:00:00Z" },
      ]);
      mocks.decide.mockResolvedValueOnce({
        consensusVerdict: "suspected_fraud",
        modelCount: 1,
        succeededModels: 1,
        results: [],
        votesQuarantine: 1,
        maxQuarantineProb: 1,
      });
      await processModerationJob(await ready());
      const auto = await prisma.leaderboardExclusion.findFirstOrThrow({
        where: { createdById: null },
      });
      expect(auto.reviewId).not.toBe(manual.reviewId);
      expect(await prisma.leaderboardModelDay.count()).toBe(0);
      const review = await prisma.usageAnomalyReview.findFirstOrThrow({
        where: { id: { not: initial.id } },
      });
      expect((await act(review)).status).toBe(200);
      expect(
        await prisma.leaderboardExclusion.findMany({ where: { active: true } }),
      ).toEqual([manual]);
      expect(await prisma.leaderboardModelDay.findFirst()).toMatchObject({
        totalTokens: BigInt(bucket.inputTokens),
      });
    });

    it("binds a migrated single-day hold to the replacement instead of approving a queued change", async () => {
      await upload("first-device", [hard]);
      await processModerationJob(await ready());
      const review = await prisma.usageAnomalyReview.findFirstOrThrow();
      const legacy = await prisma.usageAnomalyReview.update({
        where: { id: review.id },
        data: {
          inputHash: null,
          featuresJson: { batchTotalTokens: hard.cachedTokens },
        },
      });
      await upload("first-device", [bucket]);
      expect((await act(legacy)).status).toBe(409);
      await processModerationJob(await ready());
      const current = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: review.id },
      });
      expect(current.inputHash).not.toBeNull();
      expect((await act(legacy)).status).toBe(409);
      expect((await act(current)).status).toBe(200);
    });

    it.each([
      "codex",
      null,
    ])("rechecks replacements under a migrated multi-day hold with source %s", async (source) => {
      const start = new Date(bucket.bucketStart);
      const end = new Date("2026-04-02T10:00:00Z");
      const legacy = await prisma.usageAnomalyReview.create({
        data: {
          userId,
          source,
          windowStart: start,
          windowEnd: end,
          status: "quarantined",
          triggeredReason: "legacy",
          consensusVerdict: "uncertain",
          votesQuarantine: 0,
          modelCount: 0,
          maxQuarantineProb: 0,
          featuresJson: { batchTotalTokens: 100_000_000 },
          providerResultsJson: [],
          reviewedById: "other-admin",
          reviewedAt: new Date(),
        },
      });
      await applyLeaderboardExclusionAndRecompute({
        userId,
        source,
        windowStart: start,
        windowEnd: end,
        reviewId: legacy.id,
        createdById: "other-admin",
        reason: "legacy",
      });
      await upload("first-device", [
        hard,
        { ...bucket, bucketStart: end.toISOString() },
      ]);
      expect((await act(legacy)).status).toBe(409);
      await runRetries(2);
      expect((await act(legacy)).status).toBe(409);
      const current = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      expect(current.featuresJson).toMatchObject({
        batchTotalTokens: 100_000_000,
        reassessedWindows: {
          "codex:2026-04-01": { batchTotalTokens: hard.cachedTokens },
          "codex:2026-04-02": { batchTotalTokens: bucket.inputTokens },
        },
      });
      expect((await act(current)).status).toBe(200);
      expect(
        await prisma.leaderboardExclusion.findMany({ where: { active: true } }),
      ).toMatchObject([
        {
          source: bucket.source,
          createdById: null,
          reason: expect.stringContaining("massive_zero_output_cache"),
        },
      ]);
      expect(await prisma.leaderboardModelDay.findMany()).toMatchObject([
        { totalTokens: BigInt(bucket.inputTokens) },
      ]);
    });

    it("rejects an old page for the same id and starts a fresh archive period for updated evidence", async () => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "shadow", models: [], minVotes: 1 },
      });
      await upload("first-device", split);
      await processModerationJob(await ready());
      const { id } = await prisma.usageAnomalyReview.findFirstOrThrow();
      const old = await prisma.usageAnomalyReview.update({
        where: { id },
        data: { createdAt: new Date(0), updatedAt: new Date(0) },
      });
      await upload("first-device", [second]);
      await processModerationJob(await ready());
      const current = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id },
      });
      expect(current.inputHash).not.toBe(old.inputHash);
      const response = await act(old);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "REVIEW_CONFLICT" });
      await autoArchiveStaleAnomalyReviews({ force: true, autoArchiveDays: 1 });
      expect(
        await prisma.usageAnomalyReview.findUnique({ where: { id } }),
      ).toMatchObject({ status: "shadow", archivedAt: null });
      expect((await act(current)).status).toBe(200);
    });

    it("retires and rejects an obsolete alert after an approved version returns", async () => {
      await upload("first-device", split);
      await processModerationJob(await ready());
      const approved = await prisma.usageAnomalyReview.findFirstOrThrow();
      await upload("first-device", [second]);
      mocks.decide.mockRejectedValueOnce(new Error("down"));
      await processModerationJob(await ready());
      const alert = await prisma.usageAnomalyReview.findFirstOrThrow({
        where: { status: "pending_review" },
      });
      await upload("first-device", split);
      await processModerationJob(await ready());
      expect(await prisma.moderationJob.count()).toBe(0);
      expect(
        await prisma.usageAnomalyReview.findUnique({
          where: { id: approved.id },
        }),
      ).toMatchObject({ status: "approved" });
      const archived = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: alert.id },
      });
      expect(archived.archivedAt).not.toBeNull();
      expect((await act(alert, "quarantine")).status).toBe(409);
      expect((await act(archived, "quarantine")).status).toBe(409);
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
    });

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
      const review = await prisma.usageAnomalyReview.findFirstOrThrow();
      const { id } = review;
      mocks.decide.mockImplementationOnce(async () => {
        const response = await act(review);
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
      expect(await loadReviewWindow(job)).toMatchObject({
        holds: [{ reviewId: review.id, createdById: null }],
      });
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
      const response = await act(review);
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

    it("rejects a pre-migration pending decision after the replacement is processed", async () => {
      const original = { ...bucket, inputTokens: 52_123_456 };
      await upload("first-device", [original]);
      // 模拟升级前尚未绑定输入指纹的待审记录。
      await prisma.moderationJob.deleteMany({ where: { userId } });
      const legacy = await prisma.usageAnomalyReview.create({
        data: {
          userId,
          source: bucket.source,
          windowStart: new Date(bucket.bucketStart),
          windowEnd: new Date(bucket.bucketStart),
          status: "pending_review",
          triggeredReason: "batch_total_tokens_ge_50m",
          consensusVerdict: "uncertain",
          votesQuarantine: 0,
          modelCount: 1,
          maxQuarantineProb: 0,
          featuresJson: { batchTotalTokens: original.inputTokens },
          providerResultsJson: [],
        },
      });
      expect(legacy.inputHash).toBeNull();
      await upload("first-device", [bucket]);
      expect((await act(legacy, "quarantine")).status).toBe(409);
      await processModerationJob(await ready());
      const response = await act(legacy, "quarantine");
      const archived = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      expect(archived.archivedAt).not.toBeNull();
      expect((await act(archived, "quarantine")).status).toBe(409);
      expect({
        status: response.status,
        active: await prisma.leaderboardExclusion.count({
          where: { active: true },
        }),
        eligible: (await prisma.leaderboardUserDay.findFirst())?.totalTokens,
      }).toEqual({
        status: 409,
        active: 0,
        eligible: BigInt(bucket.inputTokens),
      });
    });

    it("reviews a new unheld day when an account returns to the board", async () => {
      const account = await applyLeaderboardExclusionAndRecompute({
        userId,
        reason: "account exclusion",
        createdById: "other-admin",
      });
      await upload("first-device", [hard]);
      await prisma.moderationJob.updateMany({
        where: { userId },
        data: { availableAt: new Date(0) },
      });
      expect(await claimModerationJob()).toBeNull();
      expect(await prisma.moderationJob.count({ where: { userId } })).toBe(1);
      await revokeLeaderboardExclusionAndRecompute(account.id);
      await processModerationJob(await ready());
      const board = await getLeaderboardPageData({
        metric: "total_tokens",
        period: "all_time",
        viewerUserId: userId,
      });
      expect({
        held: await prisma.leaderboardExclusion.count({
          where: { userId, active: true },
        }),
        global: board.global.entries.map((e) => e.totalTokens),
        following: board.following?.entries.map((e) => e.totalTokens),
      }).toEqual({ held: 1, global: [], following: [] });
    });

    it("keeps a separate pending decision for risk outside a manual hold", async () => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      const risk = { ...bucket, inputTokens: 52_123_456 };
      await upload("first-device", [risk]);
      await processModerationJob(await ready());
      const first = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect((await act(first, "quarantine")).status).toBe(200);
      const newest = {
        ...bucket,
        inputTokens: 58_765_432,
        bucketStart: "2026-04-01T11:00:00.000Z",
      };
      await upload("first-device", [newest]);
      await processModerationJob(await ready());
      expect(await prisma.leaderboardUserDay.findFirst()).toMatchObject({
        totalTokens: BigInt(newest.inputTokens),
      });
      const pending = await prisma.usageAnomalyReview.findMany({
        where: { userId, archivedAt: null, status: "pending_review" },
      });
      expect(pending).toMatchObject([
        {
          windowStart: new Date(newest.bucketStart),
          windowEnd: new Date(newest.bucketStart),
          featuresJson: {
            batchTotalTokens: newest.inputTokens,
            bucketCount: 1,
            windowStart: newest.bucketStart,
          },
        },
      ]);
      expect((await act(pending[0], "quarantine")).status).toBe(200);
      expect(await prisma.leaderboardUserDay.count()).toBe(0);
      const current = await prisma.usageAnomalyReview.findUniqueOrThrow({
        where: { id: pending[0].id },
      });
      expect((await act(current)).status).toBe(200);
      expect(
        await prisma.leaderboardExclusion.findMany({ where: { active: true } }),
      ).toMatchObject([{ reviewId: first.id }]);
      expect(await prisma.leaderboardUserDay.findFirst()).toMatchObject({
        totalTokens: BigInt(newest.inputTokens),
      });
    });

    it("does not attribute a held bucket's risk to ordinary usage outside it", async () => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      await upload("first-device", [{ ...bucket, inputTokens: 52_123_456 }]);
      await processModerationJob(await ready());
      const first = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect((await act(first, "quarantine")).status).toBe(200);
      await upload("first-device", [
        { ...bucket, bucketStart: "2026-04-01T11:00:00.000Z" },
      ]);
      await processModerationJob(await ready());
      expect(
        await prisma.usageAnomalyReview.findMany({
          where: { archivedAt: null },
        }),
      ).toMatchObject([{ id: first.id, status: "quarantined" }]);
      expect(await prisma.leaderboardUserDay.findFirst()).toMatchObject({
        totalTokens: BigInt(bucket.inputTokens),
      });
    });

    it.each([
      "provider",
      "admin",
    ])("stops retries after %s clears the extra pending alert", async (resolver) => {
      await upload("first-device", [hard]);
      await processModerationJob(await ready());
      const next = {
        ...bucket,
        inputTokens: 58_765_432,
        bucketStart: "2026-04-01T11:00:00.000Z",
      };
      await upload("first-device", [next]);
      mocks.decide.mockRejectedValueOnce(new Error("outage"));
      await processModerationJob(await ready());
      const pending = await prisma.usageAnomalyReview.findFirstOrThrow({
        where: { status: "pending_review", archivedAt: null },
      });
      if (resolver === "admin") {
        expect((await act(pending)).status).toBe(200);
        mocks.decide.mockRejectedValue(new Error("still down"));
      }
      await processModerationJob(await ready());
      expect(
        await prisma.usageAnomalyReview.findMany({
          where: { archivedAt: null },
        }),
      ).toMatchObject([{ status: "quarantined" }]);
      expect(await prisma.moderationJob.count()).toBe(0);
      expect(mocks.decide).toHaveBeenCalledTimes(resolver === "admin" ? 1 : 2);
      expect((await act(pending, "quarantine")).status).toBe(409);
    });

    it("does not republish quarantined usage when a cost snapshot is being rebuilt", async () => {
      await upload("first-device", [
        bucket,
        { ...bucket, bucketStart: "2026-04-01T11:00:00Z" },
      ]);
      const input = { metric: "estimated_cost", period: "all_time" } as const;
      const initial = await getLeaderboardPageData(input);
      expect(initial.global.entries[0].totalTokens).toEqual(2_000_000);
      await prisma.leaderboardSnapshot.updateMany({
        data: { generatedAt: new Date(Date.now() - 3_600_000) },
      });
      // 在读取旧费用之后、写回快照之前提交局部隔离。两次查询都读写真实 PostgreSQL。
      mocks.afterCostRead.mockImplementationOnce(async () => {
        await applyLeaderboardExclusionAndRecompute({
          userId,
          source: bucket.source,
          windowStart: new Date(bucket.bucketStart),
          windowEnd: new Date(bucket.bucketStart),
          reason: "manual",
        });
      });
      await getLeaderboardPageData(input);
      expect(await prisma.leaderboardUserDay.findFirst()).toMatchObject({
        totalTokens: BigInt(1_000_000),
      });
      const result = await getLeaderboardPageData({
        ...input,
        viewerUserId: userId,
      });
      const expected = [[1_000_000, 3]];
      expect(
        result.following?.entries.map((e) => [
          e.totalTokens,
          e.estimatedCostUsd,
        ]),
      ).toEqual(expected);
      expect(
        result.global.entries.map((e) => [e.totalTokens, e.estimatedCostUsd]),
      ).toEqual(expected);
    });

    it("skips caching a cold board when quarantine and restoration interrupt both attempts", async () => {
      await upload("first-device", [bucket]);
      let exclusionId = "";
      mocks.afterCostRead
        .mockImplementationOnce(async () => {
          const exclusion = await applyLeaderboardExclusionAndRecompute({
            userId,
            source: bucket.source,
            windowStart: new Date(bucket.bucketStart),
            windowEnd: new Date(bucket.bucketStart),
            reason: "first race",
          });
          exclusionId = exclusion.id;
        })
        .mockImplementationOnce(async () => {
          await revokeLeaderboardExclusionAndRecompute(exclusionId);
        });
      const result = await getLeaderboardPageData({
        period: "all_time",
        metric: "estimated_cost",
      });
      expect(result.global.entries).toMatchObject([
        { totalTokens: bucket.inputTokens, estimatedCostUsd: 3 },
      ]);
      expect(await prisma.leaderboardSnapshot.count()).toBe(0);
      expect(mocks.afterCostRead).toHaveBeenCalledTimes(3);
    });

    it("rechecks a changed session breakdown even if the total stays fixed", async () => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      const timing = session(bucket.bucketStart, "2026-04-01T10:30:00Z");
      await upload(
        "first-device",
        [{ ...bucket, outputTokens: 10_000_000 }],
        [{ ...timing, inputTokens: 5_000_000, outputTokens: 5_000_000 }],
      );
      const partial = await ready();
      await upload(
        "first-device",
        [],
        [{ ...timing, outputTokens: 10_000_000 }],
      );
      await processModerationJob(partial);
      expect(await prisma.usageAnomalyReview.count()).toBe(0);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "quarantined",
        featuresJson: { sessionGenerationMatches: true },
      });
    });

    it.each([
      false,
      true,
    ])("gives the same decision for parallel sessions in one or two batches (reported generation: %s)", async (reportGeneration) => {
      mocks.settings.mockResolvedValue({
        moderation: { enabled: true, mode: "enforce", models: [], minVotes: 1 },
      });
      const usage = [
        { ...bucket, inputTokens: 20_000_000, outputTokens: 10_000_000 },
      ];
      const sessions = [1, 2].map((i) => ({
        ...session(bucket.bucketStart, "2026-04-01T10:30:00Z", `agent-${i}`),
        ...(reportGeneration ? { outputTokens: 5_000_000 } : {}),
      }));
      await upload("first-device", usage, sessions);
      await processModerationJob(await ready());
      const combined = await prisma.usageAnomalyReview.findFirstOrThrow();
      expect(combined.status).toBe("pending_review");
      expect(await prisma.leaderboardExclusion.count()).toBe(0);
      await prisma.usageAnomalyReview.delete({ where: { id: combined.id } });
      await deleteUsageDeviceSnapshot({ userId, deviceId: "first-device" });
      await upload("first-device", usage, [sessions[0]]);
      await processModerationJob(await ready());
      expect(await prisma.usageAnomalyReview.findFirst()).toMatchObject({
        status: "pending_review",
        featuresJson: { sessionGenerationMatches: false },
      });
      await upload("first-device", [], [sessions[1]]);
      await processModerationJob(await ready());
      const result = await prisma.usageAnomalyReview.findFirstOrThrow({
        where: { archivedAt: null },
      });
      expect(result.inputHash).toEqual(combined.inputHash);
      expect(result.featuresJson).toMatchObject({
        hasConcurrentSessions: true,
        sessionGenerationMatches: reportGeneration,
      });
      expect(result.status).toBe(combined.status);
      expect(
        await prisma.leaderboardExclusion.count({ where: { active: true } }),
      ).toBe(0);
    });
  },
);
