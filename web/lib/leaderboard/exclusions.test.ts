import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    moderationJob: { updateMany: vi.fn() },
    leaderboardExclusion: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    leaderboardUserDay: {
      findMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    usageBucket: {
      findMany: vi.fn(),
    },
    usageSession: {
      findMany: vi.fn(),
    },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
  recomputeLeaderboardUserDays: vi.fn(),
  ageAllLeaderboardSnapshots: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("./aggregates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./aggregates")>();
  return {
    ...actual,
    recomputeLeaderboardUserDays: mocks.recomputeLeaderboardUserDays,
    ageAllLeaderboardSnapshots: mocks.ageAllLeaderboardSnapshots,
  };
});

import {
  applyLeaderboardExclusionAndRecompute,
  buildLeaderboardExclusionBucketNotWhere,
  extendReviewExclusionWindowAndRecompute,
  getActiveLeaderboardExclusions,
  isBucketExcludedFromLeaderboard,
  isSessionExcludedFromLeaderboard,
  isSubstantiallyOverlappingWindow,
  isWholeAccountExcludedFromLeaderboard,
  type LeaderboardExclusionRecord,
  revokeLeaderboardExclusionAndRecompute,
} from "./exclusions";

describe("leaderboard exclusions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.$transaction.mockImplementation((fn) => fn(mocks.prisma));
    mocks.recomputeLeaderboardUserDays.mockResolvedValue(undefined);
    mocks.ageAllLeaderboardSnapshots.mockResolvedValue(undefined);
    mocks.prisma.leaderboardUserDay.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("safely returns [] when db mock lacks leaderboardExclusion.findMany", async () => {
    const result = await getActiveLeaderboardExclusions({}, ["u1"]);
    expect(result).toEqual([]);
  });

  it("returns [] immediately when userIds is empty", async () => {
    const result = await getActiveLeaderboardExclusions(mocks.prisma, []);
    expect(result).toEqual([]);
    expect(mocks.prisma.leaderboardExclusion.findMany).not.toHaveBeenCalled();
  });

  it("matches bucket and session exclusions by userId, optional source, and inclusive window bounds", () => {
    const exclusions: LeaderboardExclusionRecord[] = [
      {
        userId: "u1",
        source: "codex",
        windowStart: new Date("2026-04-01T10:00:00.000Z"),
        windowEnd: new Date("2026-04-01T12:00:00.000Z"),
      },
      {
        userId: "u2",
        source: null,
        windowStart: null,
        windowEnd: null,
      },
    ];

    expect(
      isBucketExcludedFromLeaderboard(
        {
          userId: "u1",
          source: "codex",
          bucketStart: new Date("2026-04-01T10:00:00.000Z"),
        },
        exclusions,
      ),
    ).toBe(true);

    expect(
      isBucketExcludedFromLeaderboard(
        {
          userId: "u1",
          source: "codex",
          bucketStart: new Date("2026-04-01T12:00:00.000Z"),
        },
        exclusions,
      ),
    ).toBe(true);

    expect(
      isBucketExcludedFromLeaderboard(
        {
          userId: "u1",
          source: "claude",
          bucketStart: new Date("2026-04-01T11:00:00.000Z"),
        },
        exclusions,
      ),
    ).toBe(false);

    expect(
      isBucketExcludedFromLeaderboard(
        {
          userId: "u1",
          source: "codex",
          bucketStart: new Date("2026-04-01T12:30:00.000Z"),
        },
        exclusions,
      ),
    ).toBe(false);

    expect(
      isSessionExcludedFromLeaderboard(
        {
          userId: "u1",
          source: "codex",
          firstMessageAt: new Date("2026-04-01T11:15:00.000Z"),
        },
        exclusions,
      ),
    ).toBe(true);

    expect(isWholeAccountExcludedFromLeaderboard("u1", exclusions)).toBe(false);
    expect(isWholeAccountExcludedFromLeaderboard("u2", exclusions)).toBe(true);
  });

  it("builds undefined NOT predicate when no exclusions exist and structured predicate otherwise", () => {
    expect(buildLeaderboardExclusionBucketNotWhere([])).toBeUndefined();

    const start = new Date("2026-04-01T10:00:00.000Z");
    const end = new Date("2026-04-01T12:00:00.000Z");

    expect(
      buildLeaderboardExclusionBucketNotWhere([
        { userId: "u1", source: "codex", windowStart: start, windowEnd: end },
      ]),
    ).toEqual({
      userId: "u1",
      source: "codex",
      bucketStart: { gte: start, lte: end },
    });

    expect(
      buildLeaderboardExclusionBucketNotWhere([
        { userId: "u1", source: null, windowStart: null, windowEnd: null },
        { userId: "u2", source: "claude", windowStart: start, windowEnd: null },
      ]),
    ).toEqual({
      OR: [
        { userId: "u1" },
        { userId: "u2", source: "claude", bucketStart: { gte: start } },
      ],
    });
  });

  it("deletes leaderboard_user_day rows and ages snapshots on whole-account exclusion", async () => {
    mocks.prisma.leaderboardExclusion.create.mockResolvedValue({
      id: "ex-1",
      userId: "u1",
      source: null,
      windowStart: null,
      windowEnd: null,
      reason: "Confirmed spoofing",
      active: true,
    });

    const created = await applyLeaderboardExclusionAndRecompute({
      userId: "u1",
      reason: "Confirmed spoofing",
    });

    expect(created.id).toBe("ex-1");
    expect(mocks.prisma.leaderboardUserDay.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
    });
    expect(mocks.recomputeLeaderboardUserDays).not.toHaveBeenCalled();
    expect(mocks.ageAllLeaderboardSnapshots).toHaveBeenCalledOnce();
  });

  it("recomputes affected Shanghai days and ages snapshots on windowed exclusion", async () => {
    const start = new Date("2026-04-01T10:00:00.000Z");
    const end = new Date("2026-04-02T10:00:00.000Z");
    mocks.prisma.leaderboardExclusion.create.mockResolvedValue({
      id: "ex-2",
      userId: "u1",
      source: "codex",
      windowStart: start,
      windowEnd: end,
      reason: "Auto-quarantined",
      active: true,
    });

    await applyLeaderboardExclusionAndRecompute({
      userId: "u1",
      source: "codex",
      windowStart: start,
      windowEnd: end,
      reason: "Auto-quarantined",
    });

    expect(mocks.prisma.leaderboardUserDay.deleteMany).not.toHaveBeenCalled();
    expect(mocks.recomputeLeaderboardUserDays).toHaveBeenCalledWith(
      mocks.prisma,
      {
        userId: "u1",
        dates: [
          new Date("2026-03-31T16:00:00.000Z"),
          new Date("2026-04-01T16:00:00.000Z"),
        ],
      },
    );
    expect(mocks.ageAllLeaderboardSnapshots).toHaveBeenCalledOnce();
  });

  it("revokes an exclusion, recomputes all user dates for whole-account, and ages snapshots", async () => {
    mocks.prisma.leaderboardExclusion.findUnique.mockResolvedValue({
      id: "ex-1",
      userId: "u1",
      source: null,
      windowStart: null,
      windowEnd: null,
      active: true,
    });
    mocks.prisma.leaderboardExclusion.update.mockResolvedValue({
      id: "ex-1",
      userId: "u1",
      source: null,
      windowStart: null,
      windowEnd: null,
      active: false,
    });
    mocks.prisma.usageBucket.findMany.mockResolvedValue([
      { bucketStart: new Date("2026-04-01T02:00:00.000Z") },
    ]);
    mocks.prisma.usageSession.findMany.mockResolvedValue([]);

    const revoked = await revokeLeaderboardExclusionAndRecompute("ex-1");

    expect(revoked?.active).toBe(false);
    expect(mocks.recomputeLeaderboardUserDays).toHaveBeenCalledWith(
      mocks.prisma,
      {
        userId: "u1",
        dates: [new Date("2026-03-31T16:00:00.000Z")],
      },
    );
    expect(mocks.ageAllLeaderboardSnapshots).toHaveBeenCalledOnce();
  });

  it("identifies substantially overlapping anomaly windows without conflating distinct or tiny windows", () => {
    const startA = new Date("2026-11-14T17:30:00.000Z");
    const endA = new Date("2026-12-10T14:30:00.000Z");
    const startB = new Date("2026-11-14T18:30:00.000Z");
    const endB = new Date("2026-12-10T15:00:00.000Z");

    // Expanding backfill / sibling split batches overlap heavily -> merge.
    expect(isSubstantiallyOverlappingWindow(startA, endA, startA, endB)).toBe(
      true,
    );
    expect(isSubstantiallyOverlappingWindow(startA, endA, startB, endA)).toBe(
      true,
    );

    // Exact point match -> merge.
    expect(
      isSubstantiallyOverlappingWindow(startA, startA, startA, startA),
    ).toBe(true);

    // Disjoint days -> separate.
    expect(
      isSubstantiallyOverlappingWindow(
        new Date("2026-12-09T10:00:00.000Z"),
        new Date("2026-12-09T12:00:00.000Z"),
        new Date("2026-12-10T10:00:00.000Z"),
        new Date("2026-12-10T12:00:00.000Z"),
      ),
    ).toBe(false);

    // Tiny localized spike inside a 26-day window -> separate.
    expect(
      isSubstantiallyOverlappingWindow(
        startA,
        endA,
        new Date("2026-12-10T10:00:00.000Z"),
        new Date("2026-12-10T11:00:00.000Z"),
      ),
    ).toBe(false);
  });

  it("widens an existing review exclusion in place when merged window expands", async () => {
    const existingStart = new Date("2026-11-14T17:30:00.000Z");
    const existingEnd = new Date("2026-12-10T14:30:00.000Z");
    const expandedEnd = new Date("2026-12-10T15:00:00.000Z");

    mocks.prisma.leaderboardExclusion.findMany.mockResolvedValueOnce([
      {
        id: "ex-10",
        userId: "u1",
        source: "dsh",
        windowStart: existingStart,
        windowEnd: existingEnd,
        reviewId: "rev-1",
        active: true,
      },
    ]);
    mocks.prisma.leaderboardExclusion.update.mockResolvedValueOnce({
      id: "ex-10",
      userId: "u1",
      source: "dsh",
      windowStart: existingStart,
      windowEnd: expandedEnd,
      reviewId: "rev-1",
      active: true,
    });

    const updated = await extendReviewExclusionWindowAndRecompute(
      {
        userId: "u1",
        source: "dsh",
        reviewId: "rev-1",
        windowStart: existingStart,
        windowEnd: expandedEnd,
      },
      mocks.prisma as unknown as import("../../generated/prisma/client").Prisma.TransactionClient,
    );

    expect(updated).toHaveLength(1);
    expect(mocks.prisma.leaderboardExclusion.update).toHaveBeenCalledWith({
      where: { id: "ex-10" },
      data: {
        windowStart: existingStart,
        windowEnd: expandedEnd,
      },
    });
    expect(mocks.recomputeLeaderboardUserDays).toHaveBeenCalledOnce();
    expect(mocks.ageAllLeaderboardSnapshots).toHaveBeenCalledOnce();
  });
});
