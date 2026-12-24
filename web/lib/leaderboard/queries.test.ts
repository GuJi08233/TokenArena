import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPricingCatalog: vi.fn().mockResolvedValue(null),
  prisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    leaderboardSnapshot: { findUnique: vi.fn() },
    leaderboardSnapshotEntry: { findMany: vi.fn(), findUnique: vi.fn() },
    leaderboardUserDay: { groupBy: vi.fn() },
    usagePreference: { findUnique: vi.fn() },
    leaderboardModelDay: { groupBy: vi.fn() },
    user: { findMany: vi.fn() },
    follow: { findMany: vi.fn() },
    leaderboardExclusion: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/pricing/catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pricing/catalog")>()),
  getPricingCatalog: mocks.getPricingCatalog,
}));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("./snapshot-version", () => ({
  readSnapshotVersion: async () => BigInt(0),
}));

import { getLeaderboardEligibleSourceFilter } from "@/lib/usage/sources";
import { getLeaderboardPageData } from "./queries";

function snapshotEntry(userId: string, rank: number) {
  return {
    userId,
    rank,
    inputTokens: BigInt(100),
    outputTokens: BigInt(0),
    reasoningTokens: BigInt(0),
    cachedTokens: BigInt(0),
    cacheCreationTokens: BigInt(0),
    totalTokens: BigInt(100),
    estimatedCostUsd: 1,
    activeSeconds: 60,
    sessions: 1,
  };
}

describe("cost leaderboard viewer rank", () => {
  const now = new Date("2026-09-23T12:00:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.leaderboardSnapshot.findUnique.mockResolvedValue({
      id: "snapshot-1",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    });
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      snapshotEntry("leader", 1),
    ]);
    mocks.prisma.usagePreference.findUnique.mockResolvedValue({
      publicProfileEnabled: true,
    });
    mocks.prisma.leaderboardModelDay.groupBy.mockResolvedValue([]);
    mocks.prisma.leaderboardUserDay.groupBy.mockResolvedValue([]);
    mocks.prisma.follow.findMany.mockResolvedValue([]);
    mocks.prisma.leaderboardExclusion.findMany.mockResolvedValue([]);
    mocks.prisma.user.findMany.mockImplementation(async (query) =>
      query.where.id.in.map((id: string) => ({
        id,
        name: id,
        username: id,
        image: null,
        usagePreference: { bio: null, publicProfileEnabled: true },
        _count: { followers: 0, following: 0 },
      })),
    );
  });

  it("shows a viewer at rank 75 from the persisted top 100 snapshot", async () => {
    mocks.prisma.leaderboardSnapshotEntry.findUnique.mockResolvedValue(
      snapshotEntry("viewer", 75),
    );

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      viewerUserId: "viewer",
      now,
    });

    expect(page.global.entries.map((entry) => entry.userId)).toEqual([
      "leader",
    ]);
    expect(page.viewerGlobalEntry).toMatchObject({
      userId: "viewer",
      rank: 75,
      estimatedCostUsd: 1,
    });
    expect(
      mocks.prisma.leaderboardSnapshotEntry.findUnique,
    ).toHaveBeenCalledWith({
      where: {
        snapshotId_userId: { snapshotId: "snapshot-1", userId: "viewer" },
      },
    });
  });

  it("omits the standalone row beyond the cached top 100", async () => {
    mocks.prisma.leaderboardSnapshotEntry.findUnique.mockResolvedValue(null);

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      viewerUserId: "viewer",
      now,
    });

    expect(page.viewerGlobalEntry).toBeNull();
  });

  it("uses the board row when the viewer is already in the top 50", async () => {
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      snapshotEntry("viewer", 1),
    ]);

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      viewerUserId: "viewer",
      now,
    });

    expect(page.global.entries[0]).toMatchObject({
      userId: "viewer",
      isSelf: true,
    });
    expect(page.viewerGlobalEntry).toBeNull();
    expect(
      mocks.prisma.leaderboardSnapshotEntry.findUnique,
    ).not.toHaveBeenCalled();
  });

  it("does not expose a private viewer in the global board", async () => {
    mocks.prisma.usagePreference.findUnique.mockResolvedValue({
      publicProfileEnabled: false,
    });

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      viewerUserId: "viewer",
      now,
    });

    expect(page.viewerPublicProfileEnabled).toBe(false);
    expect(page.viewerGlobalEntry).toBeNull();
    expect(
      mocks.prisma.leaderboardSnapshotEntry.findUnique,
    ).not.toHaveBeenCalled();
  });

  it("serves the cached board without viewer-specific reads for guests", async () => {
    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      now,
    });

    expect(page.following).toBeNull();
    expect(page.viewerGlobalEntry).toBeNull();
    expect(mocks.prisma.usagePreference.findUnique).not.toHaveBeenCalled();
    expect(
      mocks.prisma.leaderboardSnapshotEntry.findUnique,
    ).not.toHaveBeenCalled();
  });

  it.each([
    "total_tokens",
    "estimated_cost",
  ] as const)("filters private users out of a cached %s board", async (metric) => {
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      snapshotEntry("private", 1),
      snapshotEntry("leader", 2),
    ]);
    mocks.prisma.user.findMany.mockResolvedValue([
      {
        id: "private",
        usagePreference: { publicProfileEnabled: false },
      },
      {
        id: "leader",
        name: "Leader",
        username: "leader",
        image: null,
        usagePreference: { bio: null, publicProfileEnabled: true },
        _count: { followers: 0, following: 0 },
      },
    ]);

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric,
      now,
    });

    expect(page.global.entries.map((entry) => entry.userId)).toEqual([
      "leader",
    ]);
    // The hidden row's place is closed up, so the board still has a #1.
    expect(page.global.entries[0]?.rank).toBe(1);
  });

  it("closes the rank gaps left by hidden users in a cached board", async () => {
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      snapshotEntry("first", 1),
      snapshotEntry("private", 2),
      snapshotEntry("third", 3),
      snapshotEntry("fourth", 4),
    ]);
    mocks.prisma.user.findMany.mockImplementation(async (query) =>
      query.where.id.in.map((id: string) => ({
        id,
        name: id,
        username: id,
        image: null,
        usagePreference: { bio: null, publicProfileEnabled: id !== "private" },
        _count: { followers: 0, following: 0 },
      })),
    );

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      now,
    });

    expect(
      page.global.entries.map((entry) => [entry.userId, entry.rank]),
    ).toEqual([
      ["first", 1],
      ["third", 2],
      ["fourth", 3],
    ]);
  });

  it("keeps a private viewer only on their own following board", async () => {
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      snapshotEntry("viewer", 1),
    ]);
    mocks.prisma.leaderboardUserDay.groupBy.mockResolvedValue([
      { userId: "viewer", _sum: snapshotEntry("viewer", 1) },
    ]);
    mocks.prisma.usagePreference.findUnique.mockResolvedValue({
      publicProfileEnabled: false,
    });
    mocks.prisma.user.findMany.mockResolvedValue([
      {
        id: "viewer",
        name: "Viewer",
        username: "viewer",
        image: null,
        usagePreference: { bio: null, publicProfileEnabled: false },
        _count: { followers: 0, following: 0 },
      },
    ]);

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      viewerUserId: "viewer",
      now,
    });

    expect(page.global.entries).toEqual([]);
    expect(page.viewerGlobalEntry).toBeNull();
    expect(page.following?.entries).toMatchObject([
      { userId: "viewer", isSelf: true },
    ]);
  });

  it("hides a user when an in-flight rebuild republishes their old summary", async () => {
    const snapshot = {
      id: "rebuilt",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    };
    let entries: unknown[] = [];
    mocks.prisma.leaderboardSnapshot.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue(snapshot);
    const publicUsers = new Set(["leader", "runner-up"]);
    mocks.prisma.leaderboardUserDay.groupBy.mockImplementation(async () => {
      // 聚合读完后，用户关闭公开资料并清空快照；旧聚合仍可稍后写回。
      publicUsers.delete("leader");
      return [
        { userId: "leader", _sum: snapshotEntry("leader", 1) },
        {
          userId: "runner-up",
          _sum: { ...snapshotEntry("runner-up", 2), totalTokens: BigInt(50) },
        },
      ];
    });
    mocks.prisma.user.findMany.mockImplementation(async (query) =>
      query.where.id.in.map((id: string) => ({
        id,
        name: id,
        username: id,
        image: null,
        usagePreference: {
          bio: null,
          publicProfileEnabled: publicUsers.has(id),
        },
        _count: { followers: 0, following: 0 },
      })),
    );
    const lockedReads: unknown[] = [];
    const advisoryLocks: unknown[] = [];
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: async (query: { sql: string; values: unknown[] }) => {
            advisoryLocks.push(query);
          },
          // The write transaction rereads visibility under a row lock.
          $queryRaw: async (query: { sql: string; values: unknown[] }) => {
            lockedReads.push(query.sql);
            return query.values.flatMap((userId) =>
              publicUsers.has(userId as string) ? [{ userId }] : [],
            );
          },
          leaderboardSnapshot: {
            findUnique: async () => null,
            upsert: async () => snapshot,
          },
          leaderboardSnapshotEntry: {
            findMany: async () => entries,
            deleteMany: async () => {
              entries = [];
            },
            createMany: async ({ data }: { data: unknown[] }) => {
              entries = data;
            },
          },
        }),
    );
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockImplementation(
      async () => entries,
    );

    const first = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      now,
    });
    const later = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      now: new Date(now.getTime() + 60_000),
    });

    expect(advisoryLocks).toHaveLength(1);
    expect((advisoryLocks[0] as { values: unknown[] }).values).toEqual([
      "snapshot:all_time:total_tokens",
      2,
    ]);
    expect(lockedReads).toHaveLength(1);
    expect(lockedReads[0]).toContain("FOR SHARE");
    // The private user is not written back, and the ranks close up.
    expect(entries).toMatchObject([{ userId: "runner-up", rank: 1 }]);
    expect(
      first.global.entries.map((entry) => [entry.userId, entry.rank]),
    ).toEqual([["runner-up", 1]]);
    expect(
      later.global.entries.map((entry) => [entry.userId, entry.rank]),
    ).toEqual([["runner-up", 1]]);
  });

  it("shares one rebuild among concurrent views of an expired board", async () => {
    const snapshot = {
      id: "rebuilt",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    };
    mocks.prisma.leaderboardSnapshot.findUnique.mockResolvedValue(null);
    const releaseAggregates: Array<() => void> = [];
    mocks.prisma.leaderboardUserDay.groupBy.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseAggregates.push(() =>
            resolve([{ userId: "leader", _sum: snapshotEntry("leader", 1) }]),
          );
        }),
    );
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: async () => undefined,
          $queryRaw: async () => [{ userId: "leader" }],
          leaderboardSnapshot: {
            findUnique: async () => null,
            upsert: async () => snapshot,
          },
          leaderboardSnapshotEntry: {
            findMany: async () => [],
            deleteMany: async () => undefined,
            createMany: async () => undefined,
          },
        }),
    );

    const views = Promise.all(
      Array.from({ length: 5 }, () =>
        getLeaderboardPageData({
          period: "all_time",
          metric: "total_tokens",
          now,
        }),
      ),
    );
    // Let every view reach the expired snapshot before the aggregate returns.
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const release of releaseAggregates) release();
    const pages = await views;

    expect(mocks.prisma.leaderboardUserDay.groupBy).toHaveBeenCalledOnce();
    expect(mocks.prisma.$transaction).toHaveBeenCalledOnce();
    for (const page of pages) {
      expect(page.global.entries.map((entry) => entry.userId)).toEqual([
        "leader",
      ]);
    }
  });

  it("skips overwriting a snapshot if another instance committed a fresher one while waiting for the advisory lock", async () => {
    const newerSnapshot = {
      id: "newer-snapshot",
      generatedAt: new Date(now.getTime() + 1_000),
      windowStart: null,
      windowEnd: null,
    };
    const upsertSpy = vi.fn();
    mocks.prisma.leaderboardSnapshot.findUnique.mockResolvedValue(null);
    mocks.prisma.leaderboardUserDay.groupBy.mockResolvedValue([
      { userId: "stale-leader", _sum: snapshotEntry("stale-leader", 1) },
    ]);
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: async () => undefined,
          $queryRaw: async () => [{ userId: "stale-leader" }],
          leaderboardSnapshot: {
            findUnique: async () => newerSnapshot,
            upsert: upsertSpy,
          },
          leaderboardSnapshotEntry: {
            findMany: async () => [snapshotEntry("fresh-leader", 1)],
            deleteMany: vi.fn(),
            createMany: vi.fn(),
          },
        }),
    );

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      now,
    });

    expect(upsertSpy).not.toHaveBeenCalled();
    expect(page.global.entries.map((e) => e.userId)).toEqual(["fresh-leader"]);
  });

  it("populates estimatedCostUsd during total_tokens snapshot rebuild so cached visits skip live cost queries", async () => {
    const snapshot = {
      id: "rebuilt-tokens-cost",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    };
    let storedEntries: Array<Record<string, unknown>> = [];
    mocks.prisma.leaderboardSnapshot.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue(snapshot);
    mocks.prisma.leaderboardUserDay.groupBy.mockResolvedValue([
      { userId: "leader", _sum: snapshotEntry("leader", 1) },
    ]);
    mocks.getPricingCatalog.mockResolvedValue(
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
                  cost: { input: 10, output: 20 },
                },
              ],
            ]),
          },
        ],
      ]),
    );
    mocks.prisma.leaderboardModelDay.groupBy.mockResolvedValue([
      {
        userId: "leader",
        model: "gpt-5",
        _sum: {
          inputTokens: BigInt(1_000_000),
          outputTokens: BigInt(0),
          reasoningTokens: BigInt(0),
          cachedTokens: BigInt(0),
          cacheCreationTokens: BigInt(0),
          totalTokens: BigInt(1_000_000),
        },
      },
    ]);
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: async () => undefined,
          $queryRaw: async () => [{ userId: "leader" }],
          leaderboardSnapshot: {
            findUnique: async () => null,
            upsert: async () => snapshot,
          },
          leaderboardSnapshotEntry: {
            deleteMany: async () => undefined,
            createMany: async ({
              data,
            }: {
              data: Array<Record<string, unknown>>;
            }) => {
              storedEntries = data;
            },
          },
        }),
    );
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockImplementation(
      async () => storedEntries,
    );

    const first = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      now,
    });
    expect(first.global.entries[0]?.estimatedCostUsd).toBe(10);
    expect(storedEntries[0]?.estimatedCostUsd).toBe(10);
    expect(mocks.prisma.leaderboardModelDay.groupBy).toHaveBeenCalledTimes(1);

    // Subsequent cached read serves stored estimatedCostUsd without calling leaderboardModelDay.groupBy!
    mocks.prisma.leaderboardModelDay.groupBy.mockClear();
    const second = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      now: new Date(now.getTime() + 30_000),
    });
    expect(second.global.entries[0]?.estimatedCostUsd).toBe(10);
    expect(mocks.prisma.leaderboardModelDay.groupBy).not.toHaveBeenCalled();
  });

  it("ranks and slices cost aggregates BEFORE calling getLeaderboardDayStatsMap", async () => {
    const snapshot = {
      id: "rebuilt-cost-many",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    };
    mocks.prisma.leaderboardSnapshot.findUnique.mockResolvedValue(null);
    mocks.getPricingCatalog.mockResolvedValue(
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
                  cost: { input: 1, output: 1 },
                },
              ],
            ]),
          },
        ],
      ]),
    );
    // 130 users -> top 100 slice only should be passed to leaderboardUserDay.groupBy
    const manyBucketRows = Array.from({ length: 130 }, (_, index) => ({
      userId: `user-${String(index).padStart(3, "0")}`,
      model: "gpt-5",
      _sum: {
        inputTokens: BigInt((index + 1) * 1_000_000),
        outputTokens: BigInt(0),
        reasoningTokens: BigInt(0),
        cachedTokens: BigInt(0),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt((index + 1) * 1_000_000),
      },
    }));
    mocks.prisma.leaderboardModelDay.groupBy.mockResolvedValue(manyBucketRows);
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: async () => undefined,
          $queryRaw: async ({ values }: { values: unknown[] }) =>
            values.map((userId) => ({ userId })),
          leaderboardSnapshot: {
            findUnique: async () => null,
            upsert: async () => snapshot,
          },
          leaderboardSnapshotEntry: {
            deleteMany: async () => undefined,
            createMany: async () => undefined,
          },
        }),
    );

    await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      now,
    });

    expect(mocks.prisma.leaderboardUserDay.groupBy).toHaveBeenCalledOnce();
    const statsQuery = mocks.prisma.leaderboardUserDay.groupBy.mock.calls[0][0];
    expect(statsQuery.where.userId.in).toHaveLength(100);
    // Highest spender is user-129, lowest 30 (user-000..029) were sliced off before SQL lookup.
    expect(statsQuery.where.userId.in[0]).toBe("user-129");
    expect(statsQuery.where.userId.in).not.toContain("user-000");
  });

  it("filters publicProfileEnabled in ensureGlobalSnapshot and renumbers skipped ranks contiguously", async () => {
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      snapshotEntry("first", 1),
      snapshotEntry("third", 3),
      snapshotEntry("fifty-first", 51),
    ]);

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      now,
    });

    expect(mocks.prisma.leaderboardSnapshotEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          snapshotId: "snapshot-1",
          user: {
            usagePreference: {
              is: {
                publicProfileEnabled: true,
              },
            },
          },
        },
        take: 50,
      }),
    );
    expect(page.global.entries.map((e) => [e.userId, e.rank])).toEqual([
      ["first", 1],
      ["third", 2],
      ["fifty-first", 3],
    ]);
  });

  it("adds a token viewer outside the cached top 50 using the SQL rank", async () => {
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      { ...snapshotEntry("leader", 1), estimatedCostUsd: 0 },
    ]);
    mocks.prisma.$queryRaw.mockResolvedValue([
      {
        rank: BigInt(75),
        inputTokens: BigInt(100),
        outputTokens: BigInt(0),
        reasoningTokens: BigInt(0),
        cachedTokens: BigInt(0),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(100),
        activeSeconds: BigInt(60),
        sessions: BigInt(1),
      },
    ]);

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      viewerUserId: "viewer",
      now,
    });

    expect(page.viewerGlobalEntry).toMatchObject({
      userId: "viewer",
      rank: 75,
      totalTokens: 100,
    });
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledOnce();
    // Live Est. Cost hydration on total_tokens boards filters by leaderboard-eligible sources (excluding muse).
    const eligibleFilter = getLeaderboardEligibleSourceFilter();
    expect(eligibleFilter.in).not.toContain("muse");
    expect(mocks.prisma.leaderboardModelDay.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          source: eligibleFilter,
        }),
      }),
    );
  });

  it("restricts estimated_cost global snapshots and following boards to leaderboard-eligible tool sources", async () => {
    const snapshot = {
      id: "rebuilt-cost",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    };
    mocks.prisma.leaderboardSnapshot.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue(snapshot);
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: async () => undefined,
          $queryRaw: async () => [],
          leaderboardSnapshot: {
            findUnique: async () => null,
            upsert: async () => snapshot,
          },
          leaderboardSnapshotEntry: {
            deleteMany: async () => undefined,
            createMany: async () => undefined,
          },
        }),
    );
    mocks.prisma.leaderboardSnapshotEntry.findUnique.mockResolvedValue(null);

    await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      viewerUserId: "viewer",
      now,
    });

    const eligibleFilter = getLeaderboardEligibleSourceFilter();
    expect(eligibleFilter.in).not.toContain("muse");
    expect(mocks.prisma.leaderboardModelDay.groupBy).toHaveBeenCalledTimes(2);
    for (const [query] of mocks.prisma.leaderboardModelDay.groupBy.mock.calls) {
      expect(query.where).toMatchObject({
        source: eligibleFilter,
      });
    }
  });

  it("excludes unpriced models from both cost and token counts on estimated_cost boards", async () => {
    const snapshot = {
      id: "rebuilt-priced-only",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    };
    const anthropicModels = new Map([
      [
        "claude-sonnet-4-6",
        {
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          cost: {
            input: 3,
            output: 15,
            cache_read: 0.3,
            cache_write: 3.75,
          },
        },
      ],
    ]);
    const pricedCatalog = new Map([
      [
        "anthropic",
        {
          id: "anthropic",
          name: "Anthropic",
          models: anthropicModels,
          modelsByLower: anthropicModels,
        },
      ],
    ]);
    mocks.getPricingCatalog.mockResolvedValue(pricedCatalog);
    mocks.prisma.leaderboardSnapshot.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue(snapshot);
    mocks.prisma.leaderboardModelDay.groupBy.mockResolvedValue([
      // Mixed user: 1 priced model (1M input = $3) + 1 unpriced custom model (90M input = $0)
      {
        userId: "mixed",
        model: "claude-sonnet-4-6",
        _sum: {
          inputTokens: BigInt(1_000_000),
          outputTokens: BigInt(0),
          reasoningTokens: BigInt(0),
          cachedTokens: BigInt(0),
          cacheCreationTokens: BigInt(0),
          totalTokens: BigInt(1_000_000),
        },
      },
      {
        userId: "mixed",
        model: "custom-unpriced-proxy-model",
        _sum: {
          inputTokens: BigInt(90_000_000),
          outputTokens: BigInt(500_000),
          reasoningTokens: BigInt(0),
          cachedTokens: BigInt(0),
          cacheCreationTokens: BigInt(0),
          totalTokens: BigInt(90_500_000),
        },
      },
      // Unpriced-only user: should not appear on Spend leaderboard at all
      {
        userId: "unpriced-only",
        model: "custom-unpriced-proxy-model",
        _sum: {
          inputTokens: BigInt(50_000_000),
          outputTokens: BigInt(200_000),
          reasoningTokens: BigInt(0),
          cachedTokens: BigInt(0),
          cacheCreationTokens: BigInt(0),
          totalTokens: BigInt(50_200_000),
        },
      },
    ]);
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: async () => undefined,
          $queryRaw: async () => [{ userId: "mixed" }],
          leaderboardSnapshot: {
            findUnique: async () => null,
            upsert: async () => snapshot,
          },
          leaderboardSnapshotEntry: {
            deleteMany: async () => undefined,
            createMany: async () => undefined,
          },
        }),
    );

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "estimated_cost",
      viewerUserId: "mixed",
      now,
    });

    expect(page.global.entries).toHaveLength(1);
    expect(page.global.entries[0]).toMatchObject({
      userId: "mixed",
      inputTokens: 1_000_000,
      outputTokens: 0,
      totalTokens: 1_000_000,
      estimatedCostUsd: 3,
    });
    expect(page.following?.entries).toHaveLength(1);
    expect(page.following?.entries[0]).toMatchObject({
      userId: "mixed",
      totalTokens: 1_000_000,
      estimatedCostUsd: 3,
    });
  });

  it("hides whole-account excluded users on global board and closes rank gaps", async () => {
    mocks.prisma.leaderboardSnapshot.findUnique.mockResolvedValue({
      id: "snapshot-1",
      generatedAt: now,
      windowStart: null,
      windowEnd: null,
    });
    mocks.prisma.leaderboardSnapshotEntry.findMany.mockResolvedValue([
      snapshotEntry("excluded-user", 1),
      snapshotEntry("clean-user", 2),
    ]);
    mocks.prisma.leaderboardExclusion.findMany.mockResolvedValue([
      {
        userId: "excluded-user",
        source: null,
        windowStart: null,
        windowEnd: null,
        active: true,
      },
    ]);
    mocks.prisma.user.findMany.mockResolvedValue([
      {
        id: "excluded-user",
        name: "Excluded",
        username: "excluded",
        image: null,
        usagePreference: { bio: null, publicProfileEnabled: true },
        _count: { followers: 0, following: 0 },
      },
      {
        id: "clean-user",
        name: "Clean",
        username: "clean",
        image: null,
        usagePreference: { bio: null, publicProfileEnabled: true },
        _count: { followers: 0, following: 0 },
      },
    ]);

    const page = await getLeaderboardPageData({
      period: "all_time",
      metric: "total_tokens",
      now,
    });

    expect(page.global.entries).toHaveLength(1);
    expect(page.global.entries[0]).toMatchObject({
      userId: "clean-user",
      rank: 1,
    });
  });
});
